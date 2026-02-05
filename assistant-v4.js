require('dotenv').config();
const Anthropic = require('@anthropic-ai/sdk');
const { execSync } = require('child_process');
const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const fs = require('fs');

const client = new Anthropic();
const DB_PATH = path.join(process.env.HOME, 'Library/Messages/chat.db');
const POLL_INTERVAL = 5000;

let lastMessageId = 0;
const conversationHistory = new Map();

const tools = [
  { name: "create_reminder", description: "Create a reminder", input_schema: { type: "object", properties: { title: { type: "string" }, list: { type: "string" } }, required: ["title"] } },
  { name: "get_reminders", description: "Get reminders", input_schema: { type: "object", properties: { list: { type: "string" } } } },
  { name: "get_weather", description: "Get weather for a location", input_schema: { type: "object", properties: { location: { type: "string" } }, required: ["location"] } },
  { name: "create_note", description: "Create a note", input_schema: { type: "object", properties: { title: { type: "string" }, body: { type: "string" } }, required: ["title", "body"] } },
  { name: "get_calendar_events", description: "Get todays calendar events", input_schema: { type: "object", properties: {} } },
  { name: "create_calendar_event", description: "Create calendar event", input_schema: { type: "object", properties: { title: { type: "string" }, date: { type: "string" }, time: { type: "string" }, duration: { type: "number" } }, required: ["title", "date", "time"] } },
  { name: "run_shortcut", description: "Run a Siri Shortcut", input_schema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] } },
  { name: "control_music", description: "Control Music app", input_schema: { type: "object", properties: { action: { type: "string" } }, required: ["action"] } },
  { name: "set_volume", description: "Set volume 0-100", input_schema: { type: "object", properties: { level: { type: "number" } }, required: ["level"] } },
  { name: "get_battery", description: "Get battery status", input_schema: { type: "object", properties: {} } },
  { name: "search_files", description: "Search files", input_schema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] } },
  { name: "calculate", description: "Math calculations", input_schema: { type: "object", properties: { expression: { type: "string" } }, required: ["expression"] } },
  { name: "get_date_time", description: "Get current date/time", input_schema: { type: "object", properties: {} } },
  { name: "set_timer", description: "Set a timer", input_schema: { type: "object", properties: { minutes: { type: "number" }, label: { type: "string" } }, required: ["minutes"] } },
  { name: "open_app", description: "Open an app", input_schema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] } },
  { name: "get_clipboard", description: "Get clipboard", input_schema: { type: "object", properties: {} } },
  { name: "set_clipboard", description: "Set clipboard", input_schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } }
];

function runAppleScript(script) {
  const tmpFile = '/tmp/script.scpt';
  fs.writeFileSync(tmpFile, script);
  try {
    return execSync('osascript ' + tmpFile, {timeout: 30000}).toString().trim();
  } catch (e) {
    return 'Error: ' + e.message;
  }
}

function executeTool(name, input) {
  try {
    switch (name) {
      case 'create_reminder':
        const l = input.list || 'Reminders';
        runAppleScript('tell application "Reminders" to tell list "' + l + '" to make new reminder with properties {name:"' + (input.title || '').replace(/"/g, '') + '"}');
        return 'Created reminder: ' + input.title;
      case 'get_reminders':
        const rl = input.list || 'Reminders';
        return runAppleScript('tell application "Reminders" to tell list "' + rl + '" to get name of reminders whose completed is false') || 'No reminders';
      case 'get_weather':
        return execSync('curl -s "wttr.in/' + encodeURIComponent(input.location) + '?format=3"', {timeout: 10000}).toString().trim();
      case 'create_note':
        runAppleScript('tell application "Notes" to make new note at folder "Notes" with properties {name:"' + (input.title || '').replace(/"/g, '') + '", body:"' + (input.body || '').replace(/"/g, '') + '"}');
        return 'Created note: ' + input.title;
      case 'get_calendar_events':
        return runAppleScript('tell application "Calendar" to get summary of events of calendars whose start date >= (current date) and start date < ((current date) + 1 * days)') || 'No events';
      case 'create_calendar_event':
        return 'Event creation not fully implemented';
      case 'run_shortcut':
        execSync('shortcuts run "' + input.name + '"', {timeout: 30000});
        return 'Ran shortcut: ' + input.name;
      case 'control_music':
        runAppleScript('tell application "Music" to ' + input.action);
        return 'Music: ' + input.action;
      case 'set_volume':
        execSync('osascript -e "set volume output volume ' + input.level + '"');
        return 'Volume set to ' + input.level;
      case 'get_battery':
        return execSync('pmset -g batt').toString().trim();
      case 'search_files':
        return execSync('mdfind "' + input.query + '" | head -5', {timeout: 10000}).toString().trim() || 'No files found';
      case 'calculate':
        const safe = (input.expression || '').replace(/[^0-9+\-*/().%\s]/g, '');
        return input.expression + ' = ' + eval(safe);
      case 'get_date_time':
        return new Date().toString();
      case 'set_timer':
        const lb = input.label || 'Timer';
        setTimeout(() => { runAppleScript('display notification "Time is up!" with title "' + lb + '"'); }, (input.minutes || 1) * 60 * 1000);
        return 'Timer set for ' + input.minutes + ' minutes';
      case 'open_app':
        execSync('open -a "' + input.name + '"');
        return 'Opened ' + input.name;
      case 'get_clipboard':
        return execSync('pbpaste').toString();
      case 'set_clipboard':
        execSync('echo "' + (input.text || '').replace(/"/g, '') + '" | pbcopy');
        return 'Copied to clipboard';
      default:
        return 'Unknown tool';
    }
  } catch (e) {
    return 'Tool error: ' + e.message;
  }
}

function getRecentMessages() {
  return new Promise((resolve, reject) => {
    const db = new sqlite3.Database(DB_PATH, sqlite3.OPEN_READONLY);
    const query = `
      SELECT 
        m.ROWID,
        m.text,
        m.is_from_me,
        h.id as sender,
        c.chat_identifier,
        c.display_name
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
    script = 'tell application "Messages" to send "' + clean + '" to chat id "any;+;' + recipient + '"';
  } else {
    script = 'tell application "Messages" to send "' + clean + '" to buddy "' + recipient + '"';
  }
  const tmpFile = '/tmp/send_message.scpt';
  fs.writeFileSync(tmpFile, script);
  try {
    execSync('osascript ' + tmpFile);
    console.log('Sent to ' + recipient + ': ' + text.substring(0, 50) + '...');
  } catch (error) {
    console.error('Failed to send:', error.message);
  }
}

async function askClaude(chatId, userMessage) {
  if (!conversationHistory.has(chatId)) conversationHistory.set(chatId, []);
  const history = conversationHistory.get(chatId);
  
  // Only keep simple user/assistant messages to avoid tool_use corruption
  const cleanHistory = history.filter(m => 
    m.role === 'user' && typeof m.content === 'string' ||
    m.role === 'assistant' && typeof m.content === 'string'
  );
  
  // Keep last 10 messages
  while (cleanHistory.length > 10) cleanHistory.shift();
  
  cleanHistory.push({ role: 'user', content: userMessage });

  try {
    let response = await client.messages.create({
      model: 'claude-sonnet-4-20250514',
      max_tokens: 1024,
      system: 'You are a helpful personal assistant via iMessage. Be concise. No quotes or apostrophes in responses. You have tools for: reminders, notes, calendar, weather, shortcuts, music, volume, battery, files, calculator, datetime, timers, apps, clipboard. Use only ONE tool at a time.',
      tools: tools,
      messages: cleanHistory
    });

    // Handle tool use - only process one tool at a time
    let maxIterations = 5;
    while (response.stop_reason === 'tool_use' && maxIterations > 0) {
      maxIterations--;
      const toolUse = response.content.find(b => b.type === 'tool_use');
      if (toolUse) {
        console.log('Using tool:', toolUse.name);
        const result = executeTool(toolUse.name, toolUse.input);
        console.log('Result:', result);
        
        // Create a fresh messages array for the tool result
        const toolMessages = [
          ...cleanHistory,
          { role: 'assistant', content: response.content },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUse.id, content: String(result) }] }
        ];

        response = await client.messages.create({
          model: 'claude-sonnet-4-20250514',
          max_tokens: 1024,
          system: 'You are a helpful personal assistant via iMessage. Be concise. No quotes or apostrophes.',
          tools: tools,
          messages: toolMessages
        });
      } else {
        break;
      }
    }

    const textBlock = response.content.find(b => b.type === 'text');
    const reply = textBlock ? textBlock.text : 'Done!';
    
    // Store only the clean text in history
    conversationHistory.set(chatId, [...cleanHistory, { role: 'assistant', content: reply }]);
    
    return reply;
  } catch (error) {
    console.error('Claude error:', error.message);
    // Clear history on error to reset state
    conversationHistory.set(chatId, []);
    return 'Sorry, try again.';
  }
}

async function processMessages() {
  try {
    const messages = await getRecentMessages();
    for (const msg of messages) {
      lastMessageId = Math.max(lastMessageId, msg.ROWID);
      if (msg.is_from_me === 0 && msg.text) {
        const chatId = msg.chat_identifier || msg.sender;
        console.log('Received from ' + chatId + ': ' + msg.text);
        const reply = await askClaude(chatId, msg.text);
        sendMessage(chatId, reply);
      }
    }
  } catch (error) {
    console.error('Error:', error.message);
  }
}

async function initialize() {
  return new Promise((resolve, reject) => {
    const db = new sqlite3.Database(DB_PATH, sqlite3.OPEN_READONLY);
    db.get('SELECT MAX(ROWID) as maxId FROM message', (err, row) => {
      db.close();
      if (err) reject(err);
      else {
        lastMessageId = row?.maxId || 0;
        console.log('Starting from message ID: ' + lastMessageId);
        resolve();
      }
    });
  });
}

async function main() {
  console.log('Claude iMessage Assistant v4');
  console.log('Tools: reminders, notes, calendar, weather, shortcuts, music, volume, battery, files, calculator, datetime, timers, apps, clipboard');
  console.log('Supports: 1-on-1 and group messages');
  await initialize();
  console.log('Listening...');
  setInterval(processMessages, POLL_INTERVAL);
}

main();
