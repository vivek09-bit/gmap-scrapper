'use strict';

// ── Persistent background state (survives popup open/close) ─────────────────
let state = {
    leads: [],
    isScraping: false,
    totalTarget: 0,
    scrapedCount: 0,
    activeTabId: null
};

// ── Helpers ──────────────────────────────────────────────────────────────────
function escCSV(v) {
    const s = String(v ?? '');
    return (s.includes(',') || s.includes('"') || s.includes('\n'))
        ? '"' + s.replace(/"/g, '""') + '"' : s;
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

// ── Forward a message to the popup (no-op if popup is closed) ────────────────
function forwardToPopup(msg) {
    chrome.runtime.sendMessage(msg).catch(() => {
        // Popup not open — that's fine, state is persisted here
    });
}

// ── Ensure content script is loaded, then send it a message ─────────────────
async function ensureContentAndSend(tabId, msg) {
    try {
        await chrome.tabs.sendMessage(tabId, { action: 'ping' });
    } catch (_) {
        // Not loaded — inject it
        try {
            await chrome.scripting.executeScript({
                target: { tabId },
                files: ['content.js']
            });
            await sleep(400);
        } catch (e) {
            forwardToPopup({ action: 'error', message: 'Could not inject scraper: ' + e.message });
            return false;
        }
    }
    try {
        await chrome.tabs.sendMessage(tabId, msg);
    } catch (e) {
        forwardToPopup({ action: 'error', message: 'Failed to communicate with page: ' + e.message });
        return false;
    }
    return true;
}

// ── Message dispatcher ──────────────────────────────────────────────────────
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    // ── From popup (sender.tab is undefined) ────────────────────────────────
    if (!sender.tab) {
        switch (msg.action) {

            case 'startScrape': {
                const tabId = msg.tabId;
                const maxResults = Math.min(parseInt(msg.maxResults) || 50, 500);

                state.leads = [];
                state.isScraping = true;
                state.totalTarget = maxResults;
                state.scrapedCount = 0;
                state.activeTabId = tabId;

                chrome.storage.local.set({ leads: [], lastCount: 0 });

                ensureContentAndSend(tabId, { action: 'startScrape', maxResults })
                    .then(ok => sendResponse({ started: ok }));

                return true; // async response
            }

            case 'stopScrape': {
                state.isScraping = false;
                if (state.activeTabId) {
                    chrome.tabs.sendMessage(state.activeTabId, { action: 'stopScrape' }).catch(() => { });
                }
                sendResponse({ stopped: true });
                break;
            }

            case 'getLeads': {
                sendResponse({ leads: state.leads });
                break;
            }

            case 'getCSV': {
                sendResponse({ csv: leadsToCSV(state.leads) });
                break;
            }

            case 'getStatus': {
                sendResponse({
                    isScraping: state.isScraping,
                    leadsCount: state.leads.length,
                    total: state.totalTarget,
                    count: state.scrapedCount
                });
                break;
            }
        }
        return;
    }

    // ── From content script (sender.tab is set) ─────────────────────────────
    switch (msg.action) {
        case 'newLead':
            state.leads.push(msg.lead);
            state.scrapedCount = state.leads.length;
            chrome.storage.local.set({ leads: state.leads, lastCount: state.leads.length });
            forwardToPopup({ action: 'newLead', lead: msg.lead, count: state.leads.length, total: state.totalTarget });
            break;

        case 'progress':
            state.scrapedCount = msg.count;
            forwardToPopup({ action: 'progress', count: msg.count, total: msg.total });
            break;

        case 'status':
            forwardToPopup({ action: 'status', message: msg.message });
            break;

        case 'done':
            state.isScraping = false;
            // Fetch the leads from the content script
            if (state.activeTabId) {
                chrome.tabs.sendMessage(state.activeTabId, { action: 'getLeads' })
                    .then(r => {
                        if (r && r.leads) state.leads = r.leads;
                    })
                    .catch(() => { })
                    .finally(() => {
                        chrome.storage.local.set({ leads: state.leads, lastCount: state.leads.length });
                        forwardToPopup({ action: 'done', count: state.leads.length });
                    });
            } else {
                chrome.storage.local.set({ leads: state.leads, lastCount: state.leads.length });
                forwardToPopup({ action: 'done', count: msg.count });
            }
            break;

        case 'error':
            state.isScraping = false;
            forwardToPopup({ action: 'error', message: msg.message });
            break;

        case 'leads': {
            // Content script sent leads proactively (used by getLeads response)
            if (msg.leads) state.leads = msg.leads;
            break;
        }
    }
});

// ── Recover state on service worker restart ─────────────────────────────────
chrome.storage.local.get(['leads', 'lastCount']).then(result => {
    if (result.leads) state.leads = result.leads;
});
