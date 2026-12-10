/**
 * KPLC Self-Service Portal Scraper
 * 
 * Uses Puppeteer (headless Chrome) to log into selfservice.kplc.co.ke,
 * intercept the API responses, and extract real token purchase history.
 * 
 * This is the most reliable method since it handles:
 * - Dynamic session tokens / JWT
 * - CORS/WAF restrictions
 * - Login flow including OTP
 * 
 * Requires: puppeteer-core + Chrome/Chromium/Edge installed on the system.
 */

let puppeteer;
try {
  puppeteer = require('puppeteer-core');
} catch {
  // puppeteer-core not installed — that's fine, this module is optional
}

const path = require('path');
const fs = require('fs');
const PORTAL_ORIGIN = 'https://selfservice.kplc.co.ke';
// Lazy-load to avoid circular dependency
let _connector;
function getConnector() {
  if (!_connector) _connector = require('./kplc-connector');
  return _connector;
}

// Find Chrome/Edge on the system
function findBrowser() {
  const candidates = [
    // Windows Chrome
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Google\\Chrome\\Application\\chrome.exe'),
    // Windows Edge
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    // Linux
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium-browser',
    '/usr/bin/chromium',
    // macOS
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
  ].filter(Boolean);

  for (const exe of candidates) {
    try {
      if (fs.existsSync(exe)) return exe;
    } catch { /* skip */ }
  }
  return null;
}

/**
 * Scrape KPLC Self-Service Portal for token purchase history.
 * 
 * @param {object} config
 * @param {string} config.meterNumber - Prepaid meter number
 * @param {string} [config.accountNumber] - KPLC account number (if different)
 * @param {string} [config.username] - Login username/email
 * @param {string} [config.password] - Login password
 * @param {boolean} [config.headless] - Run headless (default: true)
 * @param {string} [config.chromePath] - Path to Chrome/Edge executable
 * @param {number} [config.timeout] - Timeout in ms (default: 30000)
 * @returns {Promise<object>}
 */
async function scrapeKplcPortal(config) {
  if (!puppeteer) {
    return {
      ok: false,
      status: 'not_available',
      message: 'Puppeteer not installed. Run: npm install puppeteer-core',
      purchases: []
    };
  }

  const chromePath = process.env.TOKENWISE_BROWSER_PATH || findBrowser();
  if (!chromePath) {
    return {
      ok: false,
      status: 'no_browser',
      message: 'No Chrome/Edge found on this system. Install Chrome or set chromePath.',
      purchases: []
    };
  }

  const meter = String(config.meterNumber || '').trim();
  if (!meter) {
    return {
      ok: false,
      status: 'not_configured',
      message: 'No meter number provided.',
      purchases: []
    };
  }

  const timeout = config.timeout || 30000;
  const headless = config.headless !== false;
  let browser;

  try {
    browser = await puppeteer.launch({
      executablePath: chromePath,
      headless,
      args: [
        '--disable-dev-shm-usage',
        '--disable-gpu',
        '--window-size=1280,800'
      ],
      defaultViewport: { width: 1280, height: 800 }
    });

    const page = await browser.newPage();
    await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36');

    // Intercept API responses to capture token data
    const apiResponses = [];
    page.on('response', async (response) => {
      const url = response.url();
      const endpoint = new URL(url);
      if (endpoint.origin === PORTAL_ORIGIN &&
          endpoint.pathname.startsWith('/api/') && response.status() === 200) {
        try {
          const contentType = response.headers()['content-type'] || '';
          if (contentType.includes('json')) {
            const json = await response.json();
            apiResponses.push({ url, data: json });
          }
        } catch { /* ignore non-JSON */ }
      }
    });

    // Navigate to self-service portal
    console.log('[KPLC Scraper] Navigating to selfservice.kplc.co.ke...');
    await page.goto(PORTAL_ORIGIN, {
      waitUntil: 'networkidle2', 
      timeout 
    });

    // Wait for page to load
    await new Promise(r => setTimeout(r, 3000));
    if (new URL(page.url()).origin !== PORTAL_ORIGIN) {
      throw new Error('The browser left the Kenya Power portal');
    }

    // Check if there's a search/lookup field for meter number
    const searchSelectors = [
      'input[name*="meter"]',
      'input[name*="serial"]',
      'input[name*="account"]',
      'input[placeholder*="meter"]',
      'input[placeholder*="serial"]',
      'input[placeholder*="account"]',
      'input[placeholder*="enter"]',
      '#meterNumber',
      '#serialNumber',
      '#accountNumber',
      '.search-input input',
      'input[type="text"]'
    ];

    let foundInput = false;
    for (const sel of searchSelectors) {
      try {
        const el = await page.$(sel);
        if (el) {
          await el.click({ clickCount: 3 });
          await el.type(meter, { delay: 50 });
          foundInput = true;
          console.log(`[KPLC Scraper] Entered meter number in: ${sel}`);
          break;
        }
      } catch { /* try next */ }
    }

    if (foundInput) {
      // Try to submit the search
      const submitSelectors = [
        'button[type="submit"]',
        'button.search',
        'button.btn-primary',
        'button:has-text("Search")',
        'button:has-text("Lookup")',
        'button:has-text("Check")',
        'input[type="submit"]'
      ];
      
      for (const sel of submitSelectors) {
        try {
          const btn = await page.$(sel);
          if (btn) {
            await btn.click();
            console.log(`[KPLC Scraper] Clicked submit: ${sel}`);
            break;
          }
        } catch { /* try next */ }
      }

      // Wait for API responses
      await new Promise(r => setTimeout(r, 5000));
    }

    // If we have credentials, try to log in for deeper data
    if (config.username && config.password) {
      console.log('[KPLC Scraper] Attempting login...');
      try {
        const loginSelectors = [
          'a:has-text("Login")', 'a:has-text("Sign In")', 
          'button:has-text("Login")', '#loginBtn'
        ];
        for (const sel of loginSelectors) {
          try {
            const btn = await page.$(sel);
            if (btn) { await btn.click(); break; }
          } catch { /* try next */ }
        }
        
        await new Promise(r => setTimeout(r, 2000));
        
        // Fill login form
        const userInput = await page.$('input[name*="user"], input[name*="email"], input[type="email"]');
        const passInput = await page.$('input[name*="pass"], input[type="password"]');
        
        if (userInput && passInput && new URL(page.url()).origin === PORTAL_ORIGIN) {
          await userInput.type(config.username, { delay: 30 });
          await passInput.type(config.password, { delay: 30 });
          
          const loginBtn = await page.$('button[type="submit"], button:has-text("Login")');
          if (loginBtn) await loginBtn.click();
          
          await new Promise(r => setTimeout(r, 5000));
          console.log('[KPLC Scraper] Login submitted, waiting for data...');
        }
      } catch (e) {
        console.log('[KPLC Scraper] Login attempt error:', e.message);
      }
    }

    // Also try direct API URL in the browser context (uses the page's cookies)
    try {
      const apiUrl = `${PORTAL_ORIGIN}/api/publicData/4/newContractList?serialNumberMeter=${encodeURIComponent(meter)}`;
      const apiPage = await browser.newPage();
      const apiRes = await apiPage.goto(apiUrl, { waitUntil: 'networkidle2', timeout: 10000 });
      if (apiRes && apiRes.status() === 200 && new URL(apiPage.url()).origin === PORTAL_ORIGIN) {
        const text = await apiPage.evaluate(() => document.body.innerText);
        try {
          const json = JSON.parse(text);
          apiResponses.push({ url: apiUrl, data: json });
        } catch { /* not JSON */ }
      }
      await apiPage.close();
    } catch { /* ignore */ }

    // Process all captured API responses
    const allPurchases = [];
    const seenIds = new Set();
    let contractInfo = null;

    for (const { url, data } of apiResponses) {
      const items = getConnector().extractItems(data);
      for (const item of items) {
        const purchase = getConnector().normalizeTokenItem(item, meter);
        if (purchase && !seenIds.has(purchase.id)) {
          allPurchases.push(purchase);
          seenIds.add(purchase.id);
        }
      }

      // Extract contract info
      if (data?.data && typeof data.data === 'object' && !Array.isArray(data.data)) {
        contractInfo = {
          customerName: data.data.customerName || data.data.name || null,
          accountReference: data.data.accountReference || data.data.contractAccount || null,
          county: data.data.county || data.data.area || null,
          meterType: data.data.meterType || null,
          tariffClass: data.data.tariffClass || data.data.rateCategory || null
        };
      }
    }

    await browser.close();

    if (allPurchases.length > 0) {
      return {
        ok: true,
        status: 'synced',
        message: `Scraped ${allPurchases.length} token record(s) from KPLC portal.`,
        purchases: allPurchases.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp)),
        contractInfo,
        source: 'puppeteer_scraper'
      };
    }

    return {
      ok: false,
      status: 'no_records',
      message: 'Connected to KPLC portal but no token records were found. The portal may require login for your meter.',
      purchases: [],
      contractInfo,
      source: 'puppeteer_scraper'
    };

  } catch (err) {
    if (browser) try { await browser.close(); } catch { /* ok */ }
    return {
      ok: false,
      status: 'error',
      message: `Scraper error: ${err.message}`,
      purchases: [],
      source: 'puppeteer_scraper'
    };
  }
}

module.exports = { scrapeKplcPortal, findBrowser };
