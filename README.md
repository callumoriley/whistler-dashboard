# Whistler Blackcomb conditions dashboard

An unofficial dashboard that shows Whistler Blackcomb's mountain status on one page:

| Section | What's shown | Source |
|---|---|---|
| **Snow** | 12 h / 24 h / 48 h / 7-day snowfall, base depth, season total, surface conditions | whistlerblackcomb.com snow report |
| **Mountain cams** | 7 live Brownrice cams (snapshot grid, click for live video) + Creekside Maze cam | whistlerblackcomb.com mountain cams |
| **Weather** | Live station temps (Peak, Roundhouse, Pig Alley, Village), alpine forecast synopsis, 8-day alpine forecast with snowfall and freezing level, 24 h village temperature chart, village daily forecast | whistlerblackcomb.com (RWDI + Environment Canada) |
| **Lifts** | Open / on-hold / scheduled / closed status, hours and **live wait times** for every lift | whistlerblackcomb.com terrain & lift status |
| **Terrain & grooming** | Open runs by difficulty per mountain, groomed count, a searchable and filterable table of all ~300 runs | whistlerblackcomb.com terrain & lift status |
| **Notices** | "Please note" safety and operations messages posted on the lift status page | whistlerblackcomb.com |
| **Avalanche** | Backcountry danger ratings (alpine / treeline / below treeline, 3 days), highlights and avalanche problems | [Avalanche Canada](https://avalanche.ca) API (loaded live in the browser) |
| **Roads** | Active DriveBC events on the Sea-to-Sky Highway (99) and around Whistler | [DriveBC Open511](https://api.open511.gov.bc.ca) (loaded live in the browser) |

It also has metric/imperial and light/dark toggles and auto-refreshes: data every 5 min, cams every 2 min, avalanche and roads every 15 min.

## How it works

```
GitHub Actions (every 15 min)                    GitHub Pages (static)
┌──────────────────────────────┐                ┌──────────────────────────┐
│ scraper/scrape.js            │  conditions    │ site/index.html + app.js │
│  headless Chromium loads the │ ─────json────▶ │  renders the dashboard,  │
│  Whistler Blackcomb pages and│                │  fetches cams, Avalanche │
│  reads their embedded data   │                │  Canada and DriveBC live │
└──────────────────────────────┘                └──────────────────────────┘
```

whistlerblackcomb.com blocks plain HTTP clients and doesn't allow cross-origin requests, so a browser page can't read it directly. The scraper loads the pages in headless Chromium (Playwright) and reads the JSON the site embeds for its own widgets (`FR.TerrainStatusFeed`, `FR.snowReportData`, `FR.forecasts`). It also reads the live-temperature, synopsis and notice widgets from the rendered DOM, then writes `site/data/conditions.json`.

If a page fails to scrape, that section falls back to the previously published data and is flagged `stale`. The dashboard then shows a warning banner. It also shows one if the data is more than 2 hours old.

## Run locally

```bash
npm install
npx playwright install chromium
npm run dev        # scrape, then serve on http://localhost:8000
```

Or `npm run scrape` and `npm run serve` separately. Any static file server pointed at `site/` works.

## Deploy (GitHub Pages)

1. In the repo, open **Settings → Pages** and set **Source** to **GitHub Actions**.
2. Merge to `main`. The **Update conditions** workflow scrapes and deploys on every push to `main`, every 15 minutes, and on demand (**Actions → Update conditions → Run workflow**).

On other branches the workflow only scrapes and uploads `conditions.json` as a build artifact, which is useful for checking that scraping works from GitHub's runners.

> GitHub's scheduler is best-effort: scheduled runs are often delayed, and some are skipped entirely, so updates can be less frequent than every 15 minutes. The dashboard shows a warning when the data is more than 2 hours old. You can always refresh it with **Actions → Update conditions → Run workflow**.
>
> GitHub also pauses scheduled workflows in repositories with no activity for 60 days. Re-enable it from the Actions tab if the data stops updating.

## Data shape

`site/data/conditions.json` (abridged):

```jsonc
{
  "generatedAt": "2026-12-20T17:40:00.000Z",
  "terrain": {
    "updatedAt": "…", "stale": false,
    "lifts": [{ "name": "Peak Express", "mountain": "Whistler", "status": "Open|On-Hold|Scheduled|Closed|Unknown",
                "waitMinutes": 15, "openTime": "10:00", "closeTime": "15:00", "type": "quad", "capacity": 4 }],
    "areas": [{ "name": "7th Heaven", "mountain": "Blackcomb",
                "trails": [{ "name": "Angel Dust", "difficulty": "green|blue|black|double-black|park", "open": true, "groomed": false }] }],
    "notices": [{ "label": "Please Note", "title": "Safety", "text": "…" }]
  },
  "weather": {
    "snow": { "conditions": "Snow Groomed", "overnight": { "cm": 1, "in": 0 }, "last24h": {…}, "last48h": {…}, "last7d": {…}, "base": {…}, "season": {…} },
    "stations": [{ "name": "Whistler Peak", "tempC": -11, "elevationM": 2180, "windKmh": 1 }],
    "synopsis": [{ "title": "Alpine Forecast Synopsis", "paragraphs": [{ "label": "…", "text": "…" }] }],
    "forecasts": [{ "name": "Alpine", "provider": "RWDI", "daily": [{ "date": "…", "highC": -4, "lowC": -10, "snowDayCm": 29, "freezingLevelM": 1000 }] },
                  { "name": "Village", "provider": "Environment Canada", "daily": […], "hourly": [{ "time": "…", "tempC": -8, "pop": 0.02 }] }]
  }
}
```

## Caveats

- This dashboard is unofficial and not affiliated with Whistler Blackcomb or Vail Resorts. Always check the official sites before heading out.
- The scraper depends on the structure of whistlerblackcomb.com and will need updating if the site changes.
- The avalanche forecast covers the **backcountry outside the ski area boundary**.
