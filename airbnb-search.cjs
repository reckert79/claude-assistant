const { chromium } = require('playwright');

(async () => {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();

  const url = 'https://www.airbnb.com/s/Cape-Cod--Massachusetts--United-States/homes?checkin=2025-06-28&checkout=2025-07-05&adults=2&children=2&price_max=3000&currency_code=USD';

  console.log('Loading Airbnb search...');
  await page.goto(url, { waitUntil: 'networkidle', timeout: 60000 });

  // Wait for listings to load
  await page.waitForTimeout(5000);

  // Extract listing data
  const listings = await page.evaluate(() => {
    const items = [];
    const seen = new Set();

    // Get all room links
    const allLinks = document.querySelectorAll('a[href*="/rooms/"]');

    allLinks.forEach(link => {
      const href = link.getAttribute('href');
      const match = href && href.match(/\/rooms\/(\d+)/);
      if (match && !seen.has(match[1])) {
        seen.add(match[1]);

        // Get parent container
        let container = link.closest('[data-testid]') || link.parentElement?.parentElement?.parentElement?.parentElement;

        const item = {
          id: match[1],
          href: 'https://www.airbnb.com/rooms/' + match[1]
        };

        // Try to get text content around the link
        if (container) {
          const text = container.innerText;
          item.text = text ? text.substring(0, 600) : '';
        }

        items.push(item);
      }
    });

    return items.slice(0, 20);
  });

  console.log(JSON.stringify(listings, null, 2));

  await browser.close();
})();
