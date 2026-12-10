const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createAppServer, parseReceipt, isLoopbackAddress } = require('../server');
const { syncKplcAccount } = require('../kplc-connector');

function startTestServer(options = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tokenwise-test-'));
  const { server, secret } = createAppServer({ dataDir, ...options });
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        secret,
        dataDir,
        close: () =>
          new Promise(done => {
            server.close(() => {
              fs.rmSync(dataDir, { recursive: true, force: true });
              done();
            });
          })
      });
    });
  });
}

test('meter forecast uses saved readings and counts only top-ups loaded between them', async t => {
  const srv = await startTestServer({ fetchImpl: () => assert.fail('Meter forecast should not call KPLC') });
  t.after(() => srv.close());
  const request = (pathname, body, method = 'POST') => fetch(srv.baseUrl + pathname, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  const read = timestamp => request('/api/readings', timestamp);
  const topup = body => request('/api/topups', body);

  const initial = await (await fetch(srv.baseUrl + '/api/state')).json();
  assert.equal(initial.analytics.meterForecast.reading, null);
  assert.equal((await read({ balance: -1, timestamp: '2025-01-05T08:00:00Z' })).status, 400);

  // An older purchase record does not establish when the token was loaded.
  await request('/api/state', { purchases: [{ id: 'legacy', units: 50, date: '2025-01-03' }] }, 'PUT');
  const first = await (await read({ balance: 14, timestamp: '2025-01-05T08:00:00Z' })).json();
  assert.equal(first.analytics.meterForecast.daysRemaining, null);
  const sameDay = await (await read({ balance: 15, timestamp: '2025-01-05T04:00:00Z' })).json();
  assert.equal(sameDay.analytics.meterForecast.daysRemaining, null);

  const loaded = { units: 6, amount: 180, timestamp: '2025-01-03T10:00:00+03:00' };
  await topup(loaded);
  const retry = await (await topup(loaded)).json();
  assert.equal(retry.state.purchases.length, 2);
  await topup({ units: 10, amount: 300, timestamp: '2025-01-05T09:00:00Z' });

  const measured = await (await read({ balance: 20, timestamp: '2025-01-01T08:00:00Z' })).json();
  assert.equal(measured.analytics.meterForecast.reading.balance, 14);
  assert.equal(measured.analytics.meterForecast.dailyKwh, 3);
  assert.equal(measured.analytics.meterForecast.daysRemaining, 14 / 3);
  assert.equal(measured.state.balance, 14);

  const usage = await (await request('/api/usage', { used: 3 })).json();
  assert.equal(usage.state.balance, 14);
  assert.equal(usage.analytics.meterForecast.dailyKwh, 3);

  const empty = await (await read({ balance: 0, timestamp: '2025-01-05T08:00:00Z' })).json();
  assert.equal(empty.state.meterReadings.length, 3);
  assert.equal(empty.analytics.meterForecast.daysRemaining, 0);
});

test('parseReceipt extracts KSh amount, kWh units, meter and token last 4', () => {
  const parsed = parseReceipt(
    'Token: 12345678901234567890 Meter: 14200123456 Units: 21.5 KWh Amount: KSh 500.00'
  );
  assert.deepEqual(parsed, {
    amount: 500,
    units: 21.5,
    meterLast4: '3456',
    tokenLast4: '7890'
  });
  assert.equal(parseReceipt('Hello world'), null);
});

test('purchase SMS previews locally and counts a confirmed token only once', async t => {
  const srv = await startTestServer({ fetchImpl: () => assert.fail('Receipt flow should not call KPLC') });
  t.after(() => srv.close());
  const post = (path, body) => fetch(srv.baseUrl + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  const message = 'Meter: 14200123456\nToken No: 1234-5678-9012-3456-7890\nAmount (KES): 1,500.00\nUnits: 62.75';
  const preview = await post('/api/receipts/preview', { message });
  assert.deepEqual(await preview.json(), { amount: 1500, units: 62.75 });
  const partial = await post('/api/receipts/preview', { message: 'You paid Ksh. 250.00 to Kenya Power.' });
  assert.deepEqual(await partial.json(), { amount: 250, units: null });
  assert.equal((await post('/api/receipts/preview', { message: 'Token 12345678901234567890' })).status, 422);
  const before = await (await fetch(srv.baseUrl + '/api/state')).json();
  assert.equal(before.state.purchases.length, 0);

  await post('/api/readings', { balance: 70, timestamp: '2025-01-01T08:00:00Z' });
  const entry = { amount: 1500, units: 62.75, timestamp: '2025-01-03T08:00:00Z' };
  assert.equal((await post('/api/topups', { ...entry, message, timestamp: undefined })).status, 400);
  await post('/api/topups', entry);
  const confirmed = await post('/api/topups', { ...entry, message });
  assert.equal(confirmed.status, 200);
  const { state } = await confirmed.json();
  assert.equal(state.purchases.length, 1);
  assert.equal(state.purchases[0].source, 'sms');
  assert.equal(state.purchases[0].loadedAt, '2025-01-03T08:00:00.000Z');
  assert.equal(state.purchases[0].tokenLast4, '7890');
  const savedState = fs.readFileSync(path.join(srv.dataDir, 'tracker-state.json'), 'utf8');
  assert.doesNotMatch(savedState, /1234-5678-9012-3456-7890|12345678901234567890|14200123456/);

  const plain = message.replace('1234-5678-9012-3456-7890', '12345678901234567890');
  const retried = await post('/api/topups', { ...entry, message: plain });
  assert.equal(retried.status, 200);
  assert.equal((await retried.json()).state.purchases.length, 1);
  const repeated = await post('/api/topups', { ...entry, message: plain, timestamp: '2025-01-04T08:00:00Z' });
  assert.equal(repeated.status, 409);
  const bridged = await post('/api/ingest', { secret: srv.secret, message: plain });
  assert.equal((await bridged.json()).duplicate, true);

  const after = await (await post('/api/readings', { balance: 92.75, timestamp: '2025-01-05T08:00:00Z' })).json();
  assert.equal(after.analytics.meterForecast.dailyKwh, 10);
});

test('health, state persistence, and SMS ingest update balance and deduplicate', async t => {
  const srv = await startTestServer({ secret: 'test-secret-key-at-least-20-chars' });
  t.after(() => srv.close());

  const healthRes = await fetch(`${srv.baseUrl}/health`);
  assert.equal(healthRes.status, 200);
  const health = await healthRes.json();
  assert.equal(health.status, 'ok');

  // Reject invalid secret
  const badRes = await fetch(`${srv.baseUrl}/api/ingest`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ secret: 'wrong', message: 'Paid KSh 500 for 20 kWh' })
  });
  assert.equal(badRes.status, 401);

  // Accept valid SMS receipt
  const ingestPayload = {
    secret: srv.secret,
    message: 'Token 11112222333344445555 Meter 14200998877 Units: 18.2 KWh Paid KSh 450',
    timestamp: '2026-11-30T07:00:00+03:00'
  };
  const okRes = await fetch(`${srv.baseUrl}/api/ingest`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(ingestPayload)
  });
  assert.equal(okRes.status, 201);
  const created = await okRes.json();
  assert.equal(created.purchase.units, 18.2);
  assert.equal(created.purchase.amount, 450);

  // Duplicate SMS should return 200 with duplicate: true
  const dupRes = await fetch(`${srv.baseUrl}/api/ingest`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(ingestPayload)
  });
  assert.equal(dupRes.status, 200);
  const dup = await dupRes.json();
  assert.equal(dup.duplicate, true);

  // Verify tracker state reflects the ingested units
  const stateRes = await fetch(`${srv.baseUrl}/api/state`);
  assert.equal(stateRes.status, 200);
  const { state } = await stateRes.json();
  assert.equal(state.balance, 18.2);
  assert.equal(state.purchases.length, 1);
});

test('KPLC connector syncs token history from mock KPLC endpoint and merges into state', async t => {
  const mockFetch = async url => {
    assert.match(url, /14200123456/);
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      text: async () =>
        JSON.stringify({
          data: [
            {
              amount: 1000,
              units: 39.6,
              token: '99998888777766665555',
              date: '2026-11-29T10:00:00Z'
            }
          ]
        })
    };
  };

  const srv = await startTestServer({ fetchImpl: mockFetch });
  t.after(() => srv.close());

  const cfgRes = await fetch(`${srv.baseUrl}/api/kplc/config`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ meterNumber: '14200123456', pollMinutes: 15, syncNow: true })
  });
  assert.equal(cfgRes.status, 200);
  const cfg = await cfgRes.json();
  assert.equal(cfg.sync.ok, true);
  assert.equal(cfg.sync.status, 'synced');
  assert.equal(cfg.sync.addedCount, 1);

  const stateRes = await fetch(`${srv.baseUrl}/api/state`);
  const { state } = await stateRes.json();
  assert.equal(state.balance, 39.6);
  assert.equal(state.purchases[0].source, 'kplc');
  assert.equal(state.purchases[0].tokenLast4, '5555');
});

test('KPLC connector reports auth_required when portal returns 401/HTML login', async () => {
  const mockAuthFetch = async () => ({
    ok: false,
    status: 401,
    headers: { get: () => 'text/html' },
    text: async () => '<html>Login</html>'
  });
  const res = await syncKplcAccount({ meterNumber: '14200123456' }, mockAuthFetch);
  assert.equal(res.ok, false);
  assert.equal(res.status, 'auth_required');
});

test('SSE /api/stream sends initial state event', async t => {
  const srv = await startTestServer();
  t.after(() => srv.close());

  const chunk = await new Promise((resolve, reject) => {
    const req = http.get(`${srv.baseUrl}/api/stream`, res => {
      assert.equal(res.statusCode, 200);
      assert.match(res.headers['content-type'], /text\/event-stream/);
      res.once('data', buf => {
        req.destroy();
        resolve(buf.toString('utf8'));
      });
    });
    req.on('error', err => {
      if (err.code !== 'ECONNRESET') reject(err);
    });
  });

  assert.match(chunk, /^event: state\ndata: /);
});

test('security hardening blocks sensitive files, wildcard CORS, bad timestamps, and non-loopback UI', async t => {
  const srv = await startTestServer({ secret: 'test-secret-key-at-least-20-chars' });
  t.after(() => srv.close());

  for (const forbidden of ['/.env', '/server.js', '/run_server.bat', '/package.json']) {
    const res = await fetch(`${srv.baseUrl}${forbidden}`);
    assert.equal(res.status, 404, `${forbidden} should not be served`);
  }

  const indexRes = await fetch(`${srv.baseUrl}/`);
  assert.equal(indexRes.status, 200);
  assert.equal(indexRes.headers.get('x-frame-options'), 'DENY');
  assert.ok(indexRes.headers.get('content-security-policy'));

  const stateRes = await fetch(`${srv.baseUrl}/api/state`);
  assert.equal(stateRes.headers.get('access-control-allow-origin'), null);

  const badTsRes = await fetch(`${srv.baseUrl}/api/ingest`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      secret: srv.secret,
      message: 'Units: 10 KWh Paid KSh 250',
      timestamp: 'not-a-date'
    })
  });
  assert.equal(badTsRes.status, 400);

  assert.equal(isLoopbackAddress('127.0.0.1'), true);
  assert.equal(isLoopbackAddress('::1'), true);
  assert.equal(isLoopbackAddress('192.168.1.50'), false);
});
