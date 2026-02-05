const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const PRICE_HISTORY_FILE = '/Users/mini/claude-assistant/data/monitor-price-history.json';
const ALERT_CONFIG_FILE = '/Users/mini/claude-assistant/data/monitor-alert-config.json';

// Default config - Jacob wants 35+ curved OLED 240Hz with big discounts
const DEFAULT_CONFIG = {
  watchList: [], // specific SKUs/URLs to watch
  searchCriteria: {
    minSize: 34,
    refreshRate: '240Hz',
    displayType: 'OLED',
    curved: true
  },
  alertThresholds: {
    minDiscountPercent: 20, // alert when discount is 20%+ off
    bigDealPercent: 40,     // flag as BIG DEAL when 40%+ off
    priceDropAmount: 100    // alert when price drops $100+ from last check
  },
  // Who to notify
  notifyPhone: '+16174166716', // Ryan group chat
  notifyConversation: '1b0e49d29e154a8285686766f9b7690c'
};

function loadPriceHistory() {
  try {
    if (fs.existsSync(PRICE_HISTORY_FILE)) {
      return JSON.parse(fs.readFileSync(PRICE_HISTORY_FILE, 'utf8'));
    }
  } catch (e) {}
  return { monitors: {}, lastCheck: null };
}

function savePriceHistory(data) {
  const dir = path.dirname(PRICE_HISTORY_FILE);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(PRICE_HISTORY_FILE, JSON.stringify(data, null, 2));
}

function loadConfig() {
  try {
    if (fs.existsSync(ALERT_CONFIG_FILE)) {
      return JSON.parse(fs.readFileSync(ALERT_CONFIG_FILE, 'utf8'));
    }
  } catch (e) {}
  return DEFAULT_CONFIG;
}

function saveConfig(config) {
  const dir = path.dirname(ALERT_CONFIG_FILE);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(ALERT_CONFIG_FILE, JSON.stringify(config, null, 2));
}

async function scrapeMonitorPrices() {
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    viewport: { width: 1920, height: 1080 }
  });
  const page = await context.newPage();

  // Search for curved OLED 240Hz monitors on Best Buy
  const urls = [
    // Curved + OLED + 240Hz
    'https://www.bestbuy.com/site/searchpage.jsp?_dyncharset=UTF-8&browsedCategory=pcmcat374100050018&id=pcat17071&iht=n&ks=960&list=y&qp=displaytype_facet%3DDisplay+Type~OLED%5Escreenrefreshrate_facet%3DRefresh+Rate~240Hz&sc=Global&st=pcmcat374100050018_categoryid$pcmcat143700050048&type=page&usc=All+Categories',
    // OLED gaming monitors
    'https://www.bestbuy.com/site/searchpage.jsp?browsedCategory=pcmcat304600050011&id=pcat17071&qp=displaytype_facet%3DDisplay+Type~OLED%5Escreenrefreshrate_facet%3DRefresh+Rate~240Hz&st=categoryid$pcmcat304600050011'
  ];

  const allMonitors = [];

  for (const url of urls) {
    try {
      console.log('Scraping:', url.substring(0, 80) + '...');
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.waitForTimeout(8000);

      const monitors = await page.evaluate(() => {
        const results = [];
        const skuItems = document.querySelectorAll('.sku-item');

        skuItems.forEach(item => {
          const nameEl = item.querySelector('.sku-title a, .sku-header a, h4 a');
          const priceEl = item.querySelector('[data-testid="customer-price"] span, .priceView-customer-price span, .priceView-hero-price span');
          const savingsEl = item.querySelector('.pricing-price__savings, [data-testid="savings-price"]');
          const wasEl = item.querySelector('.pricing-price__regular-price, [data-testid="was-price"]');
          const skuEl = item.querySelector('[data-sku-id]');

          if (nameEl) {
            results.push({
              name: nameEl.textContent.trim(),
              href: nameEl.getAttribute('href'),
              price: priceEl ? priceEl.textContent.trim() : '',
              savings: savingsEl ? savingsEl.textContent.trim() : '',
              wasPrice: wasEl ? wasEl.textContent.trim() : '',
              sku: skuEl ? skuEl.getAttribute('data-sku-id') : ''
            });
          }
        });

        // Fallback text parsing
        if (results.length === 0) {
          const allText = document.body.innerText;
          const lines = allText.split('\n').filter(l => l.trim());
          let current = null;

          for (let i = 0; i < lines.length; i++) {
            const line = lines[i].trim();

            if ((line.includes('OLED') || line.includes('Monitor')) &&
                (line.includes('Hz') || line.includes('Curved') || line.includes('"')) &&
                line.length > 20 && line.length < 300) {
              if (current && current.price) results.push(current);
              current = { name: line };
            }

            if (current) {
              const priceMatch = line.match(/^\$[\d,]+\.?\d*/);
              if (priceMatch && !current.price) current.price = priceMatch[0];
              if (line.includes('Save') && line.includes('$')) current.savings = line;
              if (line.includes('Was') && line.includes('$')) current.wasPrice = line;
            }
          }
          if (current && current.price) results.push(current);
        }

        return results;
      });

      monitors.forEach(m => {
        m.url = m.href ? (m.href.startsWith('http') ? m.href : 'https://www.bestbuy.com' + m.href) : '';
        allMonitors.push(m);
      });
    } catch (e) {
      console.error('Error scraping URL:', e.message);
    }
  }

  await browser.close();
  return allMonitors;
}

function parsePrice(priceStr) {
  if (!priceStr) return null;
  const match = priceStr.match(/\$([\d,]+\.?\d*)/);
  return match ? parseFloat(match[1].replace(',', '')) : null;
}

function checkForAlerts(monitors, history, config) {
  const alerts = [];
  const thresholds = config.alertThresholds;

  monitors.forEach(m => {
    const currentPrice = parsePrice(m.price);
    const wasPrice = parsePrice(m.wasPrice);
    const key = m.sku || m.name;

    if (!currentPrice) return;

    // Check discount from original/was price
    if (wasPrice && wasPrice > currentPrice) {
      const discountPct = Math.round((1 - currentPrice / wasPrice) * 100);
      const discountAmt = wasPrice - currentPrice;

      m.discountPercent = discountPct;
      m.discountAmount = discountAmt;

      if (discountPct >= thresholds.bigDealPercent) {
        alerts.push({
          type: 'BIG_DEAL',
          monitor: m,
          message: `BIG DEAL! ${m.name} - ${discountPct}% off ($${discountAmt} savings!) Now $${currentPrice}, was $${wasPrice}`
        });
      } else if (discountPct >= thresholds.minDiscountPercent) {
        alerts.push({
          type: 'DISCOUNT',
          monitor: m,
          message: `Deal: ${m.name} - ${discountPct}% off ($${discountAmt} savings) Now $${currentPrice}`
        });
      }
    }

    // Check price drop from last check
    if (history.monitors[key]) {
      const lastPrice = history.monitors[key].lastPrice;
      if (lastPrice && currentPrice < lastPrice) {
        const drop = lastPrice - currentPrice;
        if (drop >= thresholds.priceDropAmount) {
          alerts.push({
            type: 'PRICE_DROP',
            monitor: m,
            message: `Price Drop! ${m.name} dropped $${drop} (from $${lastPrice} to $${currentPrice})`
          });
        }
      }
    }

    // Update history
    if (!history.monitors[key]) history.monitors[key] = { prices: [] };
    history.monitors[key].lastPrice = currentPrice;
    history.monitors[key].prices.push({ price: currentPrice, date: new Date().toISOString() });
    history.monitors[key].name = m.name;
    history.monitors[key].url = m.url;
  });

  history.lastCheck = new Date().toISOString();
  return alerts;
}

function sendAlert(message, config) {
  try {
    // Use sendMessage.sh to notify the group chat
    const sanitized = message.replace(/['"]/g, '');
    execSync(`/Users/mini/claude-assistant/sendMessage.sh "${config.notifyConversation}" "${sanitized}"`, {
      timeout: 30000
    });
    console.log('Alert sent:', message.substring(0, 100));
  } catch (e) {
    console.error('Failed to send alert:', e.message);
  }
}

async function runPriceCheck() {
  console.log('=== Monitor Price Alert Check ===');
  console.log('Time:', new Date().toISOString());

  const config = loadConfig();
  const history = loadPriceHistory();

  console.log('Scraping Best Buy...');
  const monitors = await scrapeMonitorPrices();
  console.log(`Found ${monitors.length} monitors`);

  const alerts = checkForAlerts(monitors, history, config);
  savePriceHistory(history);

  console.log(`\n${alerts.length} alerts triggered:`);
  alerts.forEach(a => console.log(`  [${a.type}] ${a.message}`));

  return { monitors, alerts, history };
}

// CLI execution
if (require.main === module) {
  const cmd = process.argv[2];

  if (cmd === 'check') {
    // Just check prices, dont send alerts
    runPriceCheck().then(result => {
      console.log(JSON.stringify(result, null, 2));
    });
  } else if (cmd === 'alert') {
    // Check prices AND send alerts if thresholds are met
    runPriceCheck().then(result => {
      const config = loadConfig();
      if (result.alerts.length > 0) {
        result.alerts.forEach(a => sendAlert(a.message, config));
      } else {
        console.log('No alerts to send - no deals meeting threshold found.');
      }
    });
  } else if (cmd === 'setup') {
    // Save default config
    saveConfig(DEFAULT_CONFIG);
    console.log('Config saved to', ALERT_CONFIG_FILE);
    console.log(JSON.stringify(DEFAULT_CONFIG, null, 2));
  } else {
    console.log('Usage:');
    console.log('  node monitor-price-alert.cjs check   - Check prices (no alerts)');
    console.log('  node monitor-price-alert.cjs alert   - Check prices and send alerts');
    console.log('  node monitor-price-alert.cjs setup   - Initialize config file');
  }
}

module.exports = { runPriceCheck, scrapeMonitorPrices, loadConfig, saveConfig };
