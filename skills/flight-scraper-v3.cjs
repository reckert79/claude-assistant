const { chromium } = require('playwright');

// Build the Google Flights URL properly
function buildGoogleFlightsUrl(origin, destination, departDate, returnDate, passengers = 4) {
  // Use the simple explore URL that redirects to search
  const baseUrl = 'https://www.google.com/travel/flights';
  const params = new URLSearchParams({
    q: `Flights from ${origin} to ${destination} departing ${departDate} returning ${returnDate}`,
    curr: 'USD',
    hl: 'en'
  });

  return `${baseUrl}?${params.toString()}`;
}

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

  // Try Kayak instead - more scrapable
  const kayakUrl = `https://www.kayak.com/flights/${origin}-${destination}/${departDate}/${returnDate}/${adults}adults/${children}children?sort=bestflight_a`;

  console.log('\nUsing Kayak URL:', kayakUrl);

  try {
    await page.goto(kayakUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });

    // Wait for results to load
    await page.waitForTimeout(8000);

    // Take screenshot
    await page.screenshot({ path: '/tmp/kayak-flights.png', fullPage: true });

    // Extract flight data from Kayak
    const flights = await page.evaluate(() => {
      const results = [];
      const pageText = document.body.innerText || '';

      // Look for price patterns on Kayak
      const priceMatches = pageText.match(/\$\d{1,3}(?:,\d{3})*/g) || [];

      // Look for time patterns
      const timeMatches = pageText.match(/\d{1,2}:\d{2}\s*(?:am|pm|AM|PM)/g) || [];

      // Look for duration patterns
      const durationMatches = pageText.match(/\d+h\s*\d*m?|\d+\s*hr?\s*\d*\s*m?/gi) || [];

      // Look for airlines
      const airlinePattern = /(United|Delta|American|JetBlue|Southwest|Spirit|Frontier|Alaska|Sun Country|Breeze|Allegiant)/gi;
      const airlineMatches = pageText.match(airlinePattern) || [];

      // Look for stops
      const stopsMatches = pageText.match(/(\d+)\s*stop|nonstop|direct/gi) || [];

      // Build results
      const seenPrices = new Set();
      priceMatches.forEach((price, idx) => {
        const priceNum = parseInt(price.replace('$', '').replace(',', ''));

        // Filter reasonable flight prices (per person)
        if (priceNum >= 50 && priceNum <= 2000 && !seenPrices.has(price)) {
          seenPrices.add(price);
          results.push({
            price: price,
            priceNum: priceNum,
            airline: airlineMatches[idx] || null,
            duration: durationMatches[idx] || null,
            stops: stopsMatches[idx] || null,
            times: timeMatches.slice(idx * 2, idx * 2 + 2).join(' - ') || null
          });
        }
      });

      // Sort by price
      results.sort((a, b) => a.priceNum - b.priceNum);

      return results.slice(0, 15);
    });

    // Get page text for debugging
    const pageText = await page.evaluate(() => document.body.innerText);

    await browser.close();

    return {
      success: true,
      flights,
      url: kayakUrl,
      flightCount: flights.length,
      source: 'Kayak',
      pageTextPreview: pageText.substring(0, 2000)
    };

  } catch (error) {
    await browser.close();
    return { success: false, error: error.message, url: kayakUrl };
  }
}

// CLI
if (require.main === module) {
  const args = process.argv.slice(2);
  const options = {
    origin: 'BOS',
    destination: 'JAX',
    departDate: '2025-05-20',
    returnDate: '2025-05-27',
    adults: 3,
    children: 1
  };

  // Parse args
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--depart' && args[i + 1]) options.departDate = args[++i];
    if (args[i] === '--return' && args[i + 1]) options.returnDate = args[++i];
  }

  searchFlights(options).then(result => {
    console.log(JSON.stringify(result, null, 2));
  });
}

module.exports = { searchFlights };
