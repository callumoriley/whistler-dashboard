#!/usr/bin/env node
/*
 * Scrapes Whistler Blackcomb's public mountain-conditions pages and writes a
 * normalized JSON snapshot for the dashboard (site/data/conditions.json).
 *
 * whistlerblackcomb.com sits behind bot protection that rejects plain HTTP
 * clients, so the pages are loaded in headless Chromium. The data we want is
 * mostly embedded in the pages as `FR.*` JavaScript globals; a few widgets
 * (live station temperatures, alpine synopsis, notices) are read from the DOM.
 *
 * Usage:
 *   node scraper/scrape.js [--out site/data/conditions.json]
 *
 * Env:
 *   PREVIOUS_URL  Optional URL (or file path) of the last published
 *                 conditions.json. Any section that fails to scrape falls back
 *                 to the previous value and is flagged as stale.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const BASE = 'https://www.whistlerblackcomb.com/the-mountain/mountain-conditions/';
const PAGES = {
  terrain: BASE + 'terrain-and-lift-status.aspx',
  snow: BASE + 'snow-and-weather-report.aspx',
};
const USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';

// Third-party hosts the pages load (ads, analytics, fonts). Blocking them makes
// each load much faster and does not affect the first-party data.
const BLOCKED_HOSTS =
  /(doubleclick|google|facebook|bing|pinterest|adsrvr|demdex|omtrdc|flashtalking|forter|navisperformance|tiktok|everesttech|typekit|transcend|qualtrics|hotjar|clarity|snapchat|twitter|rlcdn|run\.app|brownrice|scene7)/i;

const args = process.argv.slice(2);
const outIdx = args.indexOf('--out');
const OUT = path.resolve(outIdx >= 0 ? args[outIdx + 1] : path.join(__dirname, '..', 'site', 'data', 'conditions.json'));

const log = (...a) => console.error('[scrape]', ...a);

/* ----------------------------------------------------------------- helpers */

const num = (v) => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/** Snowfall fields come as strings ("12", "Nil", null). */
const snowCm = (v) => {
  if (v === null || v === undefined) return null;
  if (/^nil$/i.test(String(v).trim())) return 0;
  return num(String(v).replace(/[^\d.]/g, ''));
};

const LIFT_STATUS = ['Closed', 'Open', 'On-Hold', 'Scheduled', 'Unknown'];
const liftStatus = (s) => {
  if (typeof s === 'number') return LIFT_STATUS[s] || 'Unknown';
  const t = String(s || '').toLowerCase().replace(/[\s_]/g, '-');
  if (t === 'open') return 'Open';
  if (t === 'closed') return 'Closed';
  if (t.includes('hold')) return 'On-Hold';
  if (t.includes('sched')) return 'Scheduled';
  return 'Unknown';
};

const DIFFICULTY = { 1: 'green', 2: 'blue', 3: 'black', 4: 'double-black', 5: 'park' };
const difficulty = (d) => {
  if (typeof d === 'number') return DIFFICULTY[d] || 'other';
  const t = String(d || '').toLowerCase();
  if (t.includes('double')) return 'double-black';
  if (t.includes('black')) return 'black';
  if (t.includes('blue')) return 'blue';
  if (t.includes('green')) return 'green';
  if (t.includes('park')) return 'park';
  return 'other';
};

const WHISTLER_RE = /fitzsimmons|whistler|emerald|garbanzo|big red|creekside|harmony|symphony|peak|village gondola/i;
const BLACKCOMB_RE = /blackcomb|excalibur|excelerator|catskinner|jersey|crystal|7th heaven|glacier|showcase/i;
const mountainFor = (name) => {
  if (/learning|backcountry/i.test(name)) return 'Other';
  if (BLACKCOMB_RE.test(name)) return 'Blackcomb';
  if (WHISTLER_RE.test(name)) return 'Whistler';
  return 'Other';
};

const liftMountain = (m) => {
  if (/blackcomb/i.test(m || '')) return 'Blackcomb';
  if (/whistler/i.test(m || '')) return 'Whistler';
  return 'Other';
};

/** "/Date(1797787403149)/" or ISO -> ISO string */
const parseDate = (d) => {
  if (!d) return null;
  const m = /\/Date\((\d+)\)\//.exec(d);
  const date = m ? new Date(Number(m[1])) : new Date(d);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

/** Extract `FR.name = {...}` objects from raw HTML (fallback when window.FR is unavailable). */
function extractFRFromHtml(html) {
  const out = {};
  const re = /FR\.(\w+)\s*=\s*/g;
  let m;
  while ((m = re.exec(html))) {
    const start = m.index + m[0].length;
    const ch = html[start];
    if (ch !== '{' && ch !== '[') continue;
    // Find the matching bracket, respecting strings.
    let depth = 0, inStr = false, esc = false, i = start;
    for (; i < html.length; i++) {
      const c = html[i];
      if (inStr) {
        if (esc) esc = false;
        else if (c === '\\') esc = true;
        else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') inStr = true;
      else if (c === '{' || c === '[') depth++;
      else if (c === '}' || c === ']') { depth--; if (depth === 0) break; }
    }
    try { out[m[1]] = JSON.parse(html.slice(start, i + 1)); } catch { /* ignore */ }
  }
  return out;
}

/* ------------------------------------------------------------ page loading */

async function loadPage(context, url, { waitFor } = {}) {
  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const page = await context.newPage();
    try {
      const resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
      const status = resp ? resp.status() : 0;
      const title = await page.title();
      if (status >= 400 || !/whistler/i.test(title)) {
        throw new Error(`blocked or bad response (status ${status}, title "${title}")`);
      }
      if (waitFor) await page.waitForSelector(waitFor, { timeout: 20000 }).catch(() => log(`selector ${waitFor} not found on ${url}`));
      return page;
    } catch (err) {
      lastErr = err;
      log(`attempt ${attempt} failed for ${url}: ${err.message}`);
      await page.close().catch(() => {});
      await new Promise((r) => setTimeout(r, 3000 * attempt));
    }
  }
  throw lastErr;
}

async function readFR(page, names) {
  const fromWindow = await page.evaluate((names) => {
    if (typeof window.FR !== 'object' || !window.FR) return null;
    const o = {};
    for (const n of names) o[n] = window.FR[n] === undefined ? null : JSON.parse(JSON.stringify(window.FR[n]));
    return o;
  }, names).catch(() => null);
  if (fromWindow && names.some((n) => fromWindow[n])) return fromWindow;
  log('window.FR unavailable, falling back to HTML extraction');
  return extractFRFromHtml(await page.content());
}

/* --------------------------------------------------------------- sections */

async function scrapeTerrain(context) {
  const page = await loadPage(context, PAGES.terrain);
  try {
    const fr = await readFR(page, ['TerrainStatusFeed']);
    const feed = fr.TerrainStatusFeed;
    if (!feed || !Array.isArray(feed.GroomingAreas)) throw new Error('TerrainStatusFeed missing');

    // Lifts: top-level list, plus any lifts only listed inside grooming areas.
    const liftsById = new Map();
    const addLift = (l, areaName) => {
      if (liftsById.has(l.Id)) return;
      liftsById.set(l.Id, {
        id: l.Id,
        name: l.Name,
        mountain: l.Mountain
          ? liftMountain(l.Mountain)
          : mountainFor(l.Name) !== 'Other' ? mountainFor(l.Name) : mountainFor(areaName || ''),
        status: liftStatus(l.Status),
        type: l.Type || null,
        waitMinutes: num(l.WaitTimeInMinutes),
        capacity: num(l.Capacity),
        openTime: l.OpenTime || null,
        closeTime: l.CloseTime || null,
        sortOrder: num(l.SortOrder),
      });
    };
    (feed.Lifts || []).forEach((l) => addLift(l));
    feed.GroomingAreas.forEach((a) => (a.Lifts || []).forEach((l) => addLift(l, a.Name)));

    const areas = feed.GroomingAreas
      .filter((a) => (a.Trails || []).length)
      .map((a) => ({
        id: a.Id,
        name: a.Name,
        mountain: mountainFor(a.Name),
        trails: a.Trails.map((t) => ({
          id: t.Id,
          name: t.Name,
          difficulty: difficulty(t.Difficulty),
          open: !!t.IsOpen,
          groomed: !!t.IsGroomed,
          trailWork: !!t.IsTrailWork,
          info: t.TrailInfo || null,
          length: t.TrailLength || null,
        })),
      }));

    // "Please note" style notices on the page.
    const notices = await page.$$eval('.featuredContentElement', (els) =>
      els
        .map((el) => {
          const sub = el.querySelector('.featuredContentElement__subtitle');
          const title = el.querySelector('.featuredContentElement__title');
          const body = el.querySelector('.featuredContentElement__body');
          return {
            label: sub ? sub.textContent.trim() : '',
            title: title ? title.textContent.trim() : '',
            text: body ? body.innerText.trim() : '',
          };
        })
        .filter((n) => /note|alert|update|notice|important/i.test(n.label) && n.text)
    ).catch(() => []);

    return {
      updatedAt: parseDate(feed.Date),
      lifts: [...liftsById.values()],
      areas,
      notices,
    };
  } finally {
    await page.close();
  }
}

async function scrapeSnow(context) {
  const page = await loadPage(context, PAGES.snow, { waitFor: '.live_temperature__station_container' });
  try {
    const fr = await readFR(page, ['snowReportData', 'forecasts', 'locations']);
    const r = fr.snowReportData;
    if (!r) throw new Error('snowReportData missing');
    const pair = (o) => (o ? { cm: num(o.Centimeters), in: num(o.Inches) } : null);
    const snow = {
      conditions: r.OverallSnowConditions || null,
      updatedText: r.LastUpdatedText || null,
      overnight: pair(r.OvernightSnowfall),
      last24h: pair(r.TwentyFourHourSnowfall),
      last48h: pair(r.FortyEightHourSnowfall),
      last7d: pair(r.SevenDaySnowfall),
      base: pair(r.BaseDepth),
      season: pair(r.CurrentSeason),
    };

    const locations = fr.locations || [];
    const forecasts = (fr.forecasts || []).map((f, i) => {
      const loc = locations[i] || {};
      const provider = loc.SponsorCopy
        ? loc.SponsorCopy.replace(/^provided by\s*/i, '')
        : loc.SponsorImageUrl && /rwdi/i.test(loc.SponsorImageUrl) ? 'RWDI' : null;
      return {
        name: i === 0 ? 'Alpine' : i === 1 ? 'Village' : `Location ${i + 1}`,
        elevationText: loc.ElevationText || null,
        elevationM: num(loc.ElevationMetric),
        provider,
        currentTempC: num(f.CurrentTempMetric),
        updated: f.CurrentUpdated || null,
        nextUpdate: f.NextUpdated || null,
        daily: (f.ForecastData || []).map((d) => ({
          date: d.Date,
          highC: num(d.HighTempMetric),
          lowC: num(d.LowTempMetric),
          icon: d.WeatherIconStatus || null,
          summary: d.WeatherShortDescription || d.WeatherLongDescription || null,
          wind: d.Wind || null,
          windKmh: num(d.WindSpeed),
          freezingLevelM: num(d.FreezingLevelMetric),
          snowDayCm: snowCm(d.SnowFallDayMetric),
          snowNightCm: snowCm(d.SnowFallNightMetric),
        })),
        hourly: (f.HourlyForecastData || []).map((h) => ({
          time: h.Date,
          tempC: num(h.TempMetric),
          summary: h.WeatherShortDescription || null,
          windDir: h.Wind || null,
          windSpeed: num(h.WindSpeed),
          windGust: num(h.WindGustSpeed),
          pop: num(h.ProbabilityOfPrecipitation),
        })),
      };
    });

    // Widgets rendered client-side: live station temps + alpine synopsis.
    const dom = await page.evaluate(() => {
      const txt = (el, sel) => {
        const n = el.querySelector(sel);
        return n ? n.textContent.replace(/\s+/g, ' ').trim() : null;
      };
      const stations = [...document.querySelectorAll('.live_temperature__station_container')].map((el) => {
        const conds = [...el.querySelectorAll('.live_temperature__condition')];
        const pick = (re) => {
          const c = conds.find((c) => re.test(c.textContent));
          return c ? txt(c, '.live_temperature__international_only') : null;
        };
        return {
          name: txt(el, '.live_temperature__station_name'),
          temp: txt(el, '.live_temperature__temperature_display .live_temperature__international_only'),
          elevation: pick(/elevation/i),
          wind: pick(/wind/i),
        };
      });
      const synopsis = [...document.querySelectorAll('.resort_commentary__wrapper')]
        .map((w) => ({
          title: txt(w, '.resort_commentary__title'),
          paragraphs: [...w.querySelectorAll('.resort_commentary__body p')]
            .map((p) => {
              const strong = p.querySelector('strong');
              const label = strong ? strong.textContent.replace(/\s+/g, ' ').replace(/:\s*$/, '').trim() : null;
              let text = p.textContent.replace(/\s+/g, ' ').trim();
              if (label) text = text.replace(strong.textContent.replace(/\s+/g, ' ').trim(), '').replace(/^[:\s]+/, '');
              return { label, text };
            })
            .filter((p) => p.text),
        }))
        .filter((s) => s.paragraphs.length);
      return { stations, synopsis };
    });

    const stations = dom.stations
      .filter((s) => s.name)
      .map((s) => ({
        name: s.name.replace(/\b\w/g, (c) => c.toUpperCase()).replace(/\B\w+/g, (w) => w.toLowerCase()),
        tempC: num((s.temp || '').replace(/[^\d.-]/g, '')),
        elevationM: num((s.elevation || '').replace(/[^\d.]/g, '')),
        windKmh: num((s.wind || '').replace(/[^\d.]/g, '')),
      }));

    return { snow, forecasts, stations, synopsis: dom.synopsis };
  } finally {
    await page.close();
  }
}

/* ------------------------------------------------------------------- main */

async function loadPrevious() {
  const src = process.env.PREVIOUS_URL;
  if (!src) return null;
  try {
    if (/^https?:/i.test(src)) {
      const res = await fetch(src, { headers: { 'cache-control': 'no-cache' } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    }
    return JSON.parse(fs.readFileSync(src, 'utf8'));
  } catch (err) {
    log(`could not load previous data from ${src}: ${err.message}`);
    return null;
  }
}

async function main() {
  const browser = await chromium.launch();
  const context = await browser.newContext({
    userAgent: USER_AGENT,
    locale: 'en-CA',
    timezoneId: 'America/Vancouver',
    viewport: { width: 1366, height: 900 },
  });
  await context.route('**/*', (route) => {
    const req = route.request();
    const type = req.resourceType();
    if (type === 'image' || type === 'media' || type === 'font' || BLOCKED_HOSTS.test(new URL(req.url()).hostname)) {
      return route.abort();
    }
    return route.continue();
  });

  const results = {};
  const errors = {};
  for (const [key, fn] of Object.entries({ terrain: scrapeTerrain, snow: scrapeSnow })) {
    try {
      log(`scraping ${key}…`);
      results[key] = await fn(context);
      log(`${key}: ok`);
    } catch (err) {
      errors[key] = err.message;
      log(`${key}: FAILED – ${err.message}`);
    }
  }
  await browser.close();

  const previous = Object.keys(errors).length ? await loadPrevious() : null;
  const now = new Date().toISOString();
  const section = (key, pick) => {
    if (results[key]) return { ...pick(results[key]), scrapedAt: now, stale: false };
    const prev = previous && previous[key === 'terrain' ? 'terrain' : 'weather'];
    if (prev) return { ...prev, stale: true, error: errors[key] };
    return null;
  };

  const terrain = section('terrain', (t) => t);
  const weather = section('snow', (s) => s);

  if (!terrain && !weather) {
    log('all sections failed and no previous data – not writing output');
    process.exit(1);
  }

  const out = {
    generatedAt: now,
    sources: PAGES,
    errors: Object.keys(errors).length ? errors : undefined,
    terrain,
    weather,
  };

  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(out, null, 1));
  const lifts = terrain ? terrain.lifts.length : 0;
  const trails = terrain ? terrain.areas.reduce((n, a) => n + a.trails.length, 0) : 0;
  log(`wrote ${OUT} (${lifts} lifts, ${trails} trails, ${weather ? weather.forecasts.length : 0} forecasts)`);
  // Partial success still publishes (failed sections are flagged stale); surface it in CI logs.
  for (const [k, e] of Object.entries(errors)) console.log(`::warning::${k} scrape failed: ${e}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
