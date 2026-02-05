const { chromium } = require('playwright');

async function searchFlights(options = {}) {
  const {
    origin = 'BOS',
    destination = 'JAX',
    departDate = '2025-05-20',
    returnDate = '2025-05-27',
    adults = 3,
    children = 1
  } = options;

  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    viewport: { width: 1920, height: 1080 }
  });
  const page = await context.newPage();

  console.log('Searching flights...');
  console.log('Route:', origin, '->', destination);
  console.log('Dates:', departDate, 'to', returnDate);
  console.log('Passengers:', adults, 'adults,', children, 'child(ren)');

  try {
    // Try Skyscanner which tends to be more scraper-friendly
    const skyscannerUrl = `https://www.skyscanner.com/transport/flights/${origin.toLowerCase()}/${destination.toLowerCase()}/${departDate.replace(/-/g, '').substring(2)}/${returnDate.replace(/-/g, '').substring(2)}/?adults=${adults}&children=${children}&adultsv2=${adults}&childrenv2=${children}&cabinclass=economy&rtn=1`;

    console.log('\nTrying Skyscanner:', skyscannerUrl);

    await page.goto(skyscannerUrl, { waitUntil: 'networkidle', timeout: 60000 });
    await page.waitForTimeout(10000);

    await page.screenshot({ path: '/tmp/skyscanner-flights.png', fullPage: true });

    // Try to extract data
    const pageText = await page.evaluate(() => document.body.innerText);

    // Also try Google Flights with an actual search
    console.log('\n\nNow trying Google Flights with interaction...');

    await page.goto('https://www.google.com/travel/flights', { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(3000);

    // Try to find and fill the search form
    try {
      // Click "Where from?" and type origin
      const fromInput = await page.$('input[placeholder*="Where from"]');
      if (fromInput) {
        await fromInput.click();
        await page.waitForTimeout(500);
        await page.keyboard.type(origin);
        await page.waitForTimeout(1000);
        await page.keyboard.press('Enter');
        await page.waitForTimeout(500);
      }

      // Click "Where to?" and type destination
      const toInput = await page.$('input[placeholder*="Where to"]');
      if (toInput) {
        await toInput.click();
        await page.waitForTimeout(500);
        await page.keyboard.type(destination);
        await page.waitForTimeout(1000);
        await page.keyboard.press('Enter');
        await page.waitForTimeout(500);
      }

      // Try to click search
      const searchButton = await page.$('button[aria-label*="Search"]');
      if (searchButton) {
        await searchButton.click();
        await page.waitForTimeout(8000);
      }
    } catch (e) {
      console.log('Form interaction failed:', e.message);
    }

    await page.screenshot({ path: '/tmp/google-flights-interactive.png', fullPage: true });

    const googlePageText = await page.evaluate(() => document.body.innerText);

    await browser.close();

    // Parse any prices we found
    const allPrices = [];
    const pricePattern = /\$(\d{1,3}(?:,\d{3})*)/g;

    let match;
    while ((match = pricePattern.exec(pageText + googlePageText)) !== null) {
      const price = parseInt(match[1].replace(',', ''));
      if (price >= 50 && price <= 3000) {
        allPrices.push(price);
      }
    }

    const uniquePrices = [...new Set(allPrices)].sort((a, b) => a - b);

    return {
      success: true,
      pricesFound: uniquePrices.slice(0, 20).map(p => `$${p}`),
      skyscannerUrl,
      googleFlightsUrl: `https://www.google.com/travel/flights?q=Flights+from+${origin}+to+${destination}+on+${departDate}+returning+${returnDate}`,
      kayakUrl: `https://www.kayak.com/flights/${origin}-${destination}/${departDate}/${returnDate}/${adults}adults/${children}children?sort=bestflight_a`,
      skyscannerPagePreview: pageText.substring(0, 1500),
      googlePagePreview: googlePageText.substring(0, 1500)
    };

  } catch (error) {
    await browser.close();
    return { success: false, error: error.message };
  }
}

// CLI
if (require.main === module) {
  searchFlights({
    origin: 'BOS',
    destination: 'JAX',
    departDate: '2025-05-20',
    returnDate: '2025-05-27',
    adults: 3,
    children: 1
  }).then(result => {
    console.log(JSON.stringify(result, null, 2));
  });
}

module.exports = { searchFlights };
