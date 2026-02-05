#!/usr/bin/env node

import { chromium } from 'playwright';

// Airport codes mapping
const airportCodes = {
  'boston': 'BOS',
  'jacksonville': 'JAX',
  'new york': 'JFK',
  'los angeles': 'LAX',
  'chicago': 'ORD',
  'miami': 'MIA',
  'atlanta': 'ATL',
  'denver': 'DEN',
  'seattle': 'SEA',
  'san francisco': 'SFO',
  'orlando': 'MCO',
  'las vegas': 'LAS',
  'phoenix': 'PHX',
  'dallas': 'DFW',
  'houston': 'IAH'
};

function getAirportCode(city) {
  const lower = city.toLowerCase();
  return airportCodes[lower] || city.toUpperCase();
}

async function searchFlights(options) {
  const { from, to, departDate, returnDate } = options;

  const fromCode = getAirportCode(from);
  const toCode = getAirportCode(to);

  console.log(`Searching flights: ${from} (${fromCode}) -> ${to} (${toCode})`);
  console.log(`Dates: ${departDate} to ${returnDate}`);

  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox']
  });

  const context = await browser.newContext({
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    viewport: { width: 1920, height: 1080 }
  });

  const page = await context.newPage();

  try {
    // Go to Google Flights
    await page.goto('https://www.google.com/travel/flights', { waitUntil: 'networkidle', timeout: 60000 });
    await page.waitForTimeout(3000);

    // Screenshot initial state
    await page.screenshot({ path: '/tmp/flights-1-initial.png' });

    // Click on destination field - look for "Where to?" placeholder
    console.log('Looking for destination input...');

    // Find the destination input by looking for the "Where to?" text
    const destInput = await page.$('input[placeholder="Where to?"]');
    if (destInput) {
      console.log('Found destination input, clicking...');
      await destInput.click();
    } else {
      // Try clicking the "Where to?" div
      console.log('Trying to find Where to div...');
      await page.click('div:has-text("Where to?"):not(:has(div:has-text("Where to?")))');
    }
    await page.waitForTimeout(1000);

    // Type destination
    console.log(`Typing destination: ${toCode}...`);
    await page.keyboard.type(toCode, { delay: 150 });
    await page.waitForTimeout(2000);

    // Screenshot after typing destination
    await page.screenshot({ path: '/tmp/flights-2-typed-dest.png' });

    // Click the first suggestion from dropdown (should be the airport)
    console.log('Looking for airport suggestion...');
    try {
      // Try to find the suggestion list item
      await page.click('li[role="option"]:first-child', { timeout: 5000 });
    } catch (e) {
      console.log('Trying alternative selector for suggestion...');
      // Press down arrow and enter to select first suggestion
      await page.keyboard.press('ArrowDown');
      await page.waitForTimeout(300);
      await page.keyboard.press('Enter');
    }
    await page.waitForTimeout(1500);

    // Screenshot after selecting destination
    await page.screenshot({ path: '/tmp/flights-3-selected-dest.png' });

    // Now click on the date field
    console.log('Looking for date field...');

    // The date inputs usually say "Departure" or show date
    try {
      await page.click('input[placeholder="Departure"]', { timeout: 3000 });
    } catch (e) {
      // Try clicking the date container
      await page.click('[data-placeholder="Departure"], [aria-label*="Departure"]');
    }
    await page.waitForTimeout(1000);

    // Screenshot after clicking dates
    await page.screenshot({ path: '/tmp/flights-4-date-picker.png' });

    // Parse dates
    const [year, month, day] = departDate.split('-');
    const [rYear, rMonth, rDay] = returnDate.split('-');
    const monthNames = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

    // Navigate to the correct month if needed
    const targetMonth = monthNames[parseInt(month) - 1];
    console.log(`Looking for ${targetMonth}...`);

    // Click through months until we see the right one
    for (let i = 0; i < 8; i++) {
      const calText = await page.textContent('.DPvwYc, [role="grid"], .whHWgb');
      if (calText && calText.includes(targetMonth)) {
        break;
      }
      try {
        await page.click('button[aria-label="Next month"], [aria-label="Next"]', { timeout: 2000 });
      } catch (e) {
        // Try clicking the next arrow
        await page.click('.TcYTU [jsname="W8mBrd"]');
      }
      await page.waitForTimeout(500);
    }

    // Click the departure date - May 19
    console.log(`Clicking departure date: ${targetMonth} ${parseInt(day)}...`);
    await page.click(`[aria-label*="${targetMonth} ${parseInt(day)}, ${year}"], [data-iso="${departDate}"]`);
    await page.waitForTimeout(500);

    // Click the return date - May 27
    const returnMonth = monthNames[parseInt(rMonth) - 1];
    console.log(`Clicking return date: ${returnMonth} ${parseInt(rDay)}...`);
    await page.click(`[aria-label*="${returnMonth} ${parseInt(rDay)}, ${rYear}"], [data-iso="${returnDate}"]`);
    await page.waitForTimeout(500);

    // Screenshot after selecting dates
    await page.screenshot({ path: '/tmp/flights-5-dates-selected.png' });

    // Click Done button - it should be visible now
    console.log('Clicking Done...');
    await page.click('button:has-text("Done"):visible', { timeout: 5000 });
    await page.waitForTimeout(1000);

    // Screenshot after Done
    await page.screenshot({ path: '/tmp/flights-6-after-done.png' });

    // Click Search/Explore button
    console.log('Clicking Search...');
    try {
      await page.click('button:has-text("Search")', { timeout: 3000 });
    } catch (e) {
      await page.click('button:has-text("Explore")');
    }

    // Wait for results to load
    console.log('Waiting for flight results...');
    await page.waitForTimeout(12000);

    // Screenshot results
    await page.screenshot({ path: '/tmp/flights-search.png', fullPage: true });
    console.log('Screenshot saved to /tmp/flights-search.png');

    // Get the final URL
    const finalUrl = page.url();
    console.log(`\n=== Direct Link ===\n${finalUrl}`);

    // Extract flight data
    const flightData = await page.evaluate(() => {
      const flights = [];
      const allText = document.body.innerText;

      // Look for flight cards with prices
      const listItems = document.querySelectorAll('[role="listitem"], li, .pIav2d, .Rk10dc, [jsname="W8mBrd"]');
      const flightTexts = [];

      listItems.forEach(item => {
        const text = item.innerText;
        if (text.includes('$') && text.length > 30 && text.length < 600) {
          flightTexts.push(text.replace(/\n/g, ' | ').substring(0, 500));
        }
      });

      // Also try to get prices directly
      const priceRegex = /\$\d{1,3}(?:,\d{3})*(?:\s|round trip|$)/gi;
      const prices = allText.match(priceRegex) || [];

      return {
        prices: [...new Set(prices)].slice(0, 20),
        flightTexts: flightTexts.slice(0, 20),
        pageTitle: document.title,
        finalUrl: window.location.href
      };
    });

    console.log('\n=== Page Title ===');
    console.log(flightData.pageTitle);

    console.log('\n=== Prices Found ===');
    console.log(flightData.prices.join(', '));

    if (flightData.flightTexts.length > 0) {
      console.log('\n=== Flight Options ===');
      flightData.flightTexts.forEach((text, i) => {
        console.log(`\n--- Option ${i + 1} ---`);
        console.log(text);
      });
    }

    return flightData;

  } catch (error) {
    console.error('Error during search:', error.message);
    await page.screenshot({ path: '/tmp/flights-error.png', fullPage: false });
    console.log('Error screenshot saved to /tmp/flights-error.png');
    throw error;
  } finally {
    await browser.close();
  }
}

// Parse command line args
const args = process.argv.slice(2);
const options = {
  from: 'Boston',
  to: 'Jacksonville',
  departDate: '2025-05-19',
  returnDate: '2025-05-27'
};

for (let i = 0; i < args.length; i++) {
  if (args[i] === '--from') options.from = args[++i];
  if (args[i] === '--to') options.to = args[++i];
  if (args[i] === '--depart') options.departDate = args[++i];
  if (args[i] === '--return') options.returnDate = args[++i];
}

searchFlights(options)
  .then(result => {
    console.log('\n=== SEARCH COMPLETE ===');
  })
  .catch(err => {
    console.error('Search failed:', err);
    process.exit(1);
  });
