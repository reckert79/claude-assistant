const { chromium } = require('playwright');

async function searchFlights(options = {}) {
  const {
    origin = 'BOS',
    destination = 'LAX',
    departDate = '2025-06-28',
    returnDate = '2025-07-05',
    adults = 2,
    children = 0,
    cabinClass = 'economy',
    maxPrice = null
  } = options;

  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();

  // Using Google Flights with better URL format
  const url = `https://www.google.com/travel/flights/search?tfs=CBwQAhopEgoyMDI1LTA2LTI4agwIAhIIL20vMDFjeF9yDAgCEggvbS8wZjJyOBopEgoyMDI1LTA3LTA1agwIAhIIL20vMGYycjhyDAgCEggvbS8wMWN4X3ABggELCP___________wFAAUgBmAEB&hl=en&curr=USD`;

  // Alternative: simpler search URL
  const simpleUrl = `https://www.google.com/travel/flights?q=flights%20from%20${origin}%20to%20${destination}%20on%20${departDate}%20returning%20${returnDate}`;

  console.log('Loading Google Flights search...');
  console.log('URL:', simpleUrl);

  try {
    await page.goto(simpleUrl, { waitUntil: 'networkidle', timeout: 60000 });
    await page.waitForTimeout(8000);

    // Take a debug screenshot
    await page.screenshot({ path: '/tmp/flights-debug.png', fullPage: true });

    // Extract flight data using text parsing
    const flights = await page.evaluate((maxPriceFilter) => {
      const results = [];
      const pageText = document.body.innerText;

      // Find all prices
      const priceMatches = pageText.match(/\$\d{2,4}/g) || [];

      // Find all times
      const timeMatches = pageText.match(/\d{1,2}:\d{2}\s*[AP]M/gi) || [];

      // Find durations
      const durationMatches = pageText.match(/\d+\s*hr?\s*\d*\s*m?i?n?/gi) || [];

      // Find airlines
      const airlineMatches = pageText.match(/(United|Delta|American|JetBlue|Southwest|Alaska|Spirit|Frontier|Hawaiian|Sun Country)/gi) || [];

      // Build results from patterns found
      const uniquePrices = [...new Set(priceMatches)].slice(0, 10);

      uniquePrices.forEach((price, idx) => {
        const priceNum = parseInt(price.replace('$', '').replace(',', ''));
        if (priceNum > 50 && priceNum < 5000) {
          results.push({
            price: price,
            priceNum: priceNum,
            airline: airlineMatches[idx] || null,
            duration: durationMatches[idx] || null,
            times: timeMatches.slice(idx * 2, idx * 2 + 2).join(' - ') || null
          });
        }
      });

      // Filter by max price
      let filtered = results;
      if (maxPriceFilter) {
        filtered = results.filter(f => f.priceNum <= maxPriceFilter);
      }

      // Sort by price
      filtered.sort((a, b) => a.priceNum - b.priceNum);

      return filtered.slice(0, 10);
    }, maxPrice);

    await browser.close();
    return { success: true, flights, url: simpleUrl };

  } catch (error) {
    await browser.close();
    return { success: false, error: error.message, url: simpleUrl };
  }
}

// CLI test
if (require.main === module) {
  const args = process.argv.slice(2);
  const options = {};

  for (let i = 0; i < args.length; i += 2) {
    if (args[i] && args[i].startsWith('--')) {
      const key = args[i].replace('--', '');
      options[key] = args[i + 1];
    }
  }

  searchFlights(options).then(result => {
    console.log(JSON.stringify(result, null, 2));
  });
}

module.exports = { searchFlights };
