/* Kenya censorship monitor dashboard. No dependencies; renders SVG from /api/monitor. */
(() => {
  'use strict';

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const EXPLORER = 'https://explorer.ooni.org/';
  const $ = (id) => document.getElementById(id);
  const tooltip = $('tooltip');

  // ---------- formatting ----------
  const nf = new Intl.NumberFormat('en-US');
  const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });
  const fmtInt = (n) => (n === null || n === undefined ? '–' : nf.format(n));
  const fmtAxis = (n) => (n >= 10000 ? compact.format(n) : nf.format(Math.round(n)));
  const fmtPct = (r, digits = 1) => (r === null || r === undefined ? '–' : `${(r * 100).toFixed(digits)}%`);
  const fmtDay = (day, withYear = false) =>
    new Date(`${day}T00:00:00Z`).toLocaleDateString('en-GB', {
      day: 'numeric',
      month: 'short',
      ...(withYear ? { year: 'numeric' } : {}),
      timeZone: 'UTC',
    });
  const REASONS = {
    spike: 'Flagged: spike',
    normal: 'Normal',
    low_coverage: 'Too few measurements',
    insufficient_history: 'Not enough history',
  };

  // ---------- DOM helpers (text always via textContent) ----------
  function el(tag, attrs = {}, text) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
    if (text !== undefined) node.textContent = text;
    return node;
  }
  function svg(tag, attrs = {}, text) {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
    if (text !== undefined) node.textContent = text;
    return node;
  }
  const safeExplorerUrl = (url) => (typeof url === 'string' && url.startsWith(EXPLORER) ? url : null);

  // ---------- tooltip ----------
  function showTooltip(x, y, day, rows, flag) {
    tooltip.replaceChildren();
    tooltip.append(el('div', { class: 'tt-day' }, fmtDay(day, true)));
    for (const r of rows) {
      const row = el('div', { class: 'tt-row' });
      if (r.key) {
        const key = svg('svg', { width: 14, height: 8, 'aria-hidden': 'true' });
        key.append(svg('line', { x1: 1, y1: 4, x2: 13, y2: 4, class: r.key }));
        row.append(key);
      }
      row.append(el('span', { class: 'tt-value' }, r.value), el('span', { class: 'tt-label' }, r.label));
      tooltip.append(row);
    }
    if (flag) tooltip.append(el('div', { class: 'tt-flag' }, flag));
    tooltip.hidden = false;
    const pad = 14;
    const { width, height } = tooltip.getBoundingClientRect();
    const left = x + pad + width > window.innerWidth ? x - pad - width : x + pad;
    const top = Math.min(Math.max(8, y - height / 2), window.innerHeight - height - 8);
    tooltip.style.left = `${Math.max(8, left)}px`;
    tooltip.style.top = `${top}px`;
  }
  const hideTooltip = () => {
    tooltip.hidden = true;
  };

  /** Clean upper bound for an axis. */
  function niceMax(v) {
    if (!(v > 0)) return 1;
    const exp = 10 ** Math.floor(Math.log10(v));
    for (const m of [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) if (m * exp >= v) return m * exp;
    return 10 * exp;
  }

  /** Path through points, breaking wherever a value is null. */
  function linePath(points) {
    let d = '';
    let pen = false;
    for (const p of points) {
      if (p === null) {
        pen = false;
        continue;
      }
      d += `${pen ? 'L' : 'M'}${p[0].toFixed(1)},${p[1].toFixed(1)}`;
      pen = true;
    }
    return d;
  }

  /** Transparent overlay that maps pointer x to the nearest day and draws a crosshair. */
  function addCrosshair(root, { left, right, top, bottom, n, xAt, onDay }) {
    const line = svg('line', { class: 'crosshair', y1: top, y2: bottom, x1: 0, x2: 0, visibility: 'hidden' });
    const overlay = svg('rect', { x: left, y: top, width: Math.max(1, right - left), height: bottom - top, fill: 'transparent' });
    root.append(line, overlay);
    const toIndex = (evt) => {
      const box = root.getBoundingClientRect();
      const vb = root.viewBox.baseVal;
      const x = ((evt.clientX - box.left) / box.width) * vb.width;
      return Math.max(0, Math.min(n - 1, Math.round(((x - left) / Math.max(1, right - left)) * (n - 1))));
    };
    overlay.addEventListener('pointermove', (evt) => {
      const i = toIndex(evt);
      line.setAttribute('x1', xAt(i));
      line.setAttribute('x2', xAt(i));
      line.setAttribute('visibility', 'visible');
      onDay(i, evt.clientX, evt.clientY);
    });
    overlay.addEventListener('pointerleave', () => {
      line.setAttribute('visibility', 'hidden');
      hideTooltip();
    });
  }

  // ---------- anomaly-rate sparkline (one network, or a country-wide Tor test) ----------
  function sparkline(series, label) {
    const W = 520;
    const H = 64;
    const L = 40;
    const R = 8;
    const T = 6;
    const B = 58;
    const n = series.length;
    const evaluated = (d) => d.anomalyRate !== null && (d.reason === 'normal' || d.reason === 'spike');
    const yMax = niceMax(
      Math.max(0, ...series.filter(evaluated).map((d) => Math.max(d.anomalyRate, d.baselineMedian ?? 0)))
    );
    const xAt = (i) => (n <= 1 ? (L + W - R) / 2 : L + (i * (W - L - R)) / (n - 1));
    const yAt = (v) => B - (v / yMax) * (B - T);

    const root = svg('svg', {
      class: 'spark',
      viewBox: `0 0 ${W} ${H}`,
      role: 'img',
      'aria-label': `${label}: daily anomaly rate, ${series.filter((d) => d.flagged).length} flagged days. Data table below.`,
    });
    root.append(
      svg('line', { class: 'grid-line', x1: L, x2: W - R, y1: T, y2: T }),
      svg('line', { class: 'base-line', x1: L, x2: W - R, y1: B, y2: B }),
      svg('text', { class: 'spark-axis', x: L - 6, y: T + 4, 'text-anchor': 'end' }, fmtPct(yMax, Number.isInteger(Math.round(yMax * 1e6) / 1e4) ? 0 : 1)),
      svg('text', { class: 'spark-axis', x: L - 6, y: B + 3, 'text-anchor': 'end' }, '0%')
    );
    const medians = series.map((d, i) => (evaluated(d) && d.baselineMedian !== null ? [xAt(i), yAt(d.baselineMedian)] : null));
    root.append(svg('path', { class: 'median-line', d: linePath(medians), fill: 'none' }));
    const rates = series.map((d, i) => (evaluated(d) ? [xAt(i), yAt(d.anomalyRate)] : null));
    root.append(svg('path', { class: 'series-line', d: linePath(rates) }));
    // A day with no evaluated neighbour draws no line segment: show it as a dot.
    rates.forEach((p, i) => {
      if (p && !rates[i - 1] && !rates[i + 1] && !series[i].flagged) {
        root.append(svg('circle', { class: 'end-dot', cx: p[0], cy: p[1], r: 4 }));
      }
    });

    addCrosshair(root, {
      left: L,
      right: W - R,
      top: T,
      bottom: B,
      n,
      xAt,
      onDay: (i, cx, cy) => {
        const d = series[i];
        const rows = [
          { key: 'k-line', value: fmtPct(d.anomalyRate), label: 'anomaly rate' },
          { value: fmtInt(d.measurements), label: 'measurements' },
        ];
        if (d.baselineMedian !== null) rows.push({ key: 'k-base', value: fmtPct(d.baselineMedian), label: 'baseline median' });
        if (d.robustZ !== null) rows.push({ value: d.robustZ.toFixed(1), label: 'robust z' });
        showTooltip(cx, cy, d.day, rows, d.flagged ? 'Flagged spike: click the marker for OONI Explorer' : REASONS[d.reason]);
      },
    });

    // Flags on top of the overlay so they stay clickable and focusable.
    series.forEach((d, i) => {
      if (!d.flagged) return;
      const href = safeExplorerUrl(d.explorerUrl);
      const x = xAt(i);
      const y = yAt(d.anomalyRate ?? 0);
      const text = `${label}, ${fmtDay(d.day, true)}: anomaly rate ${fmtPct(d.anomalyRate)} of ${fmtInt(d.measurements)} measurements`;
      const group = href
        ? svg('a', { class: 'flag', href, target: '_blank', rel: 'noopener noreferrer', 'aria-label': `${text}. Open in OONI Explorer` })
        : svg('g', { class: 'flag' });
      group.append(svg('circle', { class: 'flag-hit', cx: x, cy: y, r: 12 }), svg('circle', { class: 'flag-dot', cx: x, cy: y, r: 4 }));
      const show = (cx, cy) =>
        showTooltip(cx, cy, d.day, [
          { key: 'k-line', value: fmtPct(d.anomalyRate), label: 'anomaly rate' },
          { value: fmtInt(d.measurements), label: 'measurements' },
          { key: 'k-base', value: fmtPct(d.baselineMedian), label: 'baseline median' },
          { value: d.robustZ === null ? '∞' : d.robustZ.toFixed(1), label: 'robust z' },
        ], 'Flagged spike: open in OONI Explorer');
      group.addEventListener('pointerenter', (e) => show(e.clientX, e.clientY));
      group.addEventListener('pointerleave', hideTooltip);
      group.addEventListener('focus', () => {
        const r = group.getBoundingClientRect();
        show(r.right, r.top + r.height / 2);
      });
      group.addEventListener('blur', hideTooltip);
      root.append(group);
    });
    return root;
  }

  function dataTable(series) {
    const table = el('table', { class: 'data' });
    const head = el('tr');
    for (const h of ['Day', 'Measurements', 'Anomalies', 'Confirmed', 'Anomaly rate', 'Baseline', 'Robust z', 'Result']) head.append(el('th', { scope: 'col' }, h));
    table.append(el('thead')).append(head);
    const body = el('tbody');
    for (const d of series) {
      const tr = el('tr');
      const z = d.robustZ === null ? (d.flagged ? '∞' : '–') : d.robustZ.toFixed(2);
      for (const v of [d.day, fmtInt(d.measurements), fmtInt(d.anomalies), fmtInt(d.confirmed), fmtPct(d.anomalyRate), fmtPct(d.baselineMedian), z]) tr.append(el('td', {}, v));
      const result = el('td');
      const href = d.flagged ? safeExplorerUrl(d.explorerUrl) : null;
      if (href) result.append(el('a', { href, target: '_blank', rel: 'noopener noreferrer' }, REASONS[d.reason]));
      else result.textContent = REASONS[d.reason];
      tr.append(result);
      body.append(tr);
    }
    table.append(body);
    return table;
  }

  function latestEvaluated(series) {
    for (let i = series.length - 1; i >= 0; i--) if (series[i].measurements > 0) return series[i];
    return null;
  }

  function seriesRow({ name, series, blocked }) {
    const row = el('div', { class: 'row' });
    const nameCell = el('div');
    const measurements = series.reduce((sum, d) => sum + d.measurements, 0);
    const evaluatedDays = series.filter((d) => d.reason === 'normal' || d.reason === 'spike').length;
    nameCell.append(
      el('div', { class: 'row-name' }, name),
      el('div', { class: 'row-meta' }, `${fmtInt(measurements)} measurements`),
      el('div', { class: 'row-meta' }, `${evaluatedDays} of ${series.length} days evaluated`)
    );

    const sparkCell = el('div', { class: 'spark-cell' });
    sparkCell.append(sparkline(series, name));

    const latest = latestEvaluated(series);
    const latestCell = el('div', { class: 'row-latest' });
    if (latest) {
      latestCell.append(el('span', { class: 'rate' }, fmtPct(latest.anomalyRate)));
      latestCell.append(el('span', { class: 'meas' }, `of ${fmtInt(latest.measurements)} on ${fmtDay(latest.day)}`));
    } else {
      latestCell.append(el('span', { class: 'meas' }, 'no measurements'));
    }

    const flags = series.filter((d) => d.flagged).length;
    const flagCell = el('div', { class: 'row-flags', title: 'Flagged days in range' }, String(flags));

    const extra = el('details', { class: 'extra' });
    const parts = ['Daily data'];
    if (blocked && blocked.length) parts.push(`${blocked.length} confirmed blocked URL${blocked.length > 1 ? 's' : ''}`);
    extra.append(el('summary', {}, parts.join(' · ')));
    extra.addEventListener('toggle', () => {
      if (!extra.open || extra.dataset.rendered) return;
      extra.dataset.rendered = '1';
      if (blocked && blocked.length) {
        extra.append(el('div', {}, 'Confirmed blocked by OONI (text only; not linked):'));
        const ul = el('ul');
        for (const b of blocked) {
          const li = el('li');
          li.append(el('span', { class: 'url' }, b.input), document.createTextNode(` · ${b.count}× · last ${fmtDay(b.lastSeen, true)} · `));
          const href = safeExplorerUrl(b.explorerUrl);
          if (href) li.append(el('a', { href, target: '_blank', rel: 'noopener noreferrer' }, 'measurement'));
          ul.append(li);
        }
        extra.append(ul);
      }
      extra.append(dataTable(series));
    });

    row.append(nameCell, sparkCell, latestCell, flagCell, extra);
    return row;
  }

  // ---------- Tor users: small multiples, one series each (no shared y-axis) ----------
  function usersChart({ title, note, points, band }) {
    const wrap = el('div', { class: 'mini' });
    const valid = points.filter((p) => p.users !== null);
    const last = valid[valid.length - 1];
    const summary = last ? `${fmtInt(last.users)} on ${fmtDay(last.day)} · ${note}` : `no data · ${note}`;
    wrap.append(el('h3', {}, title), el('p', { class: 'mini-note' }, summary));

    const W = 300;
    const H = 120;
    const L = 40;
    const R = 10;
    const T = 8;
    const B = 100;
    const n = points.length;
    const maxV = niceMax(Math.max(0, ...points.map((p) => (band ? p.high ?? p.users ?? 0 : p.users ?? 0))));
    const xAt = (i) => (n <= 1 ? (L + W - R) / 2 : L + (i * (W - L - R)) / (n - 1));
    const yAt = (v) => B - (v / maxV) * (B - T);
    const root = svg('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': `${title}: ${summary}. Data table below.` });

    for (const v of [0, maxV / 2, maxV]) {
      root.append(svg('line', { class: v === 0 ? 'base-line' : 'grid-line', x1: L, x2: W - R, y1: yAt(v), y2: yAt(v) }));
      root.append(svg('text', { class: 'chart-text', x: L - 6, y: yAt(v) + 3, 'text-anchor': 'end' }, fmtAxis(v)));
    }
    if (n > 0) {
      root.append(svg('text', { class: 'chart-text', x: L, y: H - 4 }, fmtDay(points[0].day)));
      root.append(svg('text', { class: 'chart-text', x: W - R, y: H - 4, 'text-anchor': 'end' }, fmtDay(points[n - 1].day)));
    }
    if (band) {
      // Range band: one closed path per run of days that have both bounds.
      let run = [];
      const flush = () => {
        if (run.length > 1) {
          const top = run.map((p) => `${xAt(p.i).toFixed(1)},${yAt(p.high).toFixed(1)}`);
          const bottom = run.slice().reverse().map((p) => `${xAt(p.i).toFixed(1)},${yAt(p.low).toFixed(1)}`);
          root.append(svg('path', { class: 'series-band', d: `M${top.join('L')}L${bottom.join('L')}Z` }));
        }
        run = [];
      };
      points.forEach((p, i) => (p.low !== null && p.high !== null ? run.push({ i, low: p.low, high: p.high }) : flush()));
      flush();
    }
    root.append(svg('path', { class: 'series-line', d: linePath(points.map((p, i) => (p.users === null ? null : [xAt(i), yAt(p.users)]))) }));
    if (last) {
      const i = points.indexOf(last);
      root.append(svg('circle', { class: 'end-dot', cx: xAt(i), cy: yAt(last.users), r: 4 }));
    }
    addCrosshair(root, {
      left: L,
      right: W - R,
      top: T,
      bottom: B,
      n,
      xAt,
      onDay: (i, cx, cy) => {
        const p = points[i];
        const rows = [{ key: 'k-line', value: p.users === null ? 'not yet published' : fmtInt(p.users), label: band ? 'users (midpoint)' : 'users' }];
        if (band && p.low !== null) rows.push({ value: `${fmtInt(p.low)}–${fmtInt(p.high)}`, label: 'estimated range' });
        showTooltip(cx, cy, p.day, rows);
      },
    });
    wrap.append(root);
    return wrap;
  }

  function usersTable(users) {
    const details = el('details', { class: 'extra' });
    details.append(el('summary', {}, 'Tor users data table'));
    details.addEventListener('toggle', () => {
      if (!details.open || details.dataset.rendered) return;
      details.dataset.rendered = '1';
      const table = el('table', { class: 'data' });
      const head = el('tr');
      for (const h of ['Day', 'Relay users', 'Bridge users', 'Snowflake (KE)', 'Snowflake range', 'Snowflake (global)']) head.append(el('th', { scope: 'col' }, h));
      table.append(el('thead')).append(head);
      const body = el('tbody');
      users.relay.forEach((r, i) => {
        const s = users.snowflake[i];
        const tr = el('tr');
        for (const v of [r.day, fmtInt(r.users), fmtInt(users.bridge[i].users), fmtInt(s.users), s.low === null ? '–' : `${fmtInt(s.low)}–${fmtInt(s.high)}`, fmtInt(users.snowflakeGlobal[i].users)]) tr.append(el('td', {}, v));
        body.append(tr);
      });
      table.append(body);
      details.append(table);
    });
    return details;
  }

  // ---------- page ----------
  function render(data) {
    $('range-label').textContent = `Showing ${fmtDay(data.from, true)} – ${fmtDay(data.to, true)} (UTC).`;

    const flagged = data.networks.reduce((s, n) => s + n.flaggedDays, 0);
    const blocked = new Set(data.networks.flatMap((n) => n.confirmedBlocking.map((b) => b.input)));
    $('tile-networks').textContent = fmtInt(data.networks.length);
    $('tile-networks-note').textContent = data.omittedNetworks > 0 ? `busiest by measurements; ${data.omittedNetworks} smaller not shown` : 'all networks with measurements';
    $('tile-flags').textContent = fmtInt(flagged);
    $('tile-confirmed').textContent = fmtInt(blocked.size);
    const relay = data.tor.users.relay.filter((r) => r.users !== null).pop();
    $('tile-tor').textContent = relay ? fmtInt(relay.users) : '–';
    $('tile-tor-note').textContent = relay ? `on ${fmtDay(relay.day, true)} (Tor Metrics estimate)` : 'no data yet';

    const u = data.tor.users;
    $('tor-users').replaceChildren(
      usersChart({ title: 'Tor users via relays', note: 'direct connections', points: u.relay }),
      usersChart({ title: 'Tor users via bridges', note: 'all bridge types', points: u.bridge }),
      usersChart({ title: 'Snowflake users in Kenya', note: 'band: estimated range', points: u.snowflake, band: true }),
      usersChart({ title: 'Snowflake users worldwide', note: 'for comparison', points: u.snowflakeGlobal })
    );
    $('tor-users-table').replaceChildren(usersTable(u));

    const r = data.tor.reachability;
    $('tor-reachability').replaceChildren(
      seriesRow({ name: 'Tor (tor)', series: r.tor.series }),
      seriesRow({ name: 'Tor via Snowflake (torsf)', series: r.torsf.series })
    );

    const rows = data.networks.map((n) =>
      seriesRow({ name: n.label, series: n.series, blocked: n.confirmedBlocking })
    );
    $('networks').replaceChildren(...(rows.length ? rows : [el('p', { class: 'row-meta' }, 'No OONI website measurements in this range yet.')]));

    $('p-baseline').textContent = data.params.baselineDays;
    $('p-z').textContent = data.params.zThreshold;
    $('p-min').textContent = data.params.minMeasurements;
    const sources = $('sources');
    sources.replaceChildren();
    data.sources.forEach((s, i) => {
      if (i > 0) sources.append(document.createTextNode(', '));
      if (/^https:\/\/(explorer\.ooni\.org|api\.ooni\.io|metrics\.torproject\.org)\//.test(s.url)) {
        sources.append(el('a', { href: s.url, rel: 'noopener noreferrer' }, s.name));
      } else sources.append(document.createTextNode(s.name));
    });
  }

  let current = 0;
  async function load(days) {
    const ticket = ++current;
    $('content').classList.add('loading');
    $('status').textContent = '';
    try {
      const res = await fetch(`/api/monitor?days=${days}`, { headers: { Accept: 'application/json' } });
      const body = await res.json().catch(() => ({}));
      if (ticket !== current) return;
      if (!res.ok) {
        const hint = res.status === 503 && /not configured/.test(body.error || '')
          ? ' Start PostgreSQL and run the ingestor (see README: Setup).'
          : '';
        $('status').textContent = `Could not load monitor data: ${body.error || `HTTP ${res.status}`}.${hint}`;
        return;
      }
      render(body);
    } catch (err) {
      if (ticket === current) $('status').textContent = 'Could not reach the gateway.';
    } finally {
      if (ticket === current) $('content').classList.remove('loading');
    }
  }

  function selectDays(days, push) {
    for (const b of document.querySelectorAll('.segmented button')) {
      b.setAttribute('aria-checked', String(Number(b.dataset.days) === days));
    }
    if (push) {
      const url = new URL(window.location.href);
      url.searchParams.set('days', String(days));
      history.replaceState(null, '', url);
    }
    load(days);
  }

  document.querySelector('.segmented').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-days]');
    if (b) selectDays(Number(b.dataset.days), true);
  });
  window.addEventListener('scroll', hideTooltip, { passive: true });

  const requested = Number(new URLSearchParams(window.location.search).get('days'));
  selectDays([30, 90, 180, 365].includes(requested) ? requested : 90, false);
})();
