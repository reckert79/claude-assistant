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
    const response = await client.messages.create({
      model: 'claude-sonnet-4-20250514',
      max_tokens: 500,
      system: 'You are a helpful personal assistant responding via iMessage. Keep responses concise. Do not use quotes or apostrophes.',
      messages: history
    });
    const reply = response.content[0].text;
    history.push({ role: 'assistant', content: reply });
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
  console.log('Claude iMessage Assistant starting...');
  await initialize();
  console.log('Listening for messages...');
  setInterval(processMessages, POLL_INTERVAL);
}

main();
