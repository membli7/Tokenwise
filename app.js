// TokenWise v2 — Real KPLC data dashboard client
(async () => {
  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));
  const htmlEntities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, char => htmlEntities[char]);

  // ─── State ───
  let currentState = null;
  let currentAnalytics = null;
  let currentKplcStatus = null;

  // ─── API helpers ───
  async function api(url, opts = {}) {
    const res = await fetch(url, {
      headers: { 'Content-Type': 'application/json' },
      ...opts
    });
    return res.json();
  }

  function formatDays(days) {
    if (days == null) return '—';
    if (days > 0 && days < 1) return 'Less than a day';
    const rounded = Math.round(days);
    return `${rounded} ${rounded === 1 ? 'day' : 'days'}`;
  }

  // ─── Render full dashboard ───
  function render(data) {
    if (!data) return;
    const { state, analytics, kplcStatus } = data;
    currentState = state;
    currentAnalytics = analytics;
    currentKplcStatus = kplcStatus;

    // Balance
    const forecast = analytics.meterForecast;
    const reading = forecast.reading;
    const balance = reading?.balance ?? null;
    $('#balance-units').textContent = balance?.toLocaleString('en-KE', {
      maximumFractionDigits: 2, minimumFractionDigits: 1
    }) ?? '—';
    
    // Status pill
    const pill = $('#status-pill');
    pill.hidden = !reading;
    if (balance === 0) {
      pill.textContent = 'Empty'; pill.className = 'pill low';
    } else if (balance <= (state.alertAt || 5)) {
      pill.textContent = 'Low'; pill.className = 'pill warn';
    } else {
      pill.textContent = 'Healthy'; pill.className = 'pill good';
    }

    // Balance message
    const daysLeft = forecast.daysRemaining;
    const message = $('#balance-message');
    if (!reading) {
      message.textContent = 'Log the units shown on your meter to get started.';
    } else if (balance === 0) {
      message.textContent = 'The meter was empty at this reading.';
    } else if (forecast.status === 'ready') {
      const days = daysLeft < 1 ? 'Less than a day' : `About ${formatDays(daysLeft)}`;
      const daily = forecast.dailyKwh.toLocaleString('en-KE', { maximumSignificantDigits: 3 });
      message.textContent = `${days} of power at the last reading, based on ${daily} kWh/day.`;
    } else if (forecast.status === 'no_usage') {
      message.textContent = 'No usage could be calculated. If you topped up, check that every load between readings was logged.';
    } else {
      message.textContent = 'Log two readings at least 24 hours apart to get a forecast.';
    }

    // Meter bar
    const maxBalance = Math.max(30, balance * 1.5);
    const fillPct = Math.min(100, ((balance ?? 0) / maxBalance) * 100);
    const fill = $('#meter-fill');
    if (fill) {
      fill.style.width = `${fillPct}%`;
      fill.style.background = balance <= (state.alertAt || 5) ? 'var(--danger)' : 'var(--lime)';
    }
    const maxLabel = $('#meter-max-label');
    if (maxLabel) maxLabel.textContent = `${Math.round(maxBalance)} kWh`;

    // Today usage
    $('#today-used').textContent = `${(analytics?.todayUsed || 0).toFixed(1)} kWh`;
    $('#today-cost').textContent = `≈ KSh ${analytics?.todayCost || 0}`;
    
    // Daily average
    $('#daily-average').textContent = `${(analytics?.avgDaily || 0).toFixed(1)} kWh`;
    $('#monthly-projection').textContent = `≈ KSh ${analytics?.monthlyProjection || 0} / month`;

    $('#updated-at').textContent = reading
      ? `Read ${new Date(reading.timestamp).toLocaleString('en-KE', { dateStyle: 'medium', timeStyle: 'short' })}`
      : '';

    // Low balance alert
    const alert = $('#low-balance-alert');
    alert.hidden = !(balance > 0 && balance <= (state.alertAt || 5));
    alert.textContent = 'The last meter reading was below your low-balance threshold.';

    // ── Usage chart ──
    renderChart(analytics);

    // ── Account summary ──
    renderAccountSummary(state, analytics);

    // ── Appliances ──
    renderAppliances(state.appliances || []);

    // ── History ──
    renderHistory(state.purchases || []);

    // ── Sync status bar ──
    renderSyncBar(kplcStatus);

    // ── Settings ──
    renderSettings(state);
  }

  // ─── Usage chart ───
  function renderChart(analytics) {
    const chart = $('#usage-chart');
    if (!chart || !analytics) return;

    const days = analytics.weekDays || [];
    const maxUsage = Math.max(6, ...days.map(d => Number(d.used) || 0));

    chart.innerHTML = days.map((d, i) => {
      const used = Number(d.used) || 0;
      const heightPct = used / maxUsage * 100;
      const isToday = i === days.length - 1;
      return `
        <div class="bar-group" title="${escapeHtml(d.date)}: ${used.toFixed(1)} kWh (KSh ${Number(d.cost)})">
          <div class="bar ${isToday ? 'today' : ''}" style="height:${Math.max(2, heightPct)}%"></div>
          <label>${escapeHtml(d.label)}</label>
        </div>
      `;
    }).join('');

    // Update chart Y axis
    const yLabels = document.querySelectorAll('.chart-y span');
    if (yLabels.length === 4) {
      const step = maxUsage / 3;
      yLabels[0].textContent = Math.round(maxUsage);
      yLabels[1].textContent = Math.round(step * 2);
      yLabels[2].textContent = Math.round(step);
      yLabels[3].textContent = '0';
    }

    $('#week-total').textContent = `${analytics.weekTotal} kWh`;
    const changeText = analytics.weekChange === 0 ? 'no change' :
      `${Math.abs(analytics.weekChange)}% ${analytics.weekChange > 0 ? 'more' : 'less'}`;
    $('#week-vs').textContent = changeText;
  }

  // ─── Account summary ───
  function renderAccountSummary(state, analytics) {
    const meter = state.meterNumber || 'Not configured';
    $('#summary-meter').textContent = meter;
    $('#summary-total-units').textContent = `${analytics?.totalUnits || 0} kWh`;
    $('#summary-total-spent').textContent = `KSh ${(analytics?.totalSpent || 0).toLocaleString()}`;
    $('#summary-avg-rate').textContent = `KSh ${analytics?.avgRate || 0}/kWh`;
    $('#summary-month-spent').textContent = `KSh ${(analytics?.monthSpent || 0).toLocaleString()}`;
    $('#summary-days-left').textContent = formatDays(analytics?.meterForecast.daysRemaining);

    // Top appliance
    const topEl = $('#top-appliance');
    if (analytics?.topAppliance && topEl) {
      const app = analytics.topAppliance;
      const dailyKwh = (app.watts / 1000) * app.hours;
      topEl.hidden = false;
      topEl.innerHTML = `
        <div class="appliance-icon">${getApplianceEmoji(app.name)}</div>
        <div>
          <strong>${escapeHtml(app.name)}</strong>
          <span>${dailyKwh.toFixed(1)} kWh/day — your biggest consumer</span>
        </div>
        <b>KSh ${Math.round(dailyKwh * 17.5)}/day</b>
      `;
    } else if (topEl) {
      topEl.hidden = true;
    }
  }

  // ─── Appliances ───
  function renderAppliances(appliances) {
    const list = $('#appliance-list');
    if (!list) return;

    if (appliances.length === 0) {
      list.innerHTML = '<p class="empty-state">No appliances added yet. Add your fridge, TV, iron, etc. to track usage.</p>';
      return;
    }

    list.innerHTML = appliances.map((app, idx) => {
      const dailyKwh = (app.watts / 1000) * app.hours;
      const dailyCost = dailyKwh * 17.5;
      const monthlyCost = dailyCost * 30;
      return `
        <div class="appliance-item">
          <button class="remove" data-remove-appliance="${idx}" title="Remove">×</button>
          <header>
            <div class="appliance-icon">${getApplianceEmoji(app.name)}</div>
            <div>
              <h3>${escapeHtml(app.name)}</h3>
              <p>${Number(app.watts)}W × ${Number(app.hours)}h/day</p>
            </div>
          </header>
          <span class="cost">${dailyKwh.toFixed(2)} kWh/day ≈ KSh ${dailyCost.toFixed(0)}/day</span>
          <span class="cost" style="color:var(--muted)">≈ KSh ${monthlyCost.toFixed(0)}/month</span>
        </div>
      `;
    }).join('');

    // Remove buttons
    for (const btn of $$('[data-remove-appliance]')) {
      btn.addEventListener('click', async () => {
        const idx = Number(btn.dataset.removeAppliance);
        const apps = [...(currentState.appliances || [])];
        apps.splice(idx, 1);
        const data = await api('/api/state', {
          method: 'PUT',
          body: JSON.stringify({ appliances: apps })
        });
        render(data);
      });
    }
  }

  // ─── Token History ───
  function renderHistory(purchases) {
    const list = $('#history-list');
    const empty = $('#history-empty');
    if (!list) return;

    if (!purchases || purchases.length === 0) {
      list.innerHTML = '';
      if (empty) empty.hidden = false;
      return;
    }
    if (empty) empty.hidden = true;

    // Sort newest first
    const sorted = [...purchases].sort((a, b) => new Date(b.timestamp || b.date) - new Date(a.timestamp || a.date));

    list.innerHTML = sorted.slice(0, 50).map(p => {
      const dateStr = p.date || 'Unknown';
      const sourceLabel = p.source === 'kplc' ? '🏢 KPLC' : p.source === 'sms' ? '📱 SMS' : '✍️ Manual';
      const tokenInfo = p.tokenLast4 ? `****${escapeHtml(p.tokenLast4)}` : '';
      const receiptInfo = p.receiptNo ? ` | Rcpt: ${p.receiptNo}` : '';
      const payMethod = p.paymentMethod && p.paymentMethod !== 'Unknown' ? ` | ${p.paymentMethod}` : '';
      
      return `
        <div class="history-row">
          <div class="history-icon">⚡</div>
          <div>
            <strong>KSh ${Number(p.amount).toLocaleString()} → ${Number(p.units).toFixed(1)} kWh</strong>
            <span>${escapeHtml(dateStr)} | ${sourceLabel}${escapeHtml(payMethod)}${escapeHtml(receiptInfo)}</span>
            ${tokenInfo ? `<span class="token-code">${tokenInfo}</span>` : ''}
            ${Array.isArray(p.concepts) && p.concepts.length > 0 ? renderConcepts(p.concepts) : ''}
          </div>
          <b>+${Number(p.units).toFixed(1)}</b>
        </div>
      `;
    }).join('');
  }

  function renderConcepts(concepts) {
    const labels = {
      'RESSTEP0': 'Energy',
      'RESSTEP0TAX': 'VAT',
      'RESSTEP1': 'Fuel Cost',
      'RESSTEP2': 'Forex Adj',
      'RESSTEP3': 'Inflation Adj',
      'RESSTEP4': 'ERC Levy',
      'RESSTEP5': 'REP Levy',
      'RESSTEP6': 'WARMA',
      'FIXEDCHARGES': 'Fixed Charge'
    };
    return `<details class="cost-breakdown"><summary>Cost breakdown</summary><div class="concepts">${
      concepts.filter(Boolean).map(c => `<span>${escapeHtml(Object.hasOwn(labels, c.codConcept) ? labels[c.codConcept] : c.codConcept)}: KSh ${Number(c.amount).toFixed(2)}</span>`).join('')
    }</div></details>`;
  }

  // ─── Sync status bar ───
  function renderSyncBar(status) {
    const bar = $('#sync-bar');
    if (!bar) return;
    bar.hidden = !status;

    const icon = $('#sync-bar-icon');
    const text = $('#sync-bar-text');
    const time = $('#sync-bar-time');
    const sources = $('#sync-bar-sources');

    if (!status) {
      icon.className = 'sync-dot offline'; icon.textContent = '●';
      text.textContent = 'Not synced — configure your meter number';
      time.textContent = '';
      sources.textContent = '';
      return;
    }

    if (status.ok) {
      icon.className = 'sync-dot online'; icon.textContent = '●';
      text.textContent = status.message || 'Connected';
    } else {
      icon.className = 'sync-dot error'; icon.textContent = '●';
      text.textContent = status.message || 'Sync failed';
    }

    if (status.checkedAt) {
      time.textContent = `Last sync: ${timeAgo(new Date(status.checkedAt))}`;
    }

    if (status.sources && status.sources.length > 0) {
      sources.innerHTML = status.sources.map(s => 
        `<span class="source-badge ${s.ok ? 'ok' : 'fail'}">${s.ok ? '✅' : '❌'} ${escapeHtml(s.name)}${s.count > 0 ? ` (${Number(s.count)})` : ''}</span>`
      ).join(' ');
    }

    // Update source status in settings
    renderSourceStatus(status.sources || []);
  }

  function renderSourceStatus(sources) {
    const container = $('#source-status');
    if (!container || sources.length === 0) return;

    container.innerHTML = sources.map(s => `
      <div class="source-item">
        <span class="source-dot ${s.ok ? 'online' : (s.authRequired ? 'warn' : 'offline')}">●</span>
        <div>
          <strong>${escapeHtml(s.name)}</strong>
          <small>${s.ok ? `${Number(s.count)} record(s) fetched` : escapeHtml(s.error || 'Not connected')}</small>
        </div>
      </div>
    `).join('');
  }

  // ─── Settings ───
  function renderSettings(state) {
    const form = $('#settings-meter-form');
    if (!form) return;
    
    const cfg = state;
    if (cfg.meterNumber) {
      form.meterNumber.value = cfg.meterNumber;
    }
  }

  // ─── Helpers ───
  function timeAgo(date) {
    const seconds = Math.floor((Date.now() - date.getTime()) / 1000);
    if (seconds < 60) return 'just now';
    if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
    if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
    return `${Math.floor(seconds / 86400)}d ago`;
  }

  function getApplianceEmoji(name) {
    const n = (name || '').toLowerCase();
    if (n.includes('fridge') || n.includes('refrigerator')) return '🧊';
    if (n.includes('tv') || n.includes('television')) return '📺';
    if (n.includes('iron')) return '👔';
    if (n.includes('fan')) return '🌀';
    if (n.includes('microwave')) return '🍳';
    if (n.includes('kettle') || n.includes('jug')) return '☕';
    if (n.includes('light') || n.includes('bulb') || n.includes('lamp')) return '💡';
    if (n.includes('wash')) return '🧺';
    if (n.includes('computer') || n.includes('laptop')) return '💻';
    if (n.includes('phone') || n.includes('charger')) return '🔌';
    if (n.includes('water') || n.includes('heater') || n.includes('geyser')) return '🚿';
    if (n.includes('oven') || n.includes('cooker') || n.includes('stove')) return '🍽️';
    if (n.includes('air') || n.includes('ac') || n.includes('condition')) return '❄️';
    if (n.includes('router') || n.includes('wifi')) return '📡';
    return '⚡';
  }

  // ─── Modal openers ───
  for (const btn of $$('[data-open]')) {
    btn.addEventListener('click', () => {
      const dialog = $(`#${btn.dataset.open}`);
      if (dialog) dialog.showModal();
    });
  }

  // ─── Theme toggle ───
  const themeBtn = $('#theme-toggle');
  if (themeBtn) {
    const saved = localStorage.getItem('tokenwise-theme');
    if (saved) document.documentElement.setAttribute('data-theme', saved);
    themeBtn.addEventListener('click', () => {
      const current = document.documentElement.getAttribute('data-theme');
      const next = current === 'dark' ? 'light' : 'dark';
      document.documentElement.setAttribute('data-theme', next);
      localStorage.setItem('tokenwise-theme', next);
    });
  }

  function bindMeterForm(form, endpoint, fields) {
    const dialog = form.closest('dialog');
    const timestamp = form.elements.namedItem('timestamp');
    const message = form.elements.namedItem('message');
    const save = form.querySelector('button[value="default"]');
    const error = form.querySelector('[role="alert"]');

    for (const button of $$('[data-open]')) {
      if (button.dataset.open !== dialog.id) continue;
      button.addEventListener('click', () => {
        if (timestamp.value || message) return;
        const now = new Date();
        const local = new Date(now.getTime() - now.getTimezoneOffset() * 60_000);
        timestamp.value = local.toISOString().slice(0, 16);
      });
    }

    form.addEventListener('submit', async (event) => {
      if (event.submitter?.value === 'cancel') return;
      event.preventDefault();
      error.hidden = true;
      save.disabled = true;
      try {
        const recordedAt = new Date(timestamp.value);
        const values = Object.fromEntries(fields.map(name => [name, form.elements.namedItem(name).valueAsNumber]));
        const data = await api(endpoint, {
          method: 'POST',
          body: JSON.stringify({ ...values, timestamp: recordedAt.toISOString(), message: message?.value.trim() || undefined })
        });
        if (data.error) throw new Error(data.error);
        render(data);
        dialog.close();
        form.reset();
      } catch (failure) {
        error.textContent = failure.message === 'Failed to fetch' ? 'Could not reach TokenWise. Try saving again.' : failure.message;
        error.hidden = false;
      } finally {
        save.disabled = false;
      }
    });
  }

  bindMeterForm($('#reading-form'), '/api/readings', ['balance']);
  const purchaseForm = $('#purchase-form');
  bindMeterForm(purchaseForm, '/api/topups', ['amount', 'units']);

  const receiptMessage = purchaseForm.elements.namedItem('message');
  const receiptStatus = $('#receipt-status');
  const previewReceipt = $('#preview-receipt');
  receiptMessage.addEventListener('input', () => { receiptStatus.hidden = true; });
  purchaseForm.addEventListener('reset', () => { receiptStatus.hidden = true; });
  previewReceipt.addEventListener('click', async () => {
    const message = receiptMessage.value.trim();
    receiptStatus.hidden = false;
    if (!message) {
      receiptStatus.textContent = 'Paste your purchase SMS first.';
      receiptMessage.focus();
      return;
    }
    previewReceipt.disabled = true;
    receiptStatus.textContent = 'Reading SMS…';
    try {
      const data = await api('/api/receipts/preview', { method: 'POST', body: JSON.stringify({ message }) });
      if (receiptMessage.value.trim() !== message) return;
      if (data.error) throw new Error(data.error);
      if (data.amount != null) purchaseForm.elements.namedItem('amount').value = data.amount;
      if (data.units != null) purchaseForm.elements.namedItem('units').value = data.units;
      receiptStatus.textContent = data.amount != null && data.units != null
        ? 'Check the amount and units, then enter when you loaded the token.'
        : 'Check the extracted value and enter the missing detail and the time you loaded the token.';
    } catch (error) {
      if (receiptMessage.value.trim() === message) receiptStatus.textContent = error.message;
    } finally {
      previewReceipt.disabled = false;
    }
  });

  // ─── Appliance form ───
  const applianceForm = $('#appliance-form');
  if (applianceForm) {
    applianceForm.addEventListener('submit', async (e) => {
      if (applianceForm.returnValue === 'cancel') return;
      e.preventDefault();
      const name = applianceForm.name.value;
      const watts = Number(applianceForm.watts.value);
      const hours = Number(applianceForm.hours.value);
      
      const appliances = [...(currentState?.appliances || []), { name, watts, hours }];
      const data = await api('/api/state', {
        method: 'PUT',
        body: JSON.stringify({ appliances })
      });
      render(data);
      applianceForm.closest('dialog').close();
      applianceForm.reset();
    });
  }

  // ─── KPLC config form ───
  const kplcForm = $('#kplc-form');
  if (kplcForm) {
    kplcForm.addEventListener('submit', async (e) => {
      if (kplcForm.returnValue === 'cancel') return;
      e.preventDefault();
      const btn = kplcForm.querySelector('.primary');
      btn.textContent = 'Syncing…';
      btn.disabled = true;

      try {
        const result = await api('/api/kplc/config', {
          method: 'POST',
          body: JSON.stringify({
            meterNumber: kplcForm.meterNumber.value,
            bearerToken: kplcForm.bearerToken.value,
            pollMinutes: Number(kplcForm.pollMinutes.value),
            allowThirdParty: kplcForm.allowThirdParty.checked,
            syncNow: true
          })
        });
        btn.textContent = result.sync?.ok ? '✅ Synced!' : '⚠️ ' + (result.sync?.message || 'No data');
      } catch {
        btn.textContent = '❌ Failed';
      }
      
      setTimeout(() => { btn.textContent = 'Save & Sync KPLC'; btn.disabled = false; }, 3000);
      kplcForm.closest('dialog').close();
      
      // Refresh
      const data = await api('/api/state');
      render(data);
    });
  }

  // ─── Settings form ───
  const settingsForm = $('#settings-meter-form');
  if (settingsForm) {
    settingsForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = settingsForm.querySelector('.primary');
      btn.textContent = 'Saving…'; btn.disabled = true;

      try {
        await api('/api/kplc/config', {
          method: 'POST',
          body: JSON.stringify({
            meterNumber: settingsForm.meterNumber.value,
            bearerToken: settingsForm.bearerToken.value,
            pollMinutes: Number(settingsForm.pollMinutes.value),
            allowThirdParty: settingsForm.allowThirdParty.checked,
            syncNow: true
          })
        });
        btn.textContent = '✅ Saved & synced!';
      } catch {
        btn.textContent = '❌ Failed';
      }
      setTimeout(() => { btn.textContent = 'Save & Sync'; btn.disabled = false; }, 3000);
      
      const data = await api('/api/state');
      render(data);
    });

    const testBtn = $('#settings-sync-btn');
    if (testBtn) {
      testBtn.addEventListener('click', async () => {
        testBtn.textContent = 'Testing…'; testBtn.disabled = true;
        try {
          const result = await api('/api/kplc/sync', { method: 'POST' });
          testBtn.textContent = result.ok ? '✅ Connected!' : '⚠️ ' + (result.message || 'Failed');
        } catch {
          testBtn.textContent = '❌ Error';
        }
        setTimeout(() => { testBtn.textContent = 'Test Connection'; testBtn.disabled = false; }, 3000);
        const data = await api('/api/state');
        render(data);
      });
    }
  }

  // ─── Usage form ───
  const usageForm = $('#usage-form');
  if (usageForm) {
    usageForm.querySelector('input[name="date"]').valueAsDate = new Date();
    usageForm.addEventListener('submit', async (e) => {
      if (usageForm.returnValue === 'cancel') return;
      e.preventDefault();
      const used = Number(usageForm.used.value);
      const date = usageForm.date.value;
      const data = await api('/api/usage', {
        method: 'POST',
        body: JSON.stringify({ used, date })
      });
      render(data);
      usageForm.closest('dialog').close();
      usageForm.reset();
    });
  }

  // ─── Sync buttons ───
  const syncNowBtn = $('#sync-now');
  if (syncNowBtn) {
    syncNowBtn.addEventListener('click', async () => {
      syncNowBtn.textContent = '⏳ Syncing…'; syncNowBtn.disabled = true;
      try {
        await api('/api/kplc/sync', { method: 'POST' });
      } catch { /* ok */ }
      setTimeout(() => { syncNowBtn.textContent = '🔄 Sync now'; syncNowBtn.disabled = false; }, 2000);
      const data = await api('/api/state');
      render(data);
    });
  }

  // ─── Clear data ───
  const clearBtn = $('#clear-data');
  if (clearBtn) {
    clearBtn.addEventListener('click', async () => {
      if (!confirm('Clear all data? This removes all purchases, usage logs, and resets your balance.')) return;
      await api('/api/data', { method: 'DELETE' });
      const data = await api('/api/state');
      render(data);
    });
  }

  // ─── SSE stream ───
  function initStream() {
    const es = new EventSource('/api/stream');
    es.addEventListener('state', (e) => {
      try {
        const payload = JSON.parse(e.data);
        render(payload);
      } catch { /* ignore */ }
    });
    es.addEventListener('kplc-status', (e) => {
      try {
        const status = JSON.parse(e.data);
        renderSyncBar(status);
        const note = $('#kplc-status-note');
        if (note) {
          note.hidden = false;
          note.textContent = `KPLC sync: ${status.ok ? '✅ OK' : '❌ FAIL'} — ${status.message || ''}`;
          note.className = `kplc-status-note ${status.ok ? 'success' : 'error'}`;
        }
      } catch { /* ignore */ }
    });
    es.onerror = () => {
      es.close();
      // Reconnect after 5s
      setTimeout(initStream, 5000);
    };
  }

  // ─── Smooth scroll nav ───
  for (const link of $$('nav a[href^="#"]')) {
    link.addEventListener('click', (e) => {
      e.preventDefault();
      const target = document.querySelector(link.getAttribute('href'));
      if (target) target.scrollIntoView({ behavior: 'smooth' });
      $$('nav a').forEach(a => a.classList.remove('active'));
      link.classList.add('active');
    });
  }

  // ─── Init ───
  try {
    const data = await api('/api/state');
    render(data);
    
    // Load KPLC config into forms
    const cfg = await api('/api/kplc/config');
    for (const form of [kplcForm, settingsForm].filter(Boolean)) {
      form.meterNumber.value = cfg.meterNumber || '';
      form.allowThirdParty.checked = cfg.allowThirdParty === true;
      const interval = String(cfg.pollMinutes);
      form.pollMinutes.value = [...form.pollMinutes.options].some(option => option.value === interval) ? interval : '0';
    }
  } catch (e) {
    console.error('Failed to load initial state', e);
  }
  
  initStream();
})();
