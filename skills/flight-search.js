#!/usr/bin/env node

import { chromium } from 'playwright';

async function searchFlights(options) {
  const { from, to, departDate, returnDate, passengers = 2 } = options;

  console.log(`Searching flights: ${from} -> ${to}, ${departDate} to ${returnDate}`);

  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox']
  });

  const context = await browser.newContext({
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    viewport: { width: 1920, height: 1080 }
  });

  const page = await context.newPage();

  // Create unique screenshot filename based on dates
  const screenshotFile = `/tmp/flights-${departDate}-to-${returnDate}.png`;

  try {
    console.log('Loading Google Flights...');
    await page.goto('https://www.google.com/travel/flights', { waitUntil: 'networkidle', timeout: 60000 });

    // Handle "Proceed anyway" button if present (browser upgrade warning)
    try {
      const proceedButton = page.locator('text=Proceed anyway');
      if (await proceedButton.isVisible({ timeout: 3000 })) {
        console.log('Clicking "Proceed anyway" button...');
        await proceedButton.click();
        await page.waitForTimeout(3000);
      }
    } catch (e) {
      // Button not present, continue
    }

    await page.waitForTimeout(2000);

    // Click on the "Where from?" field and clear it, then type origin
    console.log('Entering origin airport...');
    const originInput = page.locator('input[placeholder="Where from?"], input[aria-label*="Where from"]').first();
    await originInput.click();
    await page.waitForTimeout(500);
    await originInput.fill(from);
    await page.waitForTimeout(1500);
    // Select from dropdown
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await page.waitForTimeout(1000);

    // Click on "Where to?" and enter destination
    console.log('Entering destination airport...');
    const destInput = page.locator('input[placeholder="Where to?"], input[aria-label*="Where to"]').first();
    await destInput.click();
    await page.waitForTimeout(500);
    await destInput.fill(to);
    await page.waitForTimeout(1500);
    // Select from dropdown
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('Enter');
    await page.waitForTimeout(1000);

    // Click on Departure date field
    console.log('Setting departure date...');
    const departureDateField = page.locator('input[placeholder="Departure"], input[aria-label*="Departure"]').first();
    await departureDateField.click();
    await page.waitForTimeout(1000);

    // Type the departure date
    await page.keyboard.type(departDate);
    await page.waitForTimeout(500);
    await page.keyboard.press('Enter');
    await page.waitForTimeout(1000);

    // Handle return date - wait for return date input to be active
    console.log('Setting return date...');
    await page.keyboard.type(returnDate);
    await page.waitForTimeout(500);
    await page.keyboard.press('Enter');
    await page.waitForTimeout(1000);

    // Click Done button if present
    try {
      const doneButton = page.locator('button:has-text("Done")').first();
      if (await doneButton.isVisible({ timeout: 2000 })) {
        await doneButton.click();
        await page.waitForTimeout(1000);
      }
    } catch (e) {
      // Done button not present
    }

    // Click Search/Explore button
    console.log('Clicking search...');
    const searchButton = page.locator('button:has-text("Search"), button:has-text("Explore")').first();
    await searchButton.click();

    // Wait for results to load
    console.log('Waiting for results...');
    await page.waitForTimeout(8000);

    // Take screenshot
    await page.screenshot({ path: screenshotFile, fullPage: false });
    console.log(`Screenshot saved to ${screenshotFile}`);

    // Get the final URL
    const finalUrl = page.url();
    console.log(`Final URL: ${finalUrl}`);

    // Extract flight data
    const pageData = await page.evaluate(() => {
      const results = [];
      const prices = [];

      // Look for price elements
      document.querySelectorAll('span, div').forEach(el => {
        const text = el.innerText?.trim();
        if (text && /^\$\d{1,3}(,\d{3})*$/.test(text)) {
          if (!prices.includes(text)) {
            prices.push(text);
          }
        }
      });

      // Look for flight result cards
      const possibleSelectors = [
        '[data-ved] li',
        '.pIav2d',
        '.Rk10dc',
        '[role="listitem"]',
        'ul li'
      ];

      for (const selector of possibleSelectors) {
        document.querySelectorAll(selector).forEach(el => {
          const text = el.innerText?.trim();
          if (text && text.includes('$') && text.length > 30 && text.length < 600) {
            const cleanText = text.replace(/\n+/g, ' | ').replace(/\s+/g, ' ');
            if (!results.includes(cleanText)) {
              results.push(cleanText);
            }
          }
        });
      }

      // Get page title
      const title = document.title;
      const bodyText = document.body.innerText.substring(0, 5000);

      return {
        results: results.slice(0, 20),
        prices: [...new Set(prices)].slice(0, 15),
        title,
        bodyTextPreview: bodyText.substring(0, 3000)
      };
    });

    console.log('\n=== Page Title ===');
    console.log(pageData.title);

    console.log('\n=== Prices Found ===');
    console.log(pageData.prices.length > 0 ? pageData.prices.join(', ') : 'No prices extracted');

    if (pageData.results.length > 0) {
      console.log('\n=== Flight Results ===');
      pageData.results.forEach((r, i) => {
        console.log(`\n${i + 1}. ${r.substring(0, 300)}`);
      });
    } else {
      console.log('\n=== Page Preview ===');
      const lines = pageData.bodyTextPreview.split('\n').filter(l =>
        l.includes('$') || l.includes('hr') || l.includes('stop') ||
        l.includes('AM') || l.includes('PM') || l.includes('nonstop')
      );
      console.log(lines.slice(0, 30).join('\n'));
    }

    console.log('\n=== Direct Link ===');
    console.log(finalUrl);

    return { ...pageData, finalUrl };

  } catch (error) {
    console.error('Error:', error.message);
    await page.screenshot({ path: `/tmp/flights-error-${departDate}.png`, fullPage: false });
    console.log(`Error screenshot saved to /tmp/flights-error-${departDate}.png`);
    throw error;
  } finally {
    await browser.close();
  }
}

// Parse command line args
const args = process.argv.slice(2);
const options = {
  from: 'BOS',
  to: 'JAX',
  departDate: '2025-05-19',
  returnDate: '2025-05-27',
  passengers: 2
};

for (let i = 0; i < args.length; i++) {
  if (args[i] === '--from') options.from = args[++i];
  if (args[i] === '--to') options.to = args[++i];
  if (args[i] === '--depart') options.departDate = args[++i];
  if (args[i] === '--return') options.returnDate = args[++i];
  if (args[i] === '--passengers') options.passengers = parseInt(args[++i]);
}

searchFlights(options)
  .then(() => console.log('\n=== DONE ==='))
  .catch(err => {
    console.error('Failed:', err);
    process.exit(1);
  });
