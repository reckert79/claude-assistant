#!/usr/bin/env node
const { chromium } = require('playwright');

async function searchFlights() {
  const browser = await chromium.launch({
    headless: true,
    args: ['--disable-blink-features=AutomationControlled']
  });
  const context = await browser.newContext({
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
    viewport: { width: 1920, height: 1080 }
  });

  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
  });

  const page = await context.newPage();

  // Search for May 2026 with 4 passengers (3 adults + 1 child)
  // Modified URL to include passenger count
  const searchUrl = 'https://www.google.com/travel/flights/search?tfs=CBwQAhoeEgoyMDI2LTA1LTIwagcIARIDQk9TcgcIARIDSkFYGh4SCjIwMjYtMDUtMjdqBwgBEgNKQVhyBwgBEgNCT1NCAQRIAXABggELCP___________wFAAQ&hl=en&gl=us&curr=USD';

  console.log('Searching for BOS-JAX flights May 20-27, 2026 (4 passengers)...');

  await page.goto(searchUrl, { waitUntil: 'networkidle', timeout: 60000 });
  await page.waitForTimeout(8000);

  // Try to update passenger count
  console.log('Updating passenger count...');
  const passengerBtn = await page.locator('[aria-label*="passenger"], button:has-text("2")').first();
  if (await passengerBtn.count() > 0) {
    await passengerBtn.click({ timeout: 5000 }).catch(() => {});
    await page.waitForTimeout(1000);

    // Add adults
    for (let i = 0; i < 2; i++) {
      await page.evaluate(() => {
        const btns = document.querySelectorAll('[aria-label*="Increase"], [aria-label*="Add"]');
        for (const btn of btns) {
          const label = btn.getAttribute('aria-label') || '';
          if (label.toLowerCase().includes('adult')) {
            btn.click();
            return;
          }
        }
        // Try first increase button
        btns[0]?.click();
      });
      await page.waitForTimeout(300);
    }

    // Add child
    await page.evaluate(() => {
      const btns = document.querySelectorAll('[aria-label*="Increase"], [aria-label*="Add"]');
      for (const btn of btns) {
        const label = btn.getAttribute('aria-label') || '';
        if (label.toLowerCase().includes('child')) {
          btn.click();
          return;
        }
      }
    });
    await page.waitForTimeout(500);

    // Click Done
    await page.evaluate(() => {
      const btns = document.querySelectorAll('button');
      for (const btn of btns) {
        if (btn.textContent?.trim() === 'Done') {
          btn.click();
          return;
        }
      }
    });
    await page.waitForTimeout(500);

    // Click Search
    await page.evaluate(() => {
      const btns = document.querySelectorAll('button');
      for (const btn of btns) {
        if (btn.textContent?.includes('Search')) {
          btn.click();
          return;
        }
      }
    });

    await page.waitForTimeout(10000);
  }

  await page.screenshot({ path: '/tmp/gf-4pax-results.png', fullPage: false });

  const pageText = await page.evaluate(() => document.body.innerText);
  console.log('\n=== FLIGHT RESULTS (4 PASSENGERS) ===');
  console.log(pageText.substring(0, 40000));

  await browser.close();
}

searchFlights().catch(e => {
  console.log('Error:', e.message);
  process.exit(1);
});
