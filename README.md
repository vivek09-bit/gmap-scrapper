# Google Maps Lead Scraper — Chrome Extension

Scrape business leads from any Google Maps search and export them to **CSV** or **JSON** in one click.

---

## What it captures

| Field | Example |
|---|---|
| Business Name | The Coffee House |
| Rating | 4.5 |
| Review Count | 312 |
| Category | Café |
| Address | 12 Main St, Delhi |
| Phone | +91 98765 43210 |
| Website | thecoffeehouse.in |
| Google Maps URL | https://www.google.com/maps/place/… |

---

## Installation (Developer Mode)

1. Download / unzip this folder.
2. Open Chrome → address bar → `chrome://extensions`
3. Toggle **Developer mode** ON (top-right).
4. Click **Load unpacked** → select this folder.
5. The extension icon appears in your toolbar.

---

## How to use

1. Go to **[Google Maps](https://www.google.com/maps)**.
2. Search for businesses (e.g. *"restaurants in Connaught Place"*).
3. Wait for the results list to appear on the left.
4. Click the extension icon 📍 in your toolbar.
5. Set **Max results** (default 50, max 500).
6. Click **Start Scraping** — the extension auto-scrolls and collects data.
7. When done, click **Export CSV** or **Export JSON**.

---

## Tips

- **More results** = more scrolling time. 100 results ≈ 60–90 seconds.
- Search a specific area on the map before scraping to get relevant leads.
- The extension only scrapes what Google Maps has loaded — if you zoom into a small area you'll get denser, more local results.
- You can click **Stop** any time and still export whatever was collected.

---

## File structure

```
gmaps-leads-scraper/
├── manifest.json      # Extension config (Manifest V3)
├── content.js         # Scraper — runs inside the Maps page
├── popup.html         # Extension popup UI
├── popup.css          # Popup styles
├── popup.js           # Popup logic & export
├── icons/
│   ├── icon16.png
│   ├── icon48.png
│   └── icon128.png
└── README.md
```

---

## Troubleshooting

| Problem | Fix |
|---|---|
| "0 leads scraped" | Make sure you're on a Maps search results page (left panel shows a list of places). |
| Extension doesn't open | Reload the extension from `chrome://extensions`. |
| Scraping stops early | Google Maps may have reached the end of results for that search. Try a broader query. |
| No phone / website | Not all businesses have this info on Maps. |

---

## Disclaimer

This tool is for personal productivity and research. Always comply with Google's Terms of Service and applicable data-protection laws when using scraped data.
