const { chromium } = require('playwright');

(async () => {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();

  // Test Google Hotels
  const url = 'https://www.google.com/travel/hotels?q=hotels+in+Cape+Cod+MA&dates=2025-06-28_2025-07-05';

  console.log('Loading:', url);
  await page.goto(url, { waitUntil: 'networkidle', timeout: 60000 });
  await page.waitForTimeout(8000);

  // Take screenshot
  await page.screenshot({ path: '/tmp/hotels-test.png', fullPage: true });
  console.log('Screenshot saved to /tmp/hotels-test.png');

  // Get page HTML structure
  const html = await page.content();
  console.log('Page length:', html.length);

  // Look for any price patterns in the page
  const prices = await page.evaluate(() => {
    const text = document.body.innerText;
    const matches = text.match(/\$\d+/g);
    return matches ? matches.slice(0, 20) : [];
  });
  console.log('Prices found:', prices);

  await browser.close();
})();
