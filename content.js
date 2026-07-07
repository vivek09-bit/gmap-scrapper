'use strict';

(function () {
  // Guard against double injection (manifest content_script + scripting.executeScript)
  if (window.__gmapsScraperLoaded) return;
  window.__gmapsScraperLoaded = true;

  let scrapedLeads = [];
  let isScraping = false;

  const sleep = ms => new Promise(r => setTimeout(r, ms));

  // Safe message sender — never throws even if extension context is gone
  function safeSend(msg) {
    try { chrome.runtime.sendMessage(msg); } catch (_) { }
  }

  function cleanText(str) {
    if (!str) return '';
    return str.replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
  }

  function cleanReviewCount(str) {
    if (!str) return '';
    return str.replace(/[(),\s]/g, '').replace(/^[-–—]/, '').trim();
  }

  // Strip private-use Unicode (Google Material icons), emoji, and non-text chars
  function stripIcons(str) {
    if (!str) return '';
    return str
      .replace(/[\uE000-\uF8FF\uF0000-\uFFFFD]/g, '') // Private Use Area (icons)
      .replace(/[\u2700-\u27BF]/g, '')                 // Dingbats
      .replace(/[\u{1F000}-\u{1FFFF}]/gu, '')          // Emoji & symbols
      .trim();
  }

  // ── Parse the open detail panel ───────────────────────────────────────────────
  // Accepts optional originalHref — the listing URL before Google stripped coordinates.
  function parseDetailPanel(originalHref) {
    // Find the detail panel container — scopes all queries to avoid page-level noise
    const panel =
      document.querySelector('div[role="main"]') ||
      document.querySelector('.m6QErb.DxyBCb') ||
      document.querySelector('.GMCzAd') ||
      document.querySelector('[class*="section-result"]') ||
      document.body; // fallback

    // ── Business Name ──
    const nameEl = panel.querySelector('h1');
    const name = cleanText(nameEl?.textContent);
    if (!name) return null;

    // ── Rating & Review Count ──
    let rating = '', reviewCount = '';
    const ratingBlock = panel.querySelector('.F7nice, [class*="rating"], [class*="star"]');
    if (ratingBlock) {
      const starEl = ratingBlock.querySelector('[aria-hidden="true"], [class*="star"]');
      if (starEl) rating = cleanText(starEl.textContent);
      // Find review count — typically text like "(1,234)" or "1,234 reviews"
      const allSpans = ratingBlock.querySelectorAll('span, [class*="review"]');
      allSpans.forEach(s => {
        const t = s.textContent.trim();
        if (/^\([\d,]+\)$/.test(t)) reviewCount = cleanReviewCount(t);
        else if (/([\d,]+)\s*reviews?/i.test(t)) {
          const m = t.match(/([\d,]+)/);
          if (m) reviewCount = m[1].replace(/,/g, '');
        }
      });
    }

    // ── Category ──
    const category = cleanText(panel.querySelector('button[class*="category"], [class*="tag"], [jsaction*="category"]')?.textContent) ||
      cleanText(panel.querySelector('[class*="category"]')?.textContent);

    // ── Address ──
    let address = '';
    const addrBtn = panel.querySelector('[data-item-id="address"]');
    if (addrBtn) address = cleanText(addrBtn.querySelector('.Io6YTe, .rogA2c, [class*="fontBody"]')?.textContent);
    // Fallback: look for address pattern
    if (!address) {
      const addrEl = panel.querySelector('[class*="address"], [data-item-id*="address"]');
      if (addrEl) address = cleanText(addrEl.textContent);
    }

    // ── Phone ──
    let phone = '';
    const phoneBtn = panel.querySelector('[data-item-id^="phone:"]');
    if (phoneBtn) phone = cleanText(phoneBtn.querySelector('.Io6YTe, .rogA2c, [class*="fontBody"]')?.textContent);
    // Fallback: look for phone-like text
    if (!phone) {
      const phoneEl = panel.querySelector('[class*="phone"], a[href^="tel:"]');
      if (phoneEl) phone = cleanText(phoneEl.textContent) || phoneEl.getAttribute('href')?.replace('tel:', '') || '';
    }

    // ── Website ──
    let website = '';
    // Look specifically for the website button/link in the detail panel
    const webBtn = panel.querySelector(
      'a[data-item-id="authority"], ' +     // Google Maps standard
      'a[class*="website"], ' +
      'a[href*="://"][class*="link"]'
    );
    if (webBtn) {
      let raw = webBtn.href || webBtn.getAttribute('data-href') || '';
      // Google sometimes wraps the real URL in a redirect
      try {
        const u = new URL(raw);
        if (u.hostname.includes('google') && u.searchParams.has('q')) {
          raw = u.searchParams.get('q');
        } else if (u.hostname.includes('google') && u.searchParams.has('url')) {
          raw = u.searchParams.get('url');
        }
      } catch (_) { }
      website = raw;
    } else {
      // Fallback: find the first external link with text "Website" or in a "website" section
      const allLinks = panel.querySelectorAll('a[href^="http"]');
      for (const a of allLinks) {
        try {
          const u = new URL(a.href);
          const isGoogle = u.hostname.includes('google');
          const isPlaceLink = a.href.includes('maps/place');
          const text = cleanText(a.textContent);
          // Only pick if it looks like a real external link (not Google, not a place page)
          if (!isGoogle && !isPlaceLink && text.length > 0) {
            website = a.href;
            break;
          }
        } catch (_) { }
      }
    }

    // ── Hours / Open Status ──
    let hours = '';
    // Try to find the hours row in the panel (text containing time patterns)
    const allRows = panel.querySelectorAll('[class*="row"], [class*="content"], [jsaction], button, div[class*="fontBody"]');
    for (const el of allRows) {
      const t = stripIcons(cleanText(el.textContent));
      if (!t || t.length > 100) continue;
      // Match patterns like "Open 24 hours", "Closes soon · 12:30 am", "Open · 9:00 am", etc.
      if (/(?:Open|Closed|Closes|Opens)\s+(?:\d|soon|24|now|·)/i.test(t) &&
        !/review|photos?|Updated/i.test(t)) {
        hours = t.replace(/^(Open\s*(now)?[·•\s–—]*|Closed\s*[·•\s–—]*)/i, '').trim();
        hours = hours.replace(/\s*Updated\s+by\s+.*/i, '').trim();
        hours = hours.replace(/\s*Updated\s+.*?\d+\s+(day|week|month|year).*/i, '').trim();
        if (hours.length > 80) hours = hours.substring(0, 80);
        break;
      }
    }
    // Fallback: scan all panel text for time info
    if (!hours) {
      const allText = stripIcons(cleanText(panel.textContent));
      const lines = allText.split('\n').map(s => s.trim()).filter(Boolean);
      for (const line of lines) {
        if (line.length > 80) continue;
        if (/(?:Open|Closed|Closes|Opens)\s+(?:\d|soon|24|now)/i.test(line) &&
          !/review|photos?|Updated/i.test(line)) {
          hours = line.replace(/^(Open\s*(now)?[·•\s–—]*|Closed\s*[·•\s–—]*)/i, '').trim();
          hours = hours.replace(/\s*Updated\s+by\s+.*/i, '').trim();
          if (hours.length > 80) hours = hours.substring(0, 80);
          break;
        }
      }
    }

    // ── Email ──
    let email = '';
    const mailLink = panel.querySelector('a[href^="mailto:"]');
    if (mailLink) email = mailLink.href.replace('mailto:', '').trim();
    if (!email) {
      // Scan the panel text for an email pattern
      const m = panel.textContent?.match(/[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}/);
      if (m) email = m[0];
    }

    // ── Short clean Maps URL ──
    // Use the original href (before Google stripped coordinates) for a clean URL
    const mapsUrl = originalHref ? originalHref.split('!')[0] : window.location.href.split('!')[0];

    // ── Plus Code ──
    let plusCode = '';
    const pcBtn = panel.querySelector('[data-item-id*="pluscode"], [data-item-id*="olv"], [class*="plus"], [data-tooltip*="plus"]');
    if (pcBtn) {
      plusCode = cleanText(pcBtn.querySelector('.Io6YTe, .rogA2c, [class*="fontBody"]')?.textContent);
    }
    // Fallback: plus codes look like "XXXX+XX City" — search in address text
    if (!plusCode) {
      const addrText = address || panel.textContent || '';
      const pcMatch = addrText.match(/\b([A-Z0-9]{4,8}\+[A-Z0-9]{2,4}\s+\w+)/);
      if (pcMatch) plusCode = pcMatch[1];
    }

    // ── Latitude / Longitude / Place ID ──
    // Try current URL first, then fallback to originalHref (before Google stripped it)
    let latitude = '', longitude = '', placeId = '';
    const urlToTry = originalHref || window.location.href;
    try {
      const u = new URL(urlToTry);
      const placeMatch = u.href.match(/!1s([^!&]+)/);
      if (placeMatch) placeId = decodeURIComponent(placeMatch[1]);
      const llMatch = u.href.match(/@(-?\d+\.\d+),(-?\d+\.\d+)/);
      if (llMatch) {
        latitude = llMatch[1];
        longitude = llMatch[2];
      }
    } catch (_) { }

    // ── Services / Amenities ──
    let services = '';
    // Look for amenity chips / highlight tags in the panel
    const serviceEls = panel.querySelectorAll(
      '[class*="highlight"], [class*="amenity"], [class*="service"], [class*="feature"], ' +
      '[class*="chip"], [class*="tag"], [jsaction*="amenity"], ' +
      '[class*="badge"], [class*="icon"][class*="label"]'
    );
    const serviceItems = [];
    serviceEls.forEach(el => {
      const t = cleanText(stripIcons(el.textContent));
      if (t && t.length > 1 && t.length < 80 && !/^\d+$/.test(t)) serviceItems.push(t);
    });
    if (serviceItems.length) {
      services = [...new Set(serviceItems)].join('; ').substring(0, 500);
    }
    // Fallback: look for specific amenity keywords in the panel
    if (!services) {
      const panelText = panel.textContent || '';
      const knownAmenities = ['wheelchair', 'accessible', 'parking', 'wifi', 'free wifi',
        'accepts', 'credit card', 'cash', 'appointment', 'walk-in', 'mask'];
      const found = knownAmenities.filter(a => panelText.toLowerCase().includes(a));
      if (found.length) services = found.join('; ');
    }

    // ── Top Review Snippet ──
    let topReview = '';
    // Look for review text containers (not the header/labels)
    const reviewEls = panel.querySelectorAll(
      '[class*="review"]:not([class*="header"]):not([class*="tab"]), ' +
      '[class*="comment"], [class*="testimonial"]'
    );
    for (const el of reviewEls) {
      const t = cleanText(el.textContent);
      if (t && t.length > 15 && t.length < 500 &&
        !/review/i.test(t) && !/photos?/i.test(t) &&
        !/^\d+\s*(year|month|week|day)/i.test(t)) {
        topReview = t;
        break;
      }
    }
    // If still empty, try the overall panel text for a quote-like sentence
    if (!topReview) {
      const sentences = (panel.textContent || '').match(/[""]([^""]*)[""]/g);
      if (sentences) {
        topReview = cleanText(sentences[0].replace(/[""]/g, ''));
      }
    }

    return { name, rating, reviewCount, category, address, phone, email, website, hours, plusCode, latitude, longitude, placeId, services, topReview, mapsUrl };
  }

  // ── Collect listing identifiers by scrolling the feed ────────────────────────
  // Returns an array of { name, href } objects — NOT live DOM references,
  // because Google Maps recycles DOM nodes as you interact.
  async function collectIdentifiers(maxCards) {
    const feed = document.querySelector('div[role="feed"]') ||
      document.querySelector('.m6QErb[aria-label]') ||
      document.querySelector('.m6QErb');

    if (!feed) {
      safeSend({ action: 'status', message: 'Could not find results list.' });
      return [];
    }

    const seen = new Set();
    const items = [];
    let stuckCount = 0;
    let zoomedOut = false;

    while (items.length < maxCards && isScraping) {
      const anchors = feed.querySelectorAll('a[href*="/maps/place"]');
      anchors.forEach(a => {
        const nameEl = a.querySelector('.fontHeadlineSmall, .qBF1Pd, [class*="fontHeadline"], h3, .heading');
        const name = nameEl?.textContent?.trim() || a.getAttribute('aria-label') || '';
        const href = a.href || '';
        if (name && !seen.has(name)) {
          seen.add(name);
          items.push({ name, href });
        }
      });

      safeSend({ action: 'status', message: `Found ${items.length} listings so far, scrolling…` });

      const endEl = feed.querySelector('p.fontBodyMedium > span, [class*="end"]');
      if (endEl?.textContent?.toLowerCase().includes('end')) {
        // Hit the end — try zooming out once to get more results
        if (!zoomedOut && items.length < maxCards) {
          safeSend({ action: 'status', message: `Only ${items.length} found — zooming out to find more…` });
          const zoomOut = document.querySelector('button[aria-label*="Zoom out"], button[jsaction*="zoom"]');
          if (zoomOut) {
            zoomOut.click();
            await sleep(3000); // wait for new results to load
            zoomedOut = true;
            stuckCount = 0;
            continue; // keep scraping with the zoomed-out view
          }
        }
        break;
      }

      if (items.length === 0 && !zoomedOut && stuckCount > 2) {
        // No results at all and stuck — try zooming out
        safeSend({ action: 'status', message: 'No listings found yet — zooming out…' });
        const zoomOut = document.querySelector('button[aria-label*="Zoom out"], button[jsaction*="zoom"]');
        if (zoomOut) {
          zoomOut.click();
          await sleep(3000);
          zoomedOut = true;
          stuckCount = 0;
          continue;
        }
      }

      const prevLen = items.length;
      feed.scrollTop += 2000;
      await sleep(1200);

      if (items.length === prevLen) {
        stuckCount++;
        if (stuckCount >= 5) {
          if (!zoomedOut && items.length < maxCards) {
            safeSend({ action: 'status', message: `Stuck at ${items.length} — zooming out…` });
            const zoomOut = document.querySelector('button[aria-label*="Zoom out"], button[jsaction*="zoom"]');
            if (zoomOut) {
              zoomOut.click();
              await sleep(3000);
              zoomedOut = true;
              stuckCount = 0;
              continue;
            }
          }
          break;
        }
      } else {
        stuckCount = 0;
      }
    }

    return items.slice(0, maxCards);
  }

  // ── Wait for an element matching a selector to appear in the DOM ──────────
  // Uses MutationObserver — no polling, fires instantly when element appears.
  function waitForElement(selector, timeoutMs = 10000) {
    return new Promise((resolve) => {
      const el = document.querySelector(selector);
      if (el) return resolve(el);

      const deadline = Date.now() + timeoutMs;
      const observer = new MutationObserver(() => {
        const found = document.querySelector(selector);
        if (found) {
          observer.disconnect();
          resolve(found);
        } else if (Date.now() > deadline) {
          observer.disconnect();
          resolve(null);
        }
      });
      observer.observe(document.body, { childList: true, subtree: true });

      // Fallback timeout
      setTimeout(() => {
        observer.disconnect();
        resolve(document.querySelector(selector) || null);
      }, timeoutMs);
    });
  }

  // ── State machine: persists across full page navigations via sessionStorage ──
  const STATE_KEY = 'gmaps_scrape';
  function saveState(s) { try { sessionStorage.setItem(STATE_KEY, JSON.stringify(s)); } catch (_) { } }
  function loadState() { try { const d = sessionStorage.getItem(STATE_KEY); return d ? JSON.parse(d) : null; } catch (_) { return null; } }
  function clearState() { try { sessionStorage.removeItem(STATE_KEY); } catch (_) { } }

  // ── Detect current page type ──────────────────────────────────────────────
  function isPlacePage() { return window.location.pathname.includes('/place/'); }
  function isSearchPage() { return window.location.pathname.includes('/search/'); }

  // ── State machine: runs on EVERY page load ─────────────────────────────────
  (async function runStateMachine() {
    const state = loadState();
    if (!state || state.listings.length === 0) return;

    if (isPlacePage()) {
      // ── We just landed on a place detail page → scrape it ──
      const h1 = await waitForElement('h1.DUwDvf, h1.fontHeadlineLarge, h1', 12000);
      if (!h1) {
        // Page didn't render properly — skip this one
        state.listings.shift();
        saveState(state);
        window.location.href = state.searchUrl;
        return;
      }
      await sleep(1500);

      // Pass the original listing href to preserve lat/lng/placeId (Google strips them from the URL)
      const listingHref = state.listings[0]?.href;
      const lead = parseDetailPanel(listingHref);
      if (lead) {
        state.leads.push(lead);
        // Stream each lead immediately so the popup shows results in real-time
        safeSend({ action: 'newLead', lead });
      }

      // Mark this listing as done
      state.listings.shift();
      saveState(state);

      // Report progress
      safeSend({ action: 'progress', count: state.leads.length, total: state.totalCount });
      await chrome.storage.local.set({ leads: state.leads, lastCount: state.leads.length });

      // Navigate back to search results
      window.location.href = state.searchUrl;

    } else if (isSearchPage()) {
      // ── We just returned to search results → go to next listing ──
      const next = state.listings[0];
      if (next && next.href) {
        safeSend({ action: 'status', message: `Opening ${state.leads.length + 1}/${state.totalCount}: ${next.name}` });
        window.location.href = next.href;
      } else {
        // All done
        const finalLeads = state.leads;
        clearState();
        await chrome.storage.local.set({ leads: finalLeads, lastCount: finalLeads.length });
        safeSend({ action: 'done', count: finalLeads.length });
      }
    }
  })();

  // ── Start scraping (called by message listener on search page) ─────────────
  async function startScrape(maxResults) {
    safeSend({ action: 'status', message: 'Collecting listings…' });
    const listings = await collectIdentifiers(maxResults);

    if (listings.length === 0) {
      safeSend({ action: 'status', message: 'No listings found.' });
      return { started: false };
    }

    safeSend({ action: 'status', message: `Found ${listings.length} listings, navigating to each…` });

    // Save state & navigate to first listing
    const state = {
      listings: listings.slice(1),        // remaining after first
      leads: [],
      searchUrl: window.location.href.split('?')[0], // base search URL
      totalCount: listings.length
    };
    saveState(state);

    // Navigate to first listing (this triggers a full page load)
    window.location.href = listings[0].href;

    return { started: true };
  }

  // ── CSV ────────────────────────────────────────────────────────────────────────
  function escapeCSV(v) {
    const s = String(v ?? '');
    return (s.includes(',') || s.includes('"') || s.includes('\n'))
      ? '"' + s.replace(/"/g, '""') + '"' : s;
  }

  function leadsToCSV(leads) {
    const h = ['Business Name', 'Rating', 'Review Count', 'Category', 'Address', 'Phone', 'Email', 'Website', 'Hours', 'Plus Code', 'Latitude', 'Longitude', 'Place ID', 'Services', 'Top Review', 'Google Maps URL'];
    const rows = leads.map(l =>
      [l.name, l.rating, l.reviewCount, l.category, l.address, l.phone, l.email, l.website, l.hours,
      l.plusCode || '', l.latitude || '', l.longitude || '', l.placeId || '', l.services || '', l.topReview || '', l.mapsUrl]
        .map(escapeCSV).join(',')
    );
    return [h.join(','), ...rows].join('\r\n');
  }

  // ── Message listener ───────────────────────────────────────────────────────────
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg.action === 'ping') {
      sendResponse({ ok: true });
      return;
    }

    if (msg.action === 'startScrape') {
      if (loadState()) { sendResponse({ error: 'Already scraping' }); return; }
      isScraping = true;
      scrapedLeads = [];
      const max = Math.min(parseInt(msg.maxResults) || 50, 500);

      startScrape(max).then(result => {
        if (!result.started) {
          isScraping = false;
          safeSend({ action: 'done', count: 0 });
        }
        sendResponse(result);
      }).catch(err => {
        isScraping = false;
        safeSend({ action: 'error', message: err.message });
        sendResponse({ started: false });
      });

      return true;
    }

    if (msg.action === 'stopScrape') {
      isScraping = false;
      clearState();
      sendResponse({ stopped: true });
      return;
    }

    if (msg.action === 'getCSV') {
      sendResponse({ csv: leadsToCSV(scrapedLeads) });
      return;
    }

    if (msg.action === 'getLeads') {
      sendResponse({ leads: scrapedLeads });
      return;
    }
  });

})();