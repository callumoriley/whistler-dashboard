/* Whistler Blackcomb conditions dashboard – vanilla JS, no build step. */
(() => {
  'use strict';

  /* --------------------------------------------------------------- config */
  const DATA_URL = 'data/conditions.json';
  const REFRESH = { data: 5 * 60e3, cams: 2 * 60e3, external: 15 * 60e3 };
  // Whistler Blackcomb base area – Avalanche Canada returns the regional forecast for this point.
  const AV_URL = 'https://api.avalanche.ca/forecasts/en/products/point?lat=50.08&long=-122.93';
  // Sea-to-Sky corridor bounding box (Horseshoe Bay → Pemberton).
  const ROADS_URL = 'https://api.open511.gov.bc.ca/events?format=json&status=ACTIVE&limit=200&bbox=-123.45,49.30,-122.60,50.40';
  // The box also catches West Vancouver / Sunshine Coast roads: keep Highway 99, plus anything north of Squamish.
  const ROAD_RELEVANT = (e) => {
    if ((e.roads || []).some((r) => /highway 99\b/i.test(r.name || ''))) return true;
    const c = e.geography?.coordinates;
    const lat = Array.isArray(c?.[0]) ? (Array.isArray(c[0][0]) ? c[0][0][1] : c[0][1]) : c?.[1];
    return isNum(lat) && lat >= 49.68;
  };

  // Webcams from https://www.whistlerblackcomb.com/the-mountain/mountain-conditions/mountain-cams.aspx
  const CAMS = [
    { id: 'whistlerroundhouse', name: 'Roundhouse Lodge', where: 'Whistler Mountain' },
    { id: 'whistlerblackcomb', name: 'Rendezvous Lodge', where: 'Blackcomb Mountain' },
    { id: 'whistlerglacier', name: 'Glacier Express', where: 'Blackcomb Mountain' },
    { id: 'whistlersnowstack', name: 'Snow Stake', where: 'Whistler Mountain' },
    { id: 'whistlervillagefitz', name: 'Whistler Village', where: 'Village' },
    { id: 'whistlervillage', name: 'Blackcomb Base', where: 'Upper Village' },
    { id: 'whistlercreekside', name: 'Creekside', where: 'Creekside base' },
    { img: 'https://cache.snow.com/Mtncams/creek.jpg', name: 'Creekside Maze', where: 'Creekside base' },
  ];

  const DIFFS = [
    { key: 'green', label: 'Green' },
    { key: 'blue', label: 'Blue' },
    { key: 'black', label: 'Black' },
    { key: 'double-black', label: 'Double black' },
    { key: 'park', label: 'Terrain park' },
  ];

  /* ---------------------------------------------------------------- state */
  const state = {
    data: null,
    units: localStorage.getItem('wb-units') || 'metric',
    runFilter: { q: '', mountain: '', area: '', diffs: new Set(), open: false, groomed: false },
    avalanche: null,
    roads: null,
  };

  /* -------------------------------------------------------------- helpers */
  const $ = (s, el = document) => el.querySelector(s);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const isNum = (v) => typeof v === 'number' && Number.isFinite(v);
  const imperial = () => state.units === 'imperial';

  const fmt = {
    temp: (c) => (isNum(c) ? (imperial() ? `${Math.round(c * 9 / 5 + 32)}°F` : `${Math.round(c)}°C`) : '—'),
    tempN: (c) => (isNum(c) ? Math.round(imperial() ? c * 9 / 5 + 32 : c) : null),
    snow: (cm) => (isNum(cm) ? (imperial() ? `${Math.round(cm / 2.54)}″` : `${Math.round(cm)} cm`) : '—'),
    elev: (m) => (isNum(m) ? (imperial() ? `${Math.round(m * 3.28084).toLocaleString()} ft` : `${Math.round(m).toLocaleString()} m`) : '—'),
    wind: (k) => (isNum(k) ? (imperial() ? `${Math.round(k * 0.621371)} mph` : `${Math.round(k)} km/h`) : '—'),
    hhmm: (t) => {
      if (!t) return '';
      const [h, m] = t.split(':').map(Number);
      if (!Number.isFinite(h)) return t;
      const ap = h >= 12 ? 'pm' : 'am';
      return `${((h + 11) % 12) + 1}:${String(m || 0).padStart(2, '0')} ${ap}`;
    },
    ago: (iso) => {
      if (!iso) return '';
      const mins = Math.round((Date.now() - new Date(iso).getTime()) / 60e3);
      if (mins < 1) return 'just now';
      if (mins < 60) return `${mins} min ago`;
      const h = Math.floor(mins / 60);
      if (h < 48) return `${h} h ${mins % 60} min ago`;
      return `${Math.floor(h / 24)} days ago`;
    },
    time: (iso) => new Date(iso).toLocaleTimeString('en-CA', { hour: 'numeric', minute: '2-digit', timeZone: 'America/Vancouver' }),
    dateTime: (iso) => new Date(iso).toLocaleString('en-CA', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'America/Vancouver' }),
  };
  /** Snow value as { value, unit } for big-number tiles. */
  const snowParts = (pair) => {
    if (!pair) return { v: '—', u: '' };
    if (imperial()) return { v: isNum(pair.in) ? pair.in : isNum(pair.cm) ? Math.round(pair.cm / 2.54) : '—', u: 'in' };
    return { v: isNum(pair.cm) ? pair.cm : '—', u: 'cm' };
  };

  const weatherIcon = (summary, icon) => {
    const s = `${summary || ''} ${icon || ''}`.toLowerCase();
    if (/thunder/.test(s)) return '⛈️';
    if (/snow|flurr/.test(s)) return /rain/.test(s) ? '🌨️' : '❄️';
    if (/rain|shower|drizzle/.test(s)) return '🌧️';
    if (/fog|mist|haze/.test(s)) return '🌫️';
    if (/mix of sun|partly|partial|few clouds|mainly sunny|mostly sunny/.test(s)) return '⛅';
    if (/sun|clear/.test(s)) return '☀️';
    if (/cloud|overcast/.test(s)) return '☁️';
    return '🌡️';
  };

  const DIFF_SVG = {
    green: '<svg class="diff" viewBox="0 0 14 14" aria-hidden="true"><circle cx="7" cy="7" r="6" fill="var(--diff-green)"/></svg>',
    blue: '<svg class="diff" viewBox="0 0 14 14" aria-hidden="true"><rect x="1.5" y="1.5" width="11" height="11" fill="var(--diff-blue)"/></svg>',
    black: '<svg class="diff" viewBox="0 0 14 14" aria-hidden="true"><path d="M7 .5 13.5 7 7 13.5.5 7z" fill="var(--diff-black)"/></svg>',
    'double-black': '<svg class="diff" style="width:24px" viewBox="0 0 24 14" aria-hidden="true"><path d="M6 .8 11.2 7 6 13.2.8 7zM18 .8 23.2 7 18 13.2 12.8 7z" fill="var(--diff-black)"/></svg>',
    park: '<svg class="diff" viewBox="0 0 14 14" aria-hidden="true"><rect x="1" y="2.5" width="12" height="9" rx="2.5" fill="var(--diff-park)"/></svg>',
    other: '<svg class="diff" viewBox="0 0 14 14" aria-hidden="true"><circle cx="7" cy="7" r="5" fill="none" stroke="currentColor" stroke-width="1.5"/></svg>',
  };
  const diffLabel = (k) => (DIFFS.find((d) => d.key === k) || { label: 'Other' }).label;

  const STATUS = {
    Open: { cls: 'open', icon: '<svg viewBox="0 0 12 12" aria-hidden="true"><circle cx="6" cy="6" r="6" fill="var(--good)"/><path d="m3.3 6.2 1.8 1.8 3.6-3.8" stroke="#fff" stroke-width="1.6" fill="none" stroke-linecap="round"/></svg>' },
    'On-Hold': { cls: 'hold', icon: '<svg viewBox="0 0 12 12" aria-hidden="true"><circle cx="6" cy="6" r="6" fill="var(--warning)"/><path d="M4.4 3.5v5M7.6 3.5v5" stroke="#3a2a00" stroke-width="1.6" stroke-linecap="round"/></svg>' },
    Scheduled: { cls: 'scheduled', icon: '<svg viewBox="0 0 12 12" aria-hidden="true"><circle cx="6" cy="6" r="5.2" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M6 3.2V6l2 1.3" stroke="currentColor" stroke-width="1.4" fill="none" stroke-linecap="round"/></svg>' },
    Closed: { cls: 'closed', icon: '<svg viewBox="0 0 12 12" aria-hidden="true"><circle cx="6" cy="6" r="5.2" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M3.5 6h5" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>' },
    Unknown: { cls: 'closed', icon: '<svg viewBox="0 0 12 12" aria-hidden="true"><circle cx="6" cy="6" r="5.2" fill="none" stroke="currentColor" stroke-width="1.4" stroke-dasharray="2 2"/></svg>' },
  };
  const pill = (status, label = status) => {
    const s = STATUS[status] || STATUS.Unknown;
    return `<span class="pill pill--${s.cls}">${s.icon}${esc(label)}</span>`;
  };

  /** Keep only a safe subset of HTML from third-party rich text (Avalanche Canada). */
  function sanitize(html) {
    const tpl = document.createElement('template');
    tpl.innerHTML = html || '';
    const ALLOWED = new Set(['P', 'A', 'STRONG', 'B', 'EM', 'I', 'UL', 'OL', 'LI', 'BR']);
    const walk = (node) => {
      [...node.childNodes].forEach((ch) => {
        if (ch.nodeType === 1) {
          if (!ALLOWED.has(ch.tagName)) { ch.replaceWith(...ch.childNodes); walk(node); return; }
          [...ch.attributes].forEach((a) => { if (!(ch.tagName === 'A' && a.name === 'href')) ch.removeAttribute(a.name); });
          if (ch.tagName === 'A') {
            if (!/^https:\/\//i.test(ch.getAttribute('href') || '')) ch.removeAttribute('href');
            ch.setAttribute('target', '_blank'); ch.setAttribute('rel', 'noopener noreferrer');
          }
          walk(ch);
        } else if (ch.nodeType !== 3) ch.remove();
      });
    };
    walk(tpl.content);
    return tpl.innerHTML;
  }

  /* -------------------------------------------------------------- tooltip */
  const tip = $('#tooltip');
  function showTip(html, x, y) {
    tip.innerHTML = html;
    tip.hidden = false;
    const r = tip.getBoundingClientRect();
    let left = x + 14, top = y + 14;
    if (left + r.width > innerWidth - 8) left = x - r.width - 14;
    if (top + r.height > innerHeight - 8) top = y - r.height - 14;
    tip.style.left = `${Math.max(8, left)}px`;
    tip.style.top = `${Math.max(8, top)}px`;
  }
  const hideTip = () => { tip.hidden = true; };
  document.addEventListener('mouseover', (e) => {
    const t = e.target.closest('[data-tip]');
    if (t) showTip(t.dataset.tip, e.clientX, e.clientY);
  });
  document.addEventListener('mousemove', (e) => {
    const t = e.target.closest('[data-tip]');
    if (t) showTip(t.dataset.tip, e.clientX, e.clientY);
  });
  document.addEventListener('mouseout', (e) => { if (e.target.closest('[data-tip]')) hideTip(); });

  /* ================================================================ render */

  function renderHeader() {
    const d = state.data;
    const el = $('#updated');
    if (!d) { el.textContent = 'No data yet'; return; }
    const age = (Date.now() - new Date(d.generatedAt).getTime()) / 60e3;
    el.innerHTML = `data refreshed ${esc(fmt.ago(d.generatedAt))}`;
    const banner = $('#banner');
    const stale = [d.terrain?.stale && 'lift & terrain', d.weather?.stale && 'snow & weather'].filter(Boolean);
    const msgs = [];
    if (age > 120) msgs.push(`⚠️ The scraped data is ${esc(fmt.ago(d.generatedAt))} – the updater may be failing.`);
    if (stale.length) msgs.push(`⚠️ The last update could not reach the ${stale.join(' and ')} page; showing older values.`);
    banner.innerHTML = msgs.join('<br>');
    banner.hidden = !msgs.length;
  }

  function renderNotices() {
    const notices = state.data?.terrain?.notices || [];
    $('#notices').innerHTML = notices
      .map((n) => `<details class="notice"><summary>${esc(n.label)}: ${esc(n.title)} <span class="muted small">– from Whistler Blackcomb</span></summary><p>${esc(n.text)}</p></details>`)
      .join('');
  }

  function liftStats(lifts) {
    const open = lifts.filter((l) => l.status === 'Open').length;
    const waits = lifts.filter((l) => l.status === 'Open' && isNum(l.waitMinutes));
    const avgWait = waits.length ? waits.reduce((s, l) => s + l.waitMinutes, 0) / waits.length : null;
    return { open, total: lifts.length, avgWait };
  }
  const allTrails = () => (state.data?.terrain?.areas || []).flatMap((a) => a.trails.map((t) => ({ ...t, area: a.name, mountain: a.mountain })));

  function renderKPIs() {
    const d = state.data;
    const w = d?.weather;
    const s = w?.snow;
    const lifts = d?.terrain?.lifts || [];
    const trails = allTrails();
    const tile = (label, valueHtml, sub = '', extra = '', cls = '') =>
      `<div class="kpi ${cls}"><div class="kpi__label">${label}</div><div class="kpi__value">${valueHtml}</div>${sub ? `<div class="kpi__sub">${sub}</div>` : ''}${extra}</div>`;
    const snowTile = (label, pair, sub, cls) => { const p = snowParts(pair); return tile(label, `${esc(p.v)}<small>${p.u}</small>`, sub, '', cls); };
    const bar = (frac) => `<div class="kpi__bar" role="img" aria-label="${Math.round(frac * 100)} percent"><span style="width:${Math.round(frac * 100)}%"></span></div>`;

    const ls = liftStats(lifts);
    const openRuns = trails.filter((t) => t.open).length;
    const groomed = trails.filter((t) => t.groomed).length;
    const alpine = w?.forecasts?.find((f) => f.name === 'Alpine');
    const fcSnow = alpine ? alpine.daily.slice(1, 8).reduce((sum, x) => sum + (x.snowDayCm || 0) + (x.snowNightCm || 0), 0) : null;
    const peak = w?.stations?.[0];

    const tiles = [];
    if (s) {
      tiles.push(snowTile('Overnight snow', s.overnight, '12 hours', 'kpi--hero'));
      tiles.push(snowTile('24 hours', s.last24h));
      tiles.push(snowTile('48 hours', s.last48h));
      tiles.push(snowTile('7 days', s.last7d));
      tiles.push(snowTile('Base depth', s.base));
      tiles.push(snowTile('Season total', s.season));
    }
    if (lifts.length) tiles.push(tile('Lifts open', `${ls.open}<small>/ ${ls.total}</small>`, isNum(ls.avgWait) ? `avg wait ${Math.round(ls.avgWait)} min` : '', bar(ls.open / ls.total)));
    if (trails.length) tiles.push(tile('Runs open', `${openRuns}<small>/ ${trails.length}</small>`, `${groomed} groomed`, bar(openRuns / trails.length)));
    if (isNum(fcSnow)) tiles.push(tile('Forecast snow', `${esc(snowParts({ cm: fcSnow }).v)}<small>${imperial() ? 'in' : 'cm'}</small>`, 'next 7 days, alpine'));
    if (peak && isNum(peak.tempC)) tiles.push(tile(esc(peak.name), esc(fmt.temp(peak.tempC)), `wind ${esc(fmt.wind(peak.windKmh))}`));
    const conds = s?.conditions ? `<div class="kpi" style="grid-column: 1 / -1; display:flex; gap:12px; align-items:baseline; flex-wrap:wrap"><span class="kpi__label">Surface</span><strong>${esc(s.conditions)}</strong><span class="muted small">${esc(s.updatedText || '')}</span></div>` : '';
    $('#snow').innerHTML = tiles.length ? tiles.join('') + conds : '<div class="kpi skeleton">Waiting for snow report…</div>';
  }

  /* ----------------------------------------------------------------- cams */
  function camSrc(c) {
    const bust = Math.floor(Date.now() / REFRESH.cams);
    return c.id ? `https://player.brownrice.com/snapshot/${c.id}?t=${bust}` : `${c.img}?t=${bust}`;
  }
  function renderCams() {
    $('#cam-grid').innerHTML = CAMS.map((c, i) => `
      <button type="button" class="cam" data-cam="${i}" aria-label="Open ${esc(c.name)} camera">
        <img src="${esc(camSrc(c))}" alt="${esc(c.name)} webcam snapshot" loading="lazy" onerror="this.style.opacity=.25">
        ${c.id ? '<span class="cam__live">LIVE</span>' : ''}
        <span class="cam__label"><span><strong>${esc(c.name)}</strong><br><small>${esc(c.where)}</small></span></span>
      </button>`).join('');
  }
  function refreshCams() {
    document.querySelectorAll('.cam img').forEach((img, i) => { img.style.opacity = ''; img.src = camSrc(CAMS[i]); });
  }
  const dlg = $('#cam-dialog');
  $('#cam-grid').addEventListener('click', (e) => {
    const b = e.target.closest('[data-cam]');
    if (!b) return;
    const c = CAMS[+b.dataset.cam];
    $('#cam-dialog-title').textContent = `${c.name} · ${c.where}`;
    $('#cam-dialog-body').innerHTML = c.id
      ? `<iframe src="https://player.brownrice.com/embed/${esc(c.id)}" allow="autoplay; fullscreen" allowfullscreen title="${esc(c.name)} live camera"></iframe>`
      : `<img src="${esc(camSrc(c))}" alt="${esc(c.name)} webcam">`;
    dlg.showModal();
  });
  const closeDlg = () => { dlg.close(); };
  $('#cam-dialog-close').addEventListener('click', closeDlg);
  dlg.addEventListener('close', () => { $('#cam-dialog-body').innerHTML = ''; });
  dlg.addEventListener('click', (e) => { if (e.target === dlg) closeDlg(); });

  /* -------------------------------------------------------------- weather */
  function renderWeather() {
    const w = state.data?.weather;
    if (!w) { $('#stations').innerHTML = '<p class="skeleton">No weather data.</p>'; return; }

    $('#stations').innerHTML = (w.stations || []).map((s) => `
      <div class="station">
        <div class="station__name">${esc(s.name)}</div>
        <div class="station__temp">${esc(fmt.temp(s.tempC))}</div>
        <div class="station__meta">${esc(fmt.elev(s.elevationM))} · wind ${esc(fmt.wind(s.windKmh))}</div>
      </div>`).join('') || '';

    $('#synopsis').innerHTML = (w.synopsis || []).flatMap((s) => s.paragraphs)
      .map((p) => `<p>${p.label ? `<strong>${esc(p.label)}:</strong> ` : ''}${esc(p.text)}</p>`).join('');

    const alpine = w.forecasts?.find((f) => f.name === 'Alpine');
    const village = w.forecasts?.find((f) => f.name === 'Village');
    $('#weather-meta').textContent = w.scrapedAt ? `scraped ${fmt.ago(w.scrapedAt)}` : '';

    // Alpine daily cards with a snowfall bar on a shared scale.
    if (alpine) {
      $('#alpine-meta').textContent = `· ${[alpine.elevationText, fmt.elev(alpine.elevationM)].filter(Boolean).join(' ')}${alpine.provider ? ` · ${alpine.provider}` : ''}`;
      const days = alpine.daily.slice(0, 8);
      const snowOf = (d) => (d.snowDayCm || 0) + (d.snowNightCm || 0);
      const max = Math.max(10, ...days.map(snowOf));
      $('#alpine-forecast').innerHTML = days.map((d, i) => {
        const date = new Date(d.date);
        const label = i === 0 ? 'Today' : i === 1 ? 'Tomorrow' : date.toLocaleDateString('en-CA', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'America/Vancouver' });
        const sn = snowOf(d);
        // The feed reports 0/0 for "today" once the day has started; hide that rather than show a fake 0°.
        const bogus = i === 0 && d.highC === 0 && d.lowC === 0;
        const h = Math.round((sn / max) * 44);
        const tipHtml = `<b>${esc(label)}</b><br>${esc(d.summary || '')}<br>Snow: <b>${esc(fmt.snow(sn))}</b>${isNum(d.snowNightCm) ? ` (${esc(fmt.snow(d.snowDayCm))} day / ${esc(fmt.snow(d.snowNightCm))} night)` : ''}<br>Freezing level: <b>${esc(fmt.elev(d.freezingLevelM))}</b><br>Wind: ${esc(d.wind || '')} ${esc(fmt.wind(d.windKmh))}`;
        return `<div class="fday ${sn > 0 ? 'fday--snow' : ''}" data-tip="${esc(tipHtml)}">
          <div class="fday__date">${esc(label)}</div>
          <div class="fday__icon" aria-hidden="true">${weatherIcon(d.summary, d.icon)}</div>
          <div class="fday__temps">${bogus ? '<span class="muted">—</span>' : `<b>${esc(fmt.temp(d.highC))}</b> <span class="muted">/ ${esc(fmt.temp(d.lowC))}</span>`}</div>
          <div class="fday__desc">${esc(d.summary || '')}</div>
          <div class="fday__snow" aria-label="Snowfall ${esc(fmt.snow(sn))}">
            <div class="fday__bar" style="height:${h}px"></div>
            <div class="fday__snowval">${sn > 0 ? esc(fmt.snow(sn)) : '<span class="muted">0</span>'}</div>
          </div>
          <div class="fday__meta">FZL ${esc(fmt.elev(d.freezingLevelM))}</div>
        </div>`;
      }).join('');
    }

    if (village) {
      $('#village-meta').textContent = `· ${fmt.elev(village.elevationM)}${village.provider ? ` · ${village.provider}` : ''}`;
      renderHourly(village.hourly || []);
      $('#village-daily').innerHTML = (village.daily || []).map((d, i) => {
        const date = new Date(d.date);
        const label = i === 0 ? 'Today' : date.toLocaleDateString('en-CA', { weekday: 'short', day: 'numeric', timeZone: 'America/Vancouver' });
        return `<div class="vrow"><span>${esc(label)}</span><span aria-hidden="true">${weatherIcon(d.summary, d.icon)}</span><span class="muted">${esc(d.summary || '')}</span><span class="num">${esc(fmt.temp(d.highC))} <span class="muted">/ ${esc(fmt.temp(d.lowC))}</span></span></div>`;
      }).join('');
    }
  }

  /** Hourly temperature line chart with crosshair tooltip. */
  function renderHourly(hours) {
    const el = $('#hourly');
    const pts = hours.filter((h) => isNum(h.tempC)).slice(0, 24);
    if (pts.length < 2) { el.innerHTML = '<p class="skeleton">No hourly data.</p>'; return; }
    // Size the SVG to its container so axis text stays legible on phones.
    const W = Math.max(300, Math.round(el.clientWidth || 640)), H = 220, m = { l: 40, r: 12, t: 12, b: 26 };
    const every = W < 480 ? 6 : 3;
    const vals = pts.map((p) => fmt.tempN(p.tempC));
    let lo = Math.min(...vals), hi = Math.max(...vals);
    const zero = imperial() ? 32 : 0;
    lo = Math.floor(Math.min(lo, hi - 4) - 1); hi = Math.ceil(hi + 1);
    const x = (i) => m.l + (i / (pts.length - 1)) * (W - m.l - m.r);
    const y = (v) => m.t + (1 - (v - lo) / (hi - lo)) * (H - m.t - m.b);
    const step = Math.max(1, Math.ceil((hi - lo) / 4));
    const ticks = [];
    for (let v = Math.ceil(lo / step) * step; v <= hi; v += step) ticks.push(v);
    const path = vals.map((v, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join('');
    const area = `${path}L${x(pts.length - 1).toFixed(1)},${H - m.b}L${x(0).toFixed(1)},${H - m.b}Z`;
    const xl = pts.map((p, i) => (i % every === 0 ? `<text class="axis" x="${x(i)}" y="${H - 8}" text-anchor="middle">${esc(fmt.time(p.time).replace(':00', ''))}</text>` : '')).join('');
    el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Village temperature for the next ${pts.length} hours, from ${esc(fmt.temp(pts[0].tempC))} to ${esc(fmt.temp(pts[pts.length - 1].tempC))}">
      ${ticks.map((v) => `<line class="gridline" x1="${m.l}" x2="${W - m.r}" y1="${y(v)}" y2="${y(v)}"/><text class="axis" x="${m.l - 6}" y="${y(v) + 4}" text-anchor="end">${v}°</text>`).join('')}
      ${zero > lo && zero < hi ? `<line class="zero" x1="${m.l}" x2="${W - m.r}" y1="${y(zero)}" y2="${y(zero)}"/>` : ''}
      <path class="area" d="${area}"/>
      <path class="line" d="${path}"/>
      ${xl}
      <line class="cross" id="hx" y1="${m.t}" y2="${H - m.b}" visibility="hidden"/>
      <circle class="dot" id="hd" r="5" visibility="hidden"/>
      <rect id="hhit" x="${m.l}" y="0" width="${W - m.l - m.r}" height="${H}" fill="transparent"/>
    </svg>`;
    const svg = el.querySelector('svg'), hx = $('#hx', svg), hd = $('#hd', svg);
    const move = (e) => {
      const r = svg.getBoundingClientRect();
      const px = ((e.clientX - r.left) / r.width) * W;
      const i = Math.max(0, Math.min(pts.length - 1, Math.round(((px - m.l) / (W - m.l - m.r)) * (pts.length - 1))));
      const p = pts[i];
      hx.setAttribute('x1', x(i)); hx.setAttribute('x2', x(i)); hx.setAttribute('visibility', 'visible');
      hd.setAttribute('cx', x(i)); hd.setAttribute('cy', y(vals[i])); hd.setAttribute('visibility', 'visible');
      showTip(`<b>${esc(fmt.dateTime(p.time))}</b><br>${esc(fmt.temp(p.tempC))} · ${esc(p.summary || '')}${isNum(p.pop) ? `<br>Precip chance <b>${Math.round(p.pop * 100)}%</b>` : ''}${p.windDir ? `<br>Wind from ${esc(p.windDir)}` : ''}`, e.clientX, e.clientY);
    };
    const leave = () => { hx.setAttribute('visibility', 'hidden'); hd.setAttribute('visibility', 'hidden'); hideTip(); };
    const hit = $('#hhit', svg);
    hit.addEventListener('mousemove', move);
    hit.addEventListener('mouseleave', leave);
  }

  /* ---------------------------------------------------------------- lifts */
  function renderLifts() {
    const t = state.data?.terrain;
    const lifts = t?.lifts || [];
    if (!lifts.length) { $('#lift-cols').innerHTML = '<p class="skeleton">No lift data.</p>'; return; }
    $('#lifts-meta').textContent = t.updatedAt ? `Whistler Blackcomb feed updated ${fmt.time(t.updatedAt)} (${fmt.ago(t.updatedAt)})` : '';
    $('#lift-legend').innerHTML = ['Open', 'On-Hold', 'Scheduled', 'Closed'].map((s) => `<span>${pill(s)}</span>`).join('') +
      '<span><span class="wait__track" style="width:40px;display:inline-block"><span class="wait__fill" style="display:block;width:60%"></span></span> wait time</span>';
    const maxWait = Math.max(30, ...lifts.map((l) => l.waitMinutes || 0));
    const groups = ['Whistler', 'Blackcomb', 'Other'].map((mtn) => ({ mtn, lifts: lifts.filter((l) => l.mountain === mtn) })).filter((g) => g.lifts.length);
    // Fold small "Other" group (learning-area lifts) into Whistler's column visually.
    $('#lift-cols').innerHTML = groups.filter((g) => g.mtn !== 'Other').map((g) => {
      const extra = g.mtn === 'Whistler' ? (groups.find((x) => x.mtn === 'Other')?.lifts || []) : [];
      const list = [...g.lifts, ...extra];
      const st = liftStats(list);
      return `<div>
        <div class="mtn-head"><h3>${esc(g.mtn)}</h3><span class="muted small">${st.open} of ${st.total} open</span></div>
        ${list.map((l) => {
          const w = l.status === 'Open' && isNum(l.waitMinutes) ? l.waitMinutes : null;
          const hours = l.openTime && l.closeTime ? `${fmt.hhmm(l.openTime)} – ${fmt.hhmm(l.closeTime)}` : '';
          const tipHtml = `<b>${esc(l.name)}</b><br>${esc(l.status)}${hours ? ` · ${esc(hours)}` : ''}${w !== null ? `<br>Wait: <b>${w} min</b>` : ''}${l.type ? `<br>${esc(l.type)}${l.capacity ? ` · ${l.capacity} per chair/cabin` : ''}` : ''}`;
          return `<div class="lift" data-tip="${esc(tipHtml)}">
            ${pill(l.status)}
            <div><div class="lift__name">${esc(l.name.replace(/\s+/g, ' '))}</div><div class="lift__hours">${esc(hours)}${l.type ? ` · ${esc(l.type)}` : ''}</div></div>
            <div class="wait">${w !== null
              ? `<div class="wait__track"><div class="wait__fill" style="width:${Math.max(2, (w / maxWait) * 100)}%"></div></div><div class="wait__val"><b>${w}</b> min</div>`
              : `<div></div><div class="wait__val">—</div>`}</div>
          </div>`;
        }).join('')}
      </div>`;
    }).join('');
  }

  /* -------------------------------------------------------------- terrain */
  function renderTerrainSummary() {
    const trails = allTrails();
    const t = state.data?.terrain;
    if (!trails.length) { $('#terrain-summary').innerHTML = '<p class="skeleton">No terrain data.</p>'; return; }
    $('#terrain-meta').textContent = t?.scrapedAt ? `scraped ${fmt.ago(t.scrapedAt)}` : '';
    $('#terrain-summary').innerHTML = ['Whistler', 'Blackcomb'].map((mtn) => {
      const list = trails.filter((x) => x.mountain === mtn);
      const row = (labelHtml, sub, cls = '') => {
        const open = sub.filter((x) => x.open).length;
        const frac = sub.length ? open / sub.length : 0;
        return `<div class="diffrow ${cls}" data-tip="${esc(`<b>${open}</b> of ${sub.length} open · <b>${sub.filter((x) => x.groomed).length}</b> groomed`)}">
          <span class="diffrow__label">${labelHtml}</span>
          <span class="diffbar" role="img" aria-label="${Math.round(frac * 100)}% open"><span style="width:${frac * 100}%"></span></span>
          <span class="diffrow__val"><b>${open}</b> / ${sub.length}</span></div>`;
      };
      const groomed = list.filter((x) => x.groomed).length;
      return `<div>
        <div class="mtn-head"><h3>${esc(mtn)}</h3><span class="muted small">${groomed} runs groomed</span></div>
        ${DIFFS.map((d) => { const sub = list.filter((x) => x.difficulty === d.key); return sub.length ? row(`${DIFF_SVG[d.key]} ${esc(d.label)}`, sub) : ''; }).join('')}
        ${row('All runs', list, 'diffrow--total')}
      </div>`;
    }).join('');

    // Filters setup (area list + difficulty chips).
    const areaSel = $('#run-area');
    const current = areaSel.value;
    const areas = [...new Set(trails.map((x) => x.area))].sort();
    areaSel.innerHTML = '<option value="">All areas</option>' + areas.map((a) => `<option ${a === current ? 'selected' : ''}>${esc(a)}</option>`).join('');
    $('#run-diff').innerHTML = DIFFS.map((d) => `<button type="button" class="chip" data-diff="${d.key}" aria-pressed="${state.runFilter.diffs.has(d.key)}">${DIFF_SVG[d.key]}${esc(d.label)}</button>`).join('');
  }

  function renderRuns() {
    const f = state.runFilter;
    const q = f.q.trim().toLowerCase();
    const order = Object.fromEntries(DIFFS.map((d, i) => [d.key, i]));
    const rows = allTrails()
      .filter((x) => (!f.mountain || x.mountain === f.mountain) && (!f.area || x.area === f.area) &&
        (!f.diffs.size || f.diffs.has(x.difficulty)) && (!f.open || x.open) && (!f.groomed || x.groomed) &&
        (!q || x.name.toLowerCase().includes(q) || x.area.toLowerCase().includes(q)))
      .sort((a, b) => a.mountain.localeCompare(b.mountain) || a.area.localeCompare(b.area) || (order[a.difficulty] ?? 9) - (order[b.difficulty] ?? 9) || a.name.localeCompare(b.name));
    $('#run-count').textContent = `${rows.length} runs`;
    $('#run-body').innerHTML = rows.map((x) => `<tr class="${x.open ? '' : 'closed'}">
        <td><div class="runname"><span title="${esc(diffLabel(x.difficulty))}">${DIFF_SVG[x.difficulty] || DIFF_SVG.other}</span><span>${esc(x.name)}${x.info ? `<span class="tag">${esc(x.info)}</span>` : ''}</span></div></td>
        <td class="muted">${esc(x.area)}</td>
        <td>${x.open ? pill('Open') : pill('Closed')}</td>
        <td>${x.groomed ? '<span class="groomed">✓ Groomed</span>' : '<span class="muted">—</span>'}</td>
      </tr>`).join('') || '<tr><td colspan="4" class="muted">No runs match these filters.</td></tr>';
  }

  $('#run-search').addEventListener('input', (e) => { state.runFilter.q = e.target.value; renderRuns(); });
  $('#run-mountain').addEventListener('change', (e) => { state.runFilter.mountain = e.target.value; renderRuns(); });
  $('#run-area').addEventListener('change', (e) => { state.runFilter.area = e.target.value; renderRuns(); });
  $('#run-open').addEventListener('change', (e) => { state.runFilter.open = e.target.checked; renderRuns(); });
  $('#run-groomed').addEventListener('change', (e) => { state.runFilter.groomed = e.target.checked; renderRuns(); });
  $('#run-diff').addEventListener('click', (e) => {
    const b = e.target.closest('[data-diff]');
    if (!b) return;
    const k = b.dataset.diff, set = state.runFilter.diffs;
    set.has(k) ? set.delete(k) : set.add(k);
    b.setAttribute('aria-pressed', set.has(k));
    renderRuns();
  });

  /* ------------------------------------------------------------ avalanche */
  async function loadAvalanche() {
    try {
      const res = await fetch(AV_URL);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      state.avalanche = await res.json();
    } catch (err) {
      state.avalanche = { error: err.message };
    }
    renderAvalanche();
  }
  function renderAvalanche() {
    const a = state.avalanche, body = $('#av-body');
    if (!a) return;
    if (a.error || !a.report) {
      body.innerHTML = `<p class="error">Couldn't load the avalanche forecast (${esc(a.error || 'no report')}). <a href="https://avalanche.ca/map">Check avalanche.ca</a>.</p>`;
      return;
    }
    const r = a.report;
    $('#av-meta').innerHTML = `${esc(r.title || '')} · issued ${esc(fmt.dateTime(r.dateIssued))}`;
    const bands = [['alp', 'Alpine'], ['tln', 'Treeline'], ['btl', 'Below treeline']];
    const days = r.dangerRatings || [];
    const cell = (rt) => {
      const v = (rt?.rating?.value || 'none').replace(/[^a-z]/gi, '').toLowerCase();
      return `<td class="dr-${esc(v)}">${esc(rt?.rating?.display || 'No rating')}</td>`;
    };
    const fig = (p) => (p.factors || []).filter((f) => f.graphic?.url).map((f) => `<img src="${esc(f.graphic.url)}" alt="${esc(f.type?.display || '')}: ${esc((f.graphic.alt || '').trim())}" title="${esc(f.type?.display || '')}: ${esc((f.graphic.alt || '').trim())}" loading="lazy">`).join('');
    body.innerHTML = `<div class="av-grid">
      <div>
        <table class="danger">
          <thead><tr><th></th>${days.map((d) => `<th scope="col">${esc(d.date?.display || '')}</th>`).join('')}</tr></thead>
          <tbody>${bands.map(([k, label]) => `<tr><th scope="row">${label}</th>${days.map((d) => cell(d.ratings?.[k])).join('')}</tr>`).join('')}</tbody>
        </table>
        ${r.confidence?.rating ? `<p class="small muted">Confidence: <strong>${esc(r.confidence.rating.display)}</strong></p>` : ''}
        <div class="av-high">${sanitize(r.highlights)}</div>
        <p class="small"><a href="${esc(a.url || 'https://avalanche.ca/map')}" target="_blank" rel="noopener">Full forecast on avalanche.ca →</a></p>
      </div>
      <div>
        <h3 class="subhead" style="margin-top:0">Avalanche problems</h3>
        <div class="problems">${(r.problems || []).map((p) => `<div class="problem"><h4>${esc(p.type?.display || 'Problem')}</h4>${sanitize(p.comment)}<div class="problem__figs">${fig(p)}</div></div>`).join('') || '<p class="muted">No problems listed.</p>'}</div>
      </div>
    </div>`;
  }

  /* ---------------------------------------------------------------- roads */
  async function loadRoads() {
    try {
      const res = await fetch(ROADS_URL);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      state.roads = await res.json();
    } catch (err) {
      state.roads = { error: err.message };
    }
    renderRoads();
  }
  function renderRoads() {
    const r = state.roads, body = $('#road-body');
    if (!r) return;
    if (r.error) { body.innerHTML = `<p class="error">Couldn't load DriveBC events (${esc(r.error)}). <a href="https://www.drivebc.ca/">Check drivebc.ca</a>.</p>`; return; }
    const sevRank = { CLOSURE: 0, MAJOR: 1, MODERATE: 2, MINOR: 3, UNKNOWN: 4 };
    const events = (r.events || []).filter(ROAD_RELEVANT)
      .map((e) => ({ ...e, sev: (e.roads || []).some((x) => /closed/i.test(x.state || '')) ? 'CLOSURE' : (e.severity || 'UNKNOWN') }))
      .sort((a, b) => (sevRank[a.sev] ?? 5) - (sevRank[b.sev] ?? 5) || new Date(b.updated) - new Date(a.updated));
    if (!events.length) { body.innerHTML = '<p class="allclear">✓ No active DriveBC events on the Sea-to-Sky corridor.</p>'; return; }
    body.innerHTML = events.map((e) => `<div class="road">
        <span class="sev sev--${esc(e.sev)}">${esc(e.sev)}</span>
        <div><span class="road__title">${esc((e.roads || []).map((x) => x.name).filter(Boolean).join(', ') || 'Road')} · ${esc((e.event_type || '').replace(/_/g, ' ').toLowerCase())}</span>
          <span class="muted small"> · updated ${esc(fmt.dateTime(e.updated))}</span></div>
        <div class="road__desc">${esc(e.description || e.headline || '')}</div>
      </div>`).join('');
  }

  /* ---------------------------------------------------------------- data */
  async function loadData() {
    try {
      const res = await fetch(`${DATA_URL}?t=${Date.now()}`, { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      state.data = await res.json();
    } catch (err) {
      if (!state.data) {
        $('#banner').innerHTML = `⚠️ Couldn't load conditions data (${esc(err.message)}). Run <code>npm run scrape</code> or wait for the next scheduled update.`;
        $('#banner').hidden = false;
      }
      return;
    }
    renderAll();
  }

  function renderAll() {
    renderHeader();
    renderNotices();
    renderKPIs();
    renderWeather();
    renderLifts();
    renderTerrainSummary();
    renderRuns();
  }

  /* -------------------------------------------------------------- chrome */
  function setUnits(u) {
    state.units = u;
    localStorage.setItem('wb-units', u);
    document.querySelectorAll('[data-units]').forEach((b) => b.setAttribute('aria-pressed', b.dataset.units === u));
    if (state.data) { renderKPIs(); renderWeather(); renderTerrainSummary(); }
  }
  document.querySelectorAll('[data-units]').forEach((b) => b.addEventListener('click', () => setUnits(b.dataset.units)));

  const savedTheme = localStorage.getItem('wb-theme');
  if (savedTheme) document.documentElement.dataset.theme = savedTheme;
  $('#theme').addEventListener('click', () => {
    const dark = document.documentElement.dataset.theme
      ? document.documentElement.dataset.theme === 'dark'
      : matchMedia('(prefers-color-scheme: dark)').matches;
    const next = dark ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    localStorage.setItem('wb-theme', next);
  });

  $('#refresh').addEventListener('click', async () => {
    const b = $('#refresh');
    b.innerHTML = '<span class="spin">↻</span> Refreshing';
    b.disabled = true;
    refreshCams();
    await Promise.all([loadData(), loadAvalanche(), loadRoads()]);
    b.innerHTML = '↻ Refresh';
    b.disabled = false;
  });

  /* ---------------------------------------------------------------- boot */
  setUnits(state.units);
  renderCams();
  loadData();
  loadAvalanche();
  loadRoads();
  setInterval(loadData, REFRESH.data);
  setInterval(refreshCams, REFRESH.cams);
  setInterval(() => { loadAvalanche(); loadRoads(); }, REFRESH.external);
  setInterval(renderHeader, 60e3);
  let resizeT;
  let lastW = innerWidth;
  addEventListener('resize', () => {
    clearTimeout(resizeT);
    resizeT = setTimeout(() => { if (innerWidth !== lastW && state.data) { lastW = innerWidth; renderWeather(); } }, 200);
  });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { loadData(); refreshCams(); } });
})();
