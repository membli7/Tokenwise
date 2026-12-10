/* TokenWise v2 — Real KPLC data server with usage tracking & analytics. */
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { syncKplcAccount, TARIFF_BANDS, FIXED_CHARGE_PER_MONTH, estimateCostForUnits } = require('./kplc-connector');

const ROOT = __dirname;
const ALLOWED_STATIC_FILES = new Set(['index.html', 'app.js', 'styles.css', 'alerts.css']);
const UI_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'";
const MAX_BODY_BYTES = 64 * 1024;

function loadDotEnv(envPath) {
  if (!fs.existsSync(envPath)) return;
  try {
    const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      const val = trimmed.slice(eq + 1).trim().replace(/^['"]|['"]$/g, '');
      if (key && !(key in process.env)) process.env[key] = val;
    }
  } catch { /* ignore */ }
}

function resolveSecret(dataDir) {
  if (process.env.TOKENWISE_INGEST_KEY && process.env.TOKENWISE_INGEST_KEY.length >= 20) {
    return process.env.TOKENWISE_INGEST_KEY;
  }
  const configPath = path.join(dataDir, 'bridge-config.json');
  if (fs.existsSync(configPath)) {
    try {
      const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      if (typeof cfg.ingestKey === 'string' && cfg.ingestKey.length >= 20) return cfg.ingestKey;
    } catch { /* fall through */ }
  }
  const generated = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(configPath, JSON.stringify({ ingestKey: generated }, null, 2) + '\n', { mode: 0o600 });
  return generated;
}

function isLoopbackAddress(addr) {
  if (!addr) return false;
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function createAppServer(options = {}) {
  const dataDir = options.dataDir || process.env.TOKENWISE_DATA_DIR || path.join(ROOT, 'data');
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });

  const secret = options.secret || resolveSecret(dataDir);
  const fetchImpl = options.fetchImpl || globalThis.fetch;

  const PURCHASES_FILE = path.join(dataDir, 'sms-purchases.json');
  const STATE_FILE = path.join(dataDir, 'tracker-state.json');
  const KPLC_CONFIG_FILE = path.join(dataDir, 'kplc-config.json');
  const KPLC_STATUS_FILE = path.join(dataDir, 'kplc-status.json');
  const USAGE_LOG_FILE = path.join(dataDir, 'usage-log.json');

  const defaultState = () => ({
    balance: 0,
    alertAt: 5,
    readingDate: new Date().toISOString().slice(0, 10),
    meterReadings: [],
    purchases: [],
    appliances: [],
    dailyUsage: {},  // { "2026-12-01": { used: 4.2, cost: 65 }, ... }
    meterNumber: '',
    contractInfo: null,
    lastSyncAt: null,
    updatedAt: new Date().toISOString()
  });

  function readJson(file, fallback) {
    try {
      if (!fs.existsSync(file)) return typeof fallback === 'function' ? fallback() : fallback;
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      return typeof fallback === 'function' ? fallback() : fallback;
    }
  }

  function writeJson(file, value) {
    const temporary = `${file}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporary, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
      fs.renameSync(temporary, file);
    } finally {
      if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
    }
  }

  if (!fs.existsSync(PURCHASES_FILE)) writeJson(PURCHASES_FILE, []);
  if (!fs.existsSync(STATE_FILE)) writeJson(STATE_FILE, defaultState());
  if (!fs.existsSync(USAGE_LOG_FILE)) writeJson(USAGE_LOG_FILE, []);

  for (const file of [STATE_FILE, PURCHASES_FILE]) {
    const saved = readJson(file, null);
    const purchases = file === STATE_FILE ? saved?.purchases : saved;
    if (!Array.isArray(purchases) || !purchases.some(p => p && Object.hasOwn(p, 'tokenFull'))) continue;
    const redacted = purchases.map(redactPurchaseToken);
    writeJson(file, file === STATE_FILE ? { ...saved, purchases: redacted } : redacted);
  }

  const sseClients = new Set();
  const rateMap = new Map();
  let pollTimer = null;

  function sameSecret(value) {
    if (typeof value !== 'string') return false;
    const a = Buffer.from(value);
    const b = Buffer.from(secret);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  function rateLimited(req, res) {
    const now = Date.now();
    if (rateMap.size > 1000) {
      for (const [k, v] of rateMap.entries()) {
        if (now > v.reset) rateMap.delete(k);
      }
    }
    const ip = req.socket?.remoteAddress || 'unknown';
    const entry = rateMap.get(ip) || { count: 0, reset: now + 60_000 };
    if (now > entry.reset) { entry.count = 0; entry.reset = now + 60_000; }
    entry.count++;
    rateMap.set(ip, entry);
    if (entry.count > 60) {
      send(res, 429, { error: 'Too many requests' });
      return true;
    }
    return false;
  }

  function send(res, status, obj) {
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer'
    });
    res.end(JSON.stringify(obj));
  }

  function staticFile(res, pathname) {
    const file = pathname === '/' ? 'index.html' : pathname.slice(1);
    if (!ALLOWED_STATIC_FILES.has(file)) return send(res, 404, { error: 'Not found' });
    const full = path.join(ROOT, file);
    if (!full.startsWith(ROOT) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
      return send(res, 404, { error: 'Not found' });
    }
    const mime = {
      '.html': 'text/html; charset=utf-8',
      '.js': 'text/javascript; charset=utf-8',
      '.css': 'text/css; charset=utf-8'
    }[path.extname(full)] || 'application/octet-stream';
    const headers = { 'Content-Type': mime, 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' };
    if (file === 'index.html') headers['Content-Security-Policy'] = UI_CSP;
    res.writeHead(200, headers);
    fs.createReadStream(full).pipe(res);
  }

  function readJsonBody(req, res, cb) {
    if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return send(res, 415, { error: 'Expected application/json' });
    }
    const chunks = [];
    let bytes = 0;
    req.on('data', chunk => {
      bytes += chunk.length;
      if (bytes > MAX_BODY_BYTES) {
        if (!res.writableEnded) send(res, 413, { error: 'Request body too large' });
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', async () => {
      if (res.writableEnded) return;
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        return send(res, 400, { error: 'Invalid JSON body' });
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return send(res, 400, { error: 'Expected a JSON object' });
      }
      try {
        await cb(body);
      } catch {
        if (!res.headersSent) send(res, 500, { error: 'Unable to process request' });
      }
    });
    req.on('error', () => {
      if (!res.headersSent) send(res, 400, { error: 'Request error' });
    });
  }

  function broadcast(eventName, payload) {
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const client of sseClients) {
      try { client.write(frame); } catch { sseClients.delete(client); }
    }
  }

  // ─── Compute usage analytics from purchase history ───
  function computeMeterForecast(state) {
    const readings = state.meterReadings || [];
    const reading = readings.at(-1) || null;
    const forecast = { reading, dailyKwh: null, daysRemaining: reading?.balance === 0 ? 0 : null, status: 'waiting' };
    if (!reading) return forecast;
    const readingTime = Date.parse(reading.timestamp);
    const previous = readings.findLast(entry => readingTime - Date.parse(entry.timestamp) >= 86400_000);
    if (!previous) return forecast;

    const elapsedDays = (readingTime - Date.parse(previous.timestamp)) / 86400_000;
    const loadedUnits = (state.purchases || []).reduce((total, purchase) => {
      return purchase.loadedAt > previous.timestamp && purchase.loadedAt <= reading.timestamp
        ? total + purchase.units
        : total;
    }, 0);
    const used = previous.balance + loadedUnits - reading.balance;
    if (used <= 0) return { ...forecast, status: 'no_usage' };

    forecast.dailyKwh = used / elapsedDays;
    forecast.daysRemaining = reading.balance / forecast.dailyKwh;
    forecast.status = 'ready';
    return forecast;
  }

  function computeAnalytics(state) {
    const purchases = state.purchases || [];
    const appliances = state.appliances || [];
    const dailyUsage = state.dailyUsage || {};
    const now = new Date();
    const today = now.toISOString().slice(0, 10);

    // Calculate daily appliance consumption
    let dailyApplianceKwh = 0;
    for (const app of appliances) {
      dailyApplianceKwh += (Number(app.watts || 0) / 1000) * Number(app.hours || 0);
    }

    // Auto-deduct daily usage from balance based on appliances
    const todayUsage = dailyUsage[today] || { used: 0, cost: 0, auto: true };
    
    // Weekly usage
    const weekDays = [];
    for (let i = 6; i >= 0; i--) {
      const d = new Date(now);
      d.setDate(d.getDate() - i);
      const key = d.toISOString().slice(0, 10);
      const dayLabel = d.toLocaleDateString('en-KE', { weekday: 'short' });
      weekDays.push({
        date: key,
        label: dayLabel,
        used: dailyUsage[key]?.used || (key === today ? 0 : 0),
        cost: dailyUsage[key]?.cost || 0
      });
    }
    
    const weekTotal = weekDays.reduce((s, d) => s + d.used, 0);
    
    // Previous week for comparison
    const prevWeekDays = [];
    for (let i = 13; i >= 7; i--) {
      const d = new Date(now);
      d.setDate(d.getDate() - i);
      const key = d.toISOString().slice(0, 10);
      prevWeekDays.push(dailyUsage[key]?.used || 0);
    }
    const prevWeekTotal = prevWeekDays.reduce((s, v) => s + v, 0);
    const weekChange = prevWeekTotal > 0 ? Math.round(((weekTotal - prevWeekTotal) / prevWeekTotal) * 100) : 0;

    // Monthly totals
    const monthKey = today.slice(0, 7); // "2026-12"
    let monthTotal = 0;
    for (const [key, val] of Object.entries(dailyUsage)) {
      if (key.startsWith(monthKey)) monthTotal += val.used || 0;
    }

    // Calculate days remaining at current rate
    const activeDays = Object.keys(dailyUsage).filter(k => (dailyUsage[k]?.used || 0) > 0).length;
    const avgDaily = activeDays > 0 ? monthTotal / activeDays : dailyApplianceKwh;
    const daysRemaining = avgDaily > 0 ? Math.round(state.balance / avgDaily) : (state.balance > 0 ? 999 : 0);
    
    // Monthly spending from purchases
    const monthPurchases = purchases.filter(p => (p.date || '').startsWith(monthKey));
    const monthSpent = monthPurchases.reduce((s, p) => s + (p.amount || 0), 0);
    const monthUnits = monthPurchases.reduce((s, p) => s + (p.units || 0), 0);
    
    // All-time stats
    const totalSpent = purchases.reduce((s, p) => s + (p.amount || 0), 0);
    const totalUnits = purchases.reduce((s, p) => s + (p.units || 0), 0);
    const avgRate = totalUnits > 0 ? (totalSpent / totalUnits) : 0;

    // Top appliance by consumption
    const sortedAppliances = [...appliances].sort((a, b) => {
      const aKwh = (Number(a.watts || 0) / 1000) * Number(a.hours || 0);
      const bKwh = (Number(b.watts || 0) / 1000) * Number(b.hours || 0);
      return bKwh - aKwh;
    });

    return {
      todayUsed: todayUsage.used,
      todayCost: todayUsage.cost,
      dailyApplianceEstimate: Number(dailyApplianceKwh.toFixed(2)),
      weekDays,
      weekTotal: Number(weekTotal.toFixed(1)),
      weekChange,
      monthTotal: Number(monthTotal.toFixed(1)),
      monthSpent: Number(monthSpent.toFixed(0)),
      monthUnits: Number(monthUnits.toFixed(1)),
      totalSpent: Number(totalSpent.toFixed(0)),
      totalUnits: Number(totalUnits.toFixed(1)),
      avgRate: Number(avgRate.toFixed(2)),
      avgDaily: Number((avgDaily || dailyApplianceKwh).toFixed(1)),
      daysRemaining,
      meterForecast: computeMeterForecast(state),
      monthlyProjection: Number(((avgDaily || dailyApplianceKwh) * 30 * (avgRate || 17.5)).toFixed(0)),
      topAppliance: sortedAppliances[0] || null,
      purchaseCount: purchases.length
    };
  }

  function getFullState() {
    const state = readJson(STATE_FILE, defaultState);
    const analytics = computeAnalytics(state);
    const kplcStatus = readJson(KPLC_STATUS_FILE, null);
    return { state, analytics, kplcStatus };
  }

  function mergePurchasesIntoState(incoming) {
    const state = readJson(STATE_FILE, defaultState);
    const knownIds = new Set((state.purchases || []).map(p => p.id).filter(Boolean));
    let added = 0;
    for (const p of incoming) {
      if (!p?.id || knownIds.has(p.id)) continue;
      const fingerprint = purchaseTokenFingerprint(p);
      if (fingerprint && state.purchases.some(purchase => purchaseTokenFingerprint(purchase) === fingerprint)) continue;
      state.purchases.push(p);
      if (!state.meterReadings?.length) {
        state.balance = Number((Number(state.balance || 0) + Number(p.units || 0)).toFixed(2));
      }
      knownIds.add(p.id);
      added++;
    }
    if (added > 0) {
      state.purchases.sort((a, b) => new Date(b.timestamp || b.date) - new Date(a.timestamp || a.date));
      state.updatedAt = new Date().toISOString();
      writeJson(STATE_FILE, state);
      broadcast('state', getFullState());
    }
    return { state, added };
  }

  async function runKplcSync() {
    const cfg = readJson(KPLC_CONFIG_FILE, {});
    const result = await syncKplcAccount(cfg, fetchImpl);
    const storedPurchases = readJson(PURCHASES_FILE, []);
    const known = new Set(storedPurchases.map(p => p.id).filter(Boolean));
    const newlyAdded = [];

    for (const p of result.purchases || []) {
      if (!known.has(p.id)) {
        storedPurchases.push(p);
        newlyAdded.push(p);
        known.add(p.id);
      }
    }

    if (newlyAdded.length > 0) {
      writeJson(PURCHASES_FILE, storedPurchases);
      mergePurchasesIntoState(newlyAdded);
    }

    // Update contract info if available
    if (result.contractInfo) {
      const state = readJson(STATE_FILE, defaultState);
      state.contractInfo = result.contractInfo;
      writeJson(STATE_FILE, state);
    }

    const statusRecord = {
      ok: result.ok,
      status: result.status,
      message: result.message,
      sources: result.sources || [],
      addedCount: newlyAdded.length,
      totalRecords: storedPurchases.length,
      checkedAt: result.checkedAt
    };
    writeJson(KPLC_STATUS_FILE, statusRecord);
    broadcast('kplc-status', statusRecord);
    return { ...statusRecord, purchases: newlyAdded };
  }

  function scheduleKplcPolling() {
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    const cfg = readJson(KPLC_CONFIG_FILE, {});
    const mins = Number(cfg.pollMinutes || 0);
    if ([5, 15, 30, 60].includes(mins) && cfg.meterNumber && (cfg.allowThirdParty === true || cfg.bearerToken)) {
      pollTimer = setInterval(() => {
        runKplcSync().catch(err => console.error('Auto-sync error:', err.message));
      }, mins * 60_000);
      if (typeof pollTimer.unref === 'function') pollTimer.unref();
    }
  }

  // ─── Usage tracking: auto-deduct based on appliances ───
  function tickDailyUsage() {
    const state = readJson(STATE_FILE, defaultState);
    const today = new Date().toISOString().slice(0, 10);
    
    if (!state.dailyUsage) state.dailyUsage = {};
    if (state.dailyUsage[today]?.ticked) return; // Already ticked today

    const appliances = state.appliances || [];
    let dailyKwh = 0;
    for (const app of appliances) {
      dailyKwh += (Number(app.watts || 0) / 1000) * Number(app.hours || 0);
    }

    if (dailyKwh > 0 && state.balance > 0) {
      const deduct = Math.min(dailyKwh, state.balance);
      if (!state.meterReadings?.length) state.balance = Number((state.balance - deduct).toFixed(2));
      state.dailyUsage[today] = {
        used: Number(deduct.toFixed(2)),
        cost: Number(estimateCostForUnits(deduct).toFixed(0)),
        appliances: appliances.length,
        ticked: true
      };
      state.updatedAt = new Date().toISOString();
      writeJson(STATE_FILE, state);
      broadcast('state', getFullState());
    }
  }

  // Tick usage daily at startup and on a 1-hour interval
  const initialUsageTick = setTimeout(tickDailyUsage, 2000);
  const usageTicker = setInterval(tickDailyUsage, 3600_000);
  if (typeof usageTicker.unref === 'function') usageTicker.unref();

  // ─── HTTP Server ───
  function handleRequest(req, res, bridgeOnly = false) {
    if (!req.url?.startsWith('/') || req.url.startsWith('//')) {
      return send(res, 400, { error: 'Invalid request target' });
    }
    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch {
      return send(res, 400, { error: 'Invalid request target' });
    }
    if (bridgeOnly) {
      if (req.method !== 'POST' || req.url !== '/api/ingest') {
        return send(res, 404, { error: 'Not found' });
      }
    } else {
      const host = req.headers.host || '';
      const validHost = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::[0-9]{1,5})?$/i.test(host);
      if (!isLoopbackAddress(req.socket.remoteAddress) || !validHost) {
        return send(res, 403, { error: 'Dashboard and API are localhost-only' });
      }
      const origin = req.headers.origin;
      if ((origin && origin !== `http://${host}`) || req.headers['sec-fetch-site'] === 'cross-site') {
        return send(res, 403, { error: 'Cross-origin requests are blocked' });
      }
    }

    if (rateLimited(req, res)) return;

    if (req.method === 'GET' && url.pathname === '/health') {
      return send(res, 200, { status: 'ok' });
    }

    // ── SSE Stream ──
    if (req.method === 'GET' && url.pathname === '/api/stream') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        Connection: 'keep-alive'
      });
      res.write(`event: state\ndata: ${JSON.stringify(getFullState())}\n\n`);
      sseClients.add(res);
      const heartbeat = setInterval(() => {
        try { res.write(': keepalive\n\n'); } catch { clearInterval(heartbeat); sseClients.delete(res); }
      }, 25_000);
      if (typeof heartbeat.unref === 'function') heartbeat.unref();
      req.on('close', () => { clearInterval(heartbeat); sseClients.delete(res); });
      return;
    }

    // ── State ──
    if (req.method === 'GET' && url.pathname === '/api/state') {
      return send(res, 200, getFullState());
    }

    if (req.method === 'PUT' && url.pathname === '/api/state') {
      return readJsonBody(req, res, body => {
        const state = readJson(STATE_FILE, defaultState);
        if (body.balance !== undefined && !state.meterReadings?.length) {
          state.balance = Math.max(0, Number(body.balance) || 0);
        }
        if (body.alertAt !== undefined) state.alertAt = Math.max(0.5, Number(body.alertAt) || 5);
        if (body.readingDate && !state.meterReadings?.length) state.readingDate = String(body.readingDate).slice(0, 20);
        if (Array.isArray(body.appliances)) {
          if (!body.appliances.every(app => app && typeof app.name === 'string' &&
              app.name.length <= 120 && Number.isFinite(app.watts) && app.watts >= 0 &&
              Number.isFinite(app.hours) && app.hours >= 0 && app.hours <= 24)) {
            return send(res, 400, { error: 'Invalid appliance details' });
          }
          state.appliances = body.appliances.map(({ name, watts, hours }) => ({ name, watts, hours }));
        }
        if (Array.isArray(body.purchases)) {
          if (!body.purchases.every(p => p && typeof p.id === 'string' &&
              Number.isFinite(p.units) && p.units > 0 &&
              (p.amount === undefined || (Number.isFinite(p.amount) && p.amount >= 0)))) {
            return send(res, 400, { error: 'Invalid purchase details' });
          }
          state.purchases = body.purchases.map(redactPurchaseToken);
        }
        if (body.dailyUsage && typeof body.dailyUsage === 'object') {
          const entries = Object.entries(body.dailyUsage);
          if (!entries.every(([date, entry]) => /^\d{4}-\d{2}-\d{2}$/.test(date) &&
              entry && Number.isFinite(entry.used) && Number.isFinite(entry.cost))) {
            return send(res, 400, { error: 'Invalid daily usage details' });
          }
          state.dailyUsage = Object.fromEntries(entries);
        }
        state.updatedAt = new Date().toISOString();
        writeJson(STATE_FILE, state);
        const full = getFullState();
        broadcast('state', full);
        return send(res, 200, full);
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/receipts/preview') {
      return readJsonBody(req, res, body => {
        const details = readReceiptDetails(body?.message);
        if (!details) return send(res, 422, { error: 'Could not find an amount or units. Enter the top-up details manually.' });
        return send(res, 200, { amount: details.amount, units: details.units });
      });
    }

    // ── Record measured balances and loaded units ──
    if (req.method === 'POST' && ['/api/readings', '/api/topups'].includes(url.pathname)) {
      return readJsonBody(req, res, body => {
        const recordedAt = typeof body?.timestamp === 'string' ? Date.parse(body.timestamp) : NaN;
        if (!Number.isFinite(recordedAt) || recordedAt > Date.now()) {
          return send(res, 400, { error: 'Enter a valid date and time in the past.' });
        }
        const timestamp = new Date(recordedAt).toISOString();
        const state = readJson(STATE_FILE, defaultState);
        if (url.pathname === '/api/readings') {
          const { balance } = body;
          if (!Number.isFinite(balance) || balance < 0) {
            return send(res, 400, { error: 'Enter remaining units of zero or more.' });
          }
          const readings = (state.meterReadings || []).filter(entry => entry.timestamp !== timestamp);
          readings.push({ timestamp, balance });
          readings.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
          const latest = readings.at(-1);
          state.meterReadings = readings;
          state.balance = latest.balance;
          state.readingDate = latest.timestamp.slice(0, 10);
        } else {
          const { amount, units } = body;
          if (!Number.isFinite(amount) || amount <= 0 || !Number.isFinite(units) || units <= 0) {
            return send(res, 400, { error: 'Enter the amount paid and the units loaded.' });
          }
          const id = crypto.createHash('sha256').update(`topup|${timestamp}|${amount}|${units}`).digest('hex');
          state.purchases ||= [];
          const receipt = body.message ? readReceiptDetails(body.message) : null;
          if (body.message && !receipt) {
            return send(res, 422, { error: 'Clear the SMS field to save this top-up manually.' });
          }

          const fingerprint = receipt?.tokenFingerprint;
          const byToken = fingerprint && state.purchases.find(purchase => purchaseTokenFingerprint(purchase) === fingerprint);
          const byEntry = state.purchases.find(purchase => purchase.id === id);
          if (byToken?.loadedAt) {
            if (byToken.loadedAt === timestamp && byToken.amount === amount && byToken.units === units) {
              return send(res, 200, getFullState());
            }
            return send(res, 409, { error: 'This token has already been logged. Check your purchase history.' });
          }
          if (byEntry && !receipt) return send(res, 200, getFullState());
          if (byEntry?.tokenFingerprint && fingerprint && byEntry.tokenFingerprint !== fingerprint) {
            return send(res, 409, { error: 'A different token is already logged with these details. Check the time and units.' });
          }

          const purchase = byToken || byEntry || { id, timestamp, date: timestamp.slice(0, 10) };
          if (byToken && byEntry && byToken !== byEntry) {
            state.purchases = state.purchases.filter(entry => entry !== byEntry);
          }
          if (!byToken && !byEntry) state.purchases.push(purchase);
          Object.assign(purchase, { amount, units, loadedAt: timestamp });
          purchase.source = receipt ? 'sms' : 'manual';
          if (fingerprint) {
            purchase.tokenFingerprint = fingerprint;
            purchase.tokenLast4 = receipt.tokenLast4;
          }
        }
        state.updatedAt = new Date().toISOString();
        writeJson(STATE_FILE, state);
        const full = getFullState();
        broadcast('state', full);
        return send(res, 200, full);
      });
    }

    // ── Log daily usage manually ──
    if (req.method === 'POST' && url.pathname === '/api/usage') {
      return readJsonBody(req, res, body => {
        const state = readJson(STATE_FILE, defaultState);
        const date = body.date || new Date().toISOString().slice(0, 10);
        if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
            !Number.isFinite(Date.parse(date)) ||
            new Date(date).toISOString().slice(0, 10) !== date) {
          return send(res, 400, { error: 'Enter a valid usage date' });
        }
        const used = Math.max(0, Number(body.used) || 0);
        const cost = Number(body.cost) || Number(estimateCostForUnits(used).toFixed(0));
        
        if (!state.dailyUsage) state.dailyUsage = {};
        state.dailyUsage[date] = { used, cost, manual: true, ticked: true };
        
        // Deduct from balance
        if (used > 0 && !state.meterReadings?.length) {
          state.balance = Math.max(0, Number((state.balance - used).toFixed(2)));
        }
        state.updatedAt = new Date().toISOString();
        writeJson(STATE_FILE, state);
        const full = getFullState();
        broadcast('state', full);
        return send(res, 200, full);
      });
    }

    // ── Purchases ──
    if (req.method === 'GET' && url.pathname === '/api/purchases') {
      return send(res, 200, { purchases: readJson(PURCHASES_FILE, []) });
    }

    // ── KPLC Config ──
    if (req.method === 'GET' && url.pathname === '/api/kplc/config') {
      const cfg = readJson(KPLC_CONFIG_FILE, {});
      return send(res, 200, {
        meterNumber: cfg.meterNumber || '',
        pollMinutes: Number(cfg.pollMinutes ?? 0),
        allowThirdParty: cfg.allowThirdParty === true,
        hasBearerToken: Boolean(cfg.bearerToken),
        status: readJson(KPLC_STATUS_FILE, null)
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/kplc/config') {
      return readJsonBody(req, res, async body => {
        const current = readJson(KPLC_CONFIG_FILE, {});
        const meterNumber = String(body.meterNumber ?? current.meterNumber ?? '').trim();
        const pollMinutes = Number(body.pollMinutes ?? current.pollMinutes ?? 0);
        const bearerToken = body.bearerToken === undefined
          ? (current.bearerToken || '')
          : String(body.bearerToken || '').trim();
        if ((meterNumber && !/^\d{6,24}$/.test(meterNumber)) ||
            (body.bearerToken !== undefined && bearerToken && !/^(?:Bearer )?[!-~]{1,8192}$/i.test(bearerToken))) {
          return send(res, 400, { error: 'Check the meter number and portal token' });
        }
        const nextCfg = {
          meterNumber,
          pollMinutes: [0, 5, 15, 30, 60].includes(pollMinutes) ? pollMinutes : 0,
          bearerToken,
          allowThirdParty: (body.allowThirdParty ?? current.allowThirdParty) === true
        };
        writeJson(KPLC_CONFIG_FILE, nextCfg);

        // Also save meter number into state
        const state = readJson(STATE_FILE, defaultState);
        state.meterNumber = meterNumber;
        writeJson(STATE_FILE, state);

        scheduleKplcPolling();
        const syncResult = body.syncNow !== false ? await runKplcSync() : readJson(KPLC_STATUS_FILE, null);
        return send(res, 200, {
          meterNumber: nextCfg.meterNumber,
          pollMinutes: nextCfg.pollMinutes,
          hasBearerToken: Boolean(nextCfg.bearerToken),
          allowThirdParty: nextCfg.allowThirdParty,
          sync: syncResult
        });
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/kplc/sync') {
      runKplcSync()
        .then(result => send(res, 200, result))
        .catch(err => send(res, 500, { ok: false, status: 'error', message: err.message }));
      return;
    }

    // ── SMS Ingest (kept for backward compat) ──
    if (req.method === 'POST' && url.pathname === '/api/ingest') {
      return readJsonBody(req, res, body => {
        const authorization = req.headers.authorization;
        const bridgeKey = authorization === undefined ? body.secret : authorization.match(/^Bearer (.+)$/i)?.[1];
        if (!sameSecret(bridgeKey)) {
          return send(res, 401, { error: 'Invalid ingest key' });
        }
        const receivedAt = new Date().toISOString();
        const timestamp = body.timestamp === undefined ? receivedAt : body.timestamp;
        if (typeof timestamp !== 'string' || !Number.isFinite(Date.parse(timestamp)) || Date.parse(timestamp) > Date.now()) {
          return send(res, 400, { error: 'Enter a valid receipt timestamp' });
        }
        const parsed = readReceiptDetails(body.message);
        if (!parsed?.amount || !parsed.units) return send(res, 422, { error: 'Could not parse receipt' });
        const state = readJson(STATE_FILE, defaultState);
        const duplicate = parsed.tokenFingerprint && state.purchases.find(purchase =>
          purchaseTokenFingerprint(purchase) === parsed.tokenFingerprint
        );
        if (duplicate) {
          const { amount, units, tokenLast4 } = duplicate;
          return send(res, 200, { ok: true, duplicate: true, purchase: { amount, units, tokenLast4 } });
        }
        const id = crypto.createHash('sha256')
          .update(`sms|${parsed.amount}|${parsed.units}|${Date.now()}`)
          .digest('hex').slice(0, 16);
        const recordedAt = new Date(timestamp).toISOString();
        const purchase = { id, source: 'sms', ...parsed, date: recordedAt.slice(0, 10), timestamp: recordedAt, receivedAt };
        const stored = readJson(PURCHASES_FILE, []);
        stored.push(purchase);
        writeJson(PURCHASES_FILE, stored);
        mergePurchasesIntoState([purchase]);
        return send(res, 201, { ok: true, purchase });
      });
    }

    // ── Clear data ──
    if (req.method === 'DELETE' && url.pathname === '/api/data') {
      writeJson(STATE_FILE, defaultState());
      writeJson(PURCHASES_FILE, []);
      writeJson(USAGE_LOG_FILE, []);
      try { fs.unlinkSync(KPLC_STATUS_FILE); } catch { /* ok */ }
      broadcast('state', getFullState());
      return send(res, 200, { ok: true, message: 'All data cleared' });
    }

    // ── Static files ──
    if (req.method === 'GET') {
      if (url.pathname.startsWith('/api')) return send(res, 404, { error: 'Not found' });
      return staticFile(res, url.pathname);
    }

    return send(res, 405, { error: 'Method not allowed' });
  }

  const requestTimeouts = { requestTimeout: 30_000, headersTimeout: 15_000 };
  const server = http.createServer(requestTimeouts, handleRequest);
  const bridge = options.bridgeTls
    ? https.createServer({ ...requestTimeouts, ...options.bridgeTls }, (req, res) => handleRequest(req, res, true))
    : null;

  scheduleKplcPolling();

  // Run initial sync if meter configured
  const initCfg = readJson(KPLC_CONFIG_FILE, {});
  let initialSyncTimer;
  if (pollTimer && initCfg.meterNumber) {
    initialSyncTimer = setTimeout(() => {
      runKplcSync().catch(err => console.error('Initial sync failed:', err.message));
    }, 3000);
  }

  server.on('close', () => {
    bridge?.close();
    clearTimeout(initialSyncTimer);
    clearTimeout(initialUsageTick);
    if (pollTimer) clearInterval(pollTimer);
    clearInterval(usageTicker);
    for (const client of sseClients) {
      try { client.end(); } catch { /* ignore */ }
    }
    sseClients.clear();
  });

  return { server, bridge, secret };
}

function redactPurchaseToken(purchase) {
  if (!purchase || !Object.hasOwn(purchase, 'tokenFull')) return purchase;
  const { tokenFull, ...redacted } = purchase;
  const digits = typeof tokenFull === 'string' ? tokenFull.replace(/\D/g, '') : '';
  if (digits.length >= 4) redacted.tokenLast4 = digits.slice(-4);
  const fingerprint = purchaseTokenFingerprint({ tokenFull: digits });
  if (fingerprint) redacted.tokenFingerprint = fingerprint;
  return redacted;
}

function purchaseTokenFingerprint(purchase) {
  if (purchase.tokenFingerprint) return purchase.tokenFingerprint;
  if (typeof purchase.tokenFull !== 'string' || !/^\d{20}$/.test(purchase.tokenFull)) return null;
  return crypto.createHash('sha256').update(purchase.tokenFull).digest('hex');
}

function readReceiptDetails(message) {
  if (typeof message !== 'string' || message.length > 2000) return null;
  const text = message.replace(/\s+/g, ' ').trim();
  const groupedToken = text.match(/\btoken(?:\s+(?:no\.?|number))?\s*[:=#-]?\s*(\d{4}(?:[ -]\d{4}){4})\b/i);
  const token = groupedToken?.[1].replace(/[ -]/g, '') || text.match(/\b\d{20}\b/)?.[0];
  const unitMatch = text.match(/\b(?:units?|kwh)\s*[:=]?\s*(\d[\d,]*(?:\.\d+)?)/i)
    || text.match(/\b(\d[\d,]*(?:\.\d+)?)\s*(?:units?|kwh)\b/i);
  const amountMatch = text.match(/\b(?:amount(?:\s+paid)?|paid|purchase|value)\s*[:=]?\s*(?:\(?(?:kshs?|kes)\.?\)?\s*[:=]?\s*)?(\d[\d,]*(?:\.\d+)?)/i)
    || text.match(/\b(?:kshs?|kes)\.?\s*[:=]?\s*(\d[\d,]*(?:\.\d+)?)/i);
  const meter = text.match(/(?:meter|account)\D{0,15}(\d{6,})/i)?.[1];

  const readNumber = match => {
    const value = Number(match?.[1].replace(/,/g, ''));
    return Number.isFinite(value) && value > 0 ? value : null;
  };
  const amount = readNumber(amountMatch);
  const units = readNumber(unitMatch);
  if (amount === null && units === null) return null;
  return {
    amount, units,
    meterLast4: meter?.slice(-4) || null,
    tokenLast4: token?.slice(-4) || null,
    tokenFingerprint: purchaseTokenFingerprint({ tokenFull: token })
  };
}

function parseReceipt(message) {
  const parsed = readReceiptDetails(message);
  if (!parsed?.amount || !parsed.units) return null;
  const { amount, units, meterLast4, tokenLast4 } = parsed;
  return { amount, units, meterLast4, tokenLast4 };
}

if (require.main === module) {
  loadDotEnv(path.join(ROOT, '.env'));
  const PORT = Number(process.env.PORT || 8787);
  const { TOKENWISE_BRIDGE_PORT, TOKENWISE_BRIDGE_HOST, TOKENWISE_BRIDGE_CERT, TOKENWISE_BRIDGE_KEY } = process.env;
  const bridgeTls = TOKENWISE_BRIDGE_PORT ? {
    cert: fs.readFileSync(TOKENWISE_BRIDGE_CERT),
    key: fs.readFileSync(TOKENWISE_BRIDGE_KEY),
    minVersion: 'TLSv1.2'
  } : null;
  const { server, bridge } = createAppServer({ bridgeTls });

  server.listen(PORT, '127.0.0.1', () => {
    console.log(`\n⚡ TokenWise v2 — Real KPLC Data`);
    console.log(`   Dashboard: http://127.0.0.1:${PORT}`);
    console.log(`   Enter your meter number to start syncing real data from Kenya Power.\n`);
  });
  if (bridge) {
    bridge.listen(Number(TOKENWISE_BRIDGE_PORT), TOKENWISE_BRIDGE_HOST || '127.0.0.1');
  }

  function gracefulShutdown() {
    console.log('Shutting down…');
    server.close(() => process.exit(0));
  }
  process.on('SIGINT', gracefulShutdown);
  process.on('SIGTERM', gracefulShutdown);
}

module.exports = { createAppServer, parseReceipt, isLoopbackAddress };
