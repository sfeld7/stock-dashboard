/* ── State ── */
let portfolios     = [];   // [{ id, name, stocks, cash, _csv }]
let activeIds      = new Set(); // which portfolios are currently checked
let portfolio      = [];   // current-view stocks (derived)
let cashPositions  = [];   // current-view cash (derived)
let quotes         = {};
let sparklines     = {};
let sentiments     = {};
let sortCol        = null;
let sortDir        = 1;
let countdownInt   = null;
let countdown      = 300;
let firstLoad      = true;
let sentimentFetch = false;
let marketData     = null;
let demoMode       = false;
let demoFactor     = 1;
let syncPasscode   = localStorage.getItem('syncPasscode') || null;
let lastFetchTime  = null;
const INTERVAL     = 300;

/* ── Boot ── */
window.addEventListener('DOMContentLoaded', async () => {
  document.getElementById('btn-refresh').addEventListener('click', triggerRefresh);
  document.getElementById('btn-load').addEventListener('click', pickFile);
  document.getElementById('csv-path').addEventListener('click', pickFile);
  document.getElementById('ask-form').addEventListener('submit', e => {
    e.preventDefault();
    askPortfolio();
  });
  document.getElementById('ask-clear').addEventListener('click', clearAsk);
  document.querySelectorAll('thead th[data-col]').forEach(th =>
    th.addEventListener('click', () => onSort(th.dataset.col))
  );
  document.getElementById('btn-sync').addEventListener('click', openSyncModal);
  document.getElementById('sync-close').addEventListener('click', closeSyncModal);
  document.getElementById('sync-backdrop').addEventListener('click', e => {
    if (e.target === document.getElementById('sync-backdrop')) closeSyncModal();
  });
  document.getElementById('sync-form').addEventListener('submit', e => {
    e.preventDefault();
    connectSync(document.getElementById('sync-input').value);
  });
  document.getElementById('sync-disconnect').addEventListener('click', disconnectSync);
  updateSyncButton();

  initModal();
  updateMarketStatus();
  setInterval(updateMarketStatus, 30_000);
  setInterval(updatePriceAge, 60_000);

  // Load saved portfolios from localStorage
  const saved = localStorage.getItem('portfoliosData');
  if (saved) {
    try {
      const items = JSON.parse(saved);
      items.forEach(item => {
        if (!item.csv) return;
        const parsed = parseCSV(item.csv);
        if (parsed.stocks.length) {
          portfolios.push({ id: item.id, name: item.name, stocks: parsed.stocks, cash: parsed.cash, _csv: item.csv });
        }
      });
    } catch (e) { /* ignore corrupt data */ }
  }

  // Migrate legacy single-CSV format
  if (!portfolios.length) {
    const legacyCsv  = localStorage.getItem('portfolioCSV');
    const legacyName = localStorage.getItem('csvName') || 'My Portfolio';
    if (legacyCsv) {
      const parsed = parseCSV(legacyCsv);
      if (parsed.stocks.length) {
        const id = 'p' + Date.now();
        portfolios.push({ id, name: legacyName.replace(/\.csv$/i, ''), stocks: parsed.stocks, cash: parsed.cash, _csv: legacyCsv });
        savePortfolios();
      }
    }
  }

  // Pull latest from cloud sync, if this device is already linked
  if (syncPasscode) await autoSyncOnBoot();

  if (portfolios.length) {
    portfolios.forEach(p => activeIds.add(p.id)); // start with all checked
    applyActivePortfolio();
    renderPortfolioBar();
    updateCsvPathLabel();
    hideError();
    await refresh();
    startAutoRefresh();
  }
});

/* ── CSV file picker ── */
function pickFile() {
  const input    = document.createElement('input');
  input.type     = 'file';
  input.accept   = '.csv';
  input.multiple = true;
  input.onchange = e => {
    Array.from(e.target.files).forEach(file => {
      const reader = new FileReader();
      reader.onload = async ev => addPortfolioFromCSV(ev.target.result, file.name);
      reader.readAsText(file);
    });
  };
  input.click();
}

async function addPortfolioFromCSV(csvText, fileName) {
  const parsed = parseCSV(csvText);
  if (!parsed.stocks.length) { showError('No valid positions found in ' + fileName); return; }
  const name = (fileName || 'Portfolio').replace(/\.csv$/i, '');
  const id   = 'p' + Date.now() + Math.random().toString(36).slice(2, 6);
  portfolios.push({ id, name, stocks: parsed.stocks, cash: parsed.cash, _csv: csvText });
  activeIds.add(id); // new portfolio starts checked
  savePortfolios();
  applyActivePortfolio();
  renderPortfolioBar();
  updateCsvPathLabel();
  sparklines     = {};
  sentiments     = {};
  sentimentFetch = false;
  firstLoad      = true;
  hideError();
  await refresh();
  startAutoRefresh();
}

function removePortfolio(id, e) {
  e.stopPropagation();
  portfolios = portfolios.filter(p => p.id !== id);
  activeIds.delete(id);
  savePortfolios();
  applyActivePortfolio();
  renderPortfolioBar();
  updateCsvPathLabel();
  if (portfolio.length) { firstLoad = true; refresh(); }
  else { buildTable(); buildTiles(); renderSummary(); renderHeroBanner(); renderAccountStrips(); }
}

function togglePortfolio(id) {
  if (activeIds.has(id)) activeIds.delete(id);
  else activeIds.add(id);
  applyActivePortfolio();
  renderPortfolioBar();
  firstLoad = true;
  if (portfolio.length) refresh();
  else { buildTable(); buildTiles(); renderSummary(); renderHeroBanner(); renderAccountStrips(); }
}

function applyActivePortfolio() {
  const active = portfolios.filter(p => activeIds.has(p.id));
  if (!active.length) { portfolio = []; cashPositions = []; return; }
  if (active.length === 1) {
    portfolio     = active[0].stocks;
    cashPositions = active[0].cash;
  } else {
    portfolio     = mergeStocks(active);
    cashPositions = active.flatMap(p => p.cash);
  }
}

function mergeStocks(portfolioList) {
  const map = {};
  portfolioList.forEach(p => {
    p.stocks.forEach(s => {
      if (!map[s.ticker]) map[s.ticker] = { ticker: s.ticker, shares: 0, totalCost: 0, csvValue: 0 };
      map[s.ticker].shares    += s.shares;
      map[s.ticker].totalCost += s.shares * s.avg_cost;
      map[s.ticker].csvValue  += s.csvValue || 0;
    });
  });
  return Object.values(map).map(s => ({
    ticker:   s.ticker,
    shares:   s.shares,
    avg_cost: s.shares > 0 ? s.totalCost / s.shares : 0,
    csvValue: s.csvValue,
  }));
}

function savePortfolios() {
  localStorage.setItem('portfoliosData', JSON.stringify(
    portfolios.map(p => ({ id: p.id, name: p.name, csv: p._csv }))
  ));
  if (syncPasscode) pushToCloud(syncPasscode).catch(() => { /* offline - local cache still saved */ });
}

/* ── Cross-device sync (Vercel KV, keyed by passcode) ── */
async function pullFromCloud(passcode) {
  const res = await fetch('/api/portfolios', { headers: { 'x-passcode': passcode } }).then(r => r.json());
  if (!res.ok) throw new Error(res.error || 'Sync failed');
  return res.portfolios; // array, or null if nothing saved yet under this passcode
}

async function pushToCloud(passcode) {
  const res = await fetch('/api/portfolios', {
    method:  'POST',
    headers: { 'content-type': 'application/json', 'x-passcode': passcode },
    body:    JSON.stringify({ portfolios: portfolios.map(p => ({ id: p.id, name: p.name, csv: p._csv })) }),
  }).then(r => r.json());
  if (!res.ok) throw new Error(res.error || 'Sync failed');
}

function adoptCloudPortfolios(cloudPortfolios) {
  portfolios = [];
  activeIds  = new Set();
  cloudPortfolios.forEach(item => {
    const parsed = parseCSV(item.csv);
    if (parsed.stocks.length) {
      portfolios.push({ id: item.id, name: item.name, stocks: parsed.stocks, cash: parsed.cash, _csv: item.csv });
      activeIds.add(item.id);
    }
  });
  localStorage.setItem('portfoliosData', JSON.stringify(
    portfolios.map(p => ({ id: p.id, name: p.name, csv: p._csv }))
  ));
}

async function autoSyncOnBoot() {
  try {
    const cloudPortfolios = await pullFromCloud(syncPasscode);
    if (cloudPortfolios && cloudPortfolios.length) adoptCloudPortfolios(cloudPortfolios);
    else if (portfolios.length) await pushToCloud(syncPasscode); // first device to sync - seed the cloud
  } catch (e) { /* offline - fall back to local cache silently */ }
}

async function connectSync(rawPasscode) {
  const passcode = rawPasscode.trim();
  if (passcode.length < 4) { showSyncStatus('Passcode must be at least 4 characters.', true); return; }

  showSyncStatus('Connecting…', false, true);
  try {
    const cloudPortfolios = await pullFromCloud(passcode);
    if (cloudPortfolios && cloudPortfolios.length) adoptCloudPortfolios(cloudPortfolios);

    syncPasscode = passcode;
    localStorage.setItem('syncPasscode', passcode);
    if (!cloudPortfolios || !cloudPortfolios.length) await pushToCloud(passcode); // seed cloud from this device

    applyActivePortfolio();
    renderPortfolioBar();
    updateCsvPathLabel();
    firstLoad = true;
    if (portfolio.length) { await refresh(); startAutoRefresh(); }
    else { buildTable(); buildTiles(); renderSummary(); renderHeroBanner(); renderAccountStrips(); }

    showSyncStatus('Synced — this device is now linked.', false);
    updateSyncButton();
  } catch (e) {
    showSyncStatus(e.message, true);
  }
}

function disconnectSync() {
  syncPasscode = null;
  localStorage.removeItem('syncPasscode');
  updateSyncButton();
  closeSyncModal();
}

function openSyncModal() {
  document.getElementById('sync-backdrop').classList.remove('hidden');
  document.getElementById('sync-input').value = syncPasscode || '';
  document.getElementById('sync-disconnect').classList.toggle('hidden', !syncPasscode);
  showSyncStatus(syncPasscode
    ? 'This device is linked. Enter the same passcode on another device to bring your portfolios there.'
    : 'Set a passcode to sync your portfolios across devices — no re-uploading needed.', false);
}

function closeSyncModal() {
  document.getElementById('sync-backdrop').classList.add('hidden');
}

function showSyncStatus(text, isError, isLoading) {
  const el = document.getElementById('sync-status');
  el.textContent = text;
  el.classList.toggle('sync-error', !!isError);
  el.classList.toggle('sync-loading', !!isLoading);
}

function updateSyncButton() {
  const btn = document.getElementById('btn-sync');
  btn.classList.toggle('btn-sync-active', !!syncPasscode);
  btn.title = syncPasscode ? 'Synced across devices' : 'Sync portfolios across devices';
}

function updateCsvPathLabel() {
  const el = document.getElementById('csv-path');
  if (!portfolios.length) { el.textContent = 'No file loaded'; return; }
  el.textContent = portfolios.length === 1
    ? portfolios[0].name
    : `${portfolios.length} portfolios loaded`;
}

/* ── Portfolio checkbox bar ── */
function renderPortfolioBar() {
  const bar = document.getElementById('portfolio-bar');
  if (!portfolios.length) { bar.classList.add('hidden'); return; }
  bar.classList.remove('hidden');

  let html = portfolios.map(p => {
    const checked = activeIds.has(p.id);
    const val     = calcPortfolioValue(p);
    return `<div class="pcheck-item${checked ? ' checked' : ''}" onclick="togglePortfolio('${p.id}')">
      <span class="pcheck-box">${checked ? '●' : '○'}</span>
      <span class="pcheck-name">${escHtml(p.name)}</span>
      <span class="pcheck-val">${fmtM(val)}</span>
      <span class="pcheck-x" onclick="removePortfolio('${p.id}',event)" title="Remove">✕</span>
    </div>`;
  }).join('');

  html += `<button class="ptab ptab-add" onclick="pickFile()">+ Add</button>`;
  bar.innerHTML = html;
}

function calcPortfolioValue(p) {
  const eq = p.stocks.reduce((s, pos) => {
    const price = (quotes[pos.ticker]?.price) || (pos.csvValue && pos.shares ? pos.csvValue / pos.shares : 0);
    return s + pos.shares * price;
  }, 0);
  const cash = p.cash.reduce((s, c) => s + c.value, 0);
  return eq + cash;
}

function fmtPriceTime(unixSec) {
  if (!unixSec) return '';
  const d  = new Date(unixSec * 1000);
  const mo = String(d.getMonth() + 1).padStart(2, '0');
  const dy = String(d.getDate()).padStart(2, '0');
  const hr = String(d.getHours()).padStart(2, '0');
  const mn = String(d.getMinutes()).padStart(2, '0');
  return `${mo}/${dy} ${hr}:${mn}`;
}

function fmtM(n) {
  if (!n || isNaN(n)) return '';
  const v = demoMode ? n * demoFactor : n;
  if (v >= 1_000_000) return '$' + (v / 1_000_000).toFixed(1) + 'M';
  if (v >= 1_000)     return '$' + (v / 1_000).toFixed(0) + 'K';
  return '$' + v.toFixed(0);
}

/* ── Demo / privacy mode ── */
function toggleDemo() {
  demoMode = !demoMode;
  if (demoMode) demoFactor = 0.35 + Math.random() * 1.9; // 0.35× – 2.25×
  const btn = document.getElementById('btn-demo');
  btn.textContent = demoMode ? '🎭 Live' : '🎭 Demo';
  btn.classList.toggle('btn-demo-active', demoMode);
  document.getElementById('demo-banner').classList.toggle('visible', demoMode);
  renderHeroBanner();
  renderAccountStrips();
  renderPortfolioBar();
  renderSummary();
  buildTiles();
  if (!firstLoad) updateTableCells();
}

function calcTotalAUM() {
  let total = 0;
  const seen = {};
  portfolios.forEach(p => {
    p.stocks.forEach(s => {
      const q = quotes[s.ticker];
      const price = q?.price || (s.csvValue && s.shares ? s.csvValue / s.shares : 0);
      if (!seen[s.ticker + '|' + p.id]) {
        seen[s.ticker + '|' + p.id] = true;
        total += s.shares * price;
      }
    });
    p.cash.forEach(c => { total += c.value; });
  });
  return total;
}

/* ── CSV parsing ── */
function parseCSV(text) {
  const clean = text.replace(/^﻿/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const lines = clean.trim().split('\n').filter(l => l.trim());
  if (lines.length < 2) return { stocks: [], cash: [] };

  // Some exports prefix with a metadata row (e.g. "Account Summary,...")
  // Detect and skip it so we land on the real header row
  let headerIdx = 0;
  if (/^account summary/i.test(splitCSVLine(lines[0])[0] || '')) headerIdx = 1;
  if (lines.length <= headerIdx) return { stocks: [], cash: [] };

  const headers = splitCSVLine(lines[headerIdx]).map(h => h.toLowerCase().trim());
  const dataRows = lines.slice(headerIdx + 1).map(l => splitCSVLine(l));

  const isRJ = headers.includes('symbol/cusip');

  /* ── Fidelity All-Accounts export ──
     Multiple account sections each with their own header row.
     Detected by scanning ALL lines for "qty (quantity)" + "mkt val (market value)" */
  const isFidelityAll = !isRJ && lines.some(l => {
    const cells = splitCSVLine(l).map(h => h.toLowerCase().trim());
    return cells.includes('qty (quantity)') && cells.includes('mkt val (market value)');
  });

  if (isFidelityAll) {
    const stockMap = {};
    const cash     = [];
    let iT=-1, iDesc=-1, iS=-1, iPx=-1, iVal=-1, iCost=-1, iType=-1;

    lines.forEach(l => {
      const r     = splitCSVLine(l).map(c => c.trim());
      const lower = r.map(c => c.toLowerCase().trim());

      // Detect / re-detect header rows (each account section has one)
      if (lower.includes('qty (quantity)')) {
        iT    = lower.indexOf('symbol');
        iDesc = lower.indexOf('description');
        iS    = lower.indexOf('qty (quantity)');
        iPx   = lower.indexOf('price');
        iVal  = lower.indexOf('mkt val (market value)');
        iCost = lower.indexOf('cost basis');
        iType = lower.indexOf('asset type');
        return;
      }

      if (iT < 0) return; // no header seen yet

      const rawSym = (r[iT] || '').trim();
      // Normalize slash tickers (BRK/B → BRK.B) and strip trailing *
      const sym  = rawSym.replace(/\*+$/, '').replace(/\//g, '.').toUpperCase();
      const desc = (r[iDesc] || '').toLowerCase();
      const val  = parseNum(r[iVal] || '0');
      const qty  = parseNum(r[iS] || '0');
      const px   = parseNum(r[iPx] || '0');
      const cost = parseNum(r[iCost] || '0'); // total cost basis (not per-share)
      const type = (iType >= 0 ? r[iType] || '' : '').toLowerCase();

      // Skip summary / blank / account-name rows
      if (!sym || sym === 'POSITIONS TOTAL' || val === 0) return;

      // Cash & Money Market rows
      const isCashRow = rawSym.toLowerCase().startsWith('cash')
        || type.includes('cash') || type.includes('money market')
        || desc.includes('money market') || desc.includes('mmkt');
      if (isCashRow) {
        cash.push({ name: 'Cash', category: 'Cash', value: val });
        return;
      }

      // Treasury / bond by description
      if (desc.includes('treas') || (desc.includes(' note') && qty >= 100)) {
        cash.push({ name: desc.replace(/united states treas\w*\s*/i, 'T-Note ').trim().split(' ').slice(0, 6).join(' '), category: 'Fixed Income', value: val });
        return;
      }

      if (qty <= 0) return;

      // Merge same ticker across accounts; cost here is the TOTAL basis
      if (!stockMap[sym]) stockMap[sym] = { ticker: sym, shares: 0, totalCost: 0, csvValue: 0 };
      stockMap[sym].shares    += qty;
      stockMap[sym].totalCost += cost;
      stockMap[sym].csvValue  += val;
    });

    const stocks = Object.values(stockMap).map(s => ({
      ticker:   s.ticker,
      shares:   s.shares,
      avg_cost: s.shares > 0 ? s.totalCost / s.shares : 0,
      csvValue: s.csvValue,
    }));

    // Sum duplicate cash entries (cash appears once per account section)
    const cashMerged = [];
    cash.forEach(c => {
      const ex = cashMerged.find(x => x.name === c.name);
      if (ex) ex.value += c.value; else cashMerged.push({ ...c });
    });

    return { stocks, cash: cashMerged };
  }

  /* ── Fidelity multi-account format ──
     Detected by: "account name", "current value", "average cost basis"
     Same ticker can appear in multiple account rows → merge by ticker  */
  const isFidelityMA = !isRJ
    && headers.includes('account name')
    && headers.includes('current value')
    && headers.includes('average cost basis');

  if (isFidelityMA) {
    const iT    = headers.indexOf('symbol');
    const iDesc = headers.indexOf('description');
    const iS    = headers.indexOf('quantity');
    const iPx   = headers.indexOf('last price');
    const iVal  = headers.indexOf('current value');
    const iC    = headers.indexOf('average cost basis'); // per-share cost

    const stockMap = {};
    const cash     = [];

    dataRows.forEach(r => {
      const sym    = (r[iT] || '').trim().replace(/\*+$/, '').toUpperCase();
      const desc   = (r[iDesc] || '').toLowerCase();
      const val    = parseNum(r[iVal] || '0');
      const qty    = parseNum(r[iS] || '0');
      const lastPx = parseNum(r[iPx] || '0');
      const cost   = parseNum(r[iC] || '0');

      if (!sym || val === 0) return;

      // Treasury / bond: CUSIP symbol (8-9 alphanumeric chars w/ digits)
      // OR description mentions treasury/note/bond
      const isCUSIP = sym.length >= 8 && /\d/.test(sym) && /^[A-Z0-9]+$/.test(sym);
      const isTreas = desc.includes('treas') || desc.includes(' note') || desc.includes('treasury');
      if (isCUSIP || (isTreas && qty >= 100)) {
        let label = sym;
        if (isTreas) label = desc.replace(/united states treas\w*\s*/i, 'T-Note ').replace(/\s+/g, ' ').trim().split(' ').slice(0, 6).join(' ');
        cash.push({ name: label, category: 'Fixed Income', value: val });
        return;
      }

      // Money market: price ≈ $1.00, OR no price/qty (SPAXX-type rows),
      // OR description mentions money market / mmkt
      const isMM = (lastPx > 0.98 && lastPx < 1.02)
        || (qty === 0 && val > 0)
        || desc.includes('money market') || desc.includes('mmkt')
        || desc.includes('cash equivalent');
      if (isMM) {
        cash.push({ name: `Money Market (${sym})`, category: 'Cash', value: val });
        return;
      }

      if (qty <= 0) return;

      // Merge same ticker across accounts (weighted avg cost)
      if (!stockMap[sym]) stockMap[sym] = { ticker: sym, shares: 0, totalCost: 0, csvValue: 0 };
      stockMap[sym].shares    += qty;
      stockMap[sym].totalCost += qty * cost;
      stockMap[sym].csvValue  += val;
    });

    const stocks = Object.values(stockMap).map(s => ({
      ticker:   s.ticker,
      shares:   s.shares,
      avg_cost: s.shares > 0 ? s.totalCost / s.shares : 0,
      csvValue: s.csvValue,
    }));

    // Merge duplicate cash entries of the same name
    const cashMerged = [];
    cash.forEach(c => {
      const ex = cashMerged.find(x => x.name === c.name);
      if (ex) ex.value += c.value;
      else cashMerged.push({ ...c });
    });

    return { stocks, cash: cashMerged };
  }

  /* ── Generic brokerage format (e.g. Fidelity, Schwab, etc.) ──
     Detected by: "symbol", "last price $", "value $" columns        */
  const isGeneric = !isRJ && headers.includes('symbol') && headers.includes('last price $') && headers.includes('value $');
  if (isGeneric) {
    const iT     = headers.indexOf('symbol');
    const iS     = headers.indexOf('quantity');
    const iC     = headers.indexOf('price paid $');
    const iVal   = headers.indexOf('value $');
    const iPx    = headers.indexOf('last price $');
    const stocks = [], cash = [];

    dataRows.forEach(r => {
      const sym      = (r[iT] || '').trim().toUpperCase();
      const val      = parseNum(r[iVal] || '0');
      const qty      = parseNum(r[iS] || '0');
      const lastPx   = parseNum(r[iPx] || '0');

      if (!sym || sym === 'TOTAL' || sym === 'GENERATED') return;

      // Money market funds ($1.00 NAV) or explicit CASH row → cash position
      const descG = (r[headers.indexOf('description')] || '').toLowerCase();
      if (sym === 'CASH' || (lastPx > 0.98 && lastPx < 1.02 && qty > 100)
          || descG.includes('money market') || descG.includes('mmkt')) {
        if (val !== 0) cash.push({ name: sym === 'CASH' ? 'Cash' : `Money Market (${sym})`, category: 'Cash', value: val });
        return;
      }

      if (qty <= 0 || val <= 0) return;
      stocks.push({
        ticker:   sym,
        shares:   qty,
        avg_cost: parseNum(r[iC] || '0'),
        csvValue: val,
      });
    });

    return { stocks, cash };
  }

  if (isRJ) {
    const iT    = headers.indexOf('symbol/cusip');
    const iS    = headers.indexOf('quantity');
    const iC    = headers.indexOf('amount invested / unit');
    const iType = headers.indexOf('product type');
    const iVal  = headers.indexOf('current value');
    const iDesc = 0;
    const rows  = dataRows;

    const stocks = rows
      .filter(p => {
        const t = (p[iType] || '').toLowerCase();
        return (t.includes('stock') || t.includes('fund') || t.includes('etf'))
          && /^[A-Za-z]{1,6}$/.test((p[iT] || '').trim());
      })
      .map(p => ({
        ticker:   p[iT].trim().toUpperCase(),
        shares:   parseNum(p[iS]),
        avg_cost: parseNum(p[iC]),
        csvValue: parseNum(p[iVal] || '0'),
      }))
      .filter(p => p.shares > 0);

    const cash = rows
      .filter(p => {
        const t = (p[iType] || '').toLowerCase();
        return t.includes('cash') || t.includes('fixed income');
      })
      .map(p => {
        const t      = (p[iType] || '').toLowerCase();
        const rawDesc = (p[iDesc] || '').trim();
        let category = 'Fixed Income';
        if (t.includes('cash')) category = 'Cash';
        let name = rawDesc;
        if (rawDesc.includes('TREASURY'))   name = rawDesc.replace(/US TREASURY NOTES?\s*/i, 'T-Note ').split(' DUE')[0].trim();
        else if (rawDesc.includes('MONEY MARKET') || rawDesc.includes('FIMM')) name = 'Money Market (FRGXX)';
        else if (rawDesc.includes('RAYMOND JAMES BANK')) name = 'RJ Bank Deposit';
        else if (rawDesc.includes('MARGIN'))      name = 'Margin Balance';
        else if (rawDesc.includes('PUERTO RICO')) name = 'Puerto Rico Bonds';
        return { name, category, value: parseNum(p[iVal] || '0') };
      })
      .filter(p => p.value !== 0);

    const cashMerged = [];
    const prBonds = cash.filter(p => p.name === 'Puerto Rico Bonds');
    const others  = cash.filter(p => p.name !== 'Puerto Rico Bonds');
    if (prBonds.length) {
      const total = prBonds.reduce((s, p) => s + p.value, 0);
      cashMerged.push({ name: 'Puerto Rico Bonds', category: 'Fixed Income', value: total });
    }
    return { stocks, cash: [...others, ...cashMerged] };
  }

  // Generic CSV fallback
  const iT = headers.indexOf('ticker'), iS = headers.indexOf('shares'), iC = headers.indexOf('avg_cost');
  if (iT < 0 || iS < 0 || iC < 0) { showError('CSV needs: ticker, shares, avg_cost'); return { stocks: [], cash: [] }; }
  const stocks = dataRows.filter(p => p[iT])
    .map(p => ({ ticker: p[iT].trim().toUpperCase(), shares: parseNum(p[iS]), avg_cost: parseNum(p[iC]), csvValue: 0 }));
  return { stocks, cash: [] };
}

function splitCSVLine(line) {
  const res = []; let cur = '', inQ = false;
  for (const c of line) {
    if (c === '"') inQ = !inQ;
    else if (c === ',' && !inQ) { res.push(cur); cur = ''; }
    else cur += c;
  }
  res.push(cur); return res;
}

function parseNum(s) {
  if (!s) return 0;
  const neg = s.includes('(');
  const n = parseFloat(s.replace(/[^0-9.]/g, ''));
  return neg ? -n : (n || 0);
}

/* price helper: live quote or CSV-implied price */
function effectivePrice(pos) {
  const q = quotes[pos.ticker] || {};
  if (q.price) return q.price;
  return (pos.csvValue && pos.shares) ? pos.csvValue / pos.shares : NaN;
}

/* ── Refresh ── */
async function triggerRefresh() {
  countdown = INTERVAL; updateRing();
  await refresh();
}

async function refresh() {
  if (!portfolio.length) return;
  if (firstLoad) showLoading(true);
  const tickers = [...new Set(portfolio.map(p => p.ticker))].join(',');
  const res = await apiFetch(`/api/quotes?tickers=${encodeURIComponent(tickers)}`);
  showLoading(false);
  if (!res.ok) { showError('Fetch failed: ' + res.error); return; }
  hideError();
  quotes = { ...quotes, ...res.quotes }; // merge — preserve quotes from other portfolios
  lastFetchTime = Date.now();
  if (firstLoad) { buildTable(); buildTiles(); renderDonut(); fetchMarket(); firstLoad = false; }
  else           { updateTableCells(); updateTiles(); renderDonut(); }
  renderSummary();
  renderHeroBanner();
  updatePriceAge();
  renderAccountStrips();
  renderMovers();
  renderPortfolioBar(); // update AUM value in All tab
  if (Object.keys(sparklines).length === 0) fetchSparklines();
  if (!sentimentFetch) fetchSentiments();
  document.getElementById('last-updated').textContent =
    new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

/* ── Tab switching ── */
function showTab(tab) {
  document.getElementById('home-page').classList.toggle('hidden', tab !== 'home');
  document.getElementById('overview-page').classList.toggle('hidden', tab !== 'overview');
  document.getElementById('tab-home').classList.toggle('active', tab === 'home');
  document.getElementById('tab-overview').classList.toggle('active', tab === 'overview');
}

/* ── Holdings Tiles ── */
function majorHoldings() {
  return sortedRows()
    .filter(r => !isNaN(r.mktValue) && r.mktValue > 0)
    .sort((a, b) => b.mktValue - a.mktValue)
    .slice(0, 8);
}

function buildTiles() {
  const grid = document.getElementById('tiles-grid');
  const rows = majorHoldings();
  if (!rows.length) {
    grid.innerHTML = '<div style="color:var(--dim);font-size:13px;padding:40px 0">No positions above $750K yet.</div>';
    return;
  }
  grid.innerHTML = rows.map(r => tileHTML(r)).join('');
  grid.querySelectorAll('.holding-tile').forEach(el =>
    el.addEventListener('click', () => openModal(el.dataset.ticker))
  );
  rows.forEach(r => {
    if (sparklines[r.ticker]) renderTileSparkline(r.ticker, sparklines[r.ticker]);
  });
}

function updateTiles() {
  const rows    = majorHoldings();
  const grid    = document.getElementById('tiles-grid');
  const existing = grid.querySelectorAll('.holding-tile').length;
  if (existing !== rows.length) { buildTiles(); return; }
  rows.forEach(r => {
    const tile = grid.querySelector(`.holding-tile[data-ticker="${r.ticker}"]`);
    if (!tile) return;
    const dc = dirClass(r.change);
    tile.className = `holding-tile tile-${dc}`;
    tile.style.borderTop = `3px solid ${tileHeatBorder(r.changePct)}`;
    const displayPrice = r.price ? fmt$(r.price) : fmt$(r.mktValue / r.shares);
    tile.querySelector('.tile-price-sub').textContent = 'Price: ' + displayPrice;
    const pill = tile.querySelector('.tile-change-pill');
    pill.className   = `tile-change-pill ${dc}`;
    pill.textContent = r.changePct != null ? (r.changePct >= 0 ? '+' : '') + r.changePct.toFixed(2) + '%' : '—';
    const dayEl = tile.querySelector('.tile-day-gain');
    const ts = fmtPriceTime(quotes[r.ticker]?.t);
    dayEl.textContent = isNaN(r.dayGain) ? '—' : (r.dayGain >= 0 ? '+' : '') + fmt$(r.dayGain) + (ts ? '  ' + ts : '');
    dayEl.className   = `tile-day-hero ${dc} tile-day-gain`;
    tile.querySelector('.tile-mkt-val').textContent = isNaN(r.mktValue) ? '—' : fmt$(r.mktValue);
    const pc = dirClass(r.pnl);
    tile.querySelector('.tile-pnl').textContent =
      isNaN(r.pnl) ? '—' : (r.pnl >= 0 ? '+' : '') + fmt$(r.pnl);
    tile.querySelector('.tile-pnl').className = `tile-stat-val ${pc}`;
    tile.querySelector('.tile-return').textContent =
      isNaN(r.pnlPct) ? '—' : (r.pnlPct >= 0 ? '+' : '') + r.pnlPct.toFixed(1) + '%';
    tile.querySelector('.tile-return').className = `tile-stat-val ${pc}`;
  });
}

function tileHeatBorder(changePct) {
  if (changePct == null || isNaN(changePct)) return 'rgba(180,200,220,.18)';
  if (changePct >= 2)    return 'rgba(74,222,128,.85)';
  if (changePct >= 0.5)  return 'rgba(74,222,128,.45)';
  if (changePct >= -0.5) return 'rgba(180,200,220,.18)';
  if (changePct >= -2)   return 'rgba(248,113,113,.45)';
  return                        'rgba(248,113,113,.85)';
}

function tileHTML(r) {
  const dc  = dirClass(r.change);
  const pc  = dirClass(r.pnl);
  const pct = r.changePct != null ? (r.changePct >= 0 ? '+' : '') + r.changePct.toFixed(2) + '%' : '—';
  const displayPrice = r.price ? fmt$(r.price) : fmt$(r.mktValue / r.shares);
  const heat = tileHeatBorder(r.changePct);
  return `
    <div class="holding-tile tile-${dc}" data-ticker="${r.ticker}" style="border-top:3px solid ${heat}">
      <div class="tile-header">
        <div class="tile-badge ${dc}">${r.ticker.slice(0, 4)}</div>
        <span class="tile-change-pill ${dc}">${pct}</span>
      </div>
      <div class="tile-ticker">${r.ticker}</div>
      <div class="tile-name">${r.shortName || '—'}</div>
      <div class="tile-mkt-hero">
        <div class="tile-mkt-val neutral">${isNaN(r.mktValue) ? '—' : fmt$(r.mktValue)}</div>
        <div class="tile-mkt-label">Market Value</div>
      </div>
      <div class="tile-day-hero ${dc} tile-day-gain">
        ${isNaN(r.dayGain) ? '—' : (r.dayGain >= 0 ? '+' : '') + fmt$(r.dayGain) + (fmtPriceTime(quotes[r.ticker]?.t) ? '  ' + fmtPriceTime(quotes[r.ticker]?.t) : '')}
      </div>
      <div class="tile-price-sub">Price: ${displayPrice}</div>
      <div class="tile-stats">
        <div>
          <div class="tile-stat-label">Total Gain</div>
          <div class="tile-stat-val ${pc} tile-pnl">${isNaN(r.pnl) ? '—' : (r.pnl >= 0 ? '+' : '') + fmt$(r.pnl)}</div>
        </div>
        <div>
          <div class="tile-stat-label">Return</div>
          <div class="tile-stat-val ${pc} tile-return">${isNaN(r.pnlPct) ? '—' : (r.pnlPct >= 0 ? '+' : '') + r.pnlPct.toFixed(1) + '%'}</div>
        </div>
      </div>
      <div class="tile-spark" id="tile-spark-${r.ticker}">
        <span style="font-size:10px;color:var(--dim)">Loading chart…</span>
      </div>
    </div>`;
}

function renderTileSparkline(ticker, closes) {
  const el = document.getElementById(`tile-spark-${ticker}`);
  if (!el) return;
  const W = 240, H = 48, P = 3;
  const min = Math.min(...closes), max = Math.max(...closes);
  const range = max - min || 1;
  const dir   = closes[closes.length - 1] >= closes[0] ? 'up' : 'down';
  const xs = closes.map((_, i) => P + (i / (closes.length - 1)) * (W - P * 2));
  const ys = closes.map(c => P + (1 - (c - min) / range) * (H - P * 2));
  const pts  = xs.map((x, i) => `${x},${ys[i]}`).join(' ');
  const fill = `${pts} ${W - P},${H - P} ${P},${H - P}`;
  el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" width="100%" height="${H}" style="display:block">
    <polygon class="spark-fill ${dir}" points="${fill}"/>
    <polyline class="spark-line ${dir}" points="${pts}"/>
  </svg>`;
}

function startAutoRefresh() {
  clearInterval(countdownInt);
  countdown = INTERVAL; updateRing();
  countdownInt = setInterval(() => {
    countdown--;
    updateRing();
    if (countdown <= 0) { countdown = INTERVAL; refresh(); }
  }, 1000);
}

function updateRing() {
  const circ = 75.4;
  document.getElementById('ring-fill').style.strokeDashoffset = circ * (1 - countdown / INTERVAL);
  const mins = Math.floor(countdown / 60);
  const secs = countdown % 60;
  document.getElementById('ring-label').textContent = mins > 0 ? `${mins}m` : `${secs}s`;
}

/* ── Build table (first load / sort) ── */
function buildTable() {
  const tbody = document.getElementById('table-body');
  tbody.innerHTML = '';
  sortedRows().forEach(row => {
    const tr = document.createElement('tr');
    tr.dataset.ticker = row.ticker;
    tr.dataset.price  = row.price || '';
    tr.innerHTML = rowHTML(row);
    tr.addEventListener('click', () => openModal(row.ticker));
    tbody.appendChild(tr);
    if (sparklines[row.ticker]) setTimeout(() => renderSparkline(row.ticker, sparklines[row.ticker]), 0);
    if (sentiments[row.ticker]) setTimeout(() => renderSentiment(row.ticker, sentiments[row.ticker]), 0);
  });
}

/* ── In-place cell update (subsequent refreshes) ── */
function updateTableCells() {
  const totalValue = calcTotalValue();
  portfolio.forEach(pos => {
    const tr = document.querySelector(`tr[data-ticker="${pos.ticker}"]`);
    if (!tr) return;
    const q      = quotes[pos.ticker] || {};
    const price  = effectivePrice(pos);
    const mv     = isNaN(price) ? NaN : pos.shares * price;
    const cb     = pos.shares * pos.avg_cost;
    const pnl    = mv - cb;
    const pnlPct = cb ? (pnl / cb) * 100 : NaN;
    const weight  = totalValue ? (mv / totalValue) * 100 : NaN;
    const dayGain = !q.price ? NaN : pos.shares * (q.change || 0);
    const dc      = dirClass(q.change);
    const pc      = dirClass(pnl);
    const dgc     = dirClass(dayGain);
    const barW    = isNaN(weight) ? 0 : Math.max(2, weight * 2.5);
    const cells   = tr.querySelectorAll('td');

    const oldPrice = parseFloat(tr.dataset.price);
    if (oldPrice && q.price && q.price !== oldPrice) {
      tr.classList.remove('flash-up', 'flash-down');
      void tr.offsetWidth;
      tr.classList.add(q.price > oldPrice ? 'flash-up' : 'flash-down');
    }
    tr.dataset.price = q.price || '';

    cells[3].textContent  = q.price ? fmt$(q.price) : (pos.csvValue && pos.shares ? fmt$(pos.csvValue / pos.shares) : '—');
    cells[4].className    = `num ${dc}`;
    cells[4].textContent  = q.change != null ? (q.change >= 0 ? '+' : '') + fmt$(q.change) : '—';
    cells[5].innerHTML    = `<span class="pill ${dc}">${q.changePct != null ? (q.changePct >= 0 ? '+' : '') + q.changePct.toFixed(2) + '%' : '—'}</span>`;
    cells[7].className    = `num ${dgc}`;
    cells[7].textContent  = isNaN(dayGain) ? '—' : (dayGain >= 0 ? '+' : '') + fmt$(dayGain);
    cells[8].textContent  = isNaN(mv) ? '—' : fmt$(mv);
    cells[9].className    = `num ${pc}`;
    cells[9].textContent  = isNaN(pnl) ? '—' : (pnl >= 0 ? '+' : '') + fmt$(pnl);
    cells[10].innerHTML   = `<span class="pill ${pc}">${isNaN(pnlPct) ? '—' : (pnlPct >= 0 ? '+' : '') + pnlPct.toFixed(2) + '%'}</span>`;
    cells[11].innerHTML   = `<div class="weight-wrap"><div class="weight-bar" style="width:${barW}px"></div><span>${isNaN(weight) ? '—' : weight.toFixed(1) + '%'}</span></div>`;
  });
}

function sortedRows() {
  const totalValue = calcTotalValue();
  let rows = portfolio.map(pos => {
    const q      = quotes[pos.ticker] || {};
    const price  = effectivePrice(pos);
    const mv     = isNaN(price) ? NaN : pos.shares * price;
    const cb     = pos.shares * pos.avg_cost;
    const pnl    = mv - cb;
    const pnlPct = cb ? (pnl / cb) * 100 : NaN;
    const weight  = totalValue ? (mv / totalValue) * 100 : NaN;
    const dayGain = !q.price ? NaN : pos.shares * (q.change || 0);
    return { ...pos, ...q, price, mktValue: mv, costBasis: cb, pnl, pnlPct, weight, dayGain };
  });
  if (sortCol) {
    rows.sort((a, b) => {
      const av = a[sortCol], bv = b[sortCol];
      if (typeof av === 'string') return av.localeCompare(bv) * sortDir;
      return ((av ?? -Infinity) - (bv ?? -Infinity)) * sortDir;
    });
  }
  return rows;
}

function badgeText(ticker) {
  return ticker.length <= 2 ? ticker : ticker.slice(0, 2);
}

function rowHTML(row) {
  const dc   = dirClass(row.change);
  const pc   = dirClass(row.pnl);
  const barW = isNaN(row.weight) ? 0 : Math.max(2, row.weight * 2.5);
  const displayPrice = row.price ? fmt$(row.price) : (row.csvValue && row.shares ? fmt$(row.csvValue / row.shares) : '—');
  return `
    <td>
      <div class="ticker-wrap">
        <div class="ticker-badge">${badgeText(row.ticker)}</div>
        <div>
          <div class="ticker-sym">${row.ticker}</div>
          <div class="ticker-name">${row.shortName || '—'}</div>
        </div>
      </div>
    </td>
    <td class="sparkline-cell" id="spark-${row.ticker}"><span class="spark-loading">…</span></td>
    <td class="sentiment-cell" id="sent-${row.ticker}"><span class="sentiment-na">…</span></td>
    <td class="num">${displayPrice}</td>
    <td class="num ${dc}">${row.change != null ? (row.change >= 0 ? '+' : '') + fmt$(row.change) : '—'}</td>
    <td class="num"><span class="pill ${dc}">${row.changePct != null ? (row.changePct >= 0 ? '+' : '') + row.changePct.toFixed(2) + '%' : '—'}</span></td>
    <td class="num">${row.shares.toLocaleString()}</td>
    <td class="num ${dirClass(row.dayGain)}">${isNaN(row.dayGain) ? '—' : (row.dayGain >= 0 ? '+' : '') + fmt$(row.dayGain)}</td>
    <td class="num">${isNaN(row.mktValue) ? '—' : fmt$(row.mktValue)}</td>
    <td class="num ${pc}">${isNaN(row.pnl) ? '—' : (row.pnl >= 0 ? '+' : '') + fmt$(row.pnl)}</td>
    <td class="num"><span class="pill ${pc}">${isNaN(row.pnlPct) ? '—' : (row.pnlPct >= 0 ? '+' : '') + row.pnlPct.toFixed(2) + '%'}</span></td>
    <td class="num">
      <div class="weight-wrap">
        <div class="weight-bar" style="width:${barW}px"></div>
        <span>${isNaN(row.weight) ? '—' : row.weight.toFixed(1) + '%'}</span>
      </div>
    </td>`;
}

/* ── Summary bar ── */
function renderSummary() {
  let totalValue = 0, totalCost = 0, dayGain = 0, valid = 0;
  portfolio.forEach(pos => {
    const q     = quotes[pos.ticker] || {};
    const price = effectivePrice(pos);
    if (isNaN(price)) return;
    valid++;
    totalValue += pos.shares * price;
    totalCost  += pos.shares * pos.avg_cost;
    if (q.price) dayGain += pos.shares * (q.change || 0);
  });
  const pnl    = totalValue - totalCost;
  const pnlPct = totalCost ? (pnl / totalCost) * 100 : 0;
  const dayPct = totalValue ? (dayGain / (totalValue - dayGain)) * 100 : 0;
  const dc     = dirClass(pnl);
  const dd     = dirClass(dayGain);

  const valStr = totalValue.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const [dollars, cents] = valStr.split('.');
  document.getElementById('total-value').innerHTML = `$${dollars}<span class="cents">.${cents}</span>`;

  const pnlEl = document.getElementById('total-pnl');
  pnlEl.textContent = (pnl >= 0 ? '+' : '') + fmt$(pnl);
  pnlEl.className   = dc;
  const pctEl = document.getElementById('total-pct');
  pctEl.textContent = (pnlPct >= 0 ? '+' : '') + pnlPct.toFixed(2) + '%';
  pctEl.className   = dc;

  const dayEl = document.getElementById('day-pnl');
  dayEl.textContent = (dayGain >= 0 ? '+' : '') + fmt$(dayGain);
  dayEl.className   = `stat-value ${dd}`;
  document.getElementById('day-pct').textContent = (dayPct >= 0 ? '+' : '') + dayPct.toFixed(2) + '% today';
  document.getElementById('total-cost').textContent     = fmt$(totalCost);
  document.getElementById('position-count').textContent = valid;
  document.getElementById('position-sub').textContent   = `of ${portfolio.length} positions loaded`;
}

/* ── Hero Banner ── */
async function fetchMarket() {
  const res = await apiFetch('/api/market');
  if (res.ok) { marketData = res.indices; renderHeroBanner(); }
}

function renderHeroBanner() {
  let equityValue = 0, totalCost = 0, dayGain = 0;
  portfolio.forEach(pos => {
    const q     = quotes[pos.ticker] || {};
    const price = effectivePrice(pos);
    if (isNaN(price)) return;
    equityValue += pos.shares * price;
    totalCost   += pos.shares * pos.avg_cost;
    if (q.price) dayGain += pos.shares * (q.change || 0);
  });

  const cashTotal  = calcCashTotal();
  const totalValue = equityValue + cashTotal;
  const pnl    = totalValue - totalCost;
  const pnlPct = totalCost ? (pnl / totalCost) * 100 : 0;
  const dayPct = equityValue ? (dayGain / (equityValue - dayGain)) * 100 : 0;
  const dc = dirClass(dayGain);
  const pc = dirClass(pnl);

  document.getElementById('hero-value').textContent = fmt$(totalValue);

  const heroSub = document.getElementById('hero-sub');
  heroSub.innerHTML = `<span class="${dc}">${dayGain >= 0 ? '+' : ''}${fmt$(dayGain)} today (${dayPct >= 0 ? '+' : ''}${dayPct.toFixed(2)}%)</span>`;

  const dgEl = document.getElementById('hero-day-gain');
  dgEl.textContent = (dayGain >= 0 ? '+' : '') + fmt$(dayGain);
  dgEl.className   = `hero-stat-val ${dc}`;
  document.getElementById('hero-day-pct').textContent = (dayPct >= 0 ? '+' : '') + dayPct.toFixed(2) + '% today';

  const trEl = document.getElementById('hero-total-return');
  trEl.textContent = (pnlPct >= 0 ? '+' : '') + pnlPct.toFixed(2) + '%';
  trEl.className   = `hero-stat-val ${pc}`;
  document.getElementById('hero-total-pnl').textContent = (pnl >= 0 ? '+' : '') + fmt$(pnl) + ' all time';

  const cashEl = document.getElementById('hero-cash-val');
  if (cashEl) cashEl.textContent = fmt$(cashTotal);

  if (!marketData) return;
  const idMap = { 'DJIA': 'idx-DJIA', 'NASDAQ': 'idx-NASDAQ', 'S&P 500': 'idx-SP500', 'VIX': 'idx-VIX' };
  marketData.forEach(idx => {
    const el = document.getElementById(idMap[idx.label]);
    if (!el || idx.error) return;
    const dc2 = idx.change >= 0 ? 'up' : 'down';
    el.querySelector('.hero-idx-val').textContent =
      idx.label === 'VIX'
        ? idx.price.toFixed(2)
        : idx.price.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const chgEl = el.querySelector('.hero-idx-chg');
    chgEl.textContent = `${idx.change >= 0 ? '+' : ''}${idx.change.toFixed(2)} (${idx.pct >= 0 ? '+' : ''}${idx.pct.toFixed(2)}%)`;
    chgEl.className   = `hero-idx-chg ${dc2}`;
  });
}

/* ── Per-account daily strips ── */
function renderAccountStrips() {
  const el = document.getElementById('account-strips');
  if (!el) return;
  const active = portfolios.filter(p => activeIds.has(p.id));
  if (active.length < 2) { el.innerHTML = ''; return; }

  el.innerHTML = active.map(p => {
    let eqVal = 0, totalCost = 0, dayGain = 0;
    p.stocks.forEach(pos => {
      const q     = quotes[pos.ticker] || {};
      const price = q.price || (pos.csvValue && pos.shares ? pos.csvValue / pos.shares : 0);
      if (!price) return;
      eqVal     += pos.shares * price;
      totalCost += pos.shares * pos.avg_cost;
      if (q.price) dayGain += pos.shares * (q.change || 0);
    });
    const cashVal  = p.cash.reduce((s, c) => s + c.value, 0);
    const totalVal = eqVal + cashVal;
    const dayPct   = eqVal ? (dayGain / (eqVal - dayGain)) * 100 : 0;
    const pnl      = totalVal - totalCost;
    const pnlPct   = totalCost ? (pnl / totalCost) * 100 : 0;
    const dc = dayGain >= 0 ? 'up' : 'down';
    const pc = pnl >= 0 ? 'up' : 'down';
    return `<div class="account-strip">
      <div class="astrip-name">${escHtml(p.name)}</div>
      <div class="astrip-val">${fmt$(totalVal)}</div>
      <div class="astrip-gain ${dc}">${dayGain >= 0 ? '+' : ''}${fmt$(dayGain)}<span class="astrip-pct"> (${dayPct >= 0 ? '+' : ''}${dayPct.toFixed(2)}%)</span> <span class="astrip-label">today</span></div>
      <div class="astrip-gain ${pc}">${pnl >= 0 ? '+' : ''}${fmt$(pnl)}<span class="astrip-pct"> (${pnlPct >= 0 ? '+' : ''}${pnlPct.toFixed(1)}%)</span> <span class="astrip-label">all time</span></div>
    </div>`;
  }).join('');
}

/* ── Price freshness indicator ── */
function updatePriceAge() {
  const el = document.getElementById('hero-price-age');
  if (!el) return;
  if (!lastFetchTime) { el.textContent = ''; return; }

  const isOpen  = document.getElementById('market-dot')?.classList.contains('open');
  const ageMs   = Date.now() - lastFetchTime;
  const ageMin  = Math.floor(ageMs / 60_000);
  const ageHrs  = Math.floor(ageMs / 3_600_000);
  const ageDays = Math.floor(ageMs / 86_400_000);

  let text, cls;
  if (ageDays >= 1) {
    text = `⚠ Prices from ${ageDays} day${ageDays > 1 ? 's' : ''} ago — refresh`;
    cls  = 'age-stale';
  } else if (ageHrs >= 2) {
    text = `⚠ Prices from ${ageHrs}h ago — refresh`;
    cls  = 'age-stale';
  } else if (!isOpen && ageMin < 5) {
    const t = new Date(lastFetchTime).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    text = `Market closed · last close ${t}`;
    cls  = 'age-closed';
  } else if (!isOpen) {
    text = `Market closed · updated ${ageMin}m ago`;
    cls  = 'age-closed';
  } else if (ageMin < 6) {
    text = '● Live';
    cls  = 'age-live';
  } else {
    text = `Updated ${ageMin}m ago`;
    cls  = 'age-ok';
  }

  el.textContent = text;
  el.className   = `hero-price-age ${cls}`;
}

/* ── Allocation donut ── */
const DONUT_COLORS = ['#3b82f6','#10b981','#f59e0b','#8b5cf6','#ef4444','#06b6d4','#f97316','#a78bfa'];

function renderDonut() {
  const svgEl = document.getElementById('donut-chart');
  const legEl = document.getElementById('donut-legend');
  if (!svgEl || !legEl) return;

  const rows = sortedRows()
    .filter(r => !isNaN(r.mktValue) && r.mktValue > 0)
    .sort((a, b) => b.mktValue - a.mktValue)
    .slice(0, 8);
  if (!rows.length) return;

  const cashVal  = calcCashTotal();
  const stockSum = rows.reduce((s, r) => s + r.mktValue, 0);
  const grand    = stockSum + cashVal;

  const slices = rows.map((r, i) => ({ label: r.ticker, val: r.mktValue, color: DONUT_COLORS[i] }));
  if (cashVal > 0) slices.push({ label: 'Cash', val: cashVal, color: '#64748b' });

  const cx = 90, cy = 90, R = 78, ri = 50;
  let angle = -Math.PI / 2;
  const paths = slices.map(s => {
    const sweep = (s.val / grand) * 2 * Math.PI;
    const end   = angle + sweep;
    const large = sweep > Math.PI ? 1 : 0;
    const x1 = cx + R  * Math.cos(angle), y1 = cy + R  * Math.sin(angle);
    const x2 = cx + R  * Math.cos(end),   y2 = cy + R  * Math.sin(end);
    const x3 = cx + ri * Math.cos(end),   y3 = cy + ri * Math.sin(end);
    const x4 = cx + ri * Math.cos(angle), y4 = cy + ri * Math.sin(angle);
    const d   = `M${x1},${y1} A${R},${R} 0 ${large} 1 ${x2},${y2} L${x3},${y3} A${ri},${ri} 0 ${large} 0 ${x4},${y4} Z`;
    angle = end;
    return `<path d="${d}" fill="${s.color}" opacity="0.88"/>`;
  });

  const center = `<text x="${cx}" y="${cy-7}" text-anchor="middle" font-size="8" font-weight="600" letter-spacing="1" fill="#7ab0d4" font-family="-apple-system,sans-serif">TOTAL</text>
    <text x="${cx}" y="${cy+12}" text-anchor="middle" font-size="13" font-weight="300" fill="#eaf2fa" font-family="-apple-system,sans-serif">${fmtM(grand)}</text>`;

  svgEl.innerHTML = paths.join('') + center;

  legEl.innerHTML = slices.map(s =>
    `<div class="donut-leg-row">
       <span class="donut-leg-dot" style="background:${s.color}"></span>
       <span class="donut-leg-ticker">${s.label}</span>
       <span class="donut-leg-pct">${(s.val / grand * 100).toFixed(1)}%</span>
     </div>`
  ).join('');
}

/* ── Top movers ── */
function renderMovers() {
  const list   = document.getElementById('movers-list');
  const ranked = portfolio
    .map(pos => ({ ticker: pos.ticker, pct: quotes[pos.ticker]?.changePct }))
    .filter(x => x.pct != null)
    .sort((a, b) => Math.abs(b.pct) - Math.abs(a.pct))
    .slice(0, 5);

  list.innerHTML = ranked.map(m => `
    <div class="mover-row">
      <span class="mover-ticker">${m.ticker}</span>
      <span class="mover-pct ${dirClass(m.pct)}">${m.pct >= 0 ? '+' : ''}${m.pct.toFixed(2)}%</span>
    </div>`).join('');
}

function calcTotalValue() {
  const stocks = portfolio.reduce((s, p) => {
    const price = effectivePrice(p);
    return s + (isNaN(price) ? 0 : p.shares * price);
  }, 0);
  const cash = cashPositions.reduce((s, p) => s + p.value, 0);
  return stocks + cash;
}

function calcCashTotal() {
  return cashPositions.reduce((s, p) => s + p.value, 0);
}

/* ── Ask Portfolio ── */
let askInFlight = false;

function scaleDemo(n) { return demoMode ? n * demoFactor : n; }
function round2(n)    { return Math.round(n * 100) / 100; }

function buildPortfolioSnapshot() {
  const holdings = sortedRows()
    .filter(r => !isNaN(r.mktValue) && r.mktValue > 0)
    .map(r => ({
      ticker:       r.ticker,
      name:         r.shortName || null,
      shares:       r.shares,
      price:        isNaN(r.price) ? null : round2(r.price),
      marketValue:  round2(scaleDemo(r.mktValue)),
      weightPct:    isNaN(r.weight) ? null : round2(r.weight),
      costBasis:    round2(scaleDemo(r.costBasis)),
      gainLoss:     isNaN(r.pnl) ? null : round2(scaleDemo(r.pnl)),
      gainLossPct:  isNaN(r.pnlPct) ? null : round2(r.pnlPct),
      dayChangePct: r.changePct != null ? round2(r.changePct) : null,
    }))
    .sort((a, b) => b.marketValue - a.marketValue);

  const cash = cashPositions.map(c => ({
    name: c.name, category: c.category, value: round2(scaleDemo(c.value)),
  }));

  return {
    totalValue:    round2(scaleDemo(calcTotalValue())),
    positionCount: holdings.length,
    holdings,
    cash,
    cashTotal: round2(scaleDemo(calcCashTotal())),
  };
}

async function askPortfolio() {
  const input    = document.getElementById('ask-input');
  const question = input.value.trim();
  if (!question || askInFlight) return;

  if (!portfolio.length) {
    showAskAnswer('Load a portfolio CSV first so there’s something to analyze.', 'error');
    return;
  }

  askInFlight = true;
  const btn = document.getElementById('ask-submit');
  btn.disabled = true;
  showAskAnswer('Thinking…', 'loading');

  try {
    const res = await fetch('/api/ask', {
      method:  'POST',
      headers: { 'content-type': 'application/json' },
      body:    JSON.stringify({ question, snapshot: buildPortfolioSnapshot() }),
    }).then(r => r.json());

    if (res.ok) showAskAnswer(res.answer, null);
    else        showAskAnswer(res.error || 'Something went wrong.', 'error');
  } catch (e) {
    showAskAnswer(e.message, 'error');
  } finally {
    askInFlight = false;
    btn.disabled = false;
  }
}

function showAskAnswer(text, state) {
  const panel = document.getElementById('ask-answer');
  document.getElementById('ask-answer-text').textContent = text;
  panel.classList.remove('hidden', 'ask-loading', 'ask-error');
  if (state === 'loading') panel.classList.add('ask-loading');
  if (state === 'error')   panel.classList.add('ask-error');
}

function clearAsk() {
  const panel = document.getElementById('ask-answer');
  panel.classList.add('hidden');
  panel.classList.remove('ask-loading', 'ask-error');
  document.getElementById('ask-answer-text').textContent = '';
  const input = document.getElementById('ask-input');
  input.value = '';
  input.focus();
}

/* ── Sparklines ── */
async function fetchSparklines() {
  await Promise.allSettled(portfolio.map(async pos => {
    if (sparklines[pos.ticker]) return; // already cached
    const res = await apiFetch(`/api/sparkline?ticker=${encodeURIComponent(pos.ticker)}`);
    if (res.ok && res.closes?.length > 1) {
      sparklines[pos.ticker] = res.closes;
      renderSparkline(pos.ticker, res.closes);
      renderTileSparkline(pos.ticker, res.closes);
    } else {
      const el = document.getElementById(`spark-${pos.ticker}`);
      if (el) el.innerHTML = '<span class="spark-loading" style="color:var(--line2)">—</span>';
      const tel = document.getElementById(`tile-spark-${pos.ticker}`);
      if (tel) tel.innerHTML = '';
    }
  }));
}

function renderSparkline(ticker, closes) {
  const el = document.getElementById(`spark-${ticker}`);
  if (!el) return;
  const W = 90, H = 32, P = 3;
  const min = Math.min(...closes), max = Math.max(...closes);
  const range = max - min || 1;
  const dir   = closes[closes.length - 1] >= closes[0] ? 'up' : 'down';
  const xs = closes.map((_, i) => P + (i / (closes.length - 1)) * (W - P * 2));
  const ys = closes.map(c => P + (1 - (c - min) / range) * (H - P * 2));
  const pts = xs.map((x, i) => `${x},${ys[i]}`).join(' ');
  const last = { x: xs[xs.length - 1], y: ys[ys.length - 1] };
  const fill = `${pts} ${W - P},${H - P} ${P},${H - P}`;
  el.innerHTML = `
    <div class="sparkline-wrap">
      <svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}">
        <polygon class="spark-fill ${dir}" points="${fill}"/>
        <polyline class="spark-line ${dir}" points="${pts}"/>
        <circle  class="spark-dot  ${dir}" cx="${last.x}" cy="${last.y}"/>
      </svg>
    </div>`;
}

/* ── Sentiment ── */
async function fetchSentiments() {
  sentimentFetch = true;
  for (const pos of portfolio) {
    if (sentiments[pos.ticker]) { renderSentiment(pos.ticker, sentiments[pos.ticker]); continue; }
    const res = await apiFetch(`/api/sentiment?ticker=${encodeURIComponent(pos.ticker)}`);
    if (res.ok && res.total > 0) {
      sentiments[pos.ticker] = res;
      renderSentiment(pos.ticker, res);
    } else {
      const el = document.getElementById(`sent-${pos.ticker}`);
      if (el) el.innerHTML = '<span class="sentiment-na">—</span>';
    }
    await new Promise(r => setTimeout(r, 150));
  }
  sentimentFetch = false;
}

function renderSentiment(ticker, data) {
  const el = document.getElementById(`sent-${ticker}`);
  if (!el) return;
  if (!data.total) { el.innerHTML = '<span class="sentiment-na">—</span>'; return; }
  const bull = data.score, bear = 100 - bull;
  const label = bull >= 60 ? 'Bullish' : bull <= 40 ? 'Bearish' : 'Neutral';
  const snippets = (data.snippets || []).slice(0, 3)
    .map(s => `<div class="tooltip-msg">${escHtml(s)}</div>`).join('');
  el.innerHTML = `
    <div class="sentiment-wrap has-tooltip">
      <div class="sentiment-nums">
        <span class="up" style="font-size:9px">▲ ${bull}%</span>
        <span class="down" style="font-size:9px">${bear}% ▼</span>
      </div>
      <div class="sentiment-bar-track">
        <div class="sentiment-bar-fill" style="width:${bull}%"></div>
      </div>
      <div class="sentiment-meta">${data.total} signals · ${label}</div>
      ${snippets ? `<div class="tooltip">
        <div class="tooltip-title">StockTwits · ${data.msgCount || ''} messages</div>
        ${snippets}
      </div>` : ''}
    </div>`;
}

/* ── Sort ── */
function onSort(col) {
  sortDir = sortCol === col ? sortDir * -1 : 1;
  sortCol = col;
  document.querySelectorAll('thead th').forEach(th => {
    th.classList.remove('sort-asc', 'sort-desc');
    if (th.dataset.col === col)
      th.classList.add(sortDir === 1 ? 'sort-asc' : 'sort-desc');
  });
  if (Object.keys(quotes).length) buildTable();
}

/* ── Market status ── */
function updateMarketStatus() {
  const et   = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/New_York' }));
  const min  = et.getHours() * 60 + et.getMinutes();
  const day  = et.getDay();
  const open = day >= 1 && day <= 5 && min >= 570 && min < 960;
  const timeStr = et.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) + ' ET';

  const dot   = document.getElementById('market-dot');
  const label = document.getElementById('market-label');
  dot.className    = 'market-dot' + (open ? ' open' : '');
  label.textContent = open ? `Open · ${timeStr}` : `Closed · ${timeStr}`;
  label.className   = open ? 'market-open-label' : '';
  document.getElementById('market-status').innerHTML = open
    ? '<span class="market-open">● Market Open</span>'
    : '<span class="market-closed">● Market Closed</span>';
}

/* ── Modal ── */
let modalTicker  = null;
let modalRange   = '1D';
let chartCandles = null;

function initModal() {
  document.getElementById('modal-close').addEventListener('click', closeModal);
  document.getElementById('modal-backdrop').addEventListener('click', e => {
    if (e.target === document.getElementById('modal-backdrop')) closeModal();
  });
  document.querySelectorAll('.modal-tab').forEach(btn =>
    btn.addEventListener('click', () => setModalRange(btn.dataset.range))
  );
  document.addEventListener('keydown', e => { if (e.key === 'Escape') closeModal(); });
}

async function openModal(ticker) {
  modalTicker = ticker;
  modalRange  = '1D';
  const q   = quotes[ticker] || {};
  const pos = portfolio.find(p => p.ticker === ticker) || {};

  document.getElementById('modal-badge').textContent  = ticker.slice(0, 2);
  document.getElementById('modal-ticker').textContent = ticker;
  document.getElementById('modal-name').textContent   = q.shortName || '';
  const price = effectivePrice(pos);
  document.getElementById('modal-price').textContent  = q.price ? fmt$(q.price) : (isNaN(price) ? '—' : fmt$(price) + ' (NAV)');

  const pill = document.getElementById('modal-change-pill');
  pill.textContent = q.changePct != null
    ? (q.changePct >= 0 ? '+' : '') + q.changePct.toFixed(2) + '%'
    : '—';
  pill.className = 'pill ' + dirClass(q.changePct);

  const mv  = isNaN(price) ? NaN : pos.shares * price;
  const cb  = pos.shares * pos.avg_cost;
  const pnl = mv - cb;
  document.getElementById('ms-open').textContent   = fmt$(q.open);
  document.getElementById('ms-high').textContent   = fmt$(q.high);
  document.getElementById('ms-low').textContent    = fmt$(q.low);
  document.getElementById('ms-prev').textContent   = fmt$(q.prevClose);
  document.getElementById('ms-shares').textContent = pos.shares ? pos.shares.toLocaleString() : '—';
  document.getElementById('ms-cost').textContent   = fmt$(pos.avg_cost);
  document.getElementById('ms-value').textContent  = isNaN(mv) ? '—' : fmt$(mv);
  const gainEl = document.getElementById('ms-gain');
  gainEl.textContent = isNaN(pnl) ? '—' : (pnl >= 0 ? '+' : '') + fmt$(pnl);
  gainEl.className   = 'mstat-val ' + dirClass(pnl);
  const retEl    = document.getElementById('ms-return');
  const retPct   = cb ? (pnl / cb) * 100 : NaN;
  retEl.textContent = isNaN(retPct) ? '—' : (retPct >= 0 ? '+' : '') + retPct.toFixed(2) + '%';
  retEl.className   = 'mstat-val ' + dirClass(retPct);

  document.querySelectorAll('.modal-tab').forEach(b =>
    b.classList.toggle('active', b.dataset.range === '1D')
  );

  document.getElementById('modal-backdrop').classList.remove('hidden');
  document.getElementById('modal-news-list').innerHTML   = '<div class="news-loading">Loading…</div>';
  document.getElementById('modal-reddit-list').innerHTML = '<div class="news-loading">Loading…</div>';
  document.getElementById('modal-reddit-score').textContent = '';
  document.getElementById('modal-reddit-score').className   = 'reddit-score-badge';
  document.getElementById('modal-chart').innerHTML = '';

  await Promise.all([
    loadModalData(ticker, '1D'),
    loadRedditSentiment(ticker),
  ]);
}

function closeModal() {
  document.getElementById('modal-backdrop').classList.add('hidden');
  modalTicker = null;
}

async function setModalRange(range) {
  if (!modalTicker) return;
  modalRange = range;
  document.querySelectorAll('.modal-tab').forEach(b =>
    b.classList.toggle('active', b.dataset.range === range)
  );
  await loadModalData(modalTicker, range);
}

async function loadModalData(ticker, range) {
  showChartLoading(true);
  const res = await apiFetch(`/api/detail?ticker=${encodeURIComponent(ticker)}&range=${range}`);
  showChartLoading(false);
  if (!res.ok) { renderChartError(res.error); return; }
  if (res.candles?.c?.length > 1) renderModalChart(res.candles, range);
  else renderChartError(res.candles ? 'Not enough data for this range' : 'No chart data available');
  renderNews(res.news || []);
}

function showChartLoading(on) {
  document.getElementById('modal-chart-loading').classList.toggle('hidden', !on);
}

/* ── SVG Chart ── */
function renderModalChart(candles, range) {
  const wrap = document.getElementById('modal-chart');
  const W   = 760, H = 180;
  const PAD = { top: 12, right: 56, bottom: 24, left: 12 };
  const cW  = W - PAD.left - PAD.right;
  const cH  = H - PAD.top  - PAD.bottom;

  const closes = candles.c, times = candles.t, highs = candles.h, lows = candles.l;
  const n = closes.length;
  if (!n) { renderChartError('No data for this range'); return; }

  const minP  = Math.min(...lows)  * 0.999;
  const maxP  = Math.max(...highs) * 1.001;
  const range2= maxP - minP;
  const isUp  = closes[n - 1] >= closes[0];
  const color = isUp ? '#22c55e' : '#f85149';
  const fillC = isUp ? 'rgba(34,197,94,.1)' : 'rgba(248,81,73,.1)';

  const xOf = i => PAD.left + (i / (n - 1)) * cW;
  const yOf = p => PAD.top  + (1 - (p - minP) / range2) * cH;

  const pts      = closes.map((c, i) => `${xOf(i).toFixed(1)},${yOf(c).toFixed(1)}`).join(' ');
  const fillPath = `M${PAD.left},${yOf(closes[0]).toFixed(1)} ` +
    closes.map((c, i) => `L${xOf(i).toFixed(1)},${yOf(c).toFixed(1)}`).join(' ') +
    ` L${xOf(n - 1).toFixed(1)},${(PAD.top + cH).toFixed(1)} L${PAD.left},${(PAD.top + cH).toFixed(1)} Z`;

  const yTicks = [0, 0.33, 0.66, 1].map(t => minP + t * range2);
  const yLabels = yTicks.map(p => `
    <text x="${W - PAD.right + 6}" y="${(yOf(p) + 3).toFixed(1)}"
      font-size="9" fill="#2a4060" font-family="monospace">${p.toFixed(2)}</text>
    <line x1="${PAD.left}" y1="${yOf(p).toFixed(1)}" x2="${W - PAD.right}" y2="${yOf(p).toFixed(1)}"
      stroke="#0f1d2a" stroke-width="0.5"/>`).join('');

  const xIdxs  = [0, .25, .5, .75, 1].map(t => Math.round(t * (n - 1)));
  const xLabels = xIdxs.map(i => {
    const d   = new Date(times[i] * 1000);
    const lbl = range === '1D'
      ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      : d.toLocaleDateString([], { month: 'short', day: 'numeric' });
    return `<text x="${xOf(i).toFixed(1)}" y="${H - 4}" font-size="9" fill="#2a4060"
      text-anchor="${i === 0 ? 'start' : i === n - 1 ? 'end' : 'middle'}"
      font-family="monospace">${lbl}</text>`;
  }).join('');

  const hoverData = closes.map((c, i) => `${xOf(i).toFixed(1)}|${c.toFixed(2)}`).join(',');

  wrap.innerHTML = `
    <svg viewBox="0 0 ${W} ${H}" width="100%" height="${H}"
      style="cursor:crosshair"
      data-hover="${hoverData}"
      data-padleft="${PAD.left}" data-cw="${cW}" data-n="${n}">
      ${yLabels}
      ${xLabels}
      <path d="${fillPath}" fill="${fillC}" stroke="none"/>
      <polyline points="${pts}" fill="none" stroke="${color}" stroke-width="1.5"
        stroke-linecap="round" stroke-linejoin="round"/>
      <circle cx="${xOf(n - 1).toFixed(1)}" cy="${yOf(closes[n - 1]).toFixed(1)}"
        r="3" fill="${color}"/>
    </svg>`;

  setupCrosshair(wrap.querySelector('svg'));
}

function setupCrosshair(svg) {
  const crosshair = document.getElementById('modal-crosshair');
  const lineV     = crosshair.querySelector('.crosshair-line-v');
  const label     = document.getElementById('crosshair-label');
  const VB_W      = 760;

  svg.addEventListener('mousemove', e => {
    const rect     = svg.getBoundingClientRect();
    const mx       = e.clientX - rect.left;
    const scale    = rect.width / VB_W;
    const hoverPts = svg.dataset.hover.split(',').map(s => s.split('|').map(Number));

    let best = hoverPts[0], bestDist = Infinity;
    hoverPts.forEach(([vbX, price]) => {
      const d = Math.abs(vbX * scale - mx);
      if (d < bestDist) { bestDist = d; best = [vbX, price]; }
    });

    const pxLeft = best[0] * scale;
    crosshair.classList.remove('hidden');
    lineV.style.left   = pxLeft + 'px';
    label.style.left   = pxLeft + 'px';
    label.textContent  = '$' + best[1].toFixed(2);
  });

  svg.addEventListener('mouseleave', () => crosshair.classList.add('hidden'));
}

function renderChartError(msg) {
  document.getElementById('modal-chart').innerHTML =
    `<div style="display:flex;align-items:center;justify-content:center;height:100%;font-size:12px;color:var(--dim)">${msg}</div>`;
}

/* ── News ── */
function renderNews(news) {
  const list = document.getElementById('modal-news-list');
  if (!news.length) { list.innerHTML = '<div class="no-news">No recent news found.</div>'; return; }
  list.innerHTML = news.map(n => {
    const ago = timeAgo(n.datetime * 1000);
    return `<div class="news-item" onclick="openLink('${n.url}')">
      <div class="news-headline">${escHtml(n.headline)}</div>
      <div class="news-meta"><span>${escHtml(n.source)}</span><span>${ago}</span></div>
    </div>`;
  }).join('');
}

async function loadRedditSentiment(ticker) {
  const cached = sentiments[ticker];
  if (cached?.posts?.length) { renderRedditPosts(cached); return; }
  const res = await apiFetch(`/api/reddit?ticker=${encodeURIComponent(ticker)}`);
  if (res.ok) {
    sentiments[ticker] = res;
    renderSentiment(ticker, res);
    renderRedditPosts(res);
  } else {
    document.getElementById('modal-reddit-list').innerHTML =
      '<div class="no-news">No Reddit data available.</div>';
  }
}

function renderRedditPosts(data) {
  const badge = document.getElementById('modal-reddit-score');
  if (data.score != null) {
    const bull = data.score, bear = 100 - bull;
    const dir  = bull >= 60 ? 'up' : bull <= 40 ? 'down' : 'flat';
    const lbl  = bull >= 60 ? `${bull}% Bullish` : bull <= 40 ? `${bear}% Bearish` : 'Neutral';
    badge.textContent = lbl;
    badge.className   = `reddit-score-badge ${dir}`;
  }
  const list = document.getElementById('modal-reddit-list');
  if (!data.posts?.length) {
    list.innerHTML = '<div class="no-news">No scored posts found this week.</div>'; return;
  }
  list.innerHTML = data.posts.map(p => {
    const ago = timeAgo(p.created * 1000);
    return `<div class="reddit-item" onclick="openLink('${p.url}')">
      <div class="reddit-title">
        <span class="sentiment-tag ${p.sentiment}">${p.sentiment}</span>
        ${escHtml(p.title)}
      </div>
      <div class="reddit-meta">
        <span class="reddit-sub">r/${p.sub}</span>
        <span class="reddit-ups">▲ ${(p.ups || 0).toLocaleString()}</span>
        <span>${ago}</span>
      </div>
    </div>`;
  }).join('');
}

function openLink(url) { window.open(url, '_blank'); }

function timeAgo(ms) {
  const diff = Date.now() - ms;
  const m = Math.floor(diff / 60000);
  if (m < 60)  return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24)  return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

/* ── Helpers ── */
async function apiFetch(path) {
  try { return await (await fetch(path)).json(); }
  catch (e) { return { ok: false, error: e.message }; }
}
function showLoading(on) { document.getElementById('loading-overlay').classList.toggle('hidden', !on); }
function showError(msg)  { const b = document.getElementById('error-banner'); b.textContent = '⚠ ' + msg; b.classList.remove('hidden'); }
function hideError()     { document.getElementById('error-banner').classList.add('hidden'); }
function dirClass(v)     { return v == null || isNaN(v) ? 'neutral' : v > 0 ? 'up' : v < 0 ? 'down' : 'neutral'; }
function fmt$(n)         { if (n == null || isNaN(n)) return '—'; const v = demoMode ? n * demoFactor : n; return '$' + v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
function escHtml(s)      { return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;'); }
