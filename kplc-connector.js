/**
 * KPLC Real-Data Connector
 * 
 * Connects to real Kenya Power data sources:
 *  1. Dennis Kabui's public KPLC Token API (no auth needed — just meter number)
 *  2. KPLC Self-Service Portal (selfservice.kplc.co.ke) with Bearer token
 *  3. Puppeteer-based scraping of selfservice.kplc.co.ke (optional fallback)
 * 
 * Zero external dependencies for core functionality (uses Node built-in fetch).
 * Puppeteer is optional and only loaded if installed.
 */
const crypto = require('crypto');

const KPLC_PUBLIC_API = 'https://denniskabui.com/projects/my-kplc-token/api/tokens';
const KPLC_SELFSERVICE_BASE = 'https://selfservice.kplc.co.ke';

// Try to load scraper (optional — only if puppeteer-core is installed)
let scrapeKplcPortal;
try {
  scrapeKplcPortal = require('./kplc-scraper').scrapeKplcPortal;
} catch { /* scraper not available */ }

// ─── Tariff bands (EPRA gazetted, effective 2024/2025) ───
const TARIFF_BANDS = [
  { upTo: 10,   rate: 12.00,  label: 'Lifeline (0–10 kWh)' },
  { upTo: 100,  rate: 15.80,  label: 'Band 1 (11–100 kWh)' },
  { upTo: 200,  rate: 20.57,  label: 'Band 2 (101–200 kWh)' },
  { upTo: Infinity, rate: 23.00, label: 'Band 3 (201+ kWh)' }
];
const FIXED_CHARGE_PER_MONTH = 150;  // KSh standing charge

function estimateUnitsFromAmount(amount) {
  // Rough estimate: subtract fixed charge, then divide by weighted average rate
  const net = Math.max(0, amount - FIXED_CHARGE_PER_MONTH);
  // Use an average rate of ~17.5 KSh/kWh for estimation
  return Number((net / 17.5).toFixed(2));
}

function estimateCostForUnits(units) {
  let remaining = units;
  let cost = 0;
  for (const band of TARIFF_BANDS) {
    const prev = band === TARIFF_BANDS[0] ? 0 : TARIFF_BANDS[TARIFF_BANDS.indexOf(band) - 1].upTo;
    const bandSize = band.upTo === Infinity ? remaining : Math.min(remaining, band.upTo - prev);
    if (bandSize <= 0) break;
    cost += bandSize * band.rate;
    remaining -= bandSize;
    if (remaining <= 0) break;
  }
  return Number(cost.toFixed(2));
}

// ─── Normalize a token purchase record from various API shapes ───
function normalizeTokenItem(item, meterNumber) {
  if (!item || typeof item !== 'object') return null;

  // Handle the denniskabui.com API format
  const amount = Number(
    item.trnAmount ?? item.amount ?? item.totalAmount ?? item.paidAmount ?? item.amnt ?? NaN
  );
  const units = Number(
    item.trnUnits ?? item.units ?? item.kwh ?? item.tokenUnits ?? item.unit ?? NaN
  );
  
  // If amount is valid but units aren't, estimate
  const finalUnits = Number.isFinite(units) && units > 0 
    ? units 
    : (Number.isFinite(amount) && amount > 0 ? estimateUnitsFromAmount(amount) : NaN);
  const finalAmount = Number.isFinite(amount) && amount > 0 
    ? amount 
    : (Number.isFinite(units) && units > 0 ? estimateCostForUnits(units) : NaN);

  if (!Number.isFinite(finalUnits) || finalUnits <= 0 || !Number.isFinite(finalAmount) || finalAmount <= 0) {
    return null;
  }

  // Token number
  const rawToken = String(item.tokenNo ?? item.token ?? item.tokenNumber ?? item.pin ?? '').replace(/[^0-9]/g, '');
  const tokenLast4 = rawToken.length >= 4 ? rawToken.slice(-4) : null;
  const tokenFull = rawToken.length >= 16 ? rawToken : null;

  // Receipt number
  const receiptNo = item.recptNo ?? item.receiptNumber ?? item.receipt ?? null;

  // Date handling (denniskabui uses trnTimestamp as epoch ms)
  let date;
  if (item.trnTimestamp) {
    const ts = Number(item.trnTimestamp);
    date = new Date(ts > 1e12 ? ts : ts * 1000);
  } else {
    const rawDate = item.date ?? item.purchaseDate ?? item.createdAt ?? item.transactionDate ?? '';
    date = rawDate ? new Date(rawDate) : new Date();
  }
  if (Number.isNaN(date.getTime())) date = new Date();

  // Payment method
  const paymentMethod = item.pMethod ?? item.paymentMethod ?? 'Unknown';

  // Cost breakdown (concepts from denniskabui API)
  const concepts = Array.isArray(item.concepts) ? item.concepts : [];

  const id = crypto
    .createHash('sha256')
    .update(`kplc|${meterNumber}|${finalAmount}|${finalUnits}|${date.toISOString().slice(0, 10)}|${tokenLast4 || receiptNo || ''}`)
    .digest('hex')
    .slice(0, 16);

  return {
    id,
    source: 'kplc',
    amount: Number(finalAmount.toFixed(2)),
    units: Number(finalUnits.toFixed(2)),
    meterNumber: meterNumber || null,
    meterLast4: meterNumber ? String(meterNumber).slice(-4) : null,
    tokenLast4,
    tokenFull,
    receiptNo,
    paymentMethod,
    concepts,
    date: date.toISOString().slice(0, 10),
    timestamp: date.toISOString(),
    receivedAt: new Date().toISOString()
  };
}

// ─── Extract array from various KPLC JSON response shapes ───
function extractItems(payload) {
  if (Array.isArray(payload)) return payload;
  if (!payload || typeof payload !== 'object') return [];
  // denniskabui API uses { success: true, data: [...] }
  if (payload.success && Array.isArray(payload.data)) return payload.data;
  for (const key of ['data', 'tokens', 'purchases', 'history', 'records', 'results', 'colData', 'transactions']) {
    if (Array.isArray(payload[key])) return payload[key];
  }
  if (payload.data && typeof payload.data === 'object') {
    return extractItems(payload.data);
  }
  return [];
}

// ─── Source 1: Dennis Kabui's Public KPLC Token API ───
async function fetchFromPublicAPI(meterNumber, fetchImpl) {
  const url = `${KPLC_PUBLIC_API}/${encodeURIComponent(meterNumber)}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);

  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      headers: {
        'Accept': 'application/json',
        'User-Agent': 'TokenWise-KPLC-Tracker/2.0'
      },
      signal: controller.signal
    });
    clearTimeout(timer);

    if (!res.ok) {
      return { ok: false, error: `Public API returned HTTP ${res.status}`, purchases: [] };
    }

    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {
      return { ok: false, error: 'Public API returned invalid JSON', purchases: [] };
    }

    const items = extractItems(json);
    const purchases = items.map(item => normalizeTokenItem(item, meterNumber)).filter(Boolean);

    return {
      ok: true,
      source: 'public_api',
      purchases,
      raw: json
    };
  } catch (err) {
    clearTimeout(timer);
    return {
      ok: false,
      error: err.name === 'AbortError'
        ? 'Public API request timed out'
        : (err.message || 'Network error reaching public API'),
      purchases: []
    };
  }
}

// ─── Source 2: KPLC Self-Service Portal ───
async function fetchFromSelfService(meterNumber, bearerToken, fetchImpl, baseUrl) {
  const base = (baseUrl || KPLC_SELFSERVICE_BASE).replace(/\/+$/, '');
  const endpoints = [
    `${base}/api/publicData/4/newContractList?serialNumberMeter=${encodeURIComponent(meterNumber)}`,
    `${base}/api/publicData/2.0.1/newContractList?serialNumberMeter=${encodeURIComponent(meterNumber)}`,
    `${base}/api/publicData/4/newContractList?accountReference=${encodeURIComponent(meterNumber)}`,
    `${base}/api/publicData/4/getData?serialNumber=${encodeURIComponent(meterNumber)}`
  ];

  const headers = {
    'Accept': 'application/json, text/plain, */*',
    'User-Agent': 'TokenWise-KPLC-Tracker/2.0',
    'Origin': base,
    'Referer': `${base}/`
  };
  if (bearerToken) {
    const token = String(bearerToken).trim();
    headers['Authorization'] = token.toLowerCase().startsWith('bearer ') ? token : `Bearer ${token}`;
  }

  let sawAuthError = false;
  let lastError = null;
  let contractInfo = null;

  for (const url of endpoints) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    try {
      const res = await fetchImpl(url, { method: 'GET', headers, signal: controller.signal });
      clearTimeout(timer);

      if (res.status === 401 || res.status === 403) {
        sawAuthError = true;
        continue;
      }
      if (!res.ok) {
        lastError = `KPLC portal returned HTTP ${res.status}`;
        continue;
      }

      const contentType = res.headers.get('content-type') || '';
      const text = await res.text();
      
      // If HTML is returned, it's a login redirect
      if (!contentType.includes('json') && text.trim().startsWith('<')) {
        sawAuthError = true;
        continue;
      }

      let json;
      try {
        json = JSON.parse(text);
      } catch {
        lastError = 'KPLC portal returned non-JSON data';
        continue;
      }

      const items = extractItems(json);
      const purchases = items.map(item => normalizeTokenItem(item, meterNumber)).filter(Boolean);

      // Also try to extract contract/account info
      if (json.data && typeof json.data === 'object' && !Array.isArray(json.data)) {
        contractInfo = {
          customerName: json.data.customerName || json.data.name || null,
          accountReference: json.data.accountReference || json.data.contractAccount || null,
          county: json.data.county || json.data.area || null,
          meterType: json.data.meterType || (json.data.prepaid !== undefined ? (json.data.prepaid ? 'Prepaid' : 'Postpaid') : null),
          tariffClass: json.data.tariffClass || json.data.rateCategory || null
        };
      }

      return {
        ok: purchases.length > 0 || contractInfo !== null,
        source: 'selfservice_portal',
        purchases,
        contractInfo,
        raw: json
      };
    } catch (err) {
      clearTimeout(timer);
      lastError = err.name === 'AbortError'
        ? 'KPLC portal request timed out'
        : (err.message || 'Network error reaching KPLC portal');
    }
  }

  if (sawAuthError) {
    return {
      ok: false,
      error: 'KPLC portal requires authentication. Get a Bearer token from selfservice.kplc.co.ke → Developer Tools → Network tab.',
      authRequired: true,
      purchases: []
    };
  }

  return {
    ok: false,
    error: lastError || 'Could not reach KPLC self-service portal',
    purchases: []
  };
}

// ─── Main sync function: tries all sources ───
async function syncKplcAccount(config, fetchImpl = globalThis.fetch) {
  const checkedAt = new Date().toISOString();
  const meter = String(config?.meterNumber || '').trim();
  
  if (!meter) {
    return {
      ok: false,
      status: 'not_configured',
      message: 'Enter your KPLC prepaid meter number to start syncing real data.',
      purchases: [],
      sources: [],
      checkedAt
    };
  }

  if (typeof fetchImpl !== 'function') {
    return {
      ok: false,
      status: 'unreachable',
      message: 'Fetch API unavailable. Upgrade to Node.js 18+.',
      purchases: [],
      sources: [],
      checkedAt
    };
  }

  const allPurchases = [];
  const seenIds = new Set();
  const sourceResults = [];
  let contractInfo = null;

  // ── Source 1: Public API (always tried first, no auth needed) ──
  const publicResult = await fetchFromPublicAPI(meter, fetchImpl);
  sourceResults.push({
    name: 'KPLC Token API (Public)',
    ok: publicResult.ok,
    count: publicResult.purchases.length,
    error: publicResult.error || null
  });
  
  for (const p of publicResult.purchases) {
    if (!seenIds.has(p.id)) {
      allPurchases.push(p);
      seenIds.add(p.id);
    }
  }

  // ── Source 2: Self-Service Portal (tried if Bearer token provided) ──
  if (config.bearerToken) {
    const portalResult = await fetchFromSelfService(meter, config.bearerToken, fetchImpl, config.baseUrl);
    sourceResults.push({
      name: 'KPLC Self-Service Portal',
      ok: portalResult.ok,
      count: portalResult.purchases.length,
      error: portalResult.error || null,
      authRequired: portalResult.authRequired || false
    });

    if (portalResult.contractInfo) {
      contractInfo = portalResult.contractInfo;
    }
    
    for (const p of portalResult.purchases) {
      if (!seenIds.has(p.id)) {
        allPurchases.push(p);
        seenIds.add(p.id);
      }
    }
  } else {
    sourceResults.push({
      name: 'KPLC Self-Service Portal',
      ok: false,
      count: 0,
      error: 'No Bearer token configured. Optional: grab one from selfservice.kplc.co.ke for extra data.',
      authRequired: true
    });
  }

  // ── Source 3: Puppeteer Scraper (tried if available and other sources didn't get data) ──
  if (scrapeKplcPortal && allPurchases.length === 0 && config.useScraper !== false) {
    try {
      const scraperResult = await scrapeKplcPortal({
        meterNumber: meter,
        username: config.username,
        password: config.password,
        chromePath: config.chromePath,
        headless: config.headless !== false,
        timeout: 30000
      });
      sourceResults.push({
        name: 'KPLC Portal Scraper (Puppeteer)',
        ok: scraperResult.ok,
        count: scraperResult.purchases.length,
        error: scraperResult.error || scraperResult.message || null
      });
      if (scraperResult.contractInfo) contractInfo = scraperResult.contractInfo;
      for (const p of scraperResult.purchases || []) {
        if (!seenIds.has(p.id)) {
          allPurchases.push(p);
          seenIds.add(p.id);
        }
      }
    } catch (err) {
      sourceResults.push({
        name: 'KPLC Portal Scraper (Puppeteer)',
        ok: false,
        count: 0,
        error: err.message
      });
    }
  } else if (!scrapeKplcPortal) {
    sourceResults.push({
      name: 'KPLC Portal Scraper (Puppeteer)',
      ok: false,
      count: 0,
      error: 'Not installed. Run: npm install puppeteer-core'
    });
  }

  // Sort purchases newest first
  allPurchases.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));

  const anyOk = sourceResults.some(s => s.ok);
  
  let status, message;
  if (anyOk && allPurchases.length > 0) {
    status = 'synced';
    message = `✅ Synced ${allPurchases.length} real token purchase(s) for meter ${meter}.`;
  } else if (anyOk && allPurchases.length === 0) {
    status = 'no_records';
    message = `Connected to KPLC but no token records found for meter ${meter}. Double-check the meter number.`;
  } else {
    const errors = sourceResults.map(s => s.error).filter(Boolean).join('; ');
    status = 'error';
    message = `Could not fetch data: ${errors}`;
  }

  return {
    ok: anyOk,
    status,
    message,
    purchases: allPurchases,
    contractInfo,
    sources: sourceResults,
    checkedAt
  };
}

module.exports = {
  syncKplcAccount,
  normalizeTokenItem,
  extractItems,
  fetchFromPublicAPI,
  fetchFromSelfService,
  estimateUnitsFromAmount,
  estimateCostForUnits,
  TARIFF_BANDS,
  FIXED_CHARGE_PER_MONTH
};
