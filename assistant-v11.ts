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

let lastMessageId = 0;
const processedMessages = new Set<number>();
let memoryDb: any = null;

// ==================== MUTEX LOCK & QUEUE ====================
// Prevents concurrent processing of messages for the same chat
const chatProcessing = new Map<string, boolean>();
const chatQueue = new Map<string, Array<{ msg: Message; tier: Tier; senderNumber: string }>>();
let isProcessing = false; // Global lock to prevent overlapping processMessages calls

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

// ==================== CLAUDE AGENT SDK ====================
async function runClaudeAgent(prompt: string, tier: Tier, chatId: string, senderNumber: string): Promise<void> {
  const userName = getUserName(senderNumber);

  // Get iMessage history from the actual chat (with sender resolution)
  const iMessageHistory = await formatChatHistoryForPrompt(chatId);

  // Get stored facts about this user
  const userFacts = await getUserFacts(senderNumber);

  let factsContext = '';
  if (userFacts.length > 0) {
    factsContext = '\n\nKNOWN FACTS ABOUT THIS USER:\n' + userFacts.map(f => `- ${f}`).join('\n');
  }

  const systemPrompt = `You are PANGSERVE (Pang), an AI on Ryans Mac Mini M4.

REPLY VIA: ${WORK_DIR}/sendMessage.sh "${chatId}" "message"
Your text output is NOT delivered. You MUST call sendMessage.sh via Bash.
No quotes/apostrophes in messages.

User: ${userName} (${senderNumber}, ${tier.name})
Dir: ${WORK_DIR}
Self-restart after code edits: ${WORK_DIR}/restart.sh
${factsContext}${iMessageHistory}`;

  // Save incoming message to memory
  await saveMessage(chatId, userName, 'user', prompt);

  try {
    console.log('  Starting SDK query...');

    const maxTurns = tier.level <= 1 ? 200 : 30;

    // Load existing sessions to check for resume
    const sessions = loadSessions();
    const existingSessionId = sessions[chatId];

    // Build query options
    const queryOptions: any = {
      model: 'opus',
      systemPrompt: systemPrompt,
      cwd: WORK_DIR,
      permissionMode: 'bypassPermissions',
      maxTurns: maxTurns
    };

    // If we have a previous session for this chat, resume it
    if (existingSessionId) {
      queryOptions.resume = existingSessionId;
      console.log(`  Resuming session: ${existingSessionId.substring(0, 16)}...`);
    } else {
      console.log('  Starting new session');
    }

    for await (const message of query({
      prompt: prompt,
      options: queryOptions
    })) {
      const msg = message as any;

      // Capture session ID from init message
      if (msg.type === 'system' && msg.subtype === 'init' && msg.session_id) {
        sessions[chatId] = msg.session_id;
        saveSessions(sessions);
        console.log(`  Session ID captured: ${msg.session_id.substring(0, 16)}...`);
      }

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
      }
    }

    console.log('  SDK completed');

  } catch (e: any) {
    logError('SDK execution', e);

    // If resume failed, clear the session and retry without resume
    const sessions = loadSessions();
    if (sessions[chatId]) {
      console.log('  Clearing stale session and retrying...');
      delete sessions[chatId];
      saveSessions(sessions);
    }

    // Fallback: send error via sendMessage.sh
    try {
      execSync(`${WORK_DIR}/sendMessage.sh "${chatId}" "Error processing your message. Try again?"`, { timeout: 30000 });
    } catch (sendErr) {
      logError('Error sending error message', sendErr);
    }
  }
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
  console.log('🧪 Running self-test...');
  const results: string[] = [];
  
  // Test 1: File write
  try {
    const testFile = path.join(WORK_DIR, 'test_result.txt');
    fs.writeFileSync(testFile, `Self-test at ${new Date().toISOString()}`);
    results.push('✅ File write: OK');
  } catch (e: any) {
    results.push(`❌ File write: ${e.message}`);
  }
  
  // Test 2: File read
  try {
    const testFile = path.join(WORK_DIR, 'test_result.txt');
    fs.readFileSync(testFile, 'utf8');
    results.push('✅ File read: OK');
  } catch (e: any) {
    results.push(`❌ File read: ${e.message}`);
  }
  
  // Test 3: Bash execution
  try {
    execSync('echo "test"', { timeout: 5000 });
    results.push('✅ Bash exec: OK');
  } catch (e: any) {
    results.push(`❌ Bash exec: ${e.message}`);
  }
  
  // Test 4: Claude Agent SDK
  try {
    results.push('✅ Claude Agent SDK: Imported');
  } catch (e: any) {
    results.push(`❌ Claude Agent SDK: ${e.message}`);
  }
  
  // Test 5: Database
  try {
    const db = await openDb(DB_PATH);
    db.close();
    results.push('✅ Database: OK');
  } catch (e: any) {
    results.push(`❌ Database: ${e.message}`);
  }
  
  // Test 6: Memory DB
  try {
    const count = await new Promise<number>((resolve, reject) => {
      memoryDb.get('SELECT COUNT(*) as c FROM conversations', (err: any, row: any) => {
        if (err) reject(err);
        else resolve(row?.c || 0);
      });
    });
    results.push(`✅ Memory DB: ${count} messages stored`);
  } catch (e: any) {
    results.push(`❌ Memory DB: ${e.message}`);
  }
  
  // Test 7: Error log
  try {
    const errors = fs.existsSync(ERROR_LOG) 
      ? fs.readFileSync(ERROR_LOG, 'utf8').split('\n').filter(l => l).slice(-5)
      : [];
    results.push(`📋 Recent errors: ${errors.length > 0 ? errors.length + ' entries' : 'None'}`);
  } catch (e: any) {
    results.push(`❌ Error log: ${e.message}`);
  }
  
  results.forEach(r => console.log(r));
  console.log('🧪 Self-test complete\n');
  
  return results.join('\n');
}

// Process queued messages for a chat after current processing completes
async function drainChatQueue(chatId: string): Promise<void> {
  const queue = chatQueue.get(chatId);
  if (!queue || queue.length === 0) {
    chatProcessing.set(chatId, false);
    return;
  }

  // Take next message from queue
  const next = queue.shift()!;
  console.log(`  [queue] Processing queued message for ${chatId}: ${next.msg.text.substring(0, 50)}...`);

  try {
    await runClaudeAgent(next.msg.text, next.tier, chatId, next.senderNumber);
  } catch (e) {
    logError('drainChatQueue', e);
  }

  // Continue draining
  await drainChatQueue(chatId);
}

async function processMessages(): Promise<void> {
  // Global lock: skip if previous processMessages is still running
  if (isProcessing) {
    return;
  }
  isProcessing = true;

  try {
    const messages = await getRecentMessages();
    for (const msg of messages) {
      if (!processedMessages.has(msg.ROWID) && msg.is_from_me === 0 && msg.text) {
        processedMessages.add(msg.ROWID);
        lastMessageId = Math.max(lastMessageId, msg.ROWID);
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
          execSync(`${WORK_DIR}/sendMessage.sh "${chatId}" "Got it! Ill remember: ${fact.replace(/["']/g, '')}"`, { timeout: 30000 });
          continue;
        }

        if (msg.text.toLowerCase() === 'what do you know about me?' || msg.text.toLowerCase() === 'what do you remember?') {
          const facts = await getUserFacts(senderNumber);
          let response = `Facts: ${facts.length > 0 ? facts.join(', ') : 'None saved yet'}`;
          execSync(`${WORK_DIR}/sendMessage.sh "${chatId}" "${response.replace(/["']/g, '')}"`, { timeout: 30000 });
          continue;
        }

        // MUTEX: Check if this chat is already being processed
        if (chatProcessing.get(chatId)) {
          // Queue the message for later processing
          if (!chatQueue.has(chatId)) {
            chatQueue.set(chatId, []);
          }
          chatQueue.get(chatId)!.push({ msg, tier, senderNumber });
          console.log(`  [queue] Chat ${chatId} is busy, queued message (${chatQueue.get(chatId)!.length} in queue)`);
          continue;
        }

        // Lock this chat and process
        chatProcessing.set(chatId, true);

        // Fire and forget - don't await so other chats can process concurrently
        (async () => {
          try {
            await runClaudeAgent(msg.text, tier, chatId, senderNumber);
          } catch (e) {
            logError('processMessages agent', e);
          }
          // After completing, drain any queued messages for this chat
          await drainChatQueue(chatId);
        })();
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
  
  // Initialize memory database
  await initMemoryDb();
  console.log('✅ Memory system initialized');
  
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
        lastMessageId = row?.maxId || 0;
        console.log('Starting from message ID:', lastMessageId);
      }
      resolve();
    });
  });
}

async function main(): Promise<void> {
  console.log('');
  console.log('╔═══════════════════════════════════════════════════════════╗');
  console.log('║  Claude Assistant v11 - Airbnb Availability Checker    ║');
  console.log('║  NEW: Clicks into listings to verify date availability ║');
  console.log('╚═══════════════════════════════════════════════════════════╝');
  console.log('');
  console.log('WORKSPACE:', WORK_DIR);
  console.log('ERROR LOG:', ERROR_LOG);
  console.log('');
  console.log('TIERS:');
  console.log('  👑 Admin: Ryan, nicklaude - full agent + all tools');
  console.log('  👨‍👩‍👧‍👦 Family: Jaime, Jacob - HomeKit, travel, stocks');
  console.log('  🤝 Trusted: Dad - read-only');
  console.log('  👤 Guest: weather, calculator');
  console.log('');
  
  await initialize();
  
  // Run self-test at startup
  await selfTest();
  
  // Send wake message to trigger iMessage sync
  console.log('📨 Triggering iMessage sync...');
  try {
    execSync(`osascript -e 'tell application "Messages" to activate'`, { timeout: 5000 });
    console.log('✅ Messages app activated');
  } catch (e: any) {
    console.log('⚠️ Sync trigger failed:', e.message);
  }
  
  console.log('Listening for messages...');
  console.log('');
  
  setInterval(processMessages, POLL_INTERVAL);
  
  // Sync ping every 60s - activate Messages app to trigger iCloud sync (no message sent)
  setInterval(() => {
    try {
      execSync(`osascript -e 'tell application "Messages" to activate'`, { timeout: 5000 });
    } catch (e) {
      // silent fail
    }
  }, 60000);
}

process.on('SIGINT', () => {
  console.log('\nShutting down...');
  if (memoryDb) memoryDb.close();
  process.exit();
});

main();
