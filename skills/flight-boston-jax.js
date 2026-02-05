import { chromium } from 'playwright';

async function searchFlights() {
  console.log('Searching: BOS -> JAX flights, May 18-23 2025');
  
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    viewport: { width: 1920, height: 1080 }
  });
  const page = await context.newPage();
  
  // Start at Google Flights main page
  await page.goto('https://www.google.com/travel/flights', { timeout: 60000 });
  await page.waitForTimeout(3000);
  
  // Find and click "Where to?" 
  console.log('Setting destination...');
  await page.click('div[aria-label="Where to? "], input[placeholder="Where to?"]').catch(async () => {
    // Try clicking text
    await page.click('text="Where to?"');
  });
  await page.waitForTimeout(500);
  
  // Type JAX (airport code for Jacksonville International)
  await page.keyboard.type('JAX Jacksonville International', { delay: 80 });
  await page.waitForTimeout(2000);
  
  // Select first result (should be JAX)
  await page.keyboard.press('ArrowDown');
  await page.waitForTimeout(200);
  await page.keyboard.press('Enter');
  await page.waitForTimeout(1500);
  
  await page.screenshot({ path: '/tmp/flight-step1.png' });
  console.log('Destination set');
  
  // Click on departure date
  console.log('Setting dates...');
  await page.click('input[placeholder="Departure"], [aria-label*="Departure date"]').catch(async () => {
    await page.click('text="Departure"');
  });
  await page.waitForTimeout(1500);
  
  // Navigate to May 2025 (need to click Next several times)
  for (let i = 0; i < 4; i++) {
    await page.click('button[aria-label="Next"], [jsname="W8mBrd"]').catch(() => {});
    await page.waitForTimeout(400);
  }
  
  await page.screenshot({ path: '/tmp/flight-step2.png' });
  
  // Click May 18
  console.log('Clicking May 18...');
  await page.click('[aria-label*="May 18"], [data-iso="2025-05-18"]').catch(async () => {
    // Try finding by text in calendar
    const cells = await page.$$('td, div[role="gridcell"]');
    for (const cell of cells) {
      const text = await cell.textContent();
      if (text?.trim() === '18') {
        await cell.click();
        break;
      }
    }
  });
  await page.waitForTimeout(500);
  
  // Click May 23
  console.log('Clicking May 23...');
  await page.click('[aria-label*="May 23"], [data-iso="2025-05-23"]').catch(async () => {
    const cells = await page.$$('td, div[role="gridcell"]');
    for (const cell of cells) {
      const text = await cell.textContent();
      if (text?.trim() === '23') {
        await cell.click();
        break;
      }
    }
  });
  await page.waitForTimeout(500);
  
  await page.screenshot({ path: '/tmp/flight-step3.png' });
  
  // Click Done
  console.log('Clicking Done...');
  await page.click('button:has-text("Done")').catch(() => {});
  await page.waitForTimeout(1500);
  
  // Click Search/Explore
  console.log('Searching...');
  await page.click('button:has-text("Search"), button:has-text("Explore")').catch(() => {});
  
  // Wait for results
  await page.waitForTimeout(12000);
  await page.screenshot({ path: '/tmp/flight-results.png', fullPage: true });
  console.log('Screenshot saved: /tmp/flight-results.png');
  
  // Get page content
  const text = await page.evaluate(() => document.body.innerText);
  
  // Extract prices
  const prices = text.match(/\$\d{1,3}(?:,\d{3})?/g) || [];
  console.log('\nPrices found:', [...new Set(prices)].slice(0, 20).join(', '));
  
  // Get flight info lines
  const lines = text.split('\n').filter(l => 
    (l.includes('$') || l.includes('stop') || l.includes('hr ') || l.includes('Nonstop') || 
     l.match(/\d+:\d+\s*(AM|PM)/i)) && 
    l.length > 3 && l.length < 200
  );
  
  console.log('\n=== Flight options ===');
  lines.slice(0, 40).forEach(l => console.log('  ' + l));
  
  console.log('\nFinal URL:', page.url());
  await browser.close();
}

searchFlights().catch(e => console.error('Error:', e.message));
