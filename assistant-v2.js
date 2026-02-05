require('dotenv').config();
const Anthropic = require('@anthropic-ai/sdk');
const { execSync } = require('child_process');
const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const fs = require('fs');
const https = require('https');

const client = new Anthropic();
const DB_PATH = path.join(process.env.HOME, 'Library/Messages/chat.db');
const POLL_INTERVAL = 5000;

let lastMessageId = 0;
const conversationHistory = new Map();

// Tool definitions
const tools = [
  {
    name: "create_reminder",
    description: "Create a reminder in Apple Reminders app",
    input_schema: {
      type: "object",
      properties: {
        title: { type: "string", description: "The reminder text" },
        list: { type: "string", description: "The list name (optional, defaults to Reminders)" }
      },
      required: ["title"]
    }
  },
  {
    name: "get_reminders",
    description: "Get all reminders from Apple Reminders app",
    input_schema: {
      type: "object",
      properties: {
        list: { type: "string", description: "The list name (optional)" }
      }
    }
  },
  {
    name: "web_search",
    description: "Search the web for current information",
    input_schema: {
      type: "object",
      properties: {
        query: { type: "string", description: "The search query" }
      },
      required: ["query"]
    }
  },
  {
    name: "get_weather",
    description: "Get current weather for a location",
    input_schema: {
      type: "object",
      properties: {
        location: { type: "string", description: "City name" }
      },
      required: ["location"]
    }
  },
  {
    name: "create_note",
    description: "Create a note in Apple Notes app",
    input_schema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Note title" },
        body: { type: "string", description: "Note content" }
      },
      required: ["title", "body"]
    }
  }
];

// Tool implementations
function createReminder(title, list = "Reminders") {
  const script = `
    tell application "Reminders"
      tell list "${list}"
        make new reminder with properties {name:"${title.replace(/"/g, '')}"}
      end tell
    end tell
    return "Created reminder: ${title.replace(/"/g, '')}"
  `;
  try {
    const result = execSync(`osascript -e '${script}'`).toString().trim();
    return result;
  } catch (e) {
    return "Failed to create reminder: " + e.message;
  }
}

function getReminders(list = "Reminders") {
  const script = `
    tell application "Reminders"
      set output to ""
      tell list "${list}"
        repeat with r in (reminders whose completed is false)
          set output to output & name of r & "\\n"
        end repeat
      end tell
      return output
    end tell
  `;
  try {
    const result = execSync(`osascript -e '${script}'`).toString().trim();
    return result || "No reminders found";
  } catch (e) {
    return "Failed to get reminders: " + e.message;
  }
}

function webSearch(query) {
  try {
    const result = execSync(`curl -s "https://ddg-api.herokuapp.com/search?q=${encodeURIComponent(query)}&limit=3"`, { timeout: 10000 }).toString();
    const data = JSON.parse(result);
    if (data && data.length > 0) {
      return data.map(r => `${r.title}: ${r.snippet}`).join('\n\n');
    }
    return "No results found";
  } catch (e) {
    return "Search unavailable right now";
  }
}

function getWeather(location) {
  try {
    const result = execSync(`curl -s "wttr.in/${encodeURIComponent(location)}?format=3"`, { timeout: 10000 }).toString().trim();
    return result;
  } catch (e) {
    return "Weather unavailable right now";
  }
}

function createNote(title, body) {
  const script = `
    tell application "Notes"
      make new note at folder "Notes" with properties {name:"${title.replace(/"/g, '')}", body:"${body.replace(/"/g, '')}"}
    end tell
    return "Created note: ${title.replace(/"/g, '')}"
  `;
  try {
    const result = execSync(`osascript -e '${script}'`).toString().trim();
    return result;
  } catch (e) {
    return "Failed to create note: " + e.message;
  }
}

function executeTool(name, input) {
  switch (name) {
    case "create_reminder":
      return createReminder(input.title, input.list);
    case "get_reminders":
      return getReminders(input.list);
    case "web_search":
      return webSearch(input.query);
    case "get_weather":
      return getWeather(input.location);
    case "create_note":
      return createNote(input.title, input.body);
    default:
      return "Unknown tool";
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
        m.date,
        h.id as sender
      FROM message m
      LEFT JOIN handle h ON m.handle_id = h.ROWID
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
  const cleanText = text.replace(/[\\"]/g, '').replace(/'/g, '');
  const script = `tell application "Messages" to send "${cleanText}" to buddy "${recipient}"`;
  const tmpFile = '/tmp/send_message.scpt';
  fs.writeFileSync(tmpFile, script);
  try {
    execSync('osascript ' + tmpFile);
    console.log('Sent to ' + recipient + ': ' + text.substring(0, 50) + '...');
  } catch (error) {
    console.error('Failed to send message:', error.message);
  }
}

async function askClaude(sender, userMessage) {
  if (!conversationHistory.has(sender)) {
    conversationHistory.set(sender, []);
  }
  const history = conversationHistory.get(sender);
  history.push({ role: 'user', content: userMessage });
  if (history.length > 20) {
    history.splice(0, history.length - 20);
  }

  try {
    let response = await client.messages.create({
      model: 'claude-sonnet-4-20250514',
      max_tokens: 1024,
      system: 'You are a helpful personal assistant responding via iMessage. Keep responses concise. Do not use quotes or apostrophes. You have access to tools for reminders, notes, web search, and weather.',
      tools: tools,
      messages: history
    });

    // Handle tool use
    while (response.stop_reason === 'tool_use') {
      const toolUseBlock = response.content.find(block => block.type === 'tool_use');
      if (toolUseBlock) {
        console.log('Using tool:', toolUseBlock.name);
        const toolResult = executeTool(toolUseBlock.name, toolUseBlock.input);
        console.log('Tool result:', toolResult);
        
        history.push({ role: 'assistant', content: response.content });
        history.push({ 
          role: 'user', 
          content: [{ type: 'tool_result', tool_use_id: toolUseBlock.id, content: toolResult }]
        });

        response = await client.messages.create({
          model: 'claude-sonnet-4-20250514',
          max_tokens: 1024,
          system: 'You are a helpful personal assistant responding via iMessage. Keep responses concise. Do not use quotes or apostrophes.',
          tools: tools,
          messages: history
        });
      }
    }

    const textBlock = response.content.find(block => block.type === 'text');
    const reply = textBlock ? textBlock.text : 'Done!';
    history.push({ role: 'assistant', content: response.content });
    return reply;
  } catch (error) {
    console.error('Claude API error:', error.message);
    return 'Sorry, I had trouble processing that. Try again.';
  }
}

async function processMessages() {
  try {
    const messages = await getRecentMessages();
    for (const msg of messages) {
      lastMessageId = Math.max(lastMessageId, msg.ROWID);
      if (msg.is_from_me === 0 && msg.sender) {
        console.log('Received from ' + msg.sender + ': ' + msg.text);
        const reply = await askClaude(msg.sender, msg.text);
        sendMessage(msg.sender, reply);
      }
    }
  } catch (error) {
    console.error('Error processing messages:', error.message);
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
  console.log('Claude iMessage Assistant v2 starting...');
  console.log('Tools available: reminders, notes, web search, weather');
  await initialize();
  console.log('Listening for messages...');
  setInterval(processMessages, POLL_INTERVAL);
}

main();
