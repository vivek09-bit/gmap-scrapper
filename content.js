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

  // ── Wait for the detail panel to appear or the h1 to change ──────────────────
  async function waitForPanelChange(previousName, timeoutMs = 8000) {
    const deadline = Date.now() + timeoutMs;
    const prevUrl = window.location.href;
    while (Date.now() < deadline) {
      await sleep(250);

      // 1. Check if h1 text changed
      const h1 = document.querySelector('h1.DUwDvf, h1.fontHeadlineLarge, h1');
      const name = h1?.textContent?.trim();
      if (name && name !== previousName) return name;

      // 2. Check if URL changed (Google Maps SPA routing)
      if (window.location.href !== prevUrl) {
        // Give it a moment to render, then try to get the name again
        await sleep(300);
        const h1b = document.querySelector('h1.DUwDvf, h1.fontHeadlineLarge, h1');
        const nameB = h1b?.textContent?.trim();
        if (nameB) return nameB;
      }

      // 3. Check if a detail panel is visible (has the place data container)
      const panel = document.querySelector('div[role="main"] h1, .m6QErb h1');
      if (panel) {
        const pName = panel.textContent?.trim();
        if (pName && pName !== previousName) return pName;
      }
    }
    return null;
  }

  // ── Parse the open detail panel ───────────────────────────────────────────────
  function parseDetailPanel() {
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
    const webAnchor = panel.querySelector('a[data-item-id="authority"], a[class*="website"], a[href*="://"][class*="link"]');
    if (webAnchor) {
      website = webAnchor.href || '';
      try {
        const u = new URL(website);
        if (u.hostname.includes('google') && u.searchParams.has('q')) {
          website = u.searchParams.get('q');
        }
      } catch (_) { }
    } else {
      // Broader fallback — find the first external link that isn't maps.google
      const allLinks = panel.querySelectorAll('a[href^="http"]');
      for (const a of allLinks) {
        try {
          const u = new URL(a.href);
          if (!u.hostname.includes('google') && !a.href.includes('maps/place')) {
            website = a.href;
            break;
          }
        } catch (_) { }
      }
    }

    // ── Hours / Open Status ──
    let hours = '';
    const hoursBtn = panel.querySelector('[class*="time"], [class*="hour"], [data-item-id*="hour"], [jsaction*="hour"]');
    if (hoursBtn) {
      hours = cleanText(hoursBtn.textContent);
      // Clean up: remove "Open now" prefix, keep only the core hours text
      hours = hours.replace(/^(Open\s*(now)?[·•\s]*|Closed\s*[·•\s]*)/i, '').trim();
      if (hours.length > 60) hours = hours.substring(0, 60);
    }
    if (!hours || hours.length > 60) {
      // Look for time pattern in nearby text
      const timeEls = panel.querySelectorAll('[class*="time"], [class*="hour"]');
      for (const el of timeEls) {
        const t = cleanText(el.textContent);
        if (/\d{1,2}:\d{2}\s*(am|pm)/i.test(t) || /(open|closed)\s*(now|·|$)/i.test(t)) {
          hours = t.replace(/^(Open\s*(now)?[·•\s]*|Closed\s*[·•\s]*)/i, '').trim();
          if (hours.length > 60) hours = hours.substring(0, 60);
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
    const mapsUrl = window.location.href.split('!')[0];

    // ── Plus Code ──
    let plusCode = '';
    const pcBtn = panel.querySelector('[data-item-id*="pluscode"], [data-item-id*="olv"]');
    if (pcBtn) plusCode = cleanText(pcBtn.querySelector('.Io6YTe, .rogA2c')?.textContent);

    // ── Latitude / Longitude / Place ID (from current URL) ──
    let latitude = '', longitude = '', placeId = '';
    try {
      const u = new URL(window.location.href);
      // Extract place ID from URL
      const placeMatch = u.href.match(/!1s([^!&]+)/);
      if (placeMatch) placeId = decodeURIComponent(placeMatch[1]);
      // Extract lat/lng from URL
      const llMatch = u.href.match(/@(-?\d+\.\d+),(-?\d+\.\d+)/);
      if (llMatch) {
        latitude = llMatch[1];
        longitude = llMatch[2];
      }
    } catch (_) { }

    // ── Services / Amenities ──
    let services = '';
    const serviceEls = panel.querySelectorAll('[class*="highlight"], [class*="amenity"], [class*="service"], [class*="feature"]');
    const serviceItems = [];
    serviceEls.forEach(el => {
      const t = cleanText(el.textContent);
      if (t && t.length > 1 && t.length < 80) serviceItems.push(t);
    });
    if (serviceItems.length) services = serviceItems.join('; ').substring(0, 500);

    // ── Top Review Snippet ──
    let topReview = '';
    const reviewEls = panel.querySelectorAll('[class*="review"]');
    for (const el of reviewEls) {
      const t = cleanText(el.textContent);
      if (t && t.length > 10 && t.length < 400 && !t.includes('review') && !t.includes('photos')) {
        topReview = t;
        break;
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
      safeSend({ action: 'status', message: 'Could not find results list. Are you on a Maps search results page?' });
      return [];
    }

    const seen = new Set();
    const items = [];
    let stuckCount = 0;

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
      if (endEl?.textContent?.toLowerCase().includes('end')) break;

      const prevLen = items.length;
      feed.scrollTop += 2000;
      await sleep(1200);

      if (items.length === prevLen) {
        stuckCount++;
        if (stuckCount >= 5) break;
      } else {
        stuckCount = 0;
      }
    }

    return items.slice(0, maxCards);
  }

  // ── Dispatch a real mouse click (works with React / SPAs) ────────────────────
  function simulateClick(el) {
    if (!el) return false;
    try { el.click(); return true; } catch (_) { }
    try {
      ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click'].forEach(type => {
        el.dispatchEvent(new PointerEvent(type, {
          bubbles: true, cancelable: true, view: window, button: 0, pointerType: 'mouse'
        }));
      });
      return true;
    } catch (_) { }
    return false;
  }

  // ── Close the detail panel and go back to search results ─────────────────────
  async function goBackToResults() {
    try {
      // The back arrow (←) in the top-left of the side panel
      const backBtn = document.querySelector(
        'button[aria-label*="Back"], ' +
        'button[jsaction*="back"], ' +
        'button[jsaction*="close"], ' +
        'button[aria-label*="Close"], ' +
        // Google Maps specific — the back arrow in the side panel header
        'div[class*="section-header"] button, ' +
        '[class*="back-button"]'
      );
      if (backBtn) { simulateClick(backBtn); return true; }
      // Press Escape as fallback
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await sleep(200);
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      return true;
    } catch (_) { return false; }
  }

  // ── Find a listing card in the current DOM by name ──────────────────────────
  // Returns the clickable CARD CONTAINER (not the <a> tag) to avoid navigation.
  function findCardByName(name) {
    const feed = document.querySelector('div[role="feed"]') ||
      document.querySelector('.m6QErb[aria-label]') ||
      document.querySelector('.m6QErb');
    if (!feed) return null;

    const anchors = feed.querySelectorAll('a[href*="/maps/place"]');
    for (const a of anchors) {
      const nameEl = a.querySelector('.fontHeadlineSmall, .qBF1Pd, [class*="fontHeadline"], h3, .heading');
      const n = nameEl?.textContent?.trim() || a.getAttribute('aria-label') || '';
      if (n.toLowerCase().includes(name.toLowerCase().substring(0, 20))) {
        // Return the card container (has jsaction / click handler), NOT the <a>
        return a.closest('[jsaction], .Nv2PK, .THOPZb') || a.parentElement || a;
      }
    }
    return null;
  }

  // ── Main scrape loop ───────────────────────────────────────────────────────────
  async function scrapeWithClicks(maxResults, onProgress) {
    const leads = [];

    safeSend({ action: 'status', message: 'Collecting listings…' });
    const listings = await collectIdentifiers(maxResults);

    if (listings.length === 0) {
      safeSend({ action: 'status', message: 'No listings found. Make sure you have search results loaded.' });
      return leads;
    }

    safeSend({ action: 'status', message: `Found ${listings.length} listings — clicking each to read details…` });

    // Save the search results URL so we can navigate back if needed
    const searchUrl = window.location.href.split('!')[0];

    for (let i = 0; i < listings.length && isScraping; i++) {
      const { name } = listings[i];

      // 0. If URL changed away from search results, go back
      if (!window.location.href.includes('/search/') && !window.location.href.includes('!1s')) {
        window.history.back();
        await sleep(1000);
      }

      // 1. Find the card fresh in the current DOM
      let card = findCardByName(name);
      if (!card) {
        // Maybe we're inside a detail panel — go back first
        await goBackToResults();
        await sleep(800);
        card = findCardByName(name);
        if (!card) {
          // Try navigating back via history
          window.history.back();
          await sleep(1200);
          card = findCardByName(name);
          if (!card) continue;
        }
      }

      // 2. Scroll & click (click the container, NOT the <a> tag — prevents navigation)
      const currentName = document.querySelector('h1.DUwDvf, h1.fontHeadlineLarge, h1')?.textContent?.trim() || '';
      try {
        card.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        await sleep(400);
        simulateClick(card);
      } catch (e) {
        continue;
      }

      // 3. Wait for the detail panel to open
      const newName = await waitForPanelChange(currentName, 8000);
      if (!newName) {
        // Retry click once
        const retryCard = findCardByName(name);
        if (retryCard) {
          try {
            retryCard.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
            await sleep(200);
            simulateClick(retryCard);
          } catch (_) { }
          const retryName = await waitForPanelChange(currentName, 5000);
          if (!retryName) continue;
        } else {
          continue;
        }
      }

      // 4. Wait for data to render, then parse
      await sleep(1000);

      const lead = parseDetailPanel();
      if (lead) {
        leads.push(lead);
        onProgress(leads.length, listings.length);
      }

      // 5. Go back to results for the next listing
      await goBackToResults();
      await sleep(800);
    }

    return leads;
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
      if (isScraping) { sendResponse({ error: 'Already scraping' }); return; }
      isScraping = true;
      scrapedLeads = [];
      const max = Math.min(parseInt(msg.maxResults) || 50, 500);

      scrapeWithClicks(max, (done, total) => {
        safeSend({ action: 'progress', count: done, total });
      }).then(leads => {
        scrapedLeads = leads;
        isScraping = false;
        safeSend({ action: 'done', count: leads.length });
      }).catch(err => {
        isScraping = false;
        safeSend({ action: 'error', message: err.message });
      });

      sendResponse({ started: true });
      return true;
    }

    if (msg.action === 'stopScrape') {
      isScraping = false;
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