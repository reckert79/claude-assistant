require('dotenv').config();
const Anthropic = require('@anthropic-ai/sdk');
const { execSync, exec } = require('child_process');
const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const fs = require('fs');
const { chromium } = require('playwright');

const client = new Anthropic();
const DB_PATH = path.join(process.env.HOME, 'Library/Messages/chat.db');
const POLL_INTERVAL = 3000;
const LOG_FILE = path.join(process.env.HOME, 'claude-assistant/command.log');

let lastMessageId = 0;
const conversationHistory = new Map();
let browser = null;
let browserContext = null;

// ==================== TIER CONFIGURATION ====================
const TIERS = {
  admin: {
    numbers: ['+16174166716', 'rneck79@gmail.com'],
    level: 1,
    name: 'Admin',
    description: 'Full system control'
  },
  family: {
    numbers: ['+19788440501', '+15082158082'], // Jaime, Jacob
    level: 2,
    name: 'Family',
    description: 'All tools, no system commands'
  },
  trusted: {
    numbers: ['+19782735716'], // Dad
    level: 3,
    name: 'Trusted',
    description: 'Standard tools, read-only system'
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
  // Hub Alpha
  'Downstairs Chandelier',
  'AV Closet',
  'Dining Room',
  'Kitchen',
  'Jacobs Room',
  'Upstairs Hallway',
  'Upstairs Chandelier',
  'Downstairs Bathroom',
  'Kristens Room',
  'Front TV',
  // Hub Bravo
  'Driveway',
  'Back Living Room',
  'Front Walkway',
  'Backyard Floodlights',
  'Basement',
  'Master Bedroom',
  'Master Bedroom Hall',
  'Laundry Room',
  'Bathroom'
];

// Tool permissions by tier level
const TOOL_TIERS = {
  // Tier 1 only (Admin)
  run_bash: 1,
  write_file: 1,
  read_file: 1,
  delete_file: 1,
  system_info: 1,
  screen_capture: 1,
  send_email: 1,
  
  // Tier 2+ (Family and above)
  homekit_control: 2,
  create_reminder: 2,
  create_note: 2,
  set_timer: 2,
  run_shortcut: 2,
  control_music: 2,
  set_volume: 2,
  open_app: 2,
  create_calendar_event: 2,
  
  // Tier 3+ (Trusted and above)
  get_reminders: 3,
  get_calendar_events: 3,
  search_files: 3,
  search_airbnb: 3,
  search_flights: 3,
  search_hotels: 3,
  get_stock_price: 3,
  track_package: 3,
  
  // Tier 4 (Everyone including guests)
  get_weather: 4,
  calculate: 4,
  get_date_time: 4,
  web_search: 4
};

// ==================== TIER FUNCTIONS ====================
function getTierForNumber(phoneNumber) {
  const normalized = phoneNumber.replace(/[^+\d@.a-zA-Z]/g, '').toLowerCase();
  
  for (const [tierName, config] of Object.entries(TIERS)) {
    if (config.numbers.some(n => {
      const normConfig = n.toLowerCase();
      return normalized.includes(normConfig) || normConfig.includes(normalized) || normalized === normConfig;
    })) {
      return { name: tierName, ...config };
    }
  }
  return { name: 'guest', ...TIERS.guest };
}

function getToolsForTier(tierLevel) {
  return allTools.filter(tool => {
    const requiredTier = TOOL_TIERS[tool.name] || 4;
    return tierLevel <= requiredTier;
  });
}

function getInjectPrompt(tier, senderNumber) {
  const prompts = {
    admin: `
SECURITY_TIER: ADMIN (Level 1)
User: ${senderNumber}
Status: FULL ACCESS GRANTED
You have complete control over this Mac Mini including bash commands, file operations, HomeKit, email, screen capture, and all tools.
For destructive commands (rm -rf, format, delete), ask for confirmation first.`,
    
    family: `
SECURITY_TIER: FAMILY (Level 2)  
User: ${senderNumber}
Status: TRUSTED FAMILY MEMBER
You can help with HomeKit/lights, reminders, notes, music, timers, calendar, travel searches, stocks, and packages.
You cannot run bash commands or file operations - those require Admin.`,
    
    trusted: `
SECURITY_TIER: TRUSTED (Level 3)
User: ${senderNumber}
Status: TRUSTED FRIEND
You can help with read-only access: view calendar, reminders, travel searches, stock prices, package tracking.
For create/modify requests, respond: I need Admin approval for that action.`,
    
    guest: `
SECURITY_TIER: GUEST (Level 4)
User: ${senderNumber}
Status: LIMITED ACCESS
You can only help with basic queries: weather, calculator, time, general chat.
For other requests, respond: Im a personal assistant with limited guest access.`
  };
  
  return prompts[tier.name] || prompts.guest;
}

// ==================== LOGGING ====================
function logCommand(sender, tier, tool, input, result) {
  const timestamp = new Date().toISOString();
  const logEntry = `[${timestamp}] Tier: ${tier.name} | Sender: ${sender} | Tool: ${tool} | Input: ${JSON.stringify(input).substring(0, 100)} | Result: ${String(result).substring(0, 100)}...\n`;
  fs.appendFileSync(LOG_FILE, logEntry);
}

// ==================== ALL TOOLS ====================
const allTools = [
  // Admin only (Tier 1)
  { name: "run_bash", description: "Run any bash command on the system", input_schema: { type: "object", properties: { command: { type: "string", description: "The bash command to execute" }, confirm_destructive: { type: "boolean", description: "Set true to confirm destructive commands" } }, required: ["command"] } },
  { name: "write_file", description: "Write content to a file", input_schema: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] } },
  { name: "read_file", description: "Read contents of a file", input_schema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
  { name: "delete_file", description: "Delete a file or directory", input_schema: { type: "object", properties: { path: { type: "string" }, confirm: { type: "boolean" } }, required: ["path", "confirm"] } },
  { name: "system_info", description: "Get system information (cpu, memory, disk, processes, all)", input_schema: { type: "object", properties: { type: { type: "string", description: "info type: cpu, memory, disk, processes, network, all" } }, required: ["type"] } },
  { name: "screen_capture", description: "Take a screenshot of the Mac Mini display and send it via iMessage", input_schema: { type: "object", properties: { recipient: { type: "string", description: "Phone number or email to send screenshot to" } }, required: ["recipient"] } },
  { name: "send_email", description: "Send an email via Mail app", input_schema: { type: "object", properties: { to: { type: "string" }, subject: { type: "string" }, body: { type: "string" } }, required: ["to", "subject", "body"] } },
  
  // Family (Tier 2)
  { name: "homekit_control", description: "Control HomeKit devices (lights). Actions: on, off, brightness, color. Rooms: Downstairs Chandelier, AV Closet, Dining Room, Kitchen, Jacobs Room, Upstairs Hallway, Upstairs Chandelier, Downstairs Bathroom, Kristens Room, Front TV, Driveway, Back Living Room, Front Walkway, Backyard Floodlights, Basement, Master Bedroom, Master Bedroom Hall, Laundry Room, Bathroom. Use 'all' for all lights.", input_schema: { type: "object", properties: { room: { type: "string", description: "Room name or 'all'" }, action: { type: "string", description: "on, off, brightness, color" }, value: { type: "string", description: "For brightness: 0-100, for color: red, blue, warm, cool, etc." } }, required: ["room", "action"] } },
  { name: "create_reminder", description: "Create a reminder", input_schema: { type: "object", properties: { title: { type: "string" }, list: { type: "string" } }, required: ["title"] } },
  { name: "create_note", description: "Create a note", input_schema: { type: "object", properties: { title: { type: "string" }, body: { type: "string" } }, required: ["title", "body"] } },
  { name: "set_timer", description: "Set a timer", input_schema: { type: "object", properties: { minutes: { type: "number" }, label: { type: "string" } }, required: ["minutes"] } },
  { name: "run_shortcut", description: "Run a Siri Shortcut", input_schema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] } },
  { name: "control_music", description: "Control Music app", input_schema: { type: "object", properties: { action: { type: "string" } }, required: ["action"] } },
  { name: "set_volume", description: "Set volume 0-100", input_schema: { type: "object", properties: { level: { type: "number" } }, required: ["level"] } },
  { name: "open_app", description: "Open an app", input_schema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] } },
  { name: "create_calendar_event", description: "Create calendar event", input_schema: { type: "object", properties: { title: { type: "string" }, date: { type: "string" }, time: { type: "string" }, duration: { type: "number" } }, required: ["title", "date", "time"] } },
  
  // Trusted (Tier 3)
  { name: "get_reminders", description: "Get reminders", input_schema: { type: "object", properties: { list: { type: "string" } } } },
  { name: "get_calendar_events", description: "Get todays calendar events", input_schema: { type: "object", properties: {} } },
  { name: "search_files", description: "Search files", input_schema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] } },
  { name: "search_airbnb", description: "Search Airbnb for vacation rentals", input_schema: { type: "object", properties: { location: { type: "string" }, checkin: { type: "string" }, checkout: { type: "string" }, guests: { type: "number" }, bedrooms: { type: "number" }, bathrooms: { type: "number" }, pet_friendly: { type: "boolean" }, hot_tub: { type: "boolean" }, pool: { type: "boolean" }, superhost: { type: "boolean" } }, required: ["location"] } },
  { name: "search_flights", description: "Search for flights", input_schema: { type: "object", properties: { origin: { type: "string" }, destination: { type: "string" }, date: { type: "string" }, return_date: { type: "string" }, passengers: { type: "number" } }, required: ["origin", "destination", "date"] } },
  { name: "search_hotels", description: "Search for hotels", input_schema: { type: "object", properties: { location: { type: "string" }, checkin: { type: "string" }, checkout: { type: "string" }, guests: { type: "number" } }, required: ["location", "checkin", "checkout"] } },
  { name: "get_stock_price", description: "Get stock/crypto price. Symbols: BTC, ETH, SPY (S&P 500), DIA (DOW), or any stock ticker", input_schema: { type: "object", properties: { symbol: { type: "string", description: "Stock ticker or crypto symbol (BTC, ETH, SPY, DIA, AAPL, etc.)" } }, required: ["symbol"] } },
  { name: "track_package", description: "Track a package by tracking number. Carriers: USPS, UPS, FedEx, Amazon", input_schema: { type: "object", properties: { tracking_number: { type: "string" }, carrier: { type: "string", description: "USPS, UPS, FedEx, or Amazon (optional - will auto-detect)" } }, required: ["tracking_number"] } },
  
  // Guest (Tier 4)
  { name: "get_weather", description: "Get weather for a location", input_schema: { type: "object", properties: { location: { type: "string" } }, required: ["location"] } },
  { name: "calculate", description: "Math calculations", input_schema: { type: "object", properties: { expression: { type: "string" } }, required: ["expression"] } },
  { name: "get_date_time", description: "Get current date/time", input_schema: { type: "object", properties: {} } },
  { name: "web_search", description: "Search Google for information", input_schema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] } }
];

// ==================== HELPER FUNCTIONS ====================
function runAppleScript(script) {
  const escaped = script.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  try {
    return execSync(`osascript -e "${escaped}"`, {timeout: 30000}).toString().trim();
  } catch (e) {
    // Try writing to file for complex scripts
    const tmpFile = '/tmp/script.scpt';
    fs.writeFileSync(tmpFile, script);
    try {
      return execSync('osascript ' + tmpFile, {timeout: 30000}).toString().trim();
    } catch (e2) {
      return 'Error: ' + e2.message;
    }
  }
}

async function getBrowser() {
  if (!browser || !browser.isConnected()) {
    browser = await chromium.launch({ headless: true, args: ['--disable-dev-shm-usage', '--no-sandbox'] });
    browserContext = await browser.newContext({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36' });
  }
  return browserContext;
}

// ==================== ADMIN TOOLS ====================
function runBash(command, confirmDestructive) {
  const destructivePatterns = [/rm\s+-rf/, /rm\s+-r/, /rmdir/, /mkfs/, /dd\s+if=/, />\s*\/dev\//, /chmod\s+-R\s+777/, /shutdown/, /reboot/];
  const isDestructive = destructivePatterns.some(p => p.test(command));
  
  if (isDestructive && !confirmDestructive) {
    return `DESTRUCTIVE COMMAND DETECTED: "${command}"\n\nTo proceed, set confirm_destructive to true.`;
  }
  
  try {
    const result = execSync(command, { timeout: 60000, maxBuffer: 10 * 1024 * 1024 }).toString();
    return result || 'Command completed (no output)';
  } catch (e) {
    return `Error: ${e.message}`;
  }
}

function writeFile(filePath, content) {
  try {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(filePath, content);
    return `File written: ${filePath} (${content.length} bytes)`;
  } catch (e) {
    return `Error: ${e.message}`;
  }
}

function readFile(filePath) {
  try {
    if (!fs.existsSync(filePath)) return `File not found: ${filePath}`;
    const stats = fs.statSync(filePath);
    if (stats.isDirectory()) {
      return `Directory contents:\n` + fs.readdirSync(filePath).join('\n');
    }
    const content = fs.readFileSync(filePath, 'utf8');
    if (content.length > 5000) return content.substring(0, 5000) + '\n... (truncated)';
    return content;
  } catch (e) {
    return `Error: ${e.message}`;
  }
}

function deleteFile(filePath, confirm) {
  if (!confirm) return `Set confirm to true to delete: ${filePath}`;
  try {
    if (!fs.existsSync(filePath)) return `Not found: ${filePath}`;
    const stats = fs.statSync(filePath);
    if (stats.isDirectory()) {
      fs.rmSync(filePath, { recursive: true });
      return `Directory deleted: ${filePath}`;
    } else {
      fs.unlinkSync(filePath);
      return `File deleted: ${filePath}`;
    }
  } catch (e) {
    return `Error: ${e.message}`;
  }
}

function getSystemInfo(type) {
  try {
    const commands = {
      cpu: 'sysctl -n machdep.cpu.brand_string && top -l 1 | grep "CPU usage"',
      memory: 'top -l 1 | head -n 10 | grep PhysMem',
      disk: 'df -h /',
      processes: 'ps aux | head -15',
      network: 'ifconfig en0 | grep "inet "',
      all: 'echo "=== CPU ===" && sysctl -n machdep.cpu.brand_string && echo "\\n=== Memory ===" && top -l 1 | head -n 10 | grep PhysMem && echo "\\n=== Disk ===" && df -h / && echo "\\n=== Network ===" && ifconfig en0 | grep "inet "'
    };
    return execSync(commands[type] || commands.all, { timeout: 15000 }).toString();
  } catch (e) {
    return `Error: ${e.message}`;
  }
}

function screenCapture(recipient) {
  try {
    const timestamp = Date.now();
    const screenshotPath = `/tmp/screenshot_${timestamp}.png`;
    
    // Take screenshot
    execSync(`screencapture -x ${screenshotPath}`, { timeout: 10000 });
    
    // Send via iMessage using Shortcuts (need to create a shortcut called "Send Image")
    // Alternative: Use AppleScript to send file
    const script = `
tell application "Messages"
  set targetBuddy to "${recipient}"
  set targetService to 1st account whose service type = iMessage
  set theFile to POSIX file "${screenshotPath}"
  send theFile to participant targetBuddy of account targetService
end tell`;
    
    fs.writeFileSync('/tmp/send_screenshot.scpt', script);
    execSync('osascript /tmp/send_screenshot.scpt', { timeout: 30000 });
    
    return `Screenshot sent to ${recipient}`;
  } catch (e) {
    return `Screenshot error: ${e.message}. Try: The screenshot was saved but sending may have failed.`;
  }
}

function sendEmail(to, subject, body) {
  try {
    const script = `
tell application "Mail"
  set newMessage to make new outgoing message with properties {subject:"${subject.replace(/"/g, '\\"')}", content:"${body.replace(/"/g, '\\"')}", visible:false}
  tell newMessage
    make new to recipient at end of to recipients with properties {address:"${to}"}
  end tell
  send newMessage
end tell`;
    
    fs.writeFileSync('/tmp/send_email.scpt', script);
    execSync('osascript /tmp/send_email.scpt', { timeout: 30000 });
    return `Email sent to ${to}`;
  } catch (e) {
    return `Email error: ${e.message}`;
  }
}

// ==================== HOMEKIT CONTROL ====================
function homekitControl(room, action, value) {
  try {
    let script;
    const roomLower = room.toLowerCase();
    
    // Handle "all" lights
    if (roomLower === 'all') {
      if (action === 'on') {
        script = `tell application "Shortcuts Events" to run shortcut "All Lights On"`;
      } else if (action === 'off') {
        script = `tell application "Shortcuts Events" to run shortcut "All Lights Off"`;
      } else {
        return 'For all lights, only on/off is supported. Create shortcuts for other actions.';
      }
    } else {
      // Find matching room
      const matchedRoom = HOMEKIT_ROOMS.find(r => r.toLowerCase().includes(roomLower) || roomLower.includes(r.toLowerCase()));
      
      if (!matchedRoom) {
        return `Room not found. Available rooms: ${HOMEKIT_ROOMS.join(', ')}`;
      }
      
      // Build HomeKit command via Shortcuts
      // Note: This requires shortcuts to be set up for each room
      // Alternative: Use shortcuts with input parameters
      
      if (action === 'on' || action === 'off') {
        // Try using Home app via AppleScript/Shortcuts
        const shortcutName = `${matchedRoom} ${action === 'on' ? 'On' : 'Off'}`;
        script = `tell application "Shortcuts Events" to run shortcut "${shortcutName}"`;
        
        // Fallback: Try direct HomeKit control
        const fallbackScript = `
tell application "Home"
  tell home "My Home"
    set roomName to "${matchedRoom}"
    repeat with acc in accessories
      if room of acc is roomName then
        if "${action}" is "on" then
          turn on acc
        else
          turn off acc
        end if
      end if
    end repeat
  end tell
end tell`;
        
        try {
          execSync(`osascript -e '${script.replace(/'/g, "'\"'\"'")}'`, { timeout: 15000 });
          return `${matchedRoom} lights turned ${action}`;
        } catch (e) {
          // Try fallback
          fs.writeFileSync('/tmp/homekit.scpt', fallbackScript);
          try {
            execSync('osascript /tmp/homekit.scpt', { timeout: 15000 });
            return `${matchedRoom} lights turned ${action}`;
          } catch (e2) {
            // Last resort: Use shortcuts run command
            execSync(`shortcuts run "${matchedRoom} ${action === 'on' ? 'On' : 'Off'}"`, { timeout: 15000 });
            return `${matchedRoom} lights turned ${action}`;
          }
        }
      } else if (action === 'brightness') {
        const brightness = parseInt(value) || 50;
        return `Brightness control requires a shortcut. Set ${matchedRoom} to ${brightness}%`;
      } else if (action === 'color') {
        return `Color control requires a shortcut. Set ${matchedRoom} to ${value}`;
      }
    }
    
    execSync(`osascript -e '${script.replace(/'/g, "'\"'\"'")}'`, { timeout: 15000 });
    return `HomeKit command executed: ${room} ${action}`;
  } catch (e) {
    return `HomeKit error: ${e.message}. Make sure you have shortcuts set up for light control, or try: "Turn ${room} ${action}" in the Shortcuts app.`;
  }
}

// ==================== STOCK/CRYPTO PRICES ====================
async function getStockPrice(symbol) {
  try {
    const upperSymbol = symbol.toUpperCase();
    
    // Crypto symbols - use Coinbase
    if (upperSymbol === 'BTC' || upperSymbol === 'BITCOIN') {
      const result = execSync(`curl -s "https://api.coinbase.com/v2/prices/BTC-USD/spot"`, { timeout: 10000 }).toString();
      const data = JSON.parse(result);
      const price = parseFloat(data.data.amount).toLocaleString('en-US', { style: 'currency', currency: 'USD' });
      return `BTC: ${price}`;
    } else if (upperSymbol === 'ETH' || upperSymbol === 'ETHEREUM') {
      const result = execSync(`curl -s "https://api.coinbase.com/v2/prices/ETH-USD/spot"`, { timeout: 10000 }).toString();
      const data = JSON.parse(result);
      const price = parseFloat(data.data.amount).toLocaleString('en-US', { style: 'currency', currency: 'USD' });
      return `ETH: ${price}`;
    }
    
    // Stocks - use Yahoo Finance with proper headers
    const result = execSync(`curl -s -A "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36" "https://query1.finance.yahoo.com/v8/finance/chart/${upperSymbol}"`, { timeout: 10000 }).toString();
    const data = JSON.parse(result);
    
    if (data.chart && data.chart.result && data.chart.result[0]) {
      const quote = data.chart.result[0].meta;
      const price = quote.regularMarketPrice.toLocaleString('en-US', { style: 'currency', currency: 'USD' });
      const change = ((quote.regularMarketPrice - quote.previousClose) / quote.previousClose * 100).toFixed(2);
      const direction = change >= 0 ? '📈' : '📉';
      
      let name = upperSymbol;
      if (upperSymbol === 'SPY') name = 'S&P 500 (SPY)';
      else if (upperSymbol === 'DIA') name = 'DOW (DIA)';
      
      return `${name}: ${price} ${direction} ${change >= 0 ? '+' : ''}${change}%`;
    }
    
    return `Could not find price for ${symbol}`;
  } catch (e) {
    return `Price lookup error: ${e.message}`;
  }
}

// ==================== PACKAGE TRACKING ====================
async function trackPackage(trackingNumber, carrier) {
  try {
    // Auto-detect carrier if not provided
    let detectedCarrier = carrier?.toUpperCase();
    
    if (!detectedCarrier) {
      if (/^1Z/.test(trackingNumber)) detectedCarrier = 'UPS';
      else if (/^\d{20,22}$/.test(trackingNumber)) detectedCarrier = 'USPS';
      else if (/^\d{12,15}$/.test(trackingNumber)) detectedCarrier = 'FEDEX';
      else if (/^TBA/.test(trackingNumber)) detectedCarrier = 'AMAZON';
      else detectedCarrier = 'UNKNOWN';
    }
    
    let url;
    switch (detectedCarrier) {
      case 'USPS':
        url = `https://tools.usps.com/go/TrackConfirmAction?tLabels=${trackingNumber}`;
        break;
      case 'UPS':
        url = `https://www.ups.com/track?tracknum=${trackingNumber}`;
        break;
      case 'FEDEX':
        url = `https://www.fedex.com/fedextrack/?trknbr=${trackingNumber}`;
        break;
      case 'AMAZON':
        url = `https://www.amazon.com/gp/your-account/order-history?ref=ppx_yo2ov_mob_b_asin_title`;
        break;
      default:
        url = `https://www.google.com/search?q=track+package+${trackingNumber}`;
    }
    
    // For now, return the tracking URL since scraping requires complex handling
    return `${detectedCarrier} Package: ${trackingNumber}\n\nTrack here: ${url}\n\nTip: For real-time status, I can set up USPS Informed Delivery or carrier apps.`;
    
  } catch (e) {
    return `Tracking error: ${e.message}`;
  }
}

// ==================== TRAVEL SEARCH (from v7) ====================
async function searchAirbnb(location, checkin, checkout, guests, bedrooms, bathrooms, petFriendly, hotTub, pool, superhost) {
  try {
    let url = `https://www.airbnb.com/s/${encodeURIComponent(location.replace(/,/g, '--').replace(/ /g, '-'))}/homes?`;
    const params = [];
    if (checkin) params.push(`checkin=${checkin}`);
    if (checkout) params.push(`checkout=${checkout}`);
    if (guests) params.push(`adults=${guests}`);
    if (bedrooms) params.push(`min_bedrooms=${bedrooms}`);
    if (bathrooms) params.push(`min_bathrooms=${bathrooms}`);
    if (petFriendly) params.push(`amenities%5B%5D=12`);
    if (hotTub) params.push(`amenities%5B%5D=25`);
    if (pool) params.push(`amenities%5B%5D=46`);
    if (superhost) params.push(`host_badge%5B%5D=superhost`);
    url += params.join('&');

    const ctx = await getBrowser();
    const page = await ctx.newPage();
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20000 });
    await page.waitForTimeout(2000);

    const listingUrls = await page.evaluate(() => {
      const links = [];
      document.querySelectorAll('a[href*="/rooms/"]').forEach(a => {
        const href = a.getAttribute('href');
        if (href) {
          const match = href.match(/\/rooms\/(\d+)/);
          if (match && !links.includes(match[1])) links.push(match[1]);
        }
      });
      return links.slice(0, 3);
    });
    await page.close();

    if (listingUrls.length === 0) return `No listings found. Try: ${url}`;

    let result = `Found Airbnb listings in ${location}:\n\n`;
    for (let i = 0; i < listingUrls.length; i++) {
      result += `${i + 1}. https://www.airbnb.com/rooms/${listingUrls[i]}\n`;
    }
    result += `\nFull search: ${url}`;
    return result;
  } catch (e) {
    return `Airbnb error: ${e.message}`;
  }
}

async function searchFlights(origin, destination, date, returnDate, passengers) {
  try {
    let url = `https://www.google.com/travel/flights?q=flights%20from%20${encodeURIComponent(origin)}%20to%20${encodeURIComponent(destination)}%20on%20${date}`;
    if (returnDate) url += `%20return%20${returnDate}`;
    return `Flight search: ${url}`;
  } catch (e) {
    return `Flight error: ${e.message}`;
  }
}

async function searchHotels(location, checkin, checkout, guests) {
  try {
    const url = `https://www.google.com/travel/hotels/${encodeURIComponent(location)}?q=${encodeURIComponent(location)}%20hotels&dates=${checkin},${checkout}`;
    return `Hotel search: ${url}`;
  } catch (e) {
    return `Hotel error: ${e.message}`;
  }
}

async function webSearch(query) {
  try {
    const ctx = await getBrowser();
    const page = await ctx.newPage();
    await page.goto(`https://www.google.com/search?q=${encodeURIComponent(query)}`, { waitUntil: 'domcontentloaded', timeout: 15000 });
    await page.waitForTimeout(1500);
    
    const results = await page.evaluate(() => {
      const items = [];
      document.querySelectorAll('.g').forEach((r, i) => {
        if (i < 5) {
          const title = r.querySelector('h3');
          const snippet = r.querySelector('.VwiC3b');
          if (title) items.push({ title: title.textContent, snippet: snippet ? snippet.textContent : '' });
        }
      });
      return items;
    });
    await page.close();
    
    if (results.length === 0) return 'No results found.';
    let output = `Search results for "${query}":\n\n`;
    results.forEach((r, i) => output += `${i + 1}. ${r.title}\n   ${r.snippet}\n\n`);
    return output;
  } catch (e) {
    return `Search error: ${e.message}`;
  }
}

// ==================== TOOL EXECUTION ====================
async function executeTool(name, input, tier) {
  const requiredTier = TOOL_TIERS[name] || 4;
  if (tier.level > requiredTier) {
    return `Access denied. Requires ${requiredTier <= 1 ? 'Admin' : requiredTier <= 2 ? 'Family' : 'Trusted'} access. Your tier: ${tier.name}`;
  }
  
  try {
    switch (name) {
      // Admin tools
      case 'run_bash': return runBash(input.command, input.confirm_destructive);
      case 'write_file': return writeFile(input.path, input.content);
      case 'read_file': return readFile(input.path);
      case 'delete_file': return deleteFile(input.path, input.confirm);
      case 'system_info': return getSystemInfo(input.type);
      case 'screen_capture': return screenCapture(input.recipient);
      case 'send_email': return sendEmail(input.to, input.subject, input.body);
      
      // Family tools
      case 'homekit_control': return homekitControl(input.room, input.action, input.value);
      case 'create_reminder':
        runAppleScript(`tell application "Reminders" to tell list "${input.list || 'Reminders'}" to make new reminder with properties {name:"${(input.title || '').replace(/"/g, '')}"}`);
        return 'Created reminder: ' + input.title;
      case 'create_note':
        runAppleScript(`tell application "Notes" to make new note at folder "Notes" with properties {name:"${(input.title || '').replace(/"/g, '')}", body:"${(input.body || '').replace(/"/g, '')}"}`);
        return 'Created note: ' + input.title;
      case 'set_timer':
        setTimeout(() => { runAppleScript(`display notification "Timer: ${input.label || 'Time is up!'}" with title "Timer"`); }, (input.minutes || 1) * 60 * 1000);
        return `Timer set for ${input.minutes} minutes`;
      case 'run_shortcut':
        execSync(`shortcuts run "${input.name}"`, {timeout: 30000});
        return 'Ran shortcut: ' + input.name;
      case 'control_music':
        runAppleScript('tell application "Music" to ' + input.action);
        return 'Music: ' + input.action;
      case 'set_volume':
        execSync(`osascript -e "set volume output volume ${input.level}"`);
        return 'Volume set to ' + input.level;
      case 'open_app':
        execSync(`open -a "${input.name}"`);
        return 'Opened ' + input.name;
      case 'create_calendar_event':
        return 'Calendar event creation requires Shortcuts integration';
      
      // Trusted tools
      case 'get_reminders':
        return runAppleScript(`tell application "Reminders" to get name of reminders of list "${input.list || 'Reminders'}" whose completed is false`) || 'No reminders';
      case 'get_calendar_events':
        return runAppleScript('tell application "Calendar" to get summary of events of calendars whose start date >= (current date) and start date < ((current date) + 1 * days)') || 'No events today';
      case 'search_files':
        return execSync(`mdfind "${input.query}" | head -10`, {timeout: 10000}).toString().trim() || 'No files found';
      case 'search_airbnb':
        return await searchAirbnb(input.location, input.checkin, input.checkout, input.guests, input.bedrooms, input.bathrooms, input.pet_friendly, input.hot_tub, input.pool, input.superhost);
      case 'search_flights':
        return await searchFlights(input.origin, input.destination, input.date, input.return_date, input.passengers);
      case 'search_hotels':
        return await searchHotels(input.location, input.checkin, input.checkout, input.guests);
      case 'get_stock_price':
        return await getStockPrice(input.symbol);
      case 'track_package':
        return await trackPackage(input.tracking_number, input.carrier);
      
      // Guest tools
      case 'get_weather':
        return execSync(`curl -s "wttr.in/${encodeURIComponent(input.location)}?format=3"`, {timeout: 10000}).toString().trim();
      case 'calculate':
        const safe = (input.expression || '').replace(/[^0-9+\-*/().%\s]/g, '');
        return input.expression + ' = ' + eval(safe);
      case 'get_date_time':
        return new Date().toString();
      case 'web_search':
        return await webSearch(input.query);
      
      default:
        return 'Unknown tool: ' + name;
    }
  } catch (e) {
    return 'Tool error: ' + e.message;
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

async function askClaude(chatId, userMessage, senderNumber) {
  const tier = getTierForNumber(senderNumber);
  console.log(`[${tier.name}] ${senderNumber}: ${userMessage.substring(0, 50)}...`);
  
  const availableTools = getToolsForTier(tier.level);
  const injectPrompt = getInjectPrompt(tier, senderNumber);
  
  if (!conversationHistory.has(chatId)) conversationHistory.set(chatId, []);
  const history = conversationHistory.get(chatId);
  const cleanHistory = history.filter(m => 
    (m.role === 'user' && typeof m.content === 'string') ||
    (m.role === 'assistant' && typeof m.content === 'string')
  );
  while (cleanHistory.length > 10) cleanHistory.shift();
  cleanHistory.push({ role: 'user', content: userMessage });

  try {
    let response = await client.messages.create({
      model: 'claude-sonnet-4-20250514',
      max_tokens: 2048,
      system: `You are Pangserve, a powerful personal AI assistant running on Ryans Mac Mini. You can control smart home devices, send emails, take screenshots, track packages, get stock prices, and much more. Be concise and helpful. No quotes or apostrophes in responses.

${injectPrompt}

Available tools: ${availableTools.map(t => t.name).join(', ')}`,
      tools: availableTools,
      messages: cleanHistory
    });

    let maxIterations = 5;
    while (response.stop_reason === 'tool_use' && maxIterations > 0) {
      maxIterations--;
      const toolUse = response.content.find(b => b.type === 'tool_use');
      if (toolUse) {
        console.log(`  Tool: ${toolUse.name}`);
        const result = await executeTool(toolUse.name, toolUse.input, tier);
        logCommand(senderNumber, tier, toolUse.name, toolUse.input, result);
        console.log(`  Result: ${String(result).substring(0, 80)}...`);
        
        const toolMessages = [
          ...cleanHistory,
          { role: 'assistant', content: response.content },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUse.id, content: String(result) }] }
        ];

        response = await client.messages.create({
          model: 'claude-sonnet-4-20250514',
          max_tokens: 2048,
          system: `You are Pangserve. Be concise. No quotes or apostrophes.\n\n${injectPrompt}`,
          tools: availableTools,
          messages: toolMessages
        });
      } else break;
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
        const senderNumber = msg.sender || chatId;
        const reply = await askClaude(chatId, msg.text, senderNumber);
        sendMessage(chatId, reply);
      }
    }
  } catch (error) {
    console.error('Process error:', error.message);
  }
}

async function initialize() {
  console.log('Starting browser...');
  await getBrowser();
  console.log('Browser ready.');
  
  if (!fs.existsSync(LOG_FILE)) fs.writeFileSync(LOG_FILE, '');
  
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
  console.log('');
  console.log('╔═══════════════════════════════════════════════════════╗');
  console.log('║     Claude iMessage Assistant v8.1 - Full Control     ║');
  console.log('╚═══════════════════════════════════════════════════════╝');
  console.log('');
  console.log('TIERS:');
  console.log('  👑 Admin: +16174166716, rneck79@gmail.com (Ryan)');
  console.log('  👨‍👩‍👧‍👦 Family: Jaime, Jacob');
  console.log('  🤝 Trusted: Dad');
  console.log('  👤 Guest: Everyone else');
  console.log('');
  console.log('FEATURES:');
  console.log('  • HomeKit (19 rooms, 80+ lights)');
  console.log('  • Stock/Crypto (BTC, ETH, SPY, DIA)');
  console.log('  • Package tracking (USPS, UPS, FedEx, Amazon)');
  console.log('  • Screen capture & Email');
  console.log('  • Full bash & file control (Admin)');
  console.log('  • Travel search, Reminders, Calendar, Music');
  console.log('');
  await initialize();
  console.log('Listening for messages...');
  console.log('');
  setInterval(processMessages, POLL_INTERVAL);
}

process.on('SIGINT', async () => {
  console.log('\nShutting down...');
  if (browser) await browser.close();
  process.exit();
});

main();
