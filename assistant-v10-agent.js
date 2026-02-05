require('dotenv').config();
const { execSync, spawn } = require('child_process');
const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const fs = require('fs');

const DB_PATH = path.join(process.env.HOME, 'Library/Messages/chat.db');
const POLL_INTERVAL = 3000;
const LOG_FILE = path.join(process.env.HOME, 'claude-assistant/command.log');
const WORK_DIR = path.join(process.env.HOME, 'claude-assistant/workspace');

let lastMessageId = 0;
const conversationHistory = new Map();
const processedMessages = new Set();

// Ensure workspace exists
if (!fs.existsSync(WORK_DIR)) {
  fs.mkdirSync(WORK_DIR, { recursive: true });
}

// ==================== TIER CONFIGURATION ====================
const TIERS = {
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

function getTierForNumber(phoneNumber) {
  const normalized = (phoneNumber || '').toLowerCase().trim();
  console.log(`  Checking tier for: "${normalized}"`);
  
  for (const [tierName, config] of Object.entries(TIERS)) {
    for (const num of config.numbers) {
      const check = num.toLowerCase();
      if (normalized.includes(check) || check.includes(normalized) || normalized === check) {
        console.log(`  Matched ${tierName}: ${check}`);
        return { name: tierName, ...config };
      }
    }
  }
  return { name: 'guest', ...TIERS.guest };
}

// ==================== AGENT SDK (Claude Code CLI) ====================
async function runClaudeAgent(prompt, tier, chatId) {
  // Check permissions
  if (tier.level > 2) {
    return 'Sorry, agent access requires Family or Admin tier.';
  }

  const tierName = tier.name.toLowerCase();
  const systemContext = tierName === 'admin' 
    ? `You are Pangserve, an AI assistant on Ryans Mac Mini M4 with FULL ADMIN ACCESS.
You can run any bash command, read/write any file, control HomeKit, and do anything needed.
Working directory: ${WORK_DIR}
Assistant code: ~/claude-assistant/assistant-v10.js
HomeKit rooms: ${HOMEKIT_ROOMS.join(', ')}
IMPORTANT: Be concise - responses go via iMessage. No quotes or apostrophes in output.`
    : `You are Pangserve, an AI assistant with Family access.
You can help with HomeKit, reminders, travel searches, stocks, packages.
Cannot run bash commands or access files directly.
Be concise - responses go via iMessage.`;

  try {
    // Use Claude Code CLI with --print for non-interactive mode
    const fullPrompt = `${systemContext}\n\nUser request: ${prompt}`;
    
    // Write prompt to temp file to handle special characters
    const promptFile = `/tmp/claude_prompt_${Date.now()}.txt`;
    fs.writeFileSync(promptFile, fullPrompt);
    
    const result = execSync(
      `cd ${WORK_DIR} && /opt/homebrew/bin/claude --print "$(cat ${promptFile})"`,
      {
        timeout: 120000, // 2 minute timeout
        maxBuffer: 10 * 1024 * 1024,
        encoding: 'utf8',
        env: { ...process.env, PATH: '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin' }
      }
    );
    
    // Clean up temp file
    fs.unlinkSync(promptFile);
    
    let output = result.trim();
    
    // Truncate for iMessage if needed
    if (output.length > 1500) {
      const outputFile = path.join(WORK_DIR, `output_${Date.now()}.txt`);
      fs.writeFileSync(outputFile, output);
      output = output.substring(0, 1400) + `\n\n...(full output: ${outputFile})`;
    }
    
    // Remove quotes and apostrophes for iMessage
    output = output.replace(/["']/g, '');
    
    return output || 'Done!';
  } catch (error) {
    console.error('Agent error:', error.message);
    
    if (error.message.includes('timeout')) {
      return 'Request timed out (2 min limit). Try a simpler task.';
    }
    
    // Fallback to standard API if Claude CLI fails
    return await fallbackToStandardAPI(prompt, tier);
  }
}

// Fallback to standard Anthropic API
async function fallbackToStandardAPI(prompt, tier) {
  try {
    const Anthropic = require('@anthropic-ai/sdk');
    const client = new Anthropic();
    
    const response = await client.messages.create({
      model: 'claude-sonnet-4-20250514',
      max_tokens: 2048,
      messages: [{ role: 'user', content: prompt }]
    });
    
    const text = response.content.find(b => b.type === 'text');
    return text ? text.text.replace(/["']/g, '') : 'Done!';
  } catch (e) {
    console.error('Fallback API error:', e.message);
    return 'Error, try again.';
  }
}

// ==================== MESSAGE HANDLING ====================
function getRecentMessages() {
  return new Promise((resolve, reject) => {
    const db = new sqlite3.Database(DB_PATH, sqlite3.OPEN_READONLY);
    const query = `
      SELECT m.ROWID, m.text, m.is_from_me, h.id as sender, c.chat_identifier
      FROM message m
      LEFT JOIN handle h ON m.handle_id = h.ROWID
      LEFT JOIN chat_message_join cmj ON m.ROWID = cmj.message_id
      LEFT JOIN chat c ON cmj.chat_id = c.ROWID
      WHERE m.ROWID > ? AND m.text IS NOT NULL
      ORDER BY m.date ASC
    `;
    db.all(query, [lastMessageId], (err, rows) => {
      db.close();
      if (err) reject(err);
      else resolve(rows || []);
    });
  });
}

function sendMessage(recipient, text) {
  const clean = text.replace(/[\\"]/g, '').replace(/'/g, '');
  
  const script = `
tell application "Messages"
  repeat with c in chats
    if id of c contains "${recipient}" then
      send "${clean}" to c
      return "sent"
    end if
  end repeat
  
  try
    send "${clean}" to buddy "${recipient}"
    return "sent"
  end try
  
  return "failed"
end tell`;
  
  fs.writeFileSync('/tmp/send_message.scpt', script);
  try {
    execSync('osascript /tmp/send_message.scpt', { timeout: 30000 });
    console.log('Sent to ' + recipient + ': ' + text.substring(0, 50) + '...');
  } catch (error) {
    console.error('Send failed:', error.message);
  }
}

async function processMessages() {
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
        
        const reply = await runClaudeAgent(msg.text, tier, chatId);
        sendMessage(chatId, reply);
      }
    }
  } catch (error) {
    console.error('Process error:', error.message);
  }
}

async function initialize() {
  if (!fs.existsSync(LOG_FILE)) fs.writeFileSync(LOG_FILE, '');
  
  // Verify Claude CLI is available
  try {
    execSync('/opt/homebrew/bin/claude --version', { timeout: 5000 });
    console.log('Claude Code CLI: Ready');
  } catch (e) {
    console.log('Claude Code CLI: Not found, will use standard API fallback');
  }
  
  return new Promise((resolve, reject) => {
    const db = new sqlite3.Database(DB_PATH, sqlite3.OPEN_READONLY);
    db.get('SELECT MAX(ROWID) as maxId FROM message', (err, row) => {
      db.close();
      if (err) reject(err);
      else {
        lastMessageId = row?.maxId || 0;
        console.log('Starting from message ID:', lastMessageId);
        resolve();
      }
    });
  });
}

async function main() {
  console.log('');
  console.log('╔═══════════════════════════════════════════════════════╗');
  console.log('║     Claude Assistant v10 - Agent SDK Mode             ║');
  console.log('╚═══════════════════════════════════════════════════════╝');
  console.log('');
  console.log('MODE: Claude Code CLI (Agent SDK)');
  console.log('WORKSPACE:', WORK_DIR);
  console.log('');
  console.log('TIERS:');
  console.log('  👑 Admin: Ryan, Nick - full agent + all tools');
  console.log('  👨‍👩‍👧‍👦 Family: Jaime, Jacob - HomeKit, travel, stocks');
  console.log('  🤝 Trusted: Dad - read-only');
  console.log('  👤 Guest: weather, calculator');
  console.log('');
  
  await initialize();
  
  console.log('Listening for messages...');
  console.log('');
  
  setInterval(processMessages, POLL_INTERVAL);
}

process.on('SIGINT', () => {
  console.log('\nShutting down...');
  process.exit();
});

main();
