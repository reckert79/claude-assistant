const { chromium } = require('playwright');

async function scrapeBestBuyMonitors(options = {}) {
  const {
    minSize = 34,
    refreshRate = '240Hz',
    displayType = 'OLED',
    curved = true,
    maxResults = 20
  } = options;

  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    viewport: { width: 1920, height: 1080 }
  });
  const page = await context.newPage();

  // Best Buy search URL for curved OLED 240Hz monitors
  const url = 'https://www.bestbuy.com/site/searchpage.jsp?_dyncharset=UTF-8&browsedCategory=pcmcat374100050018&id=pcat17071&iht=n&ks=960&list=y&qp=displaytype_facet%3DDisplay+Type~OLED%5Escreenrefreshrate_facet%3DRefresh+Rate~240Hz&sc=Global&st=pcmcat374100050018_categoryid$pcmcat143700050048&type=page&usc=All+Categories';

  console.log('Scraping Best Buy for curved OLED 240Hz monitors...');
  console.log('URL:', url);

  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(8000);

    // Try to extract product data from the page
    const monitors = await page.evaluate((minSizeFilter) => {
      const results = [];

      // Best Buy uses .sku-item containers for each product
      const items = document.querySelectorAll('.sku-item, [class*="list-item"], [class*="product-item"], .pricing-price');

      // Fallback: parse the full page text for structured data
      // Look for JSON-LD or structured product data first
      const scripts = document.querySelectorAll('script[type="application/ld+json"]');
      scripts.forEach(script => {
        try {
          const data = JSON.parse(script.textContent);
          if (data['@type'] === 'Product' || (Array.isArray(data) && data[0]?.['@type'] === 'Product')) {
            const products = Array.isArray(data) ? data : [data];
            products.forEach(p => {
              results.push({
                name: p.name,
                price: p.offers?.price || p.offers?.[0]?.price,
                url: p.url || p.offers?.url
              });
            });
          }
        } catch (e) {}
      });

      // If no JSON-LD, parse the DOM
      if (results.length === 0) {
        // Try .sku-item approach
        const skuItems = document.querySelectorAll('.sku-item');
        skuItems.forEach(item => {
          const nameEl = item.querySelector('.sku-title a, .sku-header a, h4 a');
          const priceEl = item.querySelector('[data-testid="customer-price"] span, .priceView-customer-price span, .priceView-hero-price span');
          const savingsEl = item.querySelector('.pricing-price__savings, [data-testid="savings-price"]');
          const originalPriceEl = item.querySelector('.pricing-price__regular-price, [data-testid="was-price"]');
          const ratingEl = item.querySelector('.c-ratings-reviews, [data-testid="rating"]');

          if (nameEl) {
            const name = nameEl.textContent.trim();
            const href = nameEl.getAttribute('href');
            const price = priceEl ? priceEl.textContent.trim() : 'N/A';
            const savings = savingsEl ? savingsEl.textContent.trim() : '';
            const originalPrice = originalPriceEl ? originalPriceEl.textContent.trim() : '';
            const rating = ratingEl ? ratingEl.textContent.trim() : '';

            results.push({
              name,
              price,
              savings,
              originalPrice,
              rating,
              url: href ? 'https://www.bestbuy.com' + href : ''
            });
          }
        });
      }

      // If still no results, try a broader text-based approach
      if (results.length === 0) {
        const allText = document.body.innerText;
        const lines = allText.split('\n').filter(l => l.trim());

        let current = null;
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i].trim();

          // Detect monitor names (contain common monitor keywords)
          if ((line.includes('OLED') || line.includes('Monitor') || line.includes('Gaming')) &&
              (line.includes('"') || line.includes('Hz') || line.includes('Curved')) &&
              line.length > 20 && line.length < 300) {
            if (current && current.price) {
              results.push(current);
            }
            current = { name: line };
          }

          // Detect prices
          const priceMatch = line.match(/\$[\d,]+\.?\d*/);
          if (priceMatch && current && !current.price) {
            current.price = priceMatch[0];
          }

          // Detect savings
          if (line.includes('Save') && line.includes('$') && current) {
            current.savings = line;
          }

          // Detect "Was" price
          if (line.includes('Was') && line.includes('$') && current) {
            current.originalPrice = line;
          }
        }
        if (current && current.price) {
          results.push(current);
        }
      }

      // Filter by screen size if possible
      return results.filter(r => {
        if (!minSizeFilter) return true;
        const sizeMatch = r.name?.match(/(\d{2,3})[\s"']/);
        if (sizeMatch) {
          return parseInt(sizeMatch[1]) >= minSizeFilter;
        }
        return true; // keep if we cant determine size
      });
    }, minSize);

    // Also grab ALL links to monitor product pages for direct URLs
    const productLinks = await page.evaluate(() => {
      const links = [];
      document.querySelectorAll('a[href*="/site/"]').forEach(a => {
        const href = a.getAttribute('href');
        const text = a.textContent.trim();
        if (href && text && (text.includes('OLED') || text.includes('Monitor') || text.includes('Curved')) && text.length > 15) {
          links.push({
            text: text.substring(0, 200),
            href: href.startsWith('http') ? href : 'https://www.bestbuy.com' + href
          });
        }
      });
      return links.slice(0, 30);
    });

    // Take a screenshot for debugging
    await page.screenshot({ path: '/Users/mini/claude-assistant/bestbuy-scrape.png', fullPage: false });

    await browser.close();

    // Calculate discount percentages where possible
    monitors.forEach(m => {
      if (m.originalPrice && m.price) {
        const origMatch = m.originalPrice.match(/\$([\d,]+)/);
        const curMatch = m.price.match(/\$([\d,]+)/);
        if (origMatch && curMatch) {
          const orig = parseFloat(origMatch[1].replace(',', ''));
          const cur = parseFloat(curMatch[1].replace(',', ''));
          if (orig > cur) {
            m.discountPercent = Math.round((1 - cur / orig) * 100);
            m.discountAmount = orig - cur;
          }
        }
      }
    });

    // Sort by discount percentage (biggest first)
    monitors.sort((a, b) => (b.discountPercent || 0) - (a.discountPercent || 0));

    return {
      success: true,
      monitors: monitors.slice(0, maxResults),
      productLinks,
      searchUrl: url,
      scrapedAt: new Date().toISOString()
    };

  } catch (error) {
    await browser.close();
    return { success: false, error: error.message, url };
  }
}

// CLI execution
if (require.main === module) {
  const args = process.argv.slice(2);
  const options = {};

  for (let i = 0; i < args.length; i += 2) {
    if (args[i] && args[i].startsWith('--')) {
      const key = args[i].replace('--', '');
      options[key] = isNaN(args[i + 1]) ? args[i + 1] : parseInt(args[i + 1]);
    }
  }

  scrapeBestBuyMonitors(options).then(result => {
    console.log(JSON.stringify(result, null, 2));
  });
}

module.exports = { scrapeBestBuyMonitors };
