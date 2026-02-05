require('dotenv').config();
const { execSync } = require('child_process');
const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const fs = require('fs');
const Anthropic = require('@anthropic-ai/sdk');

const client = new Anthropic();
const DB_PATH = path.join(process.env.HOME, 'Library/Messages/chat.db');
const POLL_INTERVAL = 3000;
const LOG_FILE = path.join(process.env.HOME, 'claude-assistant/command.log');
const WORK_DIR = path.join(process.env.HOME, 'claude-assistant/workspace');

let lastMessageId = 0;
const conversationHistory = new Map();

// Ensure workspace exists
if (!fs.existsSync(WORK_DIR)) {
  fs.mkdirSync(WORK_DIR, { recursive: true });
}

// ==================== TIER CONFIGURATION ====================
const TIERS = {
  admin: {
    numbers: ['+16174166716', 'rneck79@gmail.com'],
    level: 1,
    name: 'Admin'
  },
  family: {
    numbers: ['+19788440501', '+15082158082'],
    level: 2,
    name: 'Family'
  },
  trusted: {
    numbers: ['+19782735716'],
    level: 3,
    name: 'Trusted'
  },
  guest: {
    numbers: [],
    level: 4,
    name: 'Guest'
  }
};

function getTierForNumber(phoneNumber) {
  const normalized = phoneNumber.replace(/[^+\d@.a-zA-Z]/g, '').toLowerCase();
  for (const [tierName, config] of Object.entries(TIERS)) {
    if (config.numbers.some(n => {
      const normConfig = n.toLowerCase();
      return normalized.includes(normConfig) || normConfig.includes(normalized);
    })) {
      return { name: tierName, ...config };
    }
  }
  return { name: 'guest', ...TIERS.guest };
}

// ==================== AGENT TOOLS ====================
const agentTools = [
  {
    name: "bash",
    description: "Run any bash command on the Mac Mini. Use for: running scripts, installing packages, git operations, file manipulation, system commands, etc.",
    input_schema: {
      type: "object",
      properties: {
        command: { type: "string", description: "The bash command to execute" }
      },
      required: ["command"]
    }
  },
  {
    name: "write_file",
    description: "Create or overwrite a file with the given content. Use for: creating scripts, config files, code files, etc.",
    input_schema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Absolute file path" },
        content: { type: "string", description: "File content to write" }
      },
      required: ["path", "content"]
    }
  },
  {
    name: "read_file",
    description: "Read the contents of a file. Use for: viewing code, configs, logs, etc.",
    input_schema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Absolute file path" }
      },
      required: ["path"]
    }
  },
  {
    name: "list_directory",
    description: "List contents of a directory with details",
    input_schema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Directory path" }
      },
      required: ["path"]
    }
  },
  {
    name: "search_files",
    description: "Search for files by name or content using mdfind/grep",
    input_schema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query" },
        path: { type: "string", description: "Optional: directory to search in" }
      },
      required: ["query"]
    }
  }
];

function executeTool(name, input) {
  try {
    switch (name) {
      case 'bash':
        const result = execSync(input.command, { 
          timeout: 60000, 
          maxBuffer: 10 * 1024 * 1024,
          cwd: WORK_DIR,
          encoding: 'utf8'
        });
        return result || 'Done (no output)';
        
      case 'write_file':
        const dir = path.dirname(input.path);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(input.path, input.content);
        return `Written: ${input.path} (${input.content.length} bytes)`;
        
      case 'read_file':
        if (!fs.existsSync(input.path)) return `Not found: ${input.path}`;
        const content = fs.readFileSync(input.path, 'utf8');
        return content.length > 4000 ? content.substring(0, 4000) + '\n...(truncated)' : content;
        
      case 'list_directory':
        const lsPath = input.path || WORK_DIR;
        return execSync(`ls -la "${lsPath}"`, { timeout: 5000, encoding: 'utf8' });
        
      case 'search_files':
        const searchPath = input.path || process.env.HOME;
        return execSync(`mdfind -onlyin "${searchPath}" "${input.query}" | head -20`, { 
          timeout: 10000, 
          encoding: 'utf8' 
        }) || 'No files found';
        
      default:
        return 'Unknown tool: ' + name;
    }
  } catch (e) {
    return `Error: ${e.message}`;
  }
}

// ==================== AGENT LOOP ====================
async function runAgent(prompt, tier, chatId) {
  // Check permissions
  if (tier.level > 2) {
    return 'Sorry, the coding agent requires Family or Admin access. You can ask general questions instead.';
  }

  // Get conversation history
  if (!conversationHistory.has(chatId)) {
    conversationHistory.set(chatId, []);
  }
  const history = conversationHistory.get(chatId);
  
  // Keep last 10 messages
  while (history.length > 10) history.shift();
  
  // Add user message
  history.push({ role: 'user', content: prompt });

  try {
    let response = await client.messages.create({
      model: 'claude-sonnet-4-20250514',
      max_tokens: 4096,
      system: `You are an AI coding agent running on Ryans Mac Mini M4. You have full access to bash, file system, and can help with any coding or system task.

WORKSPACE: ${WORK_DIR}
HOME: ${process.env.HOME}

CAPABILITIES:
- Run any bash command (install packages, git, npm, python, etc.)
- Create and edit files (code, scripts, configs)
- Read files and directories
- Search the file system

GUIDELINES:
- Be concise - responses go via iMessage
- Execute tasks directly, dont just explain
- For multi-step tasks, execute each step
- If you create a file, show key parts of it
- No quotes or apostrophes in responses (iMessage issue)

USER TIER: ${tier.name} (Level ${tier.level})`,
      tools: agentTools,
      messages: history
    });

    // Tool use loop - up to 15 iterations for complex tasks
    let iterations = 15;
    while (response.stop_reason === 'tool_use' && iterations > 0) {
      iterations--;
      
      const toolUse = response.content.find(b => b.type === 'tool_use');
      if (!toolUse) break;

      console.log(`  Tool: ${toolUse.name} ${toolUse.name === 'bash' ? '> ' + toolUse.input.command.substring(0, 50) : ''}`);
      const result = executeTool(toolUse.name, toolUse.input);
      console.log(`  Result: ${result.substring(0, 60)}...`);

      // Log to file
      fs.appendFileSync(LOG_FILE, `[${new Date().toISOString()}] ${toolUse.name}: ${JSON.stringify(toolUse.input).substring(0, 100)}\n`);

      response = await client.messages.create({
        model: 'claude-sonnet-4-20250514',
        max_tokens: 4096,
        system: `You are an AI coding agent on Ryans Mac Mini. Workspace: ${WORK_DIR}. Be concise. No quotes or apostrophes.`,
        tools: agentTools,
        messages: [
          ...history,
          { role: 'assistant', content: response.content },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUse.id, content: result }] }
        ]
      });
    }

    // Extract final text response
    const text = response.content.find(b => b.type === 'text');
    let reply = text ? text.text : 'Done!';
    
    // Truncate for iMessage if needed
    if (reply.length > 1500) {
      const outputFile = path.join(WORK_DIR, `output_${Date.now()}.txt`);
      fs.writeFileSync(outputFile, reply);
      reply = reply.substring(0, 1400) + `\n\n...(full output: ${outputFile})`;
    }
    
    // Update history with assistant response
    history.push({ role: 'assistant', content: reply });
    conversationHistory.set(chatId, history);
    
    return reply;
  } catch (e) {
    console.error('Agent error:', e.message);
    return `Error: ${e.message.substring(0, 200)}`;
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
  let script;
  if (!recipient.startsWith('+') && !recipient.includes('@')) {
    script = `tell application "Messages" to send "${clean}" to chat id "${recipient}"`;
  } else {
    script = `tell application "Messages" to send "${clean}" to buddy "${recipient}"`;
  }
  fs.writeFileSync('/tmp/send_message.scpt', script);
  try {
    execSync('osascript /tmp/send_message.scpt');
    console.log('Sent to ' + recipient + ': ' + text.substring(0, 50) + '...');
  } catch (error) {
    console.error('Send failed:', error.message);
  }
}

async function processMessages() {
  try {
    const messages = await getRecentMessages();
    for (const msg of messages) {
      lastMessageId = Math.max(lastMessageId, msg.ROWID);
      if (msg.is_from_me === 0 && msg.text) {
        const chatId = msg.chat_identifier || msg.sender;
        const senderNumber = msg.sender || chatId;
        const tier = getTierForNumber(senderNumber);
        
        console.log(`\n[${tier.name}] ${senderNumber}: ${msg.text.substring(0, 50)}...`);
        
        const reply = await runAgent(msg.text, tier, chatId);
        sendMessage(chatId, reply);
      }
    }
  } catch (error) {
    console.error('Process error:', error.message);
  }
}

async function initialize() {
  console.log('Agent workspace:', WORK_DIR);
  
  if (!fs.existsSync(LOG_FILE)) fs.writeFileSync(LOG_FILE, '');
  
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
  console.log('║       Claude Agent v9 - Agentic Coding Assistant      ║');
  console.log('╚═══════════════════════════════════════════════════════╝');
  console.log('');
  console.log('MODE: Agentic coding assistant with tool use');
  console.log('TOOLS: bash, write_file, read_file, list_directory, search_files');
  console.log('MAX ITERATIONS: 15 tool calls per request');
  console.log('');
  console.log('TIERS:');
  console.log('  👑 Admin: Ryan - full agent access');
  console.log('  👨‍👩‍👧‍👦 Family: Jaime, Jacob - full agent access');  
  console.log('  🤝 Trusted: Dad - no agent (questions only)');
  console.log('  👤 Guest: Limited');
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
