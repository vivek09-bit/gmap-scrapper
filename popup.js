'use strict';

const badge = document.getElementById('status-badge');
const notMapsEl = document.getElementById('not-maps');
const mainUI = document.getElementById('main-ui');
const maxEl = document.getElementById('max-results');
const btnStart = document.getElementById('btn-start');
const btnStop = document.getElementById('btn-stop');
const statusMsg = document.getElementById('status-msg');
const progressWrap = document.getElementById('progress-wrap');
const progressText = document.getElementById('progress-text');
const progressCnt = document.getElementById('progress-count');
const progressBar = document.getElementById('progress-bar');
const resultsPanel = document.getElementById('results-panel');
const resultsLabel = document.getElementById('results-label');
const previewBody = document.getElementById('preview-body');
const btnCSV = document.getElementById('btn-csv');
const btnJSON = document.getElementById('btn-json');
const btnCopy = document.getElementById('btn-copy');

let currentTabId = null;
let maxTarget = 25;

(async function init() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  currentTabId = tab.id;

  const isGMaps = /google\.com\/maps|maps\.google/.test(tab.url || '');
  if (!isGMaps) {
    notMapsEl.style.display = 'flex';
    mainUI.style.display = 'none';
    setBadge('error', 'Not Maps');
    return;
  }

  notMapsEl.style.display = 'none';
  mainUI.style.display = 'block';

  // Sync with background worker state on open
  try {
    const status = await sendToBg({ action: 'getStatus' });
    if (status.isScraping) {
      setBadge('running', 'Running');
      btnStart.disabled = true;
      btnStop.disabled = false;
      progressWrap.style.display = 'block';
      maxTarget = status.total;
      progressBar.style.width = status.total > 0 ? Math.round((status.count / status.total) * 100) + '%' : '0%';
      progressCnt.textContent = `${status.count} / ${status.total}`;
      progressText.textContent = `Reading listing ${status.count}…`;
    } else if (status.leadsCount > 0) {
      resultsLabel.textContent = `${status.leadsCount} leads ready`;
      resultsPanel.style.display = 'block';
    }
  } catch (_) {
    // Background worker might not be ready yet
  }

  const s = await chrome.storage.local.get('lastCount');
  if (s.lastCount) {
    resultsLabel.textContent = `${s.lastCount} leads ready`;
    resultsPanel.style.display = 'block';
  }
})();

function setBadge(state, text) {
  badge.className = 'badge badge-' + state;
  badge.textContent = text;
}

function showStatus(msg) {
  statusMsg.textContent = msg;
  statusMsg.style.display = msg ? 'block' : 'none';
}

btnStart.addEventListener('click', async () => {
  maxTarget = parseInt(maxEl.value, 10) || 25;
  setBadge('running', 'Running');
  btnStart.disabled = true;
  btnStop.disabled = false;
  progressWrap.style.display = 'block';
  resultsPanel.style.display = 'none';
  progressBar.style.width = '0%';
  progressCnt.textContent = '0 / ' + maxTarget;
  showStatus('Starting scraper…');

  try {
    const r = await sendToBg({ action: 'startScrape', tabId: currentTabId, maxResults: maxTarget });
    if (!r.started) {
      throw new Error('Failed to start');
    }
    showStatus('');
  } catch (e) {
    setBadge('error', 'Error');
    btnStart.disabled = false;
    btnStop.disabled = true;
    showStatus('Failed to start: ' + e.message);
  }
});

btnStop.addEventListener('click', async () => {
  try { await sendToBg({ action: 'stopScrape' }); } catch (_) { }
  setBadge('idle', 'Stopped');
  btnStart.disabled = false;
  btnStop.disabled = true;
  await fetchAndShow();
});

// ── Listen for updates from the background worker ONLY ─────────────────────
// Ignore messages from content scripts (sender.tab is set) to avoid
// double-processing when both content script and background forward the same event.
chrome.runtime.onMessage.addListener((msg, sender) => {
  // Only process messages from the background worker (no tab)
  if (sender.tab) return;

  if (msg.action === 'newLead') {
    // Incremental: append this lead to the results panel in real-time
    resultsPanel.style.display = 'block';
    progressWrap.style.display = 'none';
    resultsLabel.textContent = `${msg.count} leads ready`;
    // Append to preview table if under 10 rows
    if (previewBody.children.length < 10 && msg.lead) {
      const l = msg.lead;
      const tr = document.createElement('tr');
      tr.innerHTML = `
        <td>${msg.count}</td>
        <td title="${esc(l.name)}">${esc(l.name) || '—'}</td>
        <td>${l.rating ? '★ ' + esc(l.rating) : '—'}</td>
        <td>${esc(l.phone) || '—'}</td>
        <td title="${esc(l.hours)}">${esc(l.hours) || '—'}</td>
      `;
      previewBody.appendChild(tr);
    }
    // Update progress bar too
    const total = msg.total || maxTarget;
    const pct = total > 0 ? Math.min(100, Math.round((msg.count / total) * 100)) : 0;
    progressBar.style.width = pct + '%';
    progressCnt.textContent = `${msg.count} / ${total}`;
  }

  if (msg.action === 'progress') {
    const total = msg.total || maxTarget;
    const pct = total > 0 ? Math.min(100, Math.round((msg.count / total) * 100)) : 0;
    progressBar.style.width = pct + '%';
    progressCnt.textContent = `${msg.count} / ${total}`;
    progressText.textContent = `Reading listing ${msg.count}…`;
  }
  if (msg.action === 'status') {
    showStatus(msg.message);
  }
  if (msg.action === 'done') {
    setBadge('done', 'Done');
    btnStart.disabled = false;
    btnStop.disabled = true;
    progressBar.style.width = '100%';
    showStatus('');
    fetchAndShow();
  }
  if (msg.action === 'error') {
    setBadge('error', 'Error');
    btnStart.disabled = false;
    btnStop.disabled = true;
    showStatus('Error: ' + msg.message);
  }
});

async function fetchAndShow() {
  let leads = [];
  try {
    const r = await sendToBg({ action: 'getLeads' });
    leads = r?.leads || [];
  } catch (_) {
    const s = await chrome.storage.local.get('leads');
    leads = s.leads || [];
  }
  if (!leads.length) return;

  await chrome.storage.local.set({ lastCount: leads.length, leads });
  resultsLabel.textContent = `${leads.length} leads ready`;
  progressWrap.style.display = 'none';
  resultsPanel.style.display = 'block';

  previewBody.innerHTML = '';
  leads.slice(0, 10).forEach((l, i) => {
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td>${i + 1}</td>
      <td title="${esc(l.name)}">${esc(l.name) || '—'}</td>
      <td>${l.rating ? '★ ' + esc(l.rating) : '—'}</td>
      <td>${esc(l.phone) || '—'}</td>
      <td title="${esc(l.hours)}">${esc(l.hours) || '—'}</td>
    `;
    previewBody.appendChild(tr);
  });
}

btnCSV.addEventListener('click', async () => {
  let csv = '';
  try { const r = await sendToBg({ action: 'getCSV' }); csv = r?.csv || ''; } catch (_) { }
  if (!csv) {
    const s = await chrome.storage.local.get('leads');
    csv = leadsToCSV(s.leads || []);
  }
  if (csv) download(csv, `gmaps-leads-${stamp()}.csv`, 'text/csv;charset=utf-8;');
});

btnJSON.addEventListener('click', async () => {
  let leads = [];
  try { const r = await sendToBg({ action: 'getLeads' }); leads = r?.leads || []; } catch (_) { }
  if (!leads.length) { const s = await chrome.storage.local.get('leads'); leads = s.leads || []; }
  if (leads.length) download(JSON.stringify(leads, null, 2), `gmaps-leads-${stamp()}.json`, 'application/json');
});

// ── Copy CSV to clipboard ──────────────────────────────────────────────────
btnCopy.addEventListener('click', async () => {
  let csv = '';
  try { const r = await sendToBg({ action: 'getCSV' }); csv = r?.csv || ''; } catch (_) { }
  if (!csv) {
    const s = await chrome.storage.local.get('leads');
    csv = leadsToCSV(s.leads || []);
  }
  if (!csv) { showStatus('No data to copy'); return; }
  try {
    await navigator.clipboard.writeText(csv);
    showStatus('CSV copied to clipboard!');
    setTimeout(() => showStatus(''), 2000);
  } catch (_) {
    // Fallback for extensions that can't use clipboard API
    const ta = document.createElement('textarea');
    ta.value = csv;
    ta.style.position = 'fixed'; ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    document.body.removeChild(ta);
    showStatus('CSV copied to clipboard!');
    setTimeout(() => showStatus(''), 2000);
  }
});

// ── Send message to background worker ──────────────────────────────────────
function sendToBg(msg) {
  return new Promise((res, rej) => {
    chrome.runtime.sendMessage(msg, r => {
      if (chrome.runtime.lastError) rej(new Error(chrome.runtime.lastError.message));
      else res(r);
    });
  });
}

function download(content, filename, mime) {
  const bom = mime.includes('csv') ? '\uFEFF' : '';
  const blob = new Blob([bom + content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = Object.assign(document.createElement('a'), { href: url, download: filename });
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

function stamp() {
  const d = new Date(), p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}`;
}

function esc(str) {
  return String(str || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escCSV(v) {
  const s = String(v ?? '');
  return (s.includes(',') || s.includes('"') || s.includes('\n')) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

function leadsToCSV(leads) {
  const h = ['Business Name', 'Rating', 'Review Count', 'Category', 'Address', 'Phone', 'Email', 'Website', 'Hours', 'Plus Code', 'Latitude', 'Longitude', 'Place ID', 'Services', 'Top Review', 'Google Maps URL'];
  const rows = leads.map(l =>
    [l.name, l.rating, l.reviewCount, l.category, l.address, l.phone, l.email, l.website, l.hours,
    l.plusCode || '', l.latitude || '', l.longitude || '', l.placeId || '', l.services || '', l.topReview || '', l.mapsUrl]
      .map(escCSV).join(',')
  );
  return [h.join(','), ...rows].join('\r\n');
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }