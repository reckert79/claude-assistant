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
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
  });
  const page = await context.newPage();

  // Build proper Google Flights search URL using the provided dates
  // Uses simple query format that Google Flights understands
  const url = `https://www.google.com/travel/flights?q=Flights+from+${origin}+to+${destination}+on+${departDate}+returning+${returnDate}&curr=USD`;

  console.log('Loading Google Flights...');
  console.log('Route: BOS -> JAX');
  console.log('Dates:', departDate, 'to', returnDate);
  console.log('Passengers:', adults, 'adults,', children, 'child');

  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });

    // Wait for flight results to load
    await page.waitForTimeout(5000);

    // Try clicking on the search if needed
    try {
      const searchButton = await page.$('button[aria-label*="Search"]');
      if (searchButton) {
        await searchButton.click();
        await page.waitForTimeout(5000);
      }
    } catch (e) {}

    // Take screenshot
    await page.screenshot({ path: '/tmp/flights-v2.png', fullPage: true });

    // Extract flight data more carefully
    const flights = await page.evaluate(() => {
      const results = [];

      // Look for flight list items - Google Flights uses specific class patterns
      const flightItems = document.querySelectorAll('[data-ved], li.pIav2d, div.yR1fYc, ul > li');

      flightItems.forEach(item => {
        const text = item.innerText || '';

        // Look for flight-like content
        if (text.includes('$') && (text.includes('AM') || text.includes('PM') || text.includes('hr') || text.includes('min'))) {
          // Extract price
          const priceMatch = text.match(/\$(\d{1,3}(?:,\d{3})*)/);

          // Extract times
          const timeMatches = text.match(/(\d{1,2}:\d{2}\s*(?:AM|PM))/gi);

          // Extract duration
          const durationMatch = text.match(/(\d+\s*hr(?:\s*\d+\s*min)?|\d+\s*min)/i);

          // Extract airline
          const airlines = ['United', 'Delta', 'American', 'JetBlue', 'Southwest', 'Spirit', 'Frontier', 'Alaska', 'Sun Country'];
          let airline = null;
          for (const a of airlines) {
            if (text.includes(a)) {
              airline = a;
              break;
            }
          }

          // Extract stops
          const stopsMatch = text.match(/(\d+)\s*stop|Nonstop|Direct/i);
          let stops = 'Unknown';
          if (stopsMatch) {
            stops = stopsMatch[0];
          }

          if (priceMatch) {
            results.push({
              price: '$' + priceMatch[1],
              priceNum: parseInt(priceMatch[1].replace(',', '')),
              airline: airline,
              departure: timeMatches ? timeMatches[0] : null,
              arrival: timeMatches && timeMatches[1] ? timeMatches[1] : null,
              duration: durationMatch ? durationMatch[1] : null,
              stops: stops,
              raw: text.substring(0, 200)
            });
          }
        }
      });

      // Dedupe by price
      const seen = new Set();
      const unique = results.filter(r => {
        const key = r.price + (r.airline || '') + (r.departure || '');
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });

      // Sort by price
      unique.sort((a, b) => a.priceNum - b.priceNum);

      return unique.slice(0, 15);
    });

    // Also try to get the whole page text for debugging
    const pageText = await page.evaluate(() => document.body.innerText);

    await browser.close();

    return {
      success: true,
      flights,
      url,
      flightCount: flights.length,
      pageTextPreview: pageText.substring(0, 1000)
    };

  } catch (error) {
    await browser.close();
    return { success: false, error: error.message, url };
  }
}

// Test with the specific dates (May 2026)
if (require.main === module) {
  searchFlights({
    origin: 'BOS',
    destination: 'JAX',
    departDate: '2026-05-20',
    returnDate: '2026-05-27',
    adults: 3,
    children: 1
  }).then(result => {
    console.log(JSON.stringify(result, null, 2));
  });
}

module.exports = { searchFlights };
