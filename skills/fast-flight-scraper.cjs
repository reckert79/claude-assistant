#!/usr/bin/env node

/**
 * Fast Flight Scraper - Uses direct HTTP requests instead of browser automation
 * Similar approach to the Airbnb scraper but for flights via Kayak/Google Flights APIs
 */

const https = require('https');
const http = require('http');

// Airport codes mapping
const airportCodes = {
  'boston': 'BOS',
  'jacksonville': 'JAX',
  'amelia island': 'JAX',
  'new york': 'JFK',
  'los angeles': 'LAX',
  'chicago': 'ORD',
  'miami': 'MIA',
  'atlanta': 'ATL',
  'denver': 'DEN',
  'seattle': 'SEA',
  'san francisco': 'SFO',
  'orlando': 'MCO',
  'las vegas': 'LAS',
  'phoenix': 'PHX',
  'dallas': 'DFW',
  'houston': 'IAH',
  'stowe': 'BTV',
  'stover': 'BTV',
  'vermont': 'BTV'
};

function getAirportCode(city) {
  const lower = city.toLowerCase();
  return airportCodes[lower] || city.toUpperCase();
}

// Format date from YYYY-MM-DD to the format needed
function formatDate(dateStr) {
  return dateStr; // Most APIs accept YYYY-MM-DD
}

// Build Google Flights URL (for direct link)
function buildGoogleFlightsUrl(from, to, departDate, returnDate, adults, children) {
  const fromCode = getAirportCode(from);
  const toCode = getAirportCode(to);

  // Google Flights URL format
  // Example: https://www.google.com/travel/flights?q=Flights%20to%20JAX%20from%20BOS%20on%202025-05-18%20through%202025-05-23
  const passengers = adults + children;

  const url = `https://www.google.com/travel/flights/search?tfs=CBwQAhoeEgoyMDI1LTA1LTE4agcIARIDQk9TcgcIARIDSkFYGh4SCjIwMjUtMDUtMjNqBwgBEgNKQVhyBwgBEgNCT1NCAQFIAXABggELCP___________wFAAQ&hl=en&gl=us&curr=USD`;

  // Better URL format
  const simpleUrl = `https://www.google.com/travel/flights?q=Flights+from+${fromCode}+to+${toCode}+on+${departDate}+returning+${returnDate}&curr=USD`;

  return simpleUrl;
}

// Build Kayak URL
function buildKayakUrl(from, to, departDate, returnDate, adults = 1, children = 0) {
  const fromCode = getAirportCode(from);
  const toCode = getAirportCode(to);

  // Format: YYYY-MM-DD
  const url = `https://www.kayak.com/flights/${fromCode}-${toCode}/${departDate}/${returnDate}/${adults}adults${children > 0 ? '/' + children + 'children' : ''}?sort=bestflight_a`;

  return url;
}

// Build Skyscanner URL
function buildSkyscannerUrl(from, to, departDate, returnDate, adults = 1, children = 0) {
  const fromCode = getAirportCode(from);
  const toCode = getAirportCode(to);

  // Skyscanner uses different date format: YYMMDD
  const dDate = departDate.replace(/-/g, '').substring(2);
  const rDate = returnDate.replace(/-/g, '').substring(2);

  const url = `https://www.skyscanner.com/transport/flights/${fromCode.toLowerCase()}/${toCode.toLowerCase()}/${dDate}/${rDate}/?adults=${adults}&children=${children}&adultsv2=${adults}&childrenv2=${children}&cabinclass=economy&rtn=1&preferdirects=false&outboundaltsen498=true&inboundaltsenabled=true`;

  return url;
}

// Use SerpAPI or similar for actual flight data (if API key available)
async function fetchFlightData(options) {
  const { from, to, departDate, returnDate, adults = 2, children = 0 } = options;

  const fromCode = getAirportCode(from);
  const toCode = getAirportCode(to);

  console.log(`\n=== Flight Search ===`);
  console.log(`Route: ${from} (${fromCode}) -> ${to} (${toCode})`);
  console.log(`Dates: ${departDate} to ${returnDate}`);
  console.log(`Passengers: ${adults} adults, ${children} children`);

  // Generate all booking links
  const googleUrl = buildGoogleFlightsUrl(from, to, departDate, returnDate, adults, children);
  const kayakUrl = buildKayakUrl(from, to, departDate, returnDate, adults, children);
  const skyscannerUrl = buildSkyscannerUrl(from, to, departDate, returnDate, adults, children);

  console.log(`\n=== Direct Booking Links ===`);
  console.log(`\nGoogle Flights:\n${googleUrl}`);
  console.log(`\nKayak:\n${kayakUrl}`);
  console.log(`\nSkyscanner:\n${skyscannerUrl}`);

  // Try to fetch from a flight API
  // For now, return the URLs since most flight sites heavily protect against scraping

  return {
    from: fromCode,
    to: toCode,
    departDate,
    returnDate,
    passengers: { adults, children },
    urls: {
      google: googleUrl,
      kayak: kayakUrl,
      skyscanner: skyscannerUrl
    }
  };
}

// Search multiple date combinations
async function searchFlexibleDates(options) {
  const { from, to, baseDepartDate, baseReturnDate, flexDays = 2, adults = 2, children = 0 } = options;

  const results = [];
  const baseDepart = new Date(baseDepartDate);
  const baseReturn = new Date(baseReturnDate);

  console.log(`\n=== Flexible Date Search ===`);
  console.log(`Searching +/- ${flexDays} days around ${baseDepartDate} to ${baseReturnDate}`);

  // Generate date combinations
  for (let dOffset = -flexDays; dOffset <= flexDays; dOffset++) {
    for (let rOffset = -flexDays; rOffset <= flexDays; rOffset++) {
      const depart = new Date(baseDepart);
      depart.setDate(depart.getDate() + dOffset);

      const returnD = new Date(baseReturn);
      returnD.setDate(returnD.getDate() + rOffset);

      // Make sure return is after depart
      if (returnD <= depart) continue;

      const departStr = depart.toISOString().split('T')[0];
      const returnStr = returnD.toISOString().split('T')[0];

      results.push({
        departDate: departStr,
        returnDate: returnStr,
        kayakUrl: buildKayakUrl(from, to, departStr, returnStr, adults, children),
        googleUrl: buildGoogleFlightsUrl(from, to, departStr, returnStr, adults, children),
        skyscannerUrl: buildSkyscannerUrl(from, to, departStr, returnStr, adults, children)
      });
    }
  }

  console.log(`\nGenerated ${results.length} date combinations`);

  // Print top combinations
  console.log(`\n=== Date Options ===\n`);
  results.slice(0, 10).forEach((r, i) => {
    console.log(`${i + 1}. ${r.departDate} to ${r.returnDate}`);
    console.log(`   Kayak: ${r.kayakUrl}`);
  });

  return results;
}

// Main execution
async function main() {
  const args = process.argv.slice(2);
  const options = {
    from: 'Boston',
    to: 'Jacksonville',
    baseDepartDate: '2025-05-20',
    baseReturnDate: '2025-05-23',
    flexDays: 2,
    adults: 3,
    children: 1
  };

  // Parse command line args
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--from') options.from = args[++i];
    if (args[i] === '--to') options.to = args[++i];
    if (args[i] === '--depart') options.baseDepartDate = args[++i];
    if (args[i] === '--return') options.baseReturnDate = args[++i];
    if (args[i] === '--flex') options.flexDays = parseInt(args[++i]);
    if (args[i] === '--adults') options.adults = parseInt(args[++i]);
    if (args[i] === '--children') options.children = parseInt(args[++i]);
  }

  // Run search
  const results = await searchFlexibleDates(options);

  // Also get single search result
  console.log(`\n=== Primary Search ===`);
  await fetchFlightData({
    from: options.from,
    to: options.to,
    departDate: options.baseDepartDate,
    returnDate: options.baseReturnDate,
    adults: options.adults,
    children: options.children
  });

  console.log(`\n=== SEARCH COMPLETE ===`);
  console.log(`\nTip: Open the Kayak or Google Flights links above to see actual prices.`);
  console.log(`The URLs are pre-configured with your search criteria.`);

  return results;
}

main().catch(err => {
  console.error('Error:', err);
  process.exit(1);
});
