#!/usr/bin/env node

// Travel Search Module v11 for Pang Assistant
// Provides Airbnb (with availability verification), flight, and hotel search via Playwright
// v11: Clicks into each listing to verify date availability before including in results

import { chromium } from 'playwright';
import { fileURLToPath } from 'url';

let browser = null;

async function getBrowser() {
  if (!browser) {
    browser = await chromium.launch({
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox']
    });
  }
  return browser;
}

// ==================== AIRBNB AVAILABILITY CHECK ====================
// Clicks into an individual listing page and checks if dates are actually available
async function checkListingAvailability(browser, listingUrl, checkin, checkout, guests) {
  let page;
  try {
    page = await browser.newPage();

    // Build the listing URL with date params so Airbnb shows availability for those dates
    let checkUrl = listingUrl;
    const dateParams = [];
    if (checkin) dateParams.push(`check_in=${checkin}`);
    if (checkout) dateParams.push(`check_out=${checkout}`);
    if (guests) dateParams.push(`adults=${guests}`);
    if (dateParams.length > 0) {
      checkUrl += '?' + dateParams.join('&');
    }

    await page.goto(checkUrl, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForTimeout(4000);

    const availability = await page.evaluate(() => {
      const bodyText = (document.body.textContent || '').toLowerCase();

      // Check for unavailability indicators
      const unavailableSignals = [
        'not available',
        'dates are not available',
        'no longer available',
        'this listing is not available',
        'select dates',
        'add dates for prices',
        'enter your travel dates',
        'minimum stay',
        'already booked',
        'unavailable'
      ];

      // Check for availability / bookable indicators
      const availableSignals = [
        'reserve',
        'book now',
        'total before taxes',
        'per night',
        'you won\'t be charged yet',
        'price details'
      ];

      let unavailableScore = 0;
      let availableScore = 0;

      for (const signal of unavailableSignals) {
        if (bodyText.includes(signal)) unavailableScore++;
      }

      for (const signal of availableSignals) {
        if (bodyText.includes(signal)) availableScore++;
      }

      // Look for the Reserve button specifically
      const reserveBtn = document.querySelector('[data-testid="homes-pdp-cta-btn"]')
        || document.querySelector('button[data-testid*="reserve"]')
        || document.querySelector('button[aria-label*="Reserve"]');
      if (reserveBtn) availableScore += 3;

      // Look for total price display (strong signal its bookable)
      const priceBreakdown = document.querySelector('[data-testid="price-item-total"]')
        || document.querySelector('[data-section-id="BOOK_IT_SIDEBAR"]');
      if (priceBreakdown) availableScore += 2;

      // Look for "dates not available" error messages
      const errorBanner = document.querySelector('[data-testid="availability-error"]')
        || document.querySelector('[aria-label*="not available"]');
      if (errorBanner) unavailableScore += 3;

      // Extract the nightly price from the detail page
      let nightlyPrice = null;
      const priceEl = document.querySelector('[data-testid="book-it-default"] span[class*="price"]')
        || document.querySelector('span._1y74zjx');
      if (priceEl) {
        const priceMatch = priceEl.textContent.match(/\$[\d,]+/);
        if (priceMatch) nightlyPrice = priceMatch[0];
      }
      // Fallback: any price on the page
      if (!nightlyPrice) {
        const allPrices = (document.body.textContent || '').match(/\$[\d,]+\s*(?:per |\/)?night/i);
        if (allPrices) {
          const m = allPrices[0].match(/\$[\d,]+/);
          if (m) nightlyPrice = m[0];
        }
      }

      // Extract total price if shown
      let totalPrice = null;
      const totalEl = document.querySelector('[data-testid="price-item-total"]');
      if (totalEl) {
        const totalMatch = totalEl.textContent.match(/\$[\d,]+/);
        if (totalMatch) totalPrice = totalMatch[0];
      }

      // Extract number of bedrooms/beds/baths from detail page
      let details = null;
      const detailsEl = document.querySelector('[data-testid="listing-details"]')
        || document.querySelector('ol[class*="lgx66tx"]');
      if (detailsEl) {
        details = detailsEl.textContent.trim().substring(0, 200);
      }

      // Extract superhost status
      const isSuperhost = bodyText.includes('superhost');

      return {
        isAvailable: availableScore > unavailableScore,
        availableScore,
        unavailableScore,
        nightlyPrice,
        totalPrice,
        details,
        isSuperhost,
        debug: `avail=${availableScore} unavail=${unavailableScore}`
      };
    });

    await page.close();
    return availability;

  } catch (e) {
    if (page) await page.close().catch(() => {});
    console.log(`  Availability check failed for ${listingUrl}: ${e.message}`);
    return { isAvailable: null, error: e.message }; // null = unknown, include it anyway
  }
}

// ==================== AIRBNB SEARCH (v11 - with availability verification) ====================
export async function searchAirbnb(location, checkin, checkout, guests, bedrooms, petFriendly, hotTub, maxPrice, flexibleDays, progressCallback) {
  try {
    let url = `https://www.airbnb.com/s/${encodeURIComponent(location)}/homes?`;
    const params = [];
    if (checkin) params.push(`checkin=${checkin}`);
    if (checkout) params.push(`checkout=${checkout}`);
    if (guests) params.push(`adults=${guests}`);
    if (bedrooms) params.push(`min_bedrooms=${bedrooms}`);
    if (petFriendly) params.push(`amenities%5B%5D=12`);
    if (hotTub) params.push(`amenities%5B%5D=25`);
    if (maxPrice) params.push(`price_max=${maxPrice}`);
    if (flexibleDays) params.push(`flexible_trip_lengths%5B%5D=${flexibleDays}`);
    url += params.join('&');

    const b = await getBrowser();
    const page = await b.newPage();
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await page.waitForTimeout(5000);

    const listings = await page.evaluate(() => {
      const items = [];
      const cards = document.querySelectorAll('[itemprop="itemListElement"]');
      cards.forEach((card, i) => {
        if (i < 10) {
          const titleEl = card.querySelector('[data-testid="listing-card-title"]');
          const priceEl = card.querySelector('[data-testid="price-availability-row"]');
          const ratingEl = card.querySelector('[aria-label*="rating"]');
          const linkEl = card.querySelector('a[href*="/rooms/"]');

          const priceText = priceEl ? priceEl.textContent : '';
          let originalPrice = null;
          let discountedPrice = null;
          let discount = null;

          const priceMatch = priceText.match(/\$[\d,]+/g);
          if (priceMatch && priceMatch.length >= 2) {
            originalPrice = priceMatch[0];
            discountedPrice = priceMatch[1];
            const orig = parseInt(originalPrice.replace(/[$,]/g, ''));
            const disc = parseInt(discountedPrice.replace(/[$,]/g, ''));
            if (orig > disc) {
              discount = Math.round((1 - disc/orig) * 100);
            }
          } else if (priceMatch && priceMatch.length === 1) {
            discountedPrice = priceMatch[0];
          }

          items.push({
            title: titleEl ? titleEl.textContent : 'Unknown',
            price: priceText,
            originalPrice,
            discountedPrice,
            discount,
            rating: ratingEl ? ratingEl.getAttribute('aria-label') : 'No rating',
            url: linkEl ? 'https://www.airbnb.com' + linkEl.getAttribute('href').split('?')[0] : ''
          });
        }
      });
      return items;
    });

    await page.close();

    if (listings.length === 0) {
      return `Airbnb search URL: ${url}\n\nNo listings found automatically. Click the link to browse.`;
    }

    // ===== V11 FEATURE: Check availability by clicking into each listing =====
    if (checkin && checkout) {
      if (progressCallback) {
        progressCallback(`Found ${listings.length} listings, now checking availability for ${checkin} to ${checkout}...`);
      }
      console.log(`  Checking availability for ${listings.length} listings (${checkin} to ${checkout})...`);

      const verifiedListings = [];
      const unavailableListings = [];

      // Check each listing (run 2 at a time for speed)
      const batchSize = 2;
      for (let i = 0; i < listings.length; i += batchSize) {
        const batch = listings.slice(i, i + batchSize);
        const results = await Promise.all(
          batch.map(listing =>
            checkListingAvailability(b, listing.url, checkin, checkout, guests)
          )
        );

        for (let j = 0; j < batch.length; j++) {
          const listing = batch[j];
          const avail = results[j];

          if (avail.isAvailable === true) {
            // Confirmed available - enrich with detail page data
            if (avail.nightlyPrice) listing.verifiedPrice = avail.nightlyPrice;
            if (avail.totalPrice) listing.totalPrice = avail.totalPrice;
            if (avail.details) listing.details = avail.details;
            if (avail.isSuperhost) listing.isSuperhost = true;
            listing.availabilityVerified = true;
            verifiedListings.push(listing);
            console.log(`    ✅ ${listing.title} - AVAILABLE`);
          } else if (avail.isAvailable === null) {
            // Could not determine - include but mark as unverified
            listing.availabilityVerified = false;
            verifiedListings.push(listing);
            console.log(`    ❓ ${listing.title} - UNKNOWN (including anyway)`);
          } else {
            // Confirmed unavailable - skip it
            unavailableListings.push(listing);
            console.log(`    ❌ ${listing.title} - NOT AVAILABLE (skipping)`);
          }
        }
      }

      console.log(`  Results: ${verifiedListings.length} available, ${unavailableListings.length} unavailable`);

      if (verifiedListings.length === 0) {
        let result = `No listings available for ${checkin} to ${checkout} in ${location}.\n`;
        result += `Checked ${listings.length} listings but none had availability for your dates.\n`;
        result += `\nTry different dates or browse: ${url}`;
        return result;
      }

      // Sort verified listings: verified first, then by discount
      const sorted = verifiedListings.sort((a, b) => {
        // Verified available first
        if (a.availabilityVerified !== b.availabilityVerified) {
          return a.availabilityVerified ? -1 : 1;
        }
        return (b.discount || 0) - (a.discount || 0);
      });

      let result = `Found ${sorted.length} AVAILABLE listings in ${location} (${checkin} to ${checkout}):\n`;
      if (unavailableListings.length > 0) {
        result += `(Filtered out ${unavailableListings.length} unavailable listings)\n`;
      }
      result += '\n';

      sorted.forEach((l, i) => {
        const discountStr = l.discount ? ` (${l.discount}% OFF!)` : '';
        const verifiedStr = l.availabilityVerified ? ' ✅' : ' ❓';
        const superhostStr = l.isSuperhost ? ' ⭐SUPERHOST' : '';
        const totalStr = l.totalPrice ? ` | Total: ${l.totalPrice}` : '';
        result += `${i + 1}. ${l.title}${discountStr}${superhostStr}${verifiedStr}\n`;
        result += `   ${l.verifiedPrice || l.price}${totalStr}\n`;
        result += `   ${l.rating}\n`;
        if (l.details) result += `   ${l.details}\n`;
        result += `   ${l.url}\n\n`;
      });
      result += `Full search: ${url}`;
      return result;
    }

    // ===== Fallback: No dates provided, return unverified results like v10 =====
    const sorted = listings.sort((a, b) => (b.discount || 0) - (a.discount || 0));

    let result = `Found ${sorted.length} Airbnb listings in ${location}:\n\n`;
    sorted.forEach((l, i) => {
      const discountStr = l.discount ? ` (${l.discount}% OFF!)` : '';
      result += `${i + 1}. ${l.title}${discountStr}\n   ${l.price}\n   ${l.rating}\n   ${l.url}\n\n`;
    });
    result += `\nFull search: ${url}`;
    return result;
  } catch (e) {
    return `Airbnb search error: ${e.message}. Try this URL: https://www.airbnb.com/s/${encodeURIComponent(location)}/homes`;
  }
}

// ==================== FLIGHT SEARCH (Google Flights) ====================
export async function searchFlights(origin, destination, departDate, returnDate, passengers, cabinClass) {
  try {
    // Build Google Flights URL
    // Format: https://www.google.com/travel/flights/search?tfs=...
    const pax = passengers || 1;
    const cabin = cabinClass || 'economy'; // economy, premium_economy, business, first

    // Simple URL format for Google Flights
    let url = `https://www.google.com/travel/flights?q=Flights+to+${encodeURIComponent(destination)}+from+${encodeURIComponent(origin)}`;
    if (departDate) url += `+on+${departDate}`;
    if (returnDate) url += `+return+${returnDate}`;

    const b = await getBrowser();
    const page = await b.newPage();

    // Set a realistic user agent
    await page.setExtraHTTPHeaders({
      'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
    });

    await page.goto(url, { waitUntil: 'networkidle', timeout: 60000 });
    await page.waitForTimeout(6000);

    const flights = await page.evaluate(() => {
      const items = [];

      // Try multiple selector strategies for Google Flights
      // Strategy 1: Look for flight result cards
      const flightCards = document.querySelectorAll('[data-ved] li');

      flightCards.forEach((card, i) => {
        if (i < 10) {
          const text = card.textContent || '';
          // Look for patterns like airline names, times, prices
          if (text.includes('$') && (text.includes('AM') || text.includes('PM') || text.includes('hr'))) {
            // Extract price
            const priceMatch = text.match(/\$[\d,]+/);
            const price = priceMatch ? priceMatch[0] : null;

            // Extract duration
            const durationMatch = text.match(/(\d+)\s*hr\s*(\d+)?\s*min?/);
            const duration = durationMatch ? durationMatch[0] : null;

            // Extract times
            const timeMatch = text.match(/\d{1,2}:\d{2}\s*(AM|PM)/gi);
            const times = timeMatch ? timeMatch.slice(0, 2).join(' - ') : null;

            // Extract airline (common carriers)
            const airlines = ['United', 'Delta', 'American', 'Southwest', 'JetBlue', 'Alaska', 'Spirit', 'Frontier', 'Hawaiian', 'Sun Country'];
            let airline = null;
            for (const a of airlines) {
              if (text.includes(a)) {
                airline = a;
                break;
              }
            }

            // Extract stops
            const stopsMatch = text.match(/(Nonstop|\d+\s*stop)/i);
            const stops = stopsMatch ? stopsMatch[0] : null;

            if (price) {
              items.push({
                airline: airline || 'Unknown Airline',
                times,
                duration,
                stops,
                price,
                raw: text.substring(0, 300)
              });
            }
          }
        }
      });

      // Strategy 2: If no results, try the main flight list
      if (items.length === 0) {
        const altResults = document.querySelectorAll('.pIav2d, .Rk10dc, [jsname="IWWDBc"]');
        altResults.forEach((r, i) => {
          if (i < 8) {
            const text = r.textContent || '';
            if (text.length > 20 && text.length < 500) {
              const priceMatch = text.match(/\$[\d,]+/);
              items.push({
                airline: 'See details',
                price: priceMatch ? priceMatch[0] : 'Price varies',
                raw: text.substring(0, 250)
              });
            }
          }
        });
      }

      return items;
    });

    // Take a screenshot for debugging if no results
    if (flights.length === 0) {
      const screenshot = `/tmp/flights_debug_${Date.now()}.png`;
      await page.screenshot({ path: screenshot, fullPage: false });
    }

    await page.close();

    if (flights.length === 0) {
      return `Google Flights search: ${url}\n\nCould not extract flight data automatically. This often happens with Google's dynamic content. Click the link to view results.`;
    }

    // Sort by price
    const sorted = flights.sort((a, b) => {
      const priceA = parseInt((a.price || '$99999').replace(/[$,]/g, ''));
      const priceB = parseInt((b.price || '$99999').replace(/[$,]/g, ''));
      return priceA - priceB;
    });

    let result = `Flights from ${origin} to ${destination}:\n`;
    result += `${departDate}${returnDate ? ' - ' + returnDate : ' (one-way)'}\n\n`;

    sorted.forEach((f, i) => {
      result += `${i + 1}. ${f.airline}`;
      if (f.times) result += ` | ${f.times}`;
      if (f.duration) result += ` | ${f.duration}`;
      if (f.stops) result += ` | ${f.stops}`;
      result += ` | ${f.price}\n`;
    });

    result += `\nBook here: ${url}`;
    return result;
  } catch (e) {
    return `Flight search error: ${e.message}. Try: https://www.google.com/travel/flights`;
  }
}

// ==================== HOTEL SEARCH (Google Hotels) ====================
export async function searchHotels(location, checkin, checkout, guests, maxPrice, minRating) {
  try {
    // Build Google Hotels URL
    const guestsNum = guests || 2;
    let url = `https://www.google.com/travel/search?q=${encodeURIComponent(location + ' hotels')}`;
    if (checkin && checkout) {
      url += `&ts=${checkin}to${checkout}`;
    }

    const b = await getBrowser();
    const page = await b.newPage();

    await page.setExtraHTTPHeaders({
      'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
    });

    await page.goto(url, { waitUntil: 'networkidle', timeout: 60000 });
    await page.waitForTimeout(6000);

    const hotels = await page.evaluate((params) => {
      const items = [];
      const { maxPrice, minRating } = params;

      // Try to find hotel cards
      const hotelCards = document.querySelectorAll('[data-ved], .K1smNd, [jsname]');

      hotelCards.forEach((card, i) => {
        const text = card.textContent || '';

        // Look for hotel-like entries (has price and rating patterns)
        if (text.includes('$') && text.length > 30 && text.length < 800) {
          // Extract price
          const priceMatch = text.match(/\$[\d,]+/g);
          const price = priceMatch ? priceMatch[0] : null;
          const priceNum = price ? parseInt(price.replace(/[$,]/g, '')) : 99999;

          // Extract rating (X.X or X stars)
          const ratingMatch = text.match(/(\d\.\d)\s*(?:stars?|★)?/i) || text.match(/(\d)\s*stars?/i);
          const rating = ratingMatch ? parseFloat(ratingMatch[1]) : null;

          // Extract review count
          const reviewMatch = text.match(/([\d,]+)\s*reviews?/i);
          const reviews = reviewMatch ? reviewMatch[1] : null;

          // Filter by max price and min rating
          if (maxPrice && priceNum > maxPrice) return;
          if (minRating && rating && rating < minRating) return;

          // Try to extract hotel name (usually at the start, before price/rating)
          let name = 'Hotel';
          const lines = text.split('\n').filter(l => l.trim());
          if (lines.length > 0) {
            // Find first non-empty line that's not just a price or rating
            for (const line of lines) {
              if (!line.match(/^\$/) && !line.match(/^\d\.\d/) && line.length > 3 && line.length < 100) {
                name = line.trim();
                break;
              }
            }
          }

          if (price && items.length < 10) {
            // Dedupe by name
            if (!items.find(h => h.name === name)) {
              items.push({
                name,
                price,
                priceNum,
                rating,
                reviews,
                raw: text.substring(0, 200)
              });
            }
          }
        }
      });

      return items;
    }, { maxPrice, minRating });

    await page.close();

    if (hotels.length === 0) {
      return `Google Hotels search: ${url}\n\nCould not extract hotel data automatically. Click the link to view results.`;
    }

    // Sort by price
    const sorted = hotels.sort((a, b) => a.priceNum - b.priceNum);

    let result = `Hotels in ${location}:\n`;
    if (checkin && checkout) result += `${checkin} to ${checkout}\n`;
    result += '\n';

    sorted.forEach((h, i) => {
      result += `${i + 1}. ${h.name}\n`;
      result += `   ${h.price}/night`;
      if (h.rating) result += ` | ${h.rating}★`;
      if (h.reviews) result += ` (${h.reviews} reviews)`;
      result += '\n';
    });

    result += `\nBook here: ${url}`;
    return result;
  } catch (e) {
    return `Hotel search error: ${e.message}. Try: https://www.google.com/travel/hotels`;
  }
}

// ==================== KAYAK FLIGHT SEARCH (Alternative) ====================
export async function searchKayakFlights(origin, destination, departDate, returnDate, passengers) {
  try {
    const pax = passengers || 1;
    // Kayak URL format
    let url = `https://www.kayak.com/flights/${origin}-${destination}/${departDate}`;
    if (returnDate) {
      url += `/${returnDate}`;
    }
    url += `/${pax}adults?sort=price_a`;

    const b = await getBrowser();
    const page = await b.newPage();

    await page.setExtraHTTPHeaders({
      'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
    });

    await page.goto(url, { waitUntil: 'networkidle', timeout: 60000 });
    await page.waitForTimeout(8000); // Kayak loads slower

    const flights = await page.evaluate(() => {
      const items = [];

      // Kayak flight result cards
      const results = document.querySelectorAll('[class*="resultInner"], [class*="nrc6-inner"]');

      results.forEach((card, i) => {
        if (i < 10) {
          const text = card.textContent || '';

          // Extract price
          const priceMatch = text.match(/\$[\d,]+/);
          const price = priceMatch ? priceMatch[0] : null;

          // Extract times
          const timeMatch = text.match(/\d{1,2}:\d{2}\s*(am|pm)?/gi);
          const times = timeMatch ? timeMatch.slice(0, 2).join(' - ') : null;

          // Extract airline
          const airlines = ['United', 'Delta', 'American', 'Southwest', 'JetBlue', 'Alaska', 'Spirit', 'Frontier', 'Hawaiian', 'Sun Country', 'Air Canada', 'WestJet'];
          let airline = null;
          for (const a of airlines) {
            if (text.toLowerCase().includes(a.toLowerCase())) {
              airline = a;
              break;
            }
          }

          // Extract duration
          const durationMatch = text.match(/(\d+)h\s*(\d+)?m?/);
          const duration = durationMatch ? durationMatch[0] : null;

          // Extract stops
          const stopsMatch = text.match(/(nonstop|\d+\s*stops?)/i);
          const stops = stopsMatch ? stopsMatch[0] : null;

          if (price) {
            items.push({
              airline: airline || 'Multiple Airlines',
              times,
              duration,
              stops,
              price
            });
          }
        }
      });

      return items;
    });

    await page.close();

    if (flights.length === 0) {
      return `Kayak search: ${url}\n\nNo flights extracted. Click link to view.`;
    }

    // Sort by price
    const sorted = flights.sort((a, b) => {
      const priceA = parseInt((a.price || '$99999').replace(/[$,]/g, ''));
      const priceB = parseInt((b.price || '$99999').replace(/[$,]/g, ''));
      return priceA - priceB;
    });

    let result = `Kayak Flights: ${origin} → ${destination}\n`;
    result += `${departDate}${returnDate ? ' to ' + returnDate : ''}\n\n`;

    sorted.forEach((f, i) => {
      result += `${i + 1}. ${f.airline}`;
      if (f.times) result += ` | ${f.times}`;
      if (f.duration) result += ` | ${f.duration}`;
      if (f.stops) result += ` | ${f.stops}`;
      result += ` | ${f.price}\n`;
    });

    result += `\nBook: ${url}`;
    return result;
  } catch (e) {
    return `Kayak search error: ${e.message}`;
  }
}

// ==================== BOOKING.COM HOTEL SEARCH (Alternative) ====================
export async function searchBookingHotels(location, checkin, checkout, guests, rooms) {
  try {
    const guestsNum = guests || 2;
    const roomsNum = rooms || 1;

    // Booking.com URL format
    let url = `https://www.booking.com/searchresults.html?ss=${encodeURIComponent(location)}`;
    if (checkin) url += `&checkin=${checkin}`;
    if (checkout) url += `&checkout=${checkout}`;
    url += `&group_adults=${guestsNum}&no_rooms=${roomsNum}`;
    url += `&order=price`;

    const b = await getBrowser();
    const page = await b.newPage();

    await page.setExtraHTTPHeaders({
      'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
    });

    await page.goto(url, { waitUntil: 'networkidle', timeout: 60000 });
    await page.waitForTimeout(6000);

    const hotels = await page.evaluate(() => {
      const items = [];

      // Booking.com property cards
      const cards = document.querySelectorAll('[data-testid="property-card"]');

      cards.forEach((card, i) => {
        if (i < 10) {
          const nameEl = card.querySelector('[data-testid="title"]');
          const priceEl = card.querySelector('[data-testid="price-and-discounted-price"]');
          const ratingEl = card.querySelector('[data-testid="review-score"]');
          const linkEl = card.querySelector('a[data-testid="title-link"]');

          const name = nameEl ? nameEl.textContent.trim() : 'Unknown Hotel';
          const priceText = priceEl ? priceEl.textContent : '';
          const priceMatch = priceText.match(/\$[\d,]+/);
          const price = priceMatch ? priceMatch[0] : 'Price varies';

          const ratingText = ratingEl ? ratingEl.textContent : '';
          const ratingMatch = ratingText.match(/(\d\.?\d?)/);
          const rating = ratingMatch ? ratingMatch[1] : null;

          const href = linkEl ? linkEl.getAttribute('href') : null;
          const bookingUrl = href ? 'https://www.booking.com' + href : null;

          items.push({
            name,
            price,
            priceNum: priceMatch ? parseInt(priceMatch[0].replace(/[$,]/g, '')) : 99999,
            rating,
            url: bookingUrl
          });
        }
      });

      return items;
    });

    await page.close();

    if (hotels.length === 0) {
      return `Booking.com search: ${url}\n\nNo hotels extracted. Click link to view.`;
    }

    // Sort by price
    const sorted = hotels.sort((a, b) => a.priceNum - b.priceNum);

    let result = `Booking.com Hotels in ${location}:\n`;
    if (checkin && checkout) result += `${checkin} to ${checkout}\n`;
    result += '\n';

    sorted.forEach((h, i) => {
      result += `${i + 1}. ${h.name}\n`;
      result += `   ${h.price}`;
      if (h.rating) result += ` | ${h.rating}/10`;
      result += '\n';
      if (h.url) result += `   ${h.url}\n`;
    });

    result += `\nAll results: ${url}`;
    return result;
  } catch (e) {
    return `Booking.com search error: ${e.message}`;
  }
}

// ==================== WEB SEARCH ====================
export async function webSearch(query) {
  try {
    const b = await getBrowser();
    const page = await b.newPage();
    await page.goto(`https://www.google.com/search?q=${encodeURIComponent(query)}`, { waitUntil: 'networkidle', timeout: 30000 });
    await page.waitForTimeout(2000);

    const results = await page.evaluate(() => {
      const items = [];
      const searchResults = document.querySelectorAll('.g');
      searchResults.forEach((r, i) => {
        if (i < 5) {
          const title = r.querySelector('h3');
          const snippet = r.querySelector('.VwiC3b');
          if (title) {
            items.push({
              title: title.textContent,
              snippet: snippet ? snippet.textContent : ''
            });
          }
        }
      });
      return items;
    });

    await page.close();

    if (results.length === 0) {
      return 'No search results found.';
    }

    let output = `Search results for "${query}":\n\n`;
    results.forEach((r, i) => {
      output += `${i + 1}. ${r.title}\n   ${r.snippet}\n\n`;
    });
    return output;
  } catch (e) {
    return `Search error: ${e.message}`;
  }
}

export async function closeBrowser() {
  if (browser) {
    await browser.close();
    browser = null;
  }
}

// CLI interface
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const command = process.argv[2];
  const args = process.argv.slice(3);

  (async () => {
    try {
      let result;
      switch (command) {
        case 'airbnb': {
          const [location, checkin, checkout, guests, bedrooms, petFriendly, hotTub, maxPrice] = args;
          result = await searchAirbnb(
            location,
            checkin || null,
            checkout || null,
            guests ? parseInt(guests) : null,
            bedrooms ? parseInt(bedrooms) : null,
            petFriendly === 'true',
            hotTub === 'true',
            maxPrice ? parseInt(maxPrice) : null
          );
          break;
        }
        case 'flights': {
          const [origin, destination, date, returnDate, passengers] = args;
          result = await searchFlights(origin, destination, date, returnDate || null, passengers ? parseInt(passengers) : 1);
          break;
        }
        case 'kayak': {
          const [origin, destination, date, returnDate, passengers] = args;
          result = await searchKayakFlights(origin, destination, date, returnDate || null, passengers ? parseInt(passengers) : 1);
          break;
        }
        case 'hotels': {
          const [location, checkin, checkout, guests, maxPrice, minRating] = args;
          result = await searchHotels(
            location,
            checkin || null,
            checkout || null,
            guests ? parseInt(guests) : 2,
            maxPrice ? parseInt(maxPrice) : null,
            minRating ? parseFloat(minRating) : null
          );
          break;
        }
        case 'booking': {
          const [location, checkin, checkout, guests, rooms] = args;
          result = await searchBookingHotels(location, checkin || null, checkout || null, guests ? parseInt(guests) : 2, rooms ? parseInt(rooms) : 1);
          break;
        }
        case 'web': {
          result = await webSearch(args.join(' '));
          break;
        }
        default:
          console.log('Travel Search CLI - Usage:');
          console.log('');
          console.log('  AIRBNB:');
          console.log('    node travel-search.js airbnb <location> [checkin] [checkout] [guests] [bedrooms] [petFriendly] [hotTub] [maxPrice]');
          console.log('    Example: node travel-search.js airbnb "Cape Cod" 2025-06-28 2025-07-05 4 2 false false 3000');
          console.log('');
          console.log('  FLIGHTS:');
          console.log('    node travel-search.js flights <origin> <destination> <date> [returnDate] [passengers]');
          console.log('    Example: node travel-search.js flights BOS LAX 2025-06-28 2025-07-05 2');
          console.log('');
          console.log('  KAYAK FLIGHTS:');
          console.log('    node travel-search.js kayak <origin> <destination> <date> [returnDate] [passengers]');
          console.log('    Example: node travel-search.js kayak BOS LAX 2025-06-28 2025-07-05 2');
          console.log('');
          console.log('  HOTELS:');
          console.log('    node travel-search.js hotels <location> <checkin> <checkout> [guests] [maxPrice] [minRating]');
          console.log('    Example: node travel-search.js hotels "Cape Cod" 2025-06-28 2025-07-05 4 300 4.0');
          console.log('');
          console.log('  BOOKING.COM:');
          console.log('    node travel-search.js booking <location> <checkin> <checkout> [guests] [rooms]');
          console.log('    Example: node travel-search.js booking "Cape Cod" 2025-06-28 2025-07-05 4 2');
          console.log('');
          console.log('  WEB:');
          console.log('    node travel-search.js web <query>');
          process.exit(1);
      }
      console.log(result);
      await closeBrowser();
    } catch (e) {
      console.error('Error:', e.message);
      await closeBrowser();
      process.exit(1);
    }
  })();
}
