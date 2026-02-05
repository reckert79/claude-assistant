const { chromium } = require('playwright');

async function searchHotels(options = {}) {
  const {
    location = 'Cape Cod, MA',
    checkin = '2025-06-28',
    checkout = '2025-07-05',
    adults = 2,
    children = 0,
    rooms = 1,
    maxPrice = null
  } = options;

  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();

  const locationEncoded = encodeURIComponent(location);
  const url = `https://www.google.com/travel/hotels?q=hotels+in+${locationEncoded}&dates=${checkin}_${checkout}`;

  console.log('Loading Google Hotels search...');
  console.log('URL:', url);

  try {
    await page.goto(url, { waitUntil: 'networkidle', timeout: 60000 });
    await page.waitForTimeout(8000);

    // Extract hotel data using text content parsing
    const hotels = await page.evaluate((maxPriceFilter) => {
      const results = [];
      const pageText = document.body.innerText;
      const lines = pageText.split('\n').filter(l => l.trim());

      // Find hotel-like entries by looking for patterns
      let currentHotel = null;

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();

        // Look for price patterns like $XXX
        const priceMatch = line.match(/^\$(\d+)$/);

        // Look for rating patterns like 4.5 or (XXX)
        const ratingMatch = line.match(/^(\d\.\d)$/);

        // Look for "View prices" which marks end of a listing
        if (line === 'View prices' && currentHotel && currentHotel.price) {
          results.push(currentHotel);
          currentHotel = null;
          continue;
        }

        if (priceMatch) {
          const price = parseInt(priceMatch[1]);
          if (currentHotel) {
            currentHotel.price = '$' + priceMatch[1];
            currentHotel.priceNum = price;
          }
        } else if (ratingMatch && currentHotel) {
          currentHotel.rating = ratingMatch[1];
        } else if (line.length > 5 && line.length < 60 &&
                   (line.includes('Hotel') || line.includes('Inn') ||
                    line.includes('Resort') || line.includes('Suites') ||
                    line.includes('Lodge') || line.includes('Motel') ||
                    line.includes('Cape') || line.includes('Marriott') ||
                    line.includes('Hilton') || line.includes('Hampton') ||
                    line.includes('Comfort') || line.includes('Holiday'))) {
          // This looks like a hotel name - start new entry
          if (currentHotel && currentHotel.price) {
            results.push(currentHotel);
          }
          currentHotel = { name: line };
        }
      }

      // Filter by max price if specified
      let filtered = results;
      if (maxPriceFilter) {
        filtered = results.filter(h => h.priceNum <= maxPriceFilter);
      }

      // Sort by price
      filtered.sort((a, b) => (a.priceNum || 999) - (b.priceNum || 999));

      return filtered.slice(0, 15);
    }, maxPrice);

    await browser.close();
    return { success: true, hotels, url };

  } catch (error) {
    await browser.close();
    return { success: false, error: error.message, url };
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

  searchHotels(options).then(result => {
    console.log(JSON.stringify(result, null, 2));
  });
}

module.exports = { searchHotels };
