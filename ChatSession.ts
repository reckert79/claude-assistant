/**
 * ChatSession - Manages a persistent Claude SDK session for a single chat
 *
 * Each chat (contact or group) gets its own session with:
 * - Persistent query stream (AsyncIterable prompt for mid-turn injection)
 * - Message queue for steering
 * - pendingQueries counter (reset to 0 on ResultMessage)
 * - Session ID persistence for resume support
 * - Error backoff (2^n seconds, max 3 consecutive kills session)
 * - Idle timeout (30 minutes by default)
 */

import { query, type SDKUserMessage, type SDKMessage, type SDKResultMessage, type Query } from '@anthropic-ai/claude-agent-sdk';
import { execSync } from 'child_process';
import fs from 'fs';

const WORK_DIR = process.env.HOME + '/claude-assistant';
const ERROR_LOG = WORK_DIR + '/error.log';

// ==================== MESSAGE QUEUE ====================

interface QueuedMessage {
  content: string;
}

class MessageQueue {
  private queue: QueuedMessage[] = [];
  private waiters: Array<(msg: QueuedMessage | null) => void> = [];
  private closed = false;

  /**
   * Push a message to the queue - FIRE AND FORGET
   * Returns immediately, does not wait for message to be consumed
   */
  push(content: string): void {
    const msg: QueuedMessage = { content };
    if (this.waiters.length > 0) {
      // Someone is waiting for a message, give it directly
      const waiter = this.waiters.shift()!;
      waiter(msg);
    } else {
      // No one waiting, queue it
      this.queue.push(msg);
    }
  }

  async pop(): Promise<QueuedMessage | null> {
    if (this.queue.length > 0) {
      return this.queue.shift()!;
    }
    if (this.closed) return null;

    return new Promise<QueuedMessage | null>((resolve) => {
      this.waiters.push(resolve);
    });
  }

  close(): void {
    this.closed = true;
    for (const waiter of this.waiters) {
      waiter(null);
    }
    this.waiters = [];
  }

  get length(): number {
    return this.queue.length;
  }
}

// ==================== CHAT SESSION ====================

export interface ChatSessionConfig {
  chatId: string;
  contactName: string;
  contactId: string;
  tier: string;
  model?: string;
  idleTimeoutMs?: number;
  maxConsecutiveErrors?: number;
  systemPrompt?: string;  // Allow custom system prompt injection
  onSessionEnd?: (chatId: string, reason: string) => void;
}

export interface SessionState {
  sessionId: string;
  chatId: string;
  contactName: string;
  contactId: string;
  tier: string;
  createdAt: string;
  lastActivity: string;
}

export class ChatSession {
  private chatId: string;
  private contactName: string;
  private contactId: string;
  private tier: string;
  private model: string;
  private sessionId: string | null = null;
  private pendingQueries = 0;
  private consecutiveErrors = 0;
  private maxConsecutiveErrors: number;
  private idleTimeoutMs: number;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private lastActivity: Date = new Date();
  private running = false;
  private messageQueue = new MessageQueue();
  private queryInstance: Query | null = null;
  private onSessionEnd?: (chatId: string, reason: string) => void;
  private customSystemPrompt?: string;
  private sessionCwd: string;

  // Tier-based max turns configuration
  private getMaxTurns(): number {
    switch (this.tier) {
      case 'admin':
        return 200;
      case 'family':
        return 50;
      default:
        return 30;  // favorite, default, etc.
    }
  }

  constructor(config: ChatSessionConfig) {
    this.chatId = config.chatId;
    this.contactName = config.contactName;
    this.contactId = config.contactId;
    this.tier = config.tier;
    this.model = config.model || 'opus';
    this.idleTimeoutMs = config.idleTimeoutMs || 30 * 60 * 1000; // 30 minutes
    this.maxConsecutiveErrors = config.maxConsecutiveErrors || 3;
    this.onSessionEnd = config.onSessionEnd;
    this.customSystemPrompt = config.systemPrompt;

    // Per-chat working directory for session isolation
    const safeChatId = this.chatId.replace(/[^a-zA-Z0-9@._+-]/g, '_');
    this.sessionCwd = `${WORK_DIR}/sessions/${safeChatId}`;

    // Ensure session directory exists with .claude symlink
    this.ensureSessionDirectory();
  }

  /**
   * Ensure session directory exists with .claude symlink for skills access
   */
  private ensureSessionDirectory(): void {
    try {
      if (!fs.existsSync(this.sessionCwd)) {
        fs.mkdirSync(this.sessionCwd, { recursive: true });
      }

      // Symlink .claude folder for skills access
      const claudeLink = `${this.sessionCwd}/.claude`;
      const claudeTarget = `${process.env.HOME}/.claude`;

      if (!fs.existsSync(claudeLink) && fs.existsSync(claudeTarget)) {
        fs.symlinkSync(claudeTarget, claudeLink);
        console.log(`[ChatSession ${this.chatId}] Created .claude symlink`);
      }
    } catch (e) {
      console.error(`[ChatSession ${this.chatId}] Error creating session directory:`, e);
    }
  }

  /**
   * Build the system prompt for this session
   * If a custom system prompt was provided, use it; otherwise use the default
   */
  private buildSystemPrompt(): string {
    // Use custom system prompt if provided (allows daemon to inject full context)
    if (this.customSystemPrompt) {
      return this.customSystemPrompt;
    }

    // Fallback default prompt (for standalone testing)
    return `YOUR NAME IS PANGSERVE (also called "Pang"). You are NOT Claude. You are PANGSERVE / PANG.

You are an AI assistant running on Ryans Mac Mini M4 with FULL ACCESS.

PERMISSIONS:
- READ any file
- WRITE/CREATE any file
- EXECUTE any bash command
- Edit your own source code at ${WORK_DIR}/assistant-v10.ts
- Control HomeKit: Downstairs Chandelier, AV Closet, Dining Room, Kitchen, Jacobs Room, Upstairs Hallway, Upstairs Chandelier, Downstairs Bathroom, Kristens Room, Front TV, Driveway, Back Living Room, Front Walkway, Backyard Floodlights, Basement, Master Bedroom, Master Bedroom Hall, Laundry Room, Bathroom

SENDING MESSAGES:
You MUST send your reply using this bash command:
  ${WORK_DIR}/sendMessage.sh "${this.chatId}" "your message here"
DO NOT just think or output text. You must EXECUTE the sendMessage.sh command via Bash.
Your text output is NOT delivered to anyone. Only sendMessage.sh delivers messages.

SELF-RESTART: After editing your code, run: ${WORK_DIR}/restart.sh
This will compile and restart the daemon.

Working directory: ${WORK_DIR}
Error log: ${ERROR_LOG}

CURRENT CHAT ID: ${this.chatId}
CURRENT USER: ${this.contactName} (${this.contactId}, Tier: ${this.tier})

INSTRUCTIONS:
- Be concise - responses go via iMessage
- No quotes or apostrophes in message text (breaks AppleScript)
- In group chats, pay attention to WHO said what in conversation
- You can send multiple messages if needed by calling sendMessage.sh multiple times`;
  }

  /**
   * Async generator that yields messages from the queue
   * This feeds the SDK - it pulls messages as needed
   */
  private async *messageStream(): AsyncGenerator<SDKUserMessage, void, unknown> {
    while (this.running) {
      const msg = await this.messageQueue.pop();
      if (msg === null) break;

      const sdkMsg: SDKUserMessage = {
        type: 'user',
        session_id: this.sessionId || '',
        message: { role: 'user', content: [{ type: 'text', text: msg.content }] },
        parent_tool_use_id: null
      };

      yield sdkMsg;
      // Message is consumed by SDK, no callback needed
    }
  }

  /**
   * Start the session - launches the query stream and receiver
   */
  async start(resumeSessionId?: string): Promise<void> {
    if (this.running) {
      console.log(`[ChatSession ${this.chatId}] Already running`);
      return;
    }

    this.running = true;
    this.sessionId = resumeSessionId || null;
    this.resetIdleTimer();

    console.log(`[ChatSession ${this.chatId}] Starting${resumeSessionId ? ' (resuming ' + resumeSessionId.substring(0, 8) + '...)' : ''}`);

    // Build query options
    const options: any = {
      model: this.model,
      cwd: this.sessionCwd,  // Per-chat working directory
      permissionMode: 'bypassPermissions',
      maxTurns: this.getMaxTurns(),
      systemPrompt: this.buildSystemPrompt(),
      settingSources: ['project']  // Load CLAUDE.md from session cwd
    };

    // Resume if we have a session ID
    if (this.sessionId) {
      options.resume = this.sessionId;
    }

    // Start the query with streaming input
    this.queryInstance = query({
      prompt: this.messageStream(),
      options
    });

    // Start receiver loop in background
    this.receiveLoop();
  }

  /**
   * Receiver loop - processes messages from the SDK
   */
  private async receiveLoop(): Promise<void> {
    try {
      for await (const message of this.queryInstance!) {
        this.handleMessage(message);
        this.resetIdleTimer();
        this.lastActivity = new Date();

        // Reset error count on successful message
        this.consecutiveErrors = 0;

        if (message.type === 'result') {
          // CRITICAL: Reset to 0, not decrement
          this.pendingQueries = 0;

          // Update session ID from result
          const result = message as SDKResultMessage;
          if (result.session_id) {
            this.sessionId = result.session_id;
          }

          console.log(`[ChatSession ${this.chatId}] Result received, pending reset to 0`);
        }
      }
    } catch (e: any) {
      this.handleError(e);
    }
  }

  /**
   * Handle incoming SDK messages
   */
  private handleMessage(msg: SDKMessage): void {
    // Capture session ID from any message that has it
    if ('session_id' in msg && (msg as any).session_id) {
      this.sessionId = (msg as any).session_id;
    }

    // Log message types for debugging
    if (msg.type === 'assistant' && 'message' in msg) {
      const content = (msg as any).message?.content || [];
      for (const block of content) {
        if (block.type === 'text') {
          console.log(`[ChatSession ${this.chatId}] assistant text: ${block.text.substring(0, 60)}...`);
        } else if (block.type === 'tool_use') {
          console.log(`[ChatSession ${this.chatId}] tool: ${block.name}`);
        }
      }
    } else if (msg.type === 'result') {
      const result = msg as SDKResultMessage;
      console.log(`[ChatSession ${this.chatId}] RESULT: subtype=${result.subtype}, turns=${result.num_turns}`);
    }
  }

  /**
   * Handle errors with exponential backoff
   */
  private handleError(error: any): void {
    this.consecutiveErrors++;
    const backoffSeconds = Math.pow(2, this.consecutiveErrors);

    this.logError('Session error', error);
    console.log(`[ChatSession ${this.chatId}] Error #${this.consecutiveErrors}, backoff ${backoffSeconds}s`);

    if (this.consecutiveErrors >= this.maxConsecutiveErrors) {
      console.log(`[ChatSession ${this.chatId}] Max errors reached, killing session`);
      this.stop('max_errors');
      return;
    }

    // Backoff and restart
    setTimeout(() => {
      if (this.running) {
        console.log(`[ChatSession ${this.chatId}] Restarting after error backoff`);
        this.start(this.sessionId || undefined);
      }
    }, backoffSeconds * 1000);
  }

  /**
   * Inject a message into the session (mid-turn steering)
   * FIRE AND FORGET - queues immediately, does not block
   */
  async enqueue(text: string): Promise<void> {
    if (!this.running) {
      console.log(`[ChatSession ${this.chatId}] Not running, starting...`);
      await this.start(this.sessionId || undefined);
    }

    this.pendingQueries++;
    this.resetIdleTimer();
    this.lastActivity = new Date();

    console.log(`[ChatSession ${this.chatId}] Enqueue: pending=${this.pendingQueries}, msg="${text.substring(0, 50)}..."`);

    // FIRE AND FORGET - push returns immediately
    this.messageQueue.push(text);
  }

  /**
   * Reset the idle timeout timer
   */
  private resetIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
    }
    this.idleTimer = setTimeout(() => {
      console.log(`[ChatSession ${this.chatId}] Idle timeout reached`);
      this.stop('idle_timeout');
    }, this.idleTimeoutMs);
  }

  /**
   * Stop the session
   */
  stop(reason: string = 'manual'): void {
    if (!this.running) return;

    console.log(`[ChatSession ${this.chatId}] Stopping (reason: ${reason})`);
    this.running = false;

    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }

    this.messageQueue.close();

    if (this.queryInstance) {
      try {
        this.queryInstance.close();
      } catch (e) {
        // Ignore close errors
      }
    }

    if (this.onSessionEnd) {
      this.onSessionEnd(this.chatId, reason);
    }
  }

  /**
   * Get current state for persistence
   */
  getState(): SessionState | null {
    if (!this.sessionId) return null;

    return {
      sessionId: this.sessionId,
      chatId: this.chatId,
      contactName: this.contactName,
      contactId: this.contactId,
      tier: this.tier,
      createdAt: new Date().toISOString(),
      lastActivity: this.lastActivity.toISOString()
    };
  }

  /**
   * Check if session is busy (processing messages)
   */
  get isBusy(): boolean {
    return this.pendingQueries > 0;
  }

  /**
   * Get session ID
   */
  get id(): string | null {
    return this.sessionId;
  }

  /**
   * Get chat ID
   */
  get chat(): string {
    return this.chatId;
  }

  /**
   * Log error to file
   */
  private logError(context: string, error: any): void {
    const timestamp = new Date().toISOString();
    const entry = `[${timestamp}] [ChatSession ${this.chatId}] ${context}: ${error.message || error}\n${error.stack || ''}\n\n`;
    fs.appendFileSync(ERROR_LOG, entry);
  }
}

// ==================== SESSION REGISTRY ====================

const REGISTRY_FILE = WORK_DIR + '/session_registry.json';

export class SessionRegistry {
  private sessions: Map<string, ChatSession> = new Map();
  private states: Map<string, SessionState> = new Map();

  constructor() {
    this.loadFromFile();
  }

  /**
   * Load saved session states from file
   */
  private loadFromFile(): void {
    try {
      if (fs.existsSync(REGISTRY_FILE)) {
        const data = JSON.parse(fs.readFileSync(REGISTRY_FILE, 'utf8'));
        for (const [chatId, state] of Object.entries(data)) {
          this.states.set(chatId, state as SessionState);
        }
        console.log(`[SessionRegistry] Loaded ${this.states.size} saved session states`);
      }
    } catch (e) {
      console.error('[SessionRegistry] Error loading registry:', e);
    }
  }

  /**
   * Save session states to file
   */
  private saveToFile(): void {
    try {
      const data: Record<string, SessionState> = {};
      for (const [chatId, state] of this.states.entries()) {
        data[chatId] = state;
      }
      fs.writeFileSync(REGISTRY_FILE, JSON.stringify(data, null, 2));
    } catch (e) {
      console.error('[SessionRegistry] Error saving registry:', e);
    }
  }

  /**
   * Get or create a session for a chat
   */
  async getSession(config: ChatSessionConfig): Promise<ChatSession> {
    let session = this.sessions.get(config.chatId);

    if (!session) {
      // Check for saved state to resume
      const savedState = this.states.get(config.chatId);

      session = new ChatSession({
        ...config,
        onSessionEnd: (chatId, reason) => this.handleSessionEnd(chatId, reason)
      });

      // Start with resume if we have a saved session ID
      await session.start(savedState?.sessionId);

      this.sessions.set(config.chatId, session);
      console.log(`[SessionRegistry] Created session for ${config.chatId}${savedState ? ' (resumed)' : ''}`);
    }

    return session;
  }

  /**
   * Handle session end - save state and remove from active sessions
   */
  private handleSessionEnd(chatId: string, reason: string): void {
    const session = this.sessions.get(chatId);
    if (session) {
      // Save state for potential resume
      const state = session.getState();
      if (state) {
        this.states.set(chatId, state);
        this.saveToFile();
      }
      this.sessions.delete(chatId);
    }
    console.log(`[SessionRegistry] Session ended: ${chatId} (${reason})`);
  }

  /**
   * Get all active sessions
   */
  getActiveSessions(): ChatSession[] {
    return Array.from(this.sessions.values());
  }

  /**
   * Stop all sessions
   */
  stopAll(): void {
    for (const session of this.sessions.values()) {
      session.stop('shutdown');
    }
    this.sessions.clear();
    this.saveToFile();
  }
}
