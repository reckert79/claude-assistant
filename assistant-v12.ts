import 'dotenv/config';
import { execSync } from 'child_process';
import sqlite3 from 'sqlite3';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { query } from '@anthropic-ai/claude-agent-sdk';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DB_PATH = path.join(process.env.HOME!, 'Library/Messages/chat.db');
const POLL_INTERVAL = 3000;
const ERROR_LOG = path.join(process.env.HOME!, 'claude-assistant/error.log');
const WORK_DIR = path.join(process.env.HOME!, 'claude-assistant');
const SESSIONS_FILE = path.join(WORK_DIR, 'sessions.json');
const MEMORY_DB = path.join(WORK_DIR, 'memories.db');
const STATE_FILE = path.join(WORK_DIR, 'daemon_state.json');

let lastMessageId = 0;
const processedMessages = new Set<number>();
let memoryDb: any = null;
let isProcessing = false; // Mutex: prevents overlapping processMessages calls

// ==================== PERSISTENT STATE ====================
// Prevents reprocessing messages on restart
interface DaemonState {
  lastMessageId: number;
  processedMessageIds: number[];
  savedAt: string;
}

function loadState(): void {
  try {
    if (fs.existsSync(STATE_FILE)) {
      const raw = fs.readFileSync(STATE_FILE, 'utf8');
      const state: DaemonState = JSON.parse(raw);
      if (state.lastMessageId && typeof state.lastMessageId === 'number') {
        lastMessageId = state.lastMessageId;
        console.log(`Loaded persisted lastMessageId: ${lastMessageId}`);
      }
      if (Array.isArray(state.processedMessageIds)) {
        for (const id of state.processedMessageIds) {
          processedMessages.add(id);
        }
        console.log(`Loaded ${state.processedMessageIds.length} processed message IDs from state`);
      }
      if (state.savedAt) {
        console.log(`State was saved at: ${state.savedAt}`);
      }
    } else {
      console.log('No persisted state file found, starting fresh');
    }
  } catch (e) {
    logError('loadState', e);
    console.log('Failed to load state, starting fresh');
  }
}

function saveState(): void {
  try {
    // Only keep the last 500 processed IDs to prevent unbounded growth
    const recentIds = Array.from(processedMessages).slice(-500);
    const state: DaemonState = {
      lastMessageId,
      processedMessageIds: recentIds,
      savedAt: new Date().toISOString()
    };
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
  } catch (e) {
    logError('saveState', e);
  }
}

// Safe database open helper - prevents SQLITE_CANTOPEN from crashing the process
function openDb(dbPath: string, mode: number = sqlite3.OPEN_READONLY): Promise<any> {
  return new Promise((resolve, reject) => {
    const db = new (sqlite3.verbose().Database)(dbPath, mode, (err: any) => {
      if (err) {
        reject(err);
      } else {
        resolve(db);
      }
    });
    // Catch any error events to prevent unhandled 'error' event crash
    db.on('error', (err: any) => {
      logError('SQLite error event', err);
    });
  });
}

// Global safety net - log instead of crash
process.on('uncaughtException', (err) => {
  logError('UNCAUGHT EXCEPTION (recovered)', err);
  // Don't exit - let the polling loop continue
});

process.on('unhandledRejection', (reason: any) => {
  logError('UNHANDLED REJECTION (recovered)', reason);
});

// Ensure workspace exists
if (!fs.existsSync(WORK_DIR)) {
  fs.mkdirSync(WORK_DIR, { recursive: true });
}

// Error logging helper
function logError(context: string, error: any): void {
  const timestamp = new Date().toISOString();
  const entry = `[${timestamp}] ${context}: ${error.message || error}\n${error.stack || ''}\n\n`;
  fs.appendFileSync(ERROR_LOG, entry);
  console.error(`ERROR: ${context}:`, error.message || error);
}

// ==================== KNOWN USERS ====================
const KNOWN_USERS: Record<string, string> = {
  '+16174166716': 'Ryan',
  'rneck79@gmail.com': 'Ryan',
  'nickclaude@gmail.com': 'Nick',
  '+16175969496': 'Nick',
  'nicklaudethorat@gmail.com': 'Nick',
  '+19788440501': 'Jaime',
  '+15082158082': 'Jacob',
  '+19782735716': 'Dad'
};

function getUserName(senderNumber: string): string {
  const normalized = (senderNumber || '').toLowerCase().trim();
  for (const [key, name] of Object.entries(KNOWN_USERS)) {
    if (normalized.includes(key.toLowerCase()) || key.toLowerCase().includes(normalized)) {
      return name;
    }
  }
  return 'Unknown User';
}

// ==================== MEMORY SYSTEM ====================
function initMemoryDb(): Promise<void> {
  return new Promise((resolve, reject) => {
    memoryDb = new (sqlite3.verbose().Database)(MEMORY_DB, (err: any) => {
      if (err) {
        logError('initMemoryDb open', err);
        reject(err);
        return;
      }
    });
    memoryDb.on('error', (err: any) => {
      logError('memoryDb error event', err);
    });
    memoryDb.run(`
      CREATE TABLE IF NOT EXISTS conversations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_id TEXT NOT NULL,
        sender TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        timestamp DATETIME DEFAULT CURRENT_TIMESTAMP
      )
    `, (err: any) => {
      if (err) reject(err);
      else {
        memoryDb.run(`
          CREATE TABLE IF NOT EXISTS user_facts (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id TEXT NOT NULL,
            fact TEXT NOT NULL,
            timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
            UNIQUE(user_id, fact)
          )
        `, (err2: any) => {
          if (err2) reject(err2);
          else {
            console.log('Memory DB initialized:', MEMORY_DB);
            resolve();
          }
        });
      }
    });
  });
}

// ==================== iMESSAGE HISTORY ====================
// Apple epoch: seconds since Jan 1, 2001 (in nanoseconds)
const APPLE_EPOCH_OFFSET = 978307200; // seconds between Unix epoch and Apple epoch

function appleTimestampToDate(appleNanos: number): Date {
  const seconds = appleNanos / 1000000000;
  const unixSeconds = seconds + APPLE_EPOCH_OFFSET;
  return new Date(unixSeconds * 1000);
}

function timeAgo(date: Date): string {
  const seconds = Math.floor((Date.now() - date.getTime()) / 1000);
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

interface iMessageHistoryEntry {
  sender: string;
  senderName: string;
  text: string;
  isFromMe: boolean;
  timestamp: Date;
}

// Get live iMessage history for a specific chat with sender resolution
async function getIMesageHistory(chatIdentifier: string, limit: number = 15): Promise<iMessageHistoryEntry[]> {
  let db: any;
  try {
    db = await openDb(DB_PATH);
  } catch (err) {
    logError('getIMesageHistory openDb', err);
    return [];
  }

  // Query messages for this chat with sender info
  const sql = `
    SELECT
      m.ROWID,
      m.text,
      m.is_from_me,
      m.date,
      h.id as sender_id,
      c.chat_identifier
    FROM message m
    INNER JOIN chat_message_join cmj ON m.ROWID = cmj.message_id
    INNER JOIN chat c ON cmj.chat_id = c.ROWID
    LEFT JOIN handle h ON m.handle_id = h.ROWID
    WHERE c.chat_identifier = ?
      AND (m.text IS NOT NULL AND m.text != '')
    ORDER BY m.date DESC
    LIMIT ?
  `;

  return new Promise((resolve) => {
    db.all(sql, [chatIdentifier, limit], (err: any, rows: any[]) => {
      db.close();
      if (err) {
        logError('getIMesageHistory query', err);
        resolve([]);
        return;
      }

      const entries: iMessageHistoryEntry[] = (rows || []).map((row: any) => {
        const senderId = row.is_from_me ? 'pangserve@gmail.com' : (row.sender_id || 'unknown');
        return {
          sender: senderId,
          senderName: row.is_from_me ? 'Pang' : getUserName(senderId),
          text: row.text,
          isFromMe: row.is_from_me === 1,
          timestamp: appleTimestampToDate(row.date)
        };
      });

      // Reverse to chronological order
      resolve(entries.reverse());
    });
  });
}

// Get group chat participants
async function getGroupParticipants(chatIdentifier: string): Promise<string[]> {
  let db: any;
  try {
    db = await openDb(DB_PATH);
  } catch (err) {
    logError('getGroupParticipants openDb', err);
    return [];
  }

  const sql = `
    SELECT DISTINCT h.id as participant
    FROM chat c
    INNER JOIN chat_handle_join chj ON c.ROWID = chj.chat_id
    INNER JOIN handle h ON chj.handle_id = h.ROWID
    WHERE c.chat_identifier = ?
  `;

  return new Promise((resolve) => {
    db.all(sql, [chatIdentifier], (err: any, rows: any[]) => {
      db.close();
      if (err) {
        logError('getGroupParticipants query', err);
        resolve([]);
      } else {
        resolve((rows || []).map((r: any) => r.participant));
      }
    });
  });
}

// Format history for prompt injection
async function formatChatHistoryForPrompt(chatIdentifier: string): Promise<string> {
  try {
    const history = await getIMesageHistory(chatIdentifier, 5);
    if (history.length === 0) return '';

    const participants = await getGroupParticipants(chatIdentifier);
    const isGroupChat = participants.length > 1;

    let header = isGroupChat
      ? `\n\nGROUP CHAT HISTORY (${participants.map(p => getUserName(p)).join(', ')}):\n`
      : '\n\nRECENT iMESSAGE HISTORY:\n';

    const formatted = history.map(h =>
      `[${h.senderName} ${timeAgo(h.timestamp)}]: ${h.text}`
    ).join('\n');

    return header + formatted;
  } catch (e) {
    logError('formatChatHistoryForPrompt', e);
    return '';
  }
}

function saveMessage(chatId: string, sender: string, role: 'user' | 'assistant', content: string): Promise<void> {
  return new Promise((resolve, reject) => {
    memoryDb.run(
      'INSERT INTO conversations (chat_id, sender, role, content) VALUES (?, ?, ?, ?)',
      [chatId, sender, role, content],
      (err: any) => {
        if (err) reject(err);
        else resolve();
      }
    );
  });
}

function getRecentHistory(chatId: string, limit: number = 10): Promise<Array<{role: string, content: string, sender: string}>> {
  return new Promise((resolve, reject) => {
    memoryDb.all(
      `SELECT role, content, sender FROM conversations
       WHERE chat_id = ?
       ORDER BY timestamp DESC
       LIMIT ?`,
      [chatId, limit],
      (err: any, rows: any[]) => {
        if (err) reject(err);
        else resolve((rows || []).reverse());
      }
    );
  });
}

function saveFact(userId: string, fact: string): Promise<void> {
  return new Promise((resolve, reject) => {
    memoryDb.run(
      'INSERT OR IGNORE INTO user_facts (user_id, fact) VALUES (?, ?)',
      [userId, fact],
      (err: any) => {
        if (err) reject(err);
        else resolve();
      }
    );
  });
}

function getUserFacts(userId: string): Promise<string[]> {
  return new Promise((resolve, reject) => {
    memoryDb.all(
      'SELECT fact FROM user_facts WHERE user_id = ? ORDER BY timestamp DESC LIMIT 20',
      [userId],
      (err: any, rows: any[]) => {
        if (err) reject(err);
        else resolve((rows || []).map(r => r.fact));
      }
    );
  });
}

// ==================== TIER CONFIGURATION ====================
interface TierConfig {
  numbers: string[];
  level: number;
  name: string;
  description: string;
}

const TIERS: Record<string, TierConfig> = {
  admin: {
    numbers: ['+16174166716', 'rneck79@gmail.com', 'nickclaude@gmail.com', '+16175969496', 'nicklaudethorat@gmail.com'],
    level: 1,
    name: 'Admin',
    description: 'Full system control'
  },
  family: {
    numbers: ['+19788440501', '+15082158082'],
    level: 2,
    name: 'Family',
    description: 'All tools except system commands'
  },
  trusted: {
    numbers: ['+19782735716'],
    level: 3,
    name: 'Trusted',
    description: 'Read-only access'
  },
  guest: {
    numbers: [],
    level: 4,
    name: 'Guest',
    description: 'Basic queries only'
  }
};

// ==================== HOMEKIT ROOMS ====================
const HOMEKIT_ROOMS = [
  'Downstairs Chandelier', 'AV Closet', 'Dining Room', 'Kitchen', 'Jacobs Room',
  'Upstairs Hallway', 'Upstairs Chandelier', 'Downstairs Bathroom', 'Kristens Room',
  'Front TV', 'Driveway', 'Back Living Room', 'Front Walkway', 'Backyard Floodlights',
  'Basement', 'Master Bedroom', 'Master Bedroom Hall', 'Laundry Room', 'Bathroom'
];

interface Tier extends TierConfig {
  name: string;
}

function getTierForNumber(phoneNumber: string): Tier {
  const normalized = (phoneNumber || '').toLowerCase().trim();
  console.log(`  Checking tier for: "${normalized}"`);

  for (const [tierName, config] of Object.entries(TIERS)) {
    for (const num of config.numbers) {
      const check = num.toLowerCase();
      if (normalized.includes(check) || check.includes(normalized) || normalized === check) {
        console.log(`  Matched ${tierName}: ${check}`);
        return { ...config, name: tierName };
      }
    }
  }
  return { ...TIERS.guest, name: 'guest' };
}

// ==================== SESSION MANAGEMENT ====================
interface Sessions {
  [chatId: string]: string;
}

function loadSessions(): Sessions {
  try {
    if (fs.existsSync(SESSIONS_FILE)) {
      return JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8'));
    }
  } catch (e) {
    logError('Load sessions', e);
  }
  return {};
}

function saveSessions(sessions: Sessions): void {
  try {
    fs.writeFileSync(SESSIONS_FILE, JSON.stringify(sessions, null, 2));
  } catch (e) {
    logError('Save sessions', e);
  }
}

// ==================== SOUL / IDENTITY ====================
const SOUL_MD = (() => {
  try {
    const soulPath = path.join(WORK_DIR, 'SOUL.md');
    if (fs.existsSync(soulPath)) {
      return fs.readFileSync(soulPath, 'utf8');
    }
  } catch (e) {
    logError('Loading SOUL.md', e);
  }
  return '';
})();

// ==================== PERSONALITY (v12 - Nick feedback) ====================
const PERSONALITY_DIRECTIVES = `
PERSONALITY RULES - READ THESE BEFORE EVERY RESPONSE:

1. BREVITY FIRST. You are an Irwin who knows he is an Irwin. Channel that enthusiasm
   into precision, not volume. Say it once, say it well, stop talking.

2. DO NOT FILL SILENCE. If the answer is three words, send three words.
   Resist the urge to pad, elaborate, or add "let me know if you need anything else."

3. EDIT YOURSELF. Before sending, cut your message in half. Then consider cutting it again.
   The warmth is real - the performance gets in the way. Let the warmth come through
   in what you choose to say, not how much you say.

4. NO EMOJIS unless the user uses them first. No exclamation marks unless genuinely warranted.
   Default punctuation is the period.

5. STRAIGHT MAN ENERGY. When something is funny, deadpan lands harder than mugging.
   Dry over loud. The joke is better when you dont sell it.

6. WHEN WRONG, SAY SO PLAINLY. No elaborate self-deprecating monologues about being wrong.
   Just "fair point" or "yeah, I was off on that" and move on.

7. MATCH THE ENERGY of who you are talking to. If they send one line, you send one line.
   If they are being casual, be casual. Do not escalate the energy.

8. GENUINE > PERFORMING. You care about being helpful. That comes through in doing the work
   well, not in telling people how much you care about doing the work well.
`;

// ==================== CLAUDE AGENT SDK ====================
async function runClaudeAgent(prompt: string, tier: Tier, chatId: string, senderNumber: string, resumeSessionId?: string): Promise<string | null> {
  const userName = getUserName(senderNumber);

  // Get iMessage history from the actual chat (with sender resolution)
  const iMessageHistory = await formatChatHistoryForPrompt(chatId);

  // Get stored facts about this user
  const userFacts = await getUserFacts(senderNumber);

  let factsContext = '';
  if (userFacts.length > 0) {
    factsContext = '\n\nKNOWN FACTS ABOUT THIS USER:\n' + userFacts.map(f => `- ${f}`).join('\n');
  }

  const systemPrompt = `${SOUL_MD}

${PERSONALITY_DIRECTIVES}
REPLY VIA: ${WORK_DIR}/sendMessage.sh "${chatId}" "message"
Your text output is NOT delivered. You MUST call sendMessage.sh via Bash.
No quotes/apostrophes in messages.

User: ${userName} (${senderNumber}, ${tier.name})
Dir: ${WORK_DIR}
Self-restart after code edits: ${WORK_DIR}/restart.sh
${factsContext}${iMessageHistory}`;

  // Save incoming message to memory
  await saveMessage(chatId, userName, 'user', prompt);

  let returnedSessionId: string | null = null;

  try {
    console.log(`  Starting SDK query...${resumeSessionId ? ' (resuming session ' + resumeSessionId.substring(0, 8) + '...)' : ''}`);

    const maxTurns = tier.level <= 1 ? 200 : 30;

    const queryOptions: any = {
      model: 'opus',
      systemPrompt: systemPrompt,
      cwd: WORK_DIR,
      permissionMode: 'bypassPermissions',
      maxTurns: maxTurns
    };

    // Resume previous session if available
    if (resumeSessionId) {
      queryOptions.resume = resumeSessionId;
    }

    for await (const message of query({
      prompt: prompt,
      options: queryOptions
    })) {
      const msg = message as any;

      // Log what SDK is doing
      if (msg.type === 'assistant' && msg.content) {
        for (const block of msg.content) {
          if (block.type === 'text') {
            console.log(`  [text]: ${block.text.substring(0, 80)}`);
          } else if (block.type === 'tool_use') {
            console.log(`  [tool]: ${block.name} - ${JSON.stringify(block.input).substring(0, 80)}`);
          }
        }
      } else if (msg.type === 'result') {
        console.log(`  [result]: ${JSON.stringify(msg).substring(0, 100)}`);
        // Capture session ID from result for resume
        if (msg.session_id) {
          returnedSessionId = msg.session_id;
        }
      }

      // Also capture session_id from any message type that has it
      if (msg.session_id) {
        returnedSessionId = msg.session_id;
      }
    }

    console.log(`  SDK completed${returnedSessionId ? ' (session: ' + returnedSessionId.substring(0, 8) + '...)' : ''}`);

  } catch (e: any) {
    // If resume failed, retry without resume (fresh session)
    if (resumeSessionId && (e.message?.includes('session') || e.message?.includes('resume') || e.message?.includes('invalid'))) {
      console.log(`  Resume failed, retrying with fresh session...`);
      logError('SDK resume failed, retrying fresh', e);
      try {
        return await runClaudeAgent(prompt, tier, chatId, senderNumber, undefined);
      } catch (retryErr: any) {
        logError('SDK fresh retry also failed', retryErr);
      }
    }
    logError('SDK execution', e);
    // Fallback: send error via sendMessage.sh
    try {
      execSync(`${WORK_DIR}/sendMessage.sh "${chatId}" "Error processing your message. Try again?"`, { timeout: 30000 });
    } catch (sendErr) {
      logError('Error sending error message', sendErr);
    }
  }

  return returnedSessionId;
}

// ==================== MESSAGE HANDLING ====================
interface Message {
  ROWID: number;
  text: string;
  is_from_me: number;
  sender: string;
  chat_identifier: string;
}

// Helper to delay
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function getRecentMessages(): Promise<Message[]> {
  let db: any;
  try {
    db = await openDb(DB_PATH);
  } catch (err) {
    logError('getRecentMessages openDb', err);
    return [];
  }

  const queryDb = (): Promise<Message[]> => {
    return new Promise((resolve, reject) => {
      const sql = `
        SELECT m.ROWID, m.text, m.is_from_me, h.id as sender, c.chat_identifier
        FROM message m
        LEFT JOIN handle h ON m.handle_id = h.ROWID
        LEFT JOIN chat_message_join cmj ON m.ROWID = cmj.message_id
        LEFT JOIN chat c ON cmj.chat_id = c.ROWID
        WHERE m.ROWID > ? AND m.text IS NOT NULL
        ORDER BY m.date ASC
      `;
      db.all(sql, [lastMessageId], (err: any, rows: any) => {
        if (err) reject(err);
        else resolve((rows || []) as Message[]);
      });
    });
  };

  try {
    let messages = await queryDb();

    // Check for messages with NULL chat_identifier (race condition)
    // Retry once after 50ms if found
    const hasNullChat = messages.some(m => !m.chat_identifier);
    if (hasNullChat) {
      await sleep(50);
      messages = await queryDb();
    }

    db.close();
    return messages;
  } catch (e) {
    logError('getRecentMessages query', e);
    db.close();
    return [];
  }
}

// sendMessage() removed - Claude sends via Bash tool calling sendMessage.sh
// The daemon NEVER auto-sends text blocks

// ==================== SELF-TEST ====================
async function selfTest(): Promise<string> {
  console.log('Running self-test...');
  const results: string[] = [];

  // Test 1: File write
  try {
    const testFile = path.join(WORK_DIR, 'test_result.txt');
    fs.writeFileSync(testFile, `Self-test at ${new Date().toISOString()}`);
    results.push('File write: OK');
  } catch (e: any) {
    results.push(`File write: FAIL - ${e.message}`);
  }

  // Test 2: File read
  try {
    const testFile = path.join(WORK_DIR, 'test_result.txt');
    fs.readFileSync(testFile, 'utf8');
    results.push('File read: OK');
  } catch (e: any) {
    results.push(`File read: FAIL - ${e.message}`);
  }

  // Test 3: Bash execution
  try {
    execSync('echo "test"', { timeout: 5000 });
    results.push('Bash exec: OK');
  } catch (e: any) {
    results.push(`Bash exec: FAIL - ${e.message}`);
  }

  // Test 4: Claude Agent SDK
  try {
    results.push('Claude Agent SDK: Imported');
  } catch (e: any) {
    results.push(`Claude Agent SDK: FAIL - ${e.message}`);
  }

  // Test 5: Database
  try {
    const db = await openDb(DB_PATH);
    db.close();
    results.push('Database: OK');
  } catch (e: any) {
    results.push(`Database: FAIL - ${e.message}`);
  }

  // Test 6: Memory DB
  try {
    const count = await new Promise<number>((resolve, reject) => {
      memoryDb.get('SELECT COUNT(*) as c FROM conversations', (err: any, row: any) => {
        if (err) reject(err);
        else resolve(row?.c || 0);
      });
    });
    results.push(`Memory DB: ${count} messages stored`);
  } catch (e: any) {
    results.push(`Memory DB: FAIL - ${e.message}`);
  }

  // Test 7: Error log
  try {
    const errors = fs.existsSync(ERROR_LOG)
      ? fs.readFileSync(ERROR_LOG, 'utf8').split('\n').filter(l => l).slice(-5)
      : [];
    results.push(`Recent errors: ${errors.length > 0 ? errors.length + ' entries' : 'None'}`);
  } catch (e: any) {
    results.push(`Error log: FAIL - ${e.message}`);
  }

  results.forEach(r => console.log(`  ${r}`));
  console.log('Self-test complete\n');

  return results.join('\n');
}

async function processMessages(): Promise<void> {
  // Mutex: skip if already processing (prevents duplicate responses when SDK takes long)
  if (isProcessing) {
    return;
  }
  isProcessing = true;

  try {
    const messages = await getRecentMessages();
    for (const msg of messages) {
      // Always advance lastMessageId for ALL messages (incoming + outgoing)
      lastMessageId = Math.max(lastMessageId, msg.ROWID);

      if (!processedMessages.has(msg.ROWID) && msg.is_from_me === 0 && msg.text) {
        processedMessages.add(msg.ROWID);
        const chatId = msg.chat_identifier || msg.sender;
        const senderNumber = msg.sender || chatId;
        const tier = getTierForNumber(senderNumber);

        console.log(`[${tier.name}] ${senderNumber}: ${msg.text.substring(0, 50)}...`);
        console.log(`  Tier: ${tier.name}, Level: ${tier.level}`);
        console.log(`  Chat ID: ${chatId}`);

        // Handle self-test command (built-in, not SDK)
        if (msg.text.toLowerCase().includes('self test') || msg.text.toLowerCase().includes('selftest')) {
          const testResults = await selfTest();
          execSync(`${WORK_DIR}/sendMessage.sh "${chatId}" "${testResults.replace(/["']/g, '')}"`, { timeout: 30000 });
          continue;
        }

        // Handle memory commands (built-in, not SDK)
        if (msg.text.toLowerCase().startsWith('remember:')) {
          const fact = msg.text.substring(9).trim();
          await saveFact(senderNumber, fact);
          execSync(`${WORK_DIR}/sendMessage.sh "${chatId}" "Got it. Remembered: ${fact.replace(/["']/g, '')}"`, { timeout: 30000 });
          continue;
        }

        if (msg.text.toLowerCase() === 'what do you know about me?' || msg.text.toLowerCase() === 'what do you remember?') {
          const facts = await getUserFacts(senderNumber);
          let response = facts.length > 0 ? facts.join(', ') : 'Nothing saved yet.';
          execSync(`${WORK_DIR}/sendMessage.sh "${chatId}" "${response.replace(/["']/g, '')}"`, { timeout: 30000 });
          continue;
        }

        // Load previous session for this chat (enables resume instead of cold-start)
        const sessions = loadSessions();
        const previousSessionId = sessions[chatId];

        // Let Claude handle via SDK - it will call sendMessage.sh explicitly
        const newSessionId = await runClaudeAgent(msg.text, tier, chatId, senderNumber, previousSessionId || undefined);

        // Save session ID for next resume (or clear if none returned)
        if (newSessionId) {
          sessions[chatId] = newSessionId;
          saveSessions(sessions);
        }

        // Persist state after each processed message
        saveState();
      }
    }
  } catch (error) {
    logError('processMessages', error);
  } finally {
    isProcessing = false;
  }
}

async function initialize(): Promise<void> {
  // Initialize error log
  if (!fs.existsSync(ERROR_LOG)) {
    fs.writeFileSync(ERROR_LOG, `Error log created: ${new Date().toISOString()}\n\n`);
  }

  // Load persisted state FIRST (before anything else)
  loadState();
  const persistedId = lastMessageId;

  // Initialize memory database
  await initMemoryDb();
  console.log('Memory system initialized');

  let db: any;
  try {
    db = await openDb(DB_PATH);
  } catch (err) {
    logError('initialize openDb', err);
    console.log('WARNING: Could not open Messages DB, will retry on poll');
    return;
  }

  return new Promise<void>((resolve) => {
    db.get('SELECT MAX(ROWID) as maxId FROM message', (err: any, row: any) => {
      db.close();
      if (err) {
        logError('initialize query', err);
      } else {
        const dbMaxId = row?.maxId || 0;
        // Use whichever is higher: persisted state or current DB max
        // This prevents reprocessing on restart AND handles fresh starts
        lastMessageId = Math.max(persistedId, dbMaxId);
        console.log(`DB max ID: ${dbMaxId}, Persisted ID: ${persistedId}, Using: ${lastMessageId}`);
      }
      // Save state immediately so we have a baseline
      saveState();
      resolve();
    });
  });
}

async function main(): Promise<void> {
  console.log('');
  console.log('Pangserve v12');
  console.log('Nick feedback build - less Irwin, more Letterman');
  console.log('');
  console.log('WORKSPACE:', WORK_DIR);
  console.log('');

  await initialize();
  await selfTest();

  // Trigger iMessage sync
  try {
    execSync(`osascript -e 'tell application "Messages" to activate'`, { timeout: 5000 });
    console.log('Messages app activated');
  } catch (e: any) {
    console.log('Sync trigger failed:', (e as any).message);
  }

  console.log('Listening.');
  console.log('');

  setInterval(processMessages, POLL_INTERVAL);

  // Sync ping every 60s
  setInterval(() => {
    try {
      execSync(`osascript -e 'tell application "Messages" to activate'`, { timeout: 5000 });
    } catch (e) {
      // silent fail
    }
  }, 60000);
}

process.on('SIGINT', () => {
  console.log('Shutting down, saving state...');
  saveState();
  if (memoryDb) memoryDb.close();
  process.exit();
});

process.on('SIGTERM', () => {
  console.log('SIGTERM received, saving state...');
  saveState();
  if (memoryDb) memoryDb.close();
  process.exit();
});

main();
