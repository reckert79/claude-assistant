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
  {
    name: "create_reminder",
    description: "Create a reminder in Apple Reminders app",
    input_schema: {
      type: "object",
      properties: {
        title: { type: "string", description: "The reminder text" },
        list: { type: "string", description: "The list name (optional)" }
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
  },
  {
    name: "get_calendar_events",
    description: "Get todays calendar events",
    input_schema: {
      type: "object",
      properties: {}
    }
  },
  {
    name: "create_calendar_event",
    description: "Create a calendar event",
    input_schema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Event title" },
        date: { type: "string", description: "Date as YYYY-MM-DD" },
        time: { type: "string", description: "Time as HH:MM" },
        duration: { type: "number", description: "Duration in minutes" }
      },
      required: ["title", "date", "time"]
    }
  },
  {
    name: "run_shortcut",
    description: "Run a Siri Shortcut by name",
    input_schema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Shortcut name" }
      },
      required: ["name"]
    }
  },
  {
    name: "control_music",
    description: "Control Apple Music - play, pause, next, previous",
    input_schema: {
      type: "object",
      properties: {
        action: { type: "string", description: "play, pause, next, or previous" }
      },
      required: ["action"]
    }
  },
  {
    name: "set_volume",
    description: "Set system volume",
    input_schema: {
      type: "object",
      properties: {
        level: { type: "number", description: "Volume 0-100" }
      },
      required: ["level"]
    }
  },
  {
    name: "get_battery",
    description: "Get battery status of connected devices",
    input_schema: {
      type: "object",
      properties: {}
    }
  },
  {
    name: "search_files",
    description: "Search for files on the Mac",
    input_schema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search term" }
      },
      required: ["query"]
    }
  },
  {
    name: "calculate",
    description: "Do math calculations",
    input_schema: {
      type: "object",
      properties: {
        expression: { type: "string", description: "Math expression" }
      },
      required: ["expression"]
    }
  },
  {
    name: "get_date_time",
    description: "Get current date and time",
    input_schema: {
      type: "object",
      properties: {}
    }
  },
  {
    name: "set_timer",
    description: "Set a timer with notification",
    input_schema: {
      type: "object",
      properties: {
        minutes: { type: "number", description: "Minutes" },
        label: { type: "string", description: "Timer label" }
      },
      required: ["minutes"]
    }
  },
  {
    name: "open_app",
    description: "Open an application",
    input_schema: {
      type: "object",
      properties: {
        name: { type: "string", description: "App name" }
      },
      required: ["name"]
    }
  },
  {
    name: "get_clipboard",
    description: "Get clipboard contents",
    input_schema: {
      type: "object",
      properties: {}
    }
  },
  {
    name: "set_clipboard",
    description: "Set clipboard contents",
    input_schema: {
      type: "object",
      properties: {
        text: { type: "string", description: "Text to copy" }
      },
      required: ["text"]
    }
  }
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

function createReminder(title, list) {
  const l = list || 'Reminders';
  const script = 'tell application "Reminders" to tell list "' + l + '" to make new reminder with properties {name:"' + title.replace(/"/g, '') + '"}';
  runAppleScript(script);
  return 'Created reminder: ' + title;
}

function getReminders(list) {
  const l = list || 'Reminders';
  const script = 'tell application "Reminders" to tell list "' + l + '" to get name of reminders whose completed is false';
  return runAppleScript(script) || 'No reminders';
}

function webSearch(query) {
  try {
    const result = execSync('curl -s "wttr.in/' + encodeURIComponent(query) + '?format=3"', {timeout: 10000}).toString().trim();
    return result || 'No results';
  } catch (e) {
    return 'Search unavailable';
  }
}

function getWeather(location) {
  try {
    return execSync('curl -s "wttr.in/' + encodeURIComponent(location) + '?format=3"', {timeout: 10000}).toString().trim();
  } catch (e) {
    return 'Weather unavailable';
  }
}

function createNote(title, body) {
  const script = 'tell application "Notes" to make new note at folder "Notes" with properties {name:"' + title.replace(/"/g, '') + '", body:"' + body.replace(/"/g, '') + '"}';
  runAppleScript(script);
  return 'Created note: ' + title;
}

function getCalendarEvents() {
  const script = 'tell application "Calendar" to get summary of events of calendars whose start date >= (current date) and start date < ((current date) + 1 * days)';
  return runAppleScript(script) || 'No events today';
}

function createCalendarEvent(title, date, time, duration) {
  const d = duration || 60;
  const script = 'tell application "Calendar" to tell calendar "Calendar" to make new event with properties {summary:"' + title.replace(/"/g, '') + '", start date:date "' + date + ' ' + time + '", end date:date "' + date + ' ' + time + '" + ' + d + ' * minutes}';
  runAppleScript(script);
  return 'Created event: ' + title;
}

function runShortcut(name) {
  try {
    execSync('shortcuts run "' + name + '"', {timeout: 30000});
    return 'Ran shortcut: ' + name;
  } catch (e) {
    return 'Failed: ' + e.message;
  }
}

function controlMusic(action) {
  const script = 'tell application "Music" to ' + action;
  runAppleScript(script);
  return 'Music: ' + action;
}

function setVolume(level) {
  execSync('osascript -e "set volume output volume ' + level + '"');
  return 'Volume set to ' + level;
}

function getBattery() {
  try {
    return execSync('pmset -g batt').toString().trim();
  } catch (e) {
    return 'Battery info unavailable';
  }
}

function searchFiles(query) {
  try {
    return execSync('mdfind "' + query + '" | head -10', {timeout: 10000}).toString().trim() || 'No files found';
  } catch (e) {
    return 'Search failed';
  }
}

function calculate(expression) {
  try {
    const safe = expression.replace(/[^0-9+\-*/().%\s]/g, '');
    return expression + ' = ' + eval(safe);
  } catch (e) {
    return 'Could not calculate';
  }
}

function getDateTime() {
  return new Date().toString();
}

function setTimer(minutes, label) {
  const l = label || 'Timer';
  setTimeout(() => {
    runAppleScript('display notification "Time is up!" with title "' + l + '"');
  }, minutes * 60 * 1000);
  return 'Timer set for ' + minutes + ' minutes';
}

function openApp(name) {
  execSync('open -a "' + name + '"');
  return 'Opened ' + name;
}

function getClipboard() {
  return execSync('pbpaste').toString();
}

function setClipboard(text) {
  execSync('echo "' + text.replace(/"/g, '') + '" | pbcopy');
  return 'Copied to clipboard';
}

function executeTool(name, input) {
  switch (name) {
    case 'create_reminder': return createReminder(input.title, input.list);
    case 'get_reminders': return getReminders(input.list);
    case 'web_search': return webSearch(input.query);
    case 'get_weather': return getWeather(input.location);
    case 'create_note': return createNote(input.title, input.body);
    case 'get_calendar_events': return getCalendarEvents();
    case 'create_calendar_event': return createCalendarEvent(input.title, input.date, input.time, input.duration);
    case 'run_shortcut': return runShortcut(input.name);
    case 'control_music': return controlMusic(input.action);
    case 'set_volume': return setVolume(input.level);
    case 'get_battery': return getBattery();
    case 'search_files': return searchFiles(input.query);
    case 'calculate': return calculate(input.expression);
    case 'get_date_time': return getDateTime();
    case 'set_timer': return setTimer(input.minutes, input.label);
    case 'open_app': return openApp(input.name);
    case 'get_clipboard': return getClipboard();
    case 'set_clipboard': return setClipboard(input.text);
    default: return 'Unknown tool';
  }
}

function getRecentMessages() {
  return new Promise((resolve, reject) => {
    const db = new sqlite3.Database(DB_PATH, sqlite3.OPEN_READONLY);
    const query = 'SELECT m.ROWID, m.text, m.is_from_me, h.id as sender FROM message m LEFT JOIN handle h ON m.handle_id = h.ROWID WHERE m.ROWID > ? AND m.text IS NOT NULL ORDER BY m.date ASC';
    db.all(query, [lastMessageId], (err, rows) => {
      db.close();
      if (err) reject(err);
      else resolve(rows || []);
    });
  });
}

function sendMessage(recipient, text) {
  const clean = text.replace(/[\\"]/g, '').replace(/'/g, '');
  const script = 'tell application "Messages" to send "' + clean + '" to buddy "' + recipient + '"';
  const tmpFile = '/tmp/send_message.scpt';
  fs.writeFileSync(tmpFile, script);
  try {
    execSync('osascript ' + tmpFile);
    console.log('Sent to ' + recipient + ': ' + text.substring(0, 50) + '...');
  } catch (error) {
    console.error('Failed to send:', error.message);
  }
}

async function askClaude(sender, userMessage) {
  if (!conversationHistory.has(sender)) conversationHistory.set(sender, []);
  const history = conversationHistory.get(sender);
  history.push({ role: 'user', content: userMessage });
  if (history.length > 20) history.splice(0, history.length - 20);

  try {
    let response = await client.messages.create({
      model: 'claude-sonnet-4-20250514',
      max_tokens: 1024,
      system: 'You are a helpful personal assistant via iMessage. Be concise. No quotes or apostrophes. You have tools for: reminders, notes, calendar, weather, shortcuts, music control, volume, battery, file search, calculator, date/time, timers, opening apps, and clipboard.',
      tools: tools,
      messages: history
    });

    while (response.stop_reason === 'tool_use') {
      const toolUse = response.content.find(b => b.type === 'tool_use');
      if (toolUse) {
        console.log('Using tool:', toolUse.name);
        const result = executeTool(toolUse.name, toolUse.input);
        console.log('Result:', result);
        history.push({ role: 'assistant', content: response.content });
        history.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUse.id, content: result }] });
        response = await client.messages.create({
          model: 'claude-sonnet-4-20250514',
          max_tokens: 1024,
          system: 'You are a helpful personal assistant via iMessage. Be concise. No quotes or apostrophes.',
          tools: tools,
          messages: history
        });
      }
    }

    const textBlock = response.content.find(b => b.type === 'text');
    const reply = textBlock ? textBlock.text : 'Done!';
    history.push({ role: 'assistant', content: response.content });
    return reply;
  } catch (error) {
    console.error('Claude error:', error.message);
    return 'Sorry, try again.';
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
  console.log('Claude iMessage Assistant v3');
  console.log('Tools: reminders, notes, calendar, weather, shortcuts, music, volume, battery, files, calculator, datetime, timers, apps, clipboard');
  await initialize();
  console.log('Listening...');
  setInterval(processMessages, POLL_INTERVAL);
}

main();

