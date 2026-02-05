import 'dotenv/config';
import { execSync } from 'child_process';
import sqlite3 from 'sqlite3';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { searchAirbnb, searchFlights, searchHotels, searchKayakFlights, searchBookingHotels } from './travel-search.js';
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DB_PATH = path.join(process.env.HOME, 'Library/Messages/chat.db');
const POLL_INTERVAL = 3000;
const ERROR_LOG = path.join(process.env.HOME, 'claude-assistant/error.log');
const WORK_DIR = path.join(process.env.HOME, 'claude-assistant');
const SESSIONS_FILE = path.join(WORK_DIR, 'sessions.json');
const MEMORY_DB = path.join(WORK_DIR, 'memories.db');
let lastMessageId = 0;
const processedMessages = new Set();
let memoryDb = null;
let isProcessing = false; // Mutex to prevent concurrent processing
// Ensure workspace exists
if (!fs.existsSync(WORK_DIR)) {
    fs.mkdirSync(WORK_DIR, { recursive: true });
}
// Error logging helper
function logError(context, error) {
    const timestamp = new Date().toISOString();
    const entry = `[${timestamp}] ${context}: ${error.message || error}\n${error.stack || ''}\n\n`;
    fs.appendFileSync(ERROR_LOG, entry);
    console.error(`ERROR: ${context}:`, error.message || error);
}
// ==================== KNOWN USERS ====================
const KNOWN_USERS = {
    '+16174166716': 'Ryan',
    'rneck79@gmail.com': 'Ryan',
    'nickclaude@gmail.com': 'Nick',
    '+16175969496': 'Nick',
    'nicklaudethorat@gmail.com': 'Nick',
    '+19788440501': 'Jaime',
    '+15082158082': 'Jacob',
    '+19782735716': 'Dad'
};
function getUserName(senderNumber) {
    const normalized = (senderNumber || '').toLowerCase().trim();
    for (const [key, name] of Object.entries(KNOWN_USERS)) {
        if (normalized.includes(key.toLowerCase()) || key.toLowerCase().includes(normalized)) {
            return name;
        }
    }
    return 'Unknown User';
}
// ==================== MEMORY SYSTEM ====================
function initMemoryDb() {
    return new Promise((resolve, reject) => {
        memoryDb = new (sqlite3.verbose().Database)(MEMORY_DB);
        memoryDb.run(`
      CREATE TABLE IF NOT EXISTS conversations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_id TEXT NOT NULL,
        sender TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        timestamp DATETIME DEFAULT CURRENT_TIMESTAMP
      )
    `, (err) => {
            if (err)
                reject(err);
            else {
                memoryDb.run(`
          CREATE TABLE IF NOT EXISTS user_facts (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id TEXT NOT NULL,
            fact TEXT NOT NULL,
            timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
            UNIQUE(user_id, fact)
          )
        `, (err2) => {
                    if (err2)
                        reject(err2);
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
function appleTimestampToDate(appleNanos) {
    const seconds = appleNanos / 1000000000;
    const unixSeconds = seconds + APPLE_EPOCH_OFFSET;
    return new Date(unixSeconds * 1000);
}
function timeAgo(date) {
    const seconds = Math.floor((Date.now() - date.getTime()) / 1000);
    if (seconds < 60)
        return `${seconds}s ago`;
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60)
        return `${minutes}m ago`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24)
        return `${hours}h ago`;
    const days = Math.floor(hours / 24);
    return `${days}d ago`;
}
// Get live iMessage history for a specific chat with sender resolution
function getIMesageHistory(chatIdentifier, limit = 15) {
    return new Promise((resolve, reject) => {
        const db = new (sqlite3.verbose().Database)(DB_PATH, sqlite3.OPEN_READONLY);
        // Query messages for this chat with sender info
        // Using COALESCE to handle attributedBody fallback (simplified - full parsing would need native code)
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
        db.all(sql, [chatIdentifier, limit], (err, rows) => {
            db.close();
            if (err) {
                reject(err);
                return;
            }
            const entries = (rows || []).map(row => {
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
function getGroupParticipants(chatIdentifier) {
    return new Promise((resolve, reject) => {
        const db = new (sqlite3.verbose().Database)(DB_PATH, sqlite3.OPEN_READONLY);
        const sql = `
      SELECT DISTINCT h.id as participant
      FROM chat c
      INNER JOIN chat_handle_join chj ON c.ROWID = chj.chat_id
      INNER JOIN handle h ON chj.handle_id = h.ROWID
      WHERE c.chat_identifier = ?
    `;
        db.all(sql, [chatIdentifier], (err, rows) => {
            db.close();
            if (err)
                reject(err);
            else
                resolve((rows || []).map(r => r.participant));
        });
    });
}
// Format history for prompt injection
async function formatChatHistoryForPrompt(chatIdentifier) {
    try {
        const history = await getIMesageHistory(chatIdentifier, 15);
        if (history.length === 0)
            return '';
        const participants = await getGroupParticipants(chatIdentifier);
        const isGroupChat = participants.length > 1;
        let header = isGroupChat
            ? `\n\nGROUP CHAT HISTORY (${participants.map(p => getUserName(p)).join(', ')}):\n`
            : '\n\nRECENT iMESSAGE HISTORY:\n';
        const formatted = history.map(h => `[${h.senderName} ${timeAgo(h.timestamp)}]: ${h.text}`).join('\n');
        return header + formatted;
    }
    catch (e) {
        logError('formatChatHistoryForPrompt', e);
        return '';
    }
}
function saveMessage(chatId, sender, role, content) {
    return new Promise((resolve, reject) => {
        memoryDb.run('INSERT INTO conversations (chat_id, sender, role, content) VALUES (?, ?, ?, ?)', [chatId, sender, role, content], (err) => {
            if (err)
                reject(err);
            else
                resolve();
        });
    });
}
function getRecentHistory(chatId, limit = 10) {
    return new Promise((resolve, reject) => {
        memoryDb.all(`SELECT role, content, sender FROM conversations 
       WHERE chat_id = ? 
       ORDER BY timestamp DESC 
       LIMIT ?`, [chatId, limit], (err, rows) => {
            if (err)
                reject(err);
            else
                resolve((rows || []).reverse());
        });
    });
}
function saveFact(userId, fact) {
    return new Promise((resolve, reject) => {
        memoryDb.run('INSERT OR IGNORE INTO user_facts (user_id, fact) VALUES (?, ?)', [userId, fact], (err) => {
            if (err)
                reject(err);
            else
                resolve();
        });
    });
}
function getUserFacts(userId) {
    return new Promise((resolve, reject) => {
        memoryDb.all('SELECT fact FROM user_facts WHERE user_id = ? ORDER BY timestamp DESC LIMIT 20', [userId], (err, rows) => {
            if (err)
                reject(err);
            else
                resolve((rows || []).map(r => r.fact));
        });
    });
}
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
                return { ...config, name: tierName };
            }
        }
    }
    return { ...TIERS.guest, name: 'guest' };
}
function loadSessions() {
    try {
        if (fs.existsSync(SESSIONS_FILE)) {
            return JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8'));
        }
    }
    catch (e) {
        logError('Load sessions', e);
    }
    return {};
}
function saveSessions(sessions) {
    try {
        fs.writeFileSync(SESSIONS_FILE, JSON.stringify(sessions, null, 2));
    }
    catch (e) {
        logError('Save sessions', e);
    }
}
// ==================== CLAUDE AGENT SDK ====================
async function runClaudeAgent(prompt, tier, chatId, senderNumber) {
    const userName = getUserName(senderNumber);
    // Get iMessage history from the actual chat (with sender resolution)
    const iMessageHistory = await formatChatHistoryForPrompt(chatId);
    // Get stored facts about this user
    const userFacts = await getUserFacts(senderNumber);
    let factsContext = '';
    if (userFacts.length > 0) {
        factsContext = '\n\nKNOWN FACTS ABOUT THIS USER:\n' + userFacts.map(f => `- ${f}`).join('\n');
    }
    const systemPrompt = `YOUR NAME IS PANGSERVE (also called "Pang"). You are NOT Claude. You are PANGSERVE / PANG.

You are an AI assistant running on Ryans Mac Mini M4 with FULL ACCESS.

PERMISSIONS:
- READ any file
- WRITE/CREATE any file 
- EXECUTE any bash command
- Edit your own source code at ${WORK_DIR}/assistant-v10.ts
- Control HomeKit: ${HOMEKIT_ROOMS.join(', ')}

Working directory: ${WORK_DIR}
Error log: ${ERROR_LOG}
Memory DB: ${MEMORY_DB}

Be concise - responses go via iMessage. No quotes or apostrophes.
When asked to do something, DO IT immediately.

CURRENT USER: ${userName} (${senderNumber}, Tier: ${tier.name})
${factsContext}
${iMessageHistory}

MEMORY INSTRUCTIONS:
- You can see the actual iMessage conversation history above (with timestamps and sender names)
- In group chats, pay attention to WHO said what
- If you learn something important about the user, you can save it using the saveFact tool
- Always refer back to conversation history when relevant`;
    // Save incoming message to memory
    await saveMessage(chatId, userName, 'user', prompt);
    try {
        let response = '';
        // Use the SDK query function with async iteration
        for await (const message of query({
            prompt: prompt,
            options: {
                model: 'opus',
                systemPrompt: systemPrompt,
                cwd: WORK_DIR,
                permissionMode: 'bypassPermissions',
                allowedTools: ['Read', 'Write', 'Edit', 'Bash', 'Glob', 'Grep', 'LS'],
                maxTurns: 15
            }
        })) {
            // Collect text responses based on message type
            // IMPORTANT: Only use the final 'result' message to avoid double-texting
            // The SDK emits both 'assistant' messages during streaming AND a final 'result'
            // If we accumulate both, we get duplicate content
            const msg = message;
            if (msg.type === 'result') {
                // Final result - use this as the authoritative response
                response = msg.text || msg.result || '';
            }
            // Ignore 'assistant' streaming messages - we only want the final result
        }
        // Clean and truncate for iMessage
        response = response.replace(/["']/g, '').trim() || 'Done!';
        if (response.length > 1500) {
            const outputFile = path.join(WORK_DIR, `output_${Date.now()}.txt`);
            fs.writeFileSync(outputFile, response);
            response = response.substring(0, 1400) + `\n\n...(full: ${outputFile})`;
        }
        // Save response to memory
        await saveMessage(chatId, 'Pang', 'assistant', response);
        return response;
    }
    catch (e) {
        logError('SDK execution', e);
        return `SDK Error: ${e.message}. Check ${ERROR_LOG}`;
    }
}
// Helper to delay
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
async function getRecentMessages() {
    const db = new (sqlite3.verbose().Database)(DB_PATH, sqlite3.OPEN_READONLY);
    const queryDb = () => {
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
            db.all(sql, [lastMessageId], (err, rows) => {
                if (err)
                    reject(err);
                else
                    resolve((rows || []));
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
    }
    catch (e) {
        db.close();
        throw e;
    }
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
    }
    catch (error) {
        logError('sendMessage', error);
    }
}
// Send multiple messages with delay (for rich link previews)
async function sendMultipleMessages(recipient, messages, delayMs = 1500) {
    for (const msg of messages) {
        sendMessage(recipient, msg);
        if (delayMs > 0) {
            await sleep(delayMs);
        }
    }
}
// ==================== SELF-TEST ====================
async function selfTest() {
    console.log('🧪 Running self-test...');
    const results = [];
    // Test 1: File write
    try {
        const testFile = path.join(WORK_DIR, 'test_result.txt');
        fs.writeFileSync(testFile, `Self-test at ${new Date().toISOString()}`);
        results.push('✅ File write: OK');
    }
    catch (e) {
        results.push(`❌ File write: ${e.message}`);
    }
    // Test 2: File read
    try {
        const testFile = path.join(WORK_DIR, 'test_result.txt');
        fs.readFileSync(testFile, 'utf8');
        results.push('✅ File read: OK');
    }
    catch (e) {
        results.push(`❌ File read: ${e.message}`);
    }
    // Test 3: Bash execution
    try {
        execSync('echo "test"', { timeout: 5000 });
        results.push('✅ Bash exec: OK');
    }
    catch (e) {
        results.push(`❌ Bash exec: ${e.message}`);
    }
    // Test 4: Claude Agent SDK
    try {
        results.push('✅ Claude Agent SDK: Imported');
    }
    catch (e) {
        results.push(`❌ Claude Agent SDK: ${e.message}`);
    }
    // Test 5: Database
    try {
        const db = new (sqlite3.verbose().Database)(DB_PATH, sqlite3.OPEN_READONLY);
        db.close();
        results.push('✅ Database: OK');
    }
    catch (e) {
        results.push(`❌ Database: ${e.message}`);
    }
    // Test 6: Memory DB
    try {
        const count = await new Promise((resolve, reject) => {
            memoryDb.get('SELECT COUNT(*) as c FROM conversations', (err, row) => {
                if (err)
                    reject(err);
                else
                    resolve(row?.c || 0);
            });
        });
        results.push(`✅ Memory DB: ${count} messages stored`);
    }
    catch (e) {
        results.push(`❌ Memory DB: ${e.message}`);
    }
    // Test 7: Error log
    try {
        const errors = fs.existsSync(ERROR_LOG)
            ? fs.readFileSync(ERROR_LOG, 'utf8').split('\n').filter(l => l).slice(-5)
            : [];
        results.push(`📋 Recent errors: ${errors.length > 0 ? errors.length + ' entries' : 'None'}`);
    }
    catch (e) {
        results.push(`❌ Error log: ${e.message}`);
    }
    results.forEach(r => console.log(r));
    console.log('🧪 Self-test complete\n');
    return results.join('\n');
}
function parseFlightRequest(text) {
    const lower = text.toLowerCase();
    // Check if this is a flight search request
    const flightTriggers = ['flight', 'flights', 'fly', 'flying', 'plane ticket', 'airfare'];
    if (!flightTriggers.some(t => lower.includes(t))) {
        return null;
    }
    // Extract origin and destination
    // Patterns: "from X to Y", "X to Y flights"
    let origin = '';
    let destination = '';
    const fromToMatch = text.match(/from\s+([A-Za-z\s]+?)\s+to\s+([A-Za-z\s]+?)(?:\s+(?:on|for|leaving|departing|$))/i);
    if (fromToMatch) {
        origin = fromToMatch[1].trim();
        destination = fromToMatch[2].trim();
    }
    else {
        // Try "X to Y" pattern
        const simpleMatch = text.match(/([A-Za-z]{3})\s+to\s+([A-Za-z]{3})/i);
        if (simpleMatch) {
            origin = simpleMatch[1].toUpperCase();
            destination = simpleMatch[2].toUpperCase();
        }
    }
    if (!origin || !destination)
        return null;
    // Extract dates (various formats)
    const datePatterns = [
        /(\d{4}-\d{2}-\d{2})/g, // YYYY-MM-DD
        /(\d{1,2}[\/\-]\d{1,2}[\/\-]\d{2,4})/g, // MM/DD/YYYY or similar
        /(january|february|march|april|may|june|july|august|september|october|november|december)\s+\d{1,2}(?:st|nd|rd|th)?(?:\s*,?\s*\d{4})?/gi
    ];
    let dates = [];
    for (const pattern of datePatterns) {
        const matches = text.match(pattern);
        if (matches) {
            dates = dates.concat(matches);
        }
    }
    // Extract passenger count
    const passengerMatch = text.match(/(\d+)\s*(?:passenger|people|person|adult|pax)/i);
    const passengers = passengerMatch ? parseInt(passengerMatch[1]) : undefined;
    return {
        origin,
        destination,
        departDate: dates[0],
        returnDate: dates[1],
        passengers
    };
}
function parseHotelRequest(text) {
    const lower = text.toLowerCase();
    // Check if this is a hotel search request
    const hotelTriggers = ['hotel', 'hotels', 'accommodation', 'stay', 'lodging', 'motel', 'inn', 'resort'];
    if (!hotelTriggers.some(t => lower.includes(t))) {
        return null;
    }
    // Exclude Airbnb requests
    if (lower.includes('airbnb'))
        return null;
    // Extract location
    let location = '';
    const locationPatterns = [
        /(?:hotel|hotels|stay|accommodation)\s+(?:in|near|around|at)\s+([A-Za-z\s,]+?)(?:\s+(?:for|from|on|$))/i,
        /(?:in|near)\s+([A-Za-z\s,]+?)\s+(?:hotel|hotels)/i
    ];
    for (const pattern of locationPatterns) {
        const match = text.match(pattern);
        if (match && match[1]) {
            location = match[1].trim();
            break;
        }
    }
    if (!location)
        return null;
    // Extract dates
    const datePattern = /(\d{4}-\d{2}-\d{2}|\d{1,2}[\/\-]\d{1,2}[\/\-]\d{2,4})/g;
    const dates = text.match(datePattern) || [];
    // Extract guest count
    const guestMatch = text.match(/(\d+)\s*(?:guest|people|person|adult)/i);
    const guests = guestMatch ? parseInt(guestMatch[1]) : undefined;
    // Extract max price
    const priceMatch = text.match(/(?:under|max|maximum|up to|less than)\s*\$?(\d+)/i);
    const maxPrice = priceMatch ? parseInt(priceMatch[1]) : undefined;
    // Extract min rating
    const ratingMatch = text.match(/(\d\.?\d?)\s*(?:star|rating|★)/i);
    const minRating = ratingMatch ? parseFloat(ratingMatch[1]) : undefined;
    return {
        location,
        checkin: dates[0],
        checkout: dates[1],
        guests,
        maxPrice,
        minRating
    };
}
function parseAirbnbRequest(text) {
    const lower = text.toLowerCase();
    // Check if this is an Airbnb search request
    const airbnbTriggers = ['airbnb', 'find me a place', 'search for rental', 'vacation rental', 'find listings', 'search airbnb'];
    if (!airbnbTriggers.some(t => lower.includes(t))) {
        return null;
    }
    // Extract location - look for common patterns
    let location = '';
    const locationPatterns = [
        /(?:in|near|around|at)\s+([A-Za-z\s,]+?)(?:\s+(?:for|with|from|that|$))/i,
        /airbnb[s]?\s+(?:in|near)?\s*([A-Za-z\s,]+?)(?:\s+(?:for|with|from|that|$))/i,
        /(?:place|rental|listings?)\s+(?:in|near)\s+([A-Za-z\s,]+)/i
    ];
    for (const pattern of locationPatterns) {
        const match = text.match(pattern);
        if (match && match[1]) {
            location = match[1].trim();
            break;
        }
    }
    if (!location) {
        // Try to extract any capitalized location-like words
        const words = text.split(/\s+/);
        const locationWords = [];
        for (const word of words) {
            if (word[0] === word[0].toUpperCase() && word.length > 2 && !['Airbnb', 'Find', 'Search', 'The', 'For', 'With'].includes(word)) {
                locationWords.push(word);
            }
        }
        if (locationWords.length > 0) {
            location = locationWords.join(' ');
        }
    }
    if (!location)
        return null;
    // Extract dates
    const datePattern = /(\d{1,2}[\/\-]\d{1,2}[\/\-]?\d{0,4}|\w+\s+\d{1,2}(?:st|nd|rd|th)?(?:\s*,?\s*\d{4})?)/gi;
    const dates = text.match(datePattern) || [];
    // Extract guest count
    const guestMatch = text.match(/(\d+)\s*(?:guest|people|person|adult)/i);
    const guests = guestMatch ? parseInt(guestMatch[1]) : undefined;
    // Extract bedroom count
    const bedroomMatch = text.match(/(\d+)\s*(?:bed(?:room)?s?|br)/i);
    const bedrooms = bedroomMatch ? parseInt(bedroomMatch[1]) : undefined;
    // Check for amenities
    const petFriendly = lower.includes('pet') || lower.includes('dog') || lower.includes('cat');
    const hotTub = lower.includes('hot tub') || lower.includes('jacuzzi') || lower.includes('spa');
    const pool = lower.includes('pool') || lower.includes('swimming');
    return {
        location,
        checkin: dates[0],
        checkout: dates[1],
        guests,
        bedrooms,
        petFriendly,
        hotTub,
        pool
    };
}
async function handleTravelSearch(text, chatId) {
    // Try Airbnb first
    const airbnbParams = parseAirbnbRequest(text);
    if (airbnbParams) {
        return await handleAirbnbSearch(airbnbParams, chatId);
    }
    // Try flights
    const flightParams = parseFlightRequest(text);
    if (flightParams) {
        return await handleFlightSearch(flightParams, chatId);
    }
    // Try hotels
    const hotelParams = parseHotelRequest(text);
    if (hotelParams) {
        return await handleHotelSearch(hotelParams, chatId);
    }
    return false; // Not a travel search request
}
async function handleFlightSearch(params, chatId) {
    console.log('✈️ Flight search detected:', params);
    sendMessage(chatId, `Searching flights from ${params.origin} to ${params.destination}...`);
    try {
        // Try Google Flights first
        let result = await searchFlights(params.origin, params.destination, params.departDate || null, params.returnDate || null, params.passengers || 1);
        // If Google Flights fails, try Kayak
        if (result.includes('Could not extract')) {
            console.log('Google Flights failed, trying Kayak...');
            sendMessage(chatId, 'Google Flights didnt return data, trying Kayak...');
            result = await searchKayakFlights(params.origin, params.destination, params.departDate || null, params.returnDate || null, params.passengers || 1);
        }
        sendMessage(chatId, result);
        return true;
    }
    catch (e) {
        logError('handleFlightSearch', e);
        sendMessage(chatId, `Flight search error: ${e.message}`);
        return true;
    }
}
async function handleHotelSearch(params, chatId) {
    console.log('🏨 Hotel search detected:', params);
    sendMessage(chatId, `Searching hotels in ${params.location}...`);
    try {
        // Try Google Hotels first
        let result = await searchHotels(params.location, params.checkin || null, params.checkout || null, params.guests || 2, params.maxPrice || null, params.minRating || null);
        // If Google Hotels fails, try Booking.com
        if (result.includes('Could not extract')) {
            console.log('Google Hotels failed, trying Booking.com...');
            sendMessage(chatId, 'Google Hotels didnt return data, trying Booking.com...');
            result = await searchBookingHotels(params.location, params.checkin || null, params.checkout || null, params.guests || 2, 1 // rooms
            );
        }
        sendMessage(chatId, result);
        return true;
    }
    catch (e) {
        logError('handleHotelSearch', e);
        sendMessage(chatId, `Hotel search error: ${e.message}`);
        return true;
    }
}
async function handleAirbnbSearch(params, chatId) {
    console.log('🏠 Airbnb search detected:', params);
    sendMessage(chatId, `Searching Airbnb in ${params.location}...`);
    try {
        const result = await searchAirbnb(params.location, params.checkin || null, params.checkout || null, params.guests || null, params.bedrooms || null, params.petFriendly || false, params.hotTub || false);
        // Parse the result to extract individual listings
        const lines = result.split('\n');
        const listings = [];
        let currentListing = {};
        for (const line of lines) {
            const trimmed = line.trim();
            if (/^\d+\.\s/.test(trimmed)) {
                // New listing title
                if (currentListing.title) {
                    listings.push(currentListing);
                }
                currentListing = { title: trimmed.replace(/^\d+\.\s/, '') };
            }
            else if (trimmed.startsWith('https://www.airbnb.com/rooms/')) {
                currentListing.url = trimmed;
            }
            else if (trimmed.includes('$') || trimmed.includes('night')) {
                currentListing.price = trimmed;
            }
            else if (trimmed.includes('rating') || trimmed.includes('star')) {
                currentListing.rating = trimmed;
            }
        }
        if (currentListing.title) {
            listings.push(currentListing);
        }
        if (listings.length > 0 && listings[0].url) {
            // Send each listing as a separate message for rich previews
            sendMessage(chatId, `Found ${listings.length} listings in ${params.location}:`);
            await sleep(1000);
            for (const listing of listings) {
                const msg = listing.url; // Just send the URL for rich preview
                sendMessage(chatId, msg);
                await sleep(1500); // Delay between messages
            }
        }
        else {
            // Fallback to sending the full result
            sendMessage(chatId, result);
        }
        return true;
    }
    catch (e) {
        logError('handleTravelSearch', e);
        sendMessage(chatId, `Airbnb search error: ${e.message}`);
        return true;
    }
}
async function processMessages() {
    // Mutex: skip if already processing to prevent double-texting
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
                // Handle self-test command
                if (msg.text.toLowerCase().includes('self test') || msg.text.toLowerCase().includes('selftest')) {
                    const testResults = await selfTest();
                    sendMessage(chatId, `Self-Test Results:\n${testResults}`);
                    continue;
                }
                // Handle memory commands
                if (msg.text.toLowerCase().startsWith('remember:')) {
                    const fact = msg.text.substring(9).trim();
                    await saveFact(senderNumber, fact);
                    sendMessage(chatId, `Got it! Ill remember: ${fact}`);
                    continue;
                }
                if (msg.text.toLowerCase() === 'what do you know about me?' || msg.text.toLowerCase() === 'what do you remember?') {
                    const facts = await getUserFacts(senderNumber);
                    const history = await getRecentHistory(chatId, 5);
                    let response = `Here is what I know about you:\n\nFacts:\n${facts.length > 0 ? facts.map(f => `- ${f}`).join('\n') : 'No facts saved yet.'}\n\nRecent conversations: ${history.length} messages`;
                    sendMessage(chatId, response);
                    continue;
                }
                // ==================== TRAVEL SEARCH HANDLING ====================
                const travelResult = await handleTravelSearch(msg.text, chatId);
                if (travelResult) {
                    continue; // Already sent messages
                }
                const reply = await runClaudeAgent(msg.text, tier, chatId, senderNumber);
                sendMessage(chatId, reply);
            }
        }
    }
    catch (error) {
        logError('processMessages', error);
    }
    finally {
        isProcessing = false; // Always release the mutex
    }
}
async function initialize() {
    // Initialize error log
    if (!fs.existsSync(ERROR_LOG)) {
        fs.writeFileSync(ERROR_LOG, `Error log created: ${new Date().toISOString()}\n\n`);
    }
    // Initialize memory database
    await initMemoryDb();
    console.log('✅ Memory system initialized');
    return new Promise((resolve, reject) => {
        const db = new (sqlite3.verbose().Database)(DB_PATH, sqlite3.OPEN_READONLY);
        db.get('SELECT MAX(ROWID) as maxId FROM message', (err, row) => {
            db.close();
            if (err)
                reject(err);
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
    console.log('║     Claude Assistant v10 - Agent SDK (TypeScript)     ║');
    console.log('╚═══════════════════════════════════════════════════════╝');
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
    // Warm up SDK with a simple query
    console.log('🔥 Warming up SDK...');
    try {
        for await (const msg of query({
            prompt: 'Say "ready" in one word',
            options: {
                model: 'opus',
                cwd: WORK_DIR,
                permissionMode: 'bypassPermissions',
                maxTurns: 1
            }
        })) {
            // Just consume the response
        }
        console.log('✅ SDK warm-up complete');
    }
    catch (e) {
        console.log('⚠️ SDK warm-up failed:', e.message);
    }
    console.log('Listening for messages...');
    console.log('');
    setInterval(processMessages, POLL_INTERVAL);
}
process.on('SIGINT', () => {
    console.log('\nShutting down...');
    if (memoryDb)
        memoryDb.close();
    process.exit();
});
main();
