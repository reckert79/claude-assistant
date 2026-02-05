require('dotenv').config();
const Anthropic = require('@anthropic-ai/sdk');
const { execSync } = require('child_process');
const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const fs = require('fs');
const { chromium } = require('playwright');

const client = new Anthropic();
const DB_PATH = path.join(process.env.HOME, 'Library/Messages/chat.db');
const POLL_INTERVAL = 5000;

let lastMessageId = 0;
const conversationHistory = new Map();
let browser = null;

const tools = [
  { name: "create_reminder", description: "Create a reminder", input_schema: { type: "object", properties: { title: { type: "string" }, list: { type: "string" } }, required: ["title"] } },
  { name: "get_reminders", description: "Get reminders", input_schema: { type: "object", properties: { list: { type: "string" } } } },
  { name: "get_weather", description: "Get weather for a location", input_schema: { type: "object", properties: { location: { type: "string" } }, required: ["location"] } },
  { name: "create_note", description: "Create a note", input_schema: { type: "object", properties: { title: { type: "string" }, body: { type: "string" } }, required: ["title", "body"] } },
  { name: "get_calendar_events", description: "Get todays calendar events", input_schema: { type: "object", properties: {} } },
  { name: "run_shortcut", description: "Run a Siri Shortcut", input_schema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] } },
  { name: "control_music", description: "Control Music app", input_schema: { type: "object", properties: { action: { type: "string" } }, required: ["action"] } },
  { name: "set_volume", description: "Set volume 0-100", input_schema: { type: "object", properties: { level: { type: "number" } }, required: ["level"] } },
  { name: "search_files", description: "Search files", input_schema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] } },
  { name: "calculate", description: "Math calculations", input_schema: { type: "object", properties: { expression: { type: "string" } }, required: ["expression"] } },
  { name: "get_date_time", description: "Get current date/time", input_schema: { type: "object", properties: {} } },
  { name: "set_timer", description: "Set a timer", input_schema: { type: "object", properties: { minutes: { type: "number" }, label: { type: "string" } }, required: ["minutes"] } },
  { name: "open_app", description: "Open an app", input_schema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] } },
  { name: "search_airbnb", description: "Search Airbnb for vacation rentals", input_schema: { type: "object", properties: { location: { type: "string", description: "City or area" }, checkin: { type: "string", description: "Check-in date YYYY-MM-DD" }, checkout: { type: "string", description: "Check-out date YYYY-MM-DD" }, guests: { type: "number", description: "Number of guests" }, bedrooms: { type: "number", description: "Minimum bedrooms" }, pet_friendly: { type: "boolean", description: "Allow pets" }, hot_tub: { type: "boolean", description: "Has hot tub" } }, required: ["location"] } },
  { name: "search_flights", description: "Search for flights", input_schema: { type: "object", properties: { origin: { type: "string", description: "Origin city or airport code" }, destination: { type: "string", description: "Destination city or airport code" }, date: { type: "string", description: "Departure date YYYY-MM-DD" }, return_date: { type: "string", description: "Return date for round trip" }, passengers: { type: "number", description: "Number of passengers" } }, required: ["origin", "destination", "date"] } },
  { name: "search_hotels", description: "Search for hotels", input_schema: { type: "object", properties: { location: { type: "string", description: "City or area" }, checkin: { type: "string", description: "Check-in date YYYY-MM-DD" }, checkout: { type: "string", description: "Check-out date YYYY-MM-DD" }, guests: { type: "number", description: "Number of guests" } }, required: ["location", "checkin", "checkout"] } },
  { name: "web_search", description: "Search Google for information", input_schema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] } }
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

async function getBrowser() {
  if (!browser) {
    browser = await chromium.launch({ headless: true });
  }
  return browser;
}

async function searchAirbnb(location, checkin, checkout, guests, bedrooms, petFriendly, hotTub) {
  try {
    let url = `https://www.airbnb.com/s/${encodeURIComponent(location)}/homes?`;
    const params = [];
    if (checkin) params.push(`checkin=${checkin}`);
    if (checkout) params.push(`checkout=${checkout}`);
    if (guests) params.push(`adults=${guests}`);
    if (bedrooms) params.push(`min_bedrooms=${bedrooms}`);
    if (petFriendly) params.push(`amenities%5B%5D=12`);
    if (hotTub) params.push(`amenities%5B%5D=25`);
    url += params.join('&');

    const b = await getBrowser();
    const page = await b.newPage();
    await page.goto(url, { waitUntil: 'networkidle', timeout: 30000 });
    await page.waitForTimeout(3000);

    const listings = await page.evaluate(() => {
      const items = [];
      const cards = document.querySelectorAll('[itemprop="itemListElement"]');
      cards.forEach((card, i) => {
        if (i < 5) {
          const titleEl = card.querySelector('[data-testid="listing-card-title"]');
          const priceEl = card.querySelector('[data-testid="price-availability-row"]');
          const ratingEl = card.querySelector('[aria-label*="rating"]');
          const linkEl = card.querySelector('a[href*="/rooms/"]');
          items.push({
            title: titleEl ? titleEl.textContent : 'Unknown',
            price: priceEl ? priceEl.textContent : 'Price N/A',
            rating: ratingEl ? ratingEl.getAttribute('aria-label') : 'No rating',
            url: linkEl ? 'https://www.airbnb.com' + linkEl.getAttribute('href').split('?')[0] : ''
          });
        }
      });
      return items;
    });

    await page.close();

    if (listings.length === 0) {
      return `Airbnb search URL: ${url}\n\nNo listings found automatically. Click the link to browse.`;
    }

    let result = `Found ${listings.length} Airbnb listings in ${location}:\n\n`;
    listings.forEach((l, i) => {
      result += `${i + 1}. ${l.title}\n   ${l.price}\n   ${l.rating}\n   ${l.url}\n\n`;
    });
    result += `\nFull search: ${url}`;
    return result;
  } catch (e) {
    return `Airbnb search error: ${e.message}. Try this URL: https://www.airbnb.com/s/${encodeURIComponent(location)}/homes`;
  }
}

async function searchFlights(origin, destination, date, returnDate, passengers) {
  try {
    const pax = passengers || 1;
    let url = `https://www.google.com/travel/flights?q=flights%20from%20${encodeURIComponent(origin)}%20to%20${encodeURIComponent(destination)}%20on%20${date}`;
    if (returnDate) {
      url += `%20return%20${returnDate}`;
    }

    const b = await getBrowser();
    const page = await b.newPage();
    await page.goto(url, { waitUntil: 'networkidle', timeout: 30000 });
    await page.waitForTimeout(5000);

    const flights = await page.evaluate(() => {
      const items = [];
      const results = document.querySelectorAll('[data-test-id="offer-list-item"]');
      if (results.length === 0) {
        const altResults = document.querySelectorAll('.pIav2d');
        altResults.forEach((r, i) => {
          if (i < 5) {
            items.push(r.textContent.substring(0, 200));
          }
        });
      } else {
        results.forEach((r, i) => {
          if (i < 5) {
            items.push(r.textContent.substring(0, 200));
          }
        });
      }
      return items;
    });

    await page.close();

    if (flights.length === 0) {
      return `Google Flights search: ${url}\n\nCould not extract flight data automatically. Click the link to view results.`;
    }

    let result = `Flights from ${origin} to ${destination} on ${date}:\n\n`;
    flights.forEach((f, i) => {
      result += `${i + 1}. ${f}\n\n`;
    });
    result += `\nFull search: ${url}`;
    return result;
  } catch (e) {
    return `Flight search error: ${e.message}. Try: https://www.google.com/travel/flights`;
  }
}

async function searchHotels(location, checkin, checkout, guests) {
  try {
    const url = `https://www.google.com/travel/hotels/${encodeURIComponent(location)}?q=${encodeURIComponent(location)}%20hotels&dates=${checkin},${checkout}`;

    const b = await getBrowser();
    const page = await b.newPage();
    await page.goto(url, { waitUntil: 'networkidle', timeout: 30000 });
    await page.waitForTimeout(5000);

    const hotels = await page.evaluate(() => {
      const items = [];
      const results = document.querySelectorAll('[data-ved]');
      let count = 0;
      results.forEach(r => {
        if (count < 5 && r.textContent.includes('$') && r.textContent.length > 50 && r.textContent.length < 500) {
          items.push(r.textContent.substring(0, 200));
          count++;
        }
      });
      return items;
    });

    await page.close();

    if (hotels.length === 0) {
      return `Google Hotels search: ${url}\n\nCould not extract hotel data. Click the link to view results.`;
    }

    let result = `Hotels in ${location} (${checkin} to ${checkout}):\n\n`;
    hotels.forEach((h, i) => {
      result += `${i + 1}. ${h}\n\n`;
    });
    result += `\nFull search: ${url}`;
    return result;
  } catch (e) {
    return `Hotel search error: ${e.message}. Try: https://www.google.com/travel/hotels`;
  }
}

async function webSearch(query) {
  try {
    const b = await getBrowser();
    const page = await b.newPage();
    await page.goto(`https://www.google.com/search?q=${encodeURIComponent(query)}`, { waitUntil: 'networkidle', timeout: 30000 });
    await page.waitForTimeout(2000);

    const results = await page.evaluate(() => {
      const items = [];
      const searchResults = document.querySelectorAll('.g');
      searchResults.forEach((r, i) => {
        if (i < 5) {
          const title = r.querySelector('h3');
          const snippet = r.querySelector('.VwiC3b');
          if (title) {
            items.push({
              title: title.textContent,
              snippet: snippet ? snippet.textContent : ''
            });
          }
        }
      });
      return items;
    });

    await page.close();

    if (results.length === 0) {
      return 'No search results found.';
    }

    let output = `Search results for "${query}":\n\n`;
    results.forEach((r, i) => {
      output += `${i + 1}. ${r.title}\n   ${r.snippet}\n\n`;
    });
    return output;
  } catch (e) {
    return `Search error: ${e.message}`;
  }
}

async function executeTool(name, input) {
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
      case 'run_shortcut':
        execSync('shortcuts run "' + input.name + '"', {timeout: 30000});
        return 'Ran shortcut: ' + input.name;
      case 'control_music':
        runAppleScript('tell application "Music" to ' + input.action);
        return 'Music: ' + input.action;
      case 'set_volume':
        execSync('osascript -e "set volume output volume ' + input.level + '"');
        return 'Volume set to ' + input.level;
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
      case 'search_airbnb':
        return await searchAirbnb(input.location, input.checkin, input.checkout, input.guests, input.bedrooms, input.pet_friendly, input.hot_tub);
      case 'search_flights':
        return await searchFlights(input.origin, input.destination, input.date, input.return_date, input.passengers);
      case 'search_hotels':
        return await searchHotels(input.location, input.checkin, input.checkout, input.guests);
      case 'web_search':
        return await webSearch(input.query);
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
        c.chat_identifier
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
  
  const cleanHistory = history.filter(m => 
    m.role === 'user' && typeof m.content === 'string' ||
    m.role === 'assistant' && typeof m.content === 'string'
  );
  
  while (cleanHistory.length > 10) cleanHistory.shift();
  
  cleanHistory.push({ role: 'user', content: userMessage });

  try {
    let response = await client.messages.create({
      model: 'claude-sonnet-4-20250514',
      max_tokens: 1024,
      system: 'You are a helpful personal assistant via iMessage. Be concise. No quotes or apostrophes in responses. You have tools for: reminders, notes, calendar, weather, shortcuts, music, volume, files, calculator, datetime, timers, apps, Airbnb search, flight search, hotel search, and web search. Use only ONE tool at a time.',
      tools: tools,
      messages: cleanHistory
    });

    let maxIterations = 5;
    while (response.stop_reason === 'tool_use' && maxIterations > 0) {
      maxIterations--;
      const toolUse = response.content.find(b => b.type === 'tool_use');
      if (toolUse) {
        console.log('Using tool:', toolUse.name);
        const result = await executeTool(toolUse.name, toolUse.input);
        console.log('Result:', result.substring(0, 100) + '...');
        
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
    
    conversationHistory.set(chatId, [...cleanHistory, { role: 'assistant', content: reply }]);
    
    return reply;
  } catch (error) {
    console.error('Claude error:', error.message);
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
  console.log('Claude iMessage Assistant v5');
  console.log('Tools: reminders, notes, calendar, weather, shortcuts, music, volume, files, calculator, datetime, timers, apps');
  console.log('Travel: Airbnb search, flight search, hotel search, web search');
  console.log('Supports: 1-on-1 and group messages');
  await initialize();
  console.log('Listening...');
  setInterval(processMessages, POLL_INTERVAL);
}

process.on('exit', async () => {
  if (browser) await browser.close();
});

main();
