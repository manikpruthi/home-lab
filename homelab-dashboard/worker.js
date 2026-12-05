// ============================================================================
// HomeLab Health Dashboard - Cloudflare Worker
// ============================================================================
// Polls the Pi5 health API plus four Oracle VM health endpoints, stores the
// merged snapshot in D1, and renders a hub map (Pi5 in the centre, a spoke per
// VM, drive, VPN and the internet) with tap-to-open detail sheets.
// Shares its D1 database with the uptime-monitor Worker, which owns the
// 'ipv6_data' row rendered as the 24-hour IPv6 strip.
//
// Everything deployment-specific (URLs, credentials, webhook) comes from
// Worker variables/secrets, so this exact file is both the git copy and the
// copy pasted into the Cloudflare dashboard.
// ============================================================================

const VM_DEFS = [
  { id: 'vm1', name: 'VM1' },
  { id: 'vm2', name: 'VM2' },
  { id: 'vm3', name: 'VM3' },
  { id: 'vm4', name: 'VM4' }
];

const MUTE_CATEGORIES = ['global', 'compute', 'storage', 'network', 'services'];

// First matching rule wins; anything unmatched is a service alert.
const ALERT_RULES = [
  ['global', /\bhost unreachable\b/],
  ['network', /\b(tunnel|tailscale|dns|network|ipv[46]|vpn|wireguard)\b/],
  ['storage', /\b(disk|boot|inodes?|storage|usb|toshiba|wd|smart|read-only|filesystem)\b/],
  ['services', /\b(docker|containers?|services?)\b/],
  ['compute', /\b(temp|memory|ram|load|i\/o|oom|zombies?|throttl\w*|steal|cpu|crash|shutdown)\b/]
];

const UNREACHABLE_ALERT = 'Host unreachable (fetch failed or timed out)';
const ONE_SHOT_ALERT = /ARM instance grabbed/i;  // notified once, never re-reminded

const FETCH_TIMEOUT_MS = 12000;
const STALE_MS = 20 * 60 * 1000;          // page load refreshes in background past this age
const REMIND_MS = 6 * 60 * 60 * 1000;     // Slack re-reminds about unchanged active alerts
const IPV6_WINDOW_S = 24 * 60 * 60;      // sparkline window; matches uptime-monitor's retention and the "24h" label
const IPV6_STALE_S = 15 * 60;            // uptime-monitor runs every 3 min, so 5 missed runs = stale

const JSON_HEADERS = {
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate'
};

// One poll at a time per isolate, so concurrent page loads don't stampede the hosts.
let inflightRefresh = null;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// Hosts without a configured URL are skipped entirely.
function getHosts(env) {
  return [
    { id: 'pi5', name: 'Pi5', url: env.PI5_HEALTH_URL || '', group: 'pi5' },
    ...VM_DEFS.map(vm => ({ ...vm, url: env[`${vm.id.toUpperCase()}_URL`] || '', group: 'vms' }))
  ].filter(h => h.url);
}

// Timing-safe Basic auth against ADMIN_USER / ADMIN_PASS Worker secrets.
function isAuthorized(request, env) {
  if (!env.ADMIN_USER || !env.ADMIN_PASS) return false;
  const header = request.headers.get('Authorization') || '';
  const expected = 'Basic ' + btoa(`${env.ADMIN_USER}:${env.ADMIN_PASS}`);
  let diff = header.length ^ expected.length;
  for (let i = 0; i < expected.length; i++) diff |= (header.charCodeAt(i) || 0) ^ expected.charCodeAt(i);
  return diff === 0;
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

function escapeHtml(v) {
  return String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function categorizeAlert(text) {
  const a = String(text).toLowerCase();
  for (const [cat, re] of ALERT_RULES) if (re.test(a)) return cat;
  return 'services';
}

async function readStore(env, keys) {
  const out = {};
  try {
    const { results } = await env.HEALTH_DB
      .prepare(`SELECT key, value FROM store WHERE key IN (${keys.map(() => '?').join(',')})`)
      .bind(...keys)
      .all();
    for (const row of results || []) {
      try { out[row.key] = JSON.parse(row.value); } catch (err) { console.error(`D1 parse error (${row.key}):`, err); }
    }
  } catch (err) {
    console.error('D1 read error:', err);
  }
  return out;
}

async function writeStore(env, entries) {
  const stmt = env.HEALTH_DB.prepare(
    'INSERT INTO store (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  );
  try {
    await env.HEALTH_DB.batch(Object.entries(entries).map(([k, v]) => stmt.bind(k, JSON.stringify(v))));
  } catch (err) {
    console.error('D1 write error:', err);
  }
}

// Returns the parsed payload, or null on timeout / HTTP error / bad JSON / wrong shape.
async function fetchHealth(host, headers) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(host.url, { headers, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (!res.ok) {
        console.warn(`${host.name}: HTTP ${res.status}`);
        continue;
      }
      const body = await res.json();
      if (body && typeof body === 'object' && body.system) return body;
      console.warn(`${host.name}: payload missing 'system'`);
    } catch (err) {
      console.warn(`${host.name}: ${err.message}`);
    }
  }
  return null;
}

const appendTrend = (arr = [], val) => [...arr, parseFloat(val) || 0].slice(-5);

// `at` holds when each reading was taken (epoch seconds), so the page can say when a value was seen.
// Snapshots from before it existed have fewer times than readings; the page lines them up from the end.
function trendsFor(host, old, fresh, now) {
  const at = appendTrend(old.at, Math.round(new Date(now).getTime() / 1000));
  if (host.id === 'pi5') {
    return { temp: appendTrend(old.temp, fresh.system.temp), ram: appendTrend(old.ram, fresh.system.ram_pct), at };
  }
  return { steal: appendTrend(old.steal, fresh.system.cpu_steal), at };
}

// Average bytes/s through each WireGuard tunnel since the previous poll, from the
// cumulative rx/tx counters in health.sh's `network.tunnels`. A counter that went
// backwards (wg restarted) or a missing previous sample gives no rate.
function tunnelRates(old, fresh, now) {
  const prev = old?.network?.tunnels, cur = fresh?.network?.tunnels, prevAt = old?._meta?.fetched_at;
  if (!Array.isArray(prev) || !Array.isArray(cur) || !prevAt) return {};
  const dt = (new Date(now) - new Date(prevAt)) / 1000;
  if (!(dt > 0)) return {};
  const out = {};
  for (const t of cur) {
    const p = prev.find(x => x.name === t.name);
    if (!p) continue;
    const rx = t.rx_bytes - p.rx_bytes, tx = t.tx_bytes - p.tx_bytes;
    if (rx >= 0 && tx >= 0) out[t.name] = { rx_bps: Math.round(rx / dt), tx_bps: Math.round(tx / dt) };
  }
  return out;
}

// Average bytes/s for every cumulative counter in health.sh's `counters` map
// (drive sectors read/written, interface rx/tx), over the time since the previous
// poll. Counters that went backwards (reboot) are skipped. `_window_s` is the span.
function counterRates(old, fresh, now) {
  const prev = old?.counters, cur = fresh?.counters, prevAt = old?._meta?.fetched_at;
  if (!prev || !cur || typeof cur !== 'object' || !prevAt) return {};
  const dt = (new Date(now) - new Date(prevAt)) / 1000;
  if (!(dt > 0)) return {};
  const out = {};
  for (const [k, v] of Object.entries(cur)) {
    const d = v - prev[k];
    if (Number.isFinite(d) && d >= 0) out[k] = Math.round(d / dt);
  }
  return Object.keys(out).length ? { ...out, _window_s: Math.round(dt) } : {};
}

// fetched_at = last successful fetch; attempted_at = last try (success or not).
function mergeHost(host, old = {}, fresh, now) {
  if (fresh) {
    if (host.id === 'pi5') {
      fresh._tunnel_rates = tunnelRates(old, fresh, now);
      fresh._rates = counterRates(old, fresh, now);
    }
    fresh._trends = trendsFor(host, old._trends || {}, fresh, now);
    fresh._meta = { fetched_at: now, attempted_at: now };
    fresh._online = true;
    return fresh;
  }
  return { ...old, _meta: { ...(old._meta || {}), attempted_at: now }, _online: false };
}

// Flat alert list across hosts. An offline host contributes only its
// unreachable alert, never the stale alerts from its cached payload.
function collectAlerts(data, hosts, mutes) {
  const out = [];
  for (const host of hosts) {
    const h = data[host.id];
    if (!h || !h._meta) continue;
    const label = host.id === 'pi5' ? 'Pi5' : (h.hostname || host.name);
    const texts = h._online === false
      ? [UNREACHABLE_ALERT]
      : (host.id === 'pi5' ? h.summary?.active_alerts : h.active_alerts) || [];
    for (const raw of texts) {
      const text = String(raw);
      const cat = categorizeAlert(text);
      out.push({ hostId: host.id, host: label, text, cat, muted: !!mutes[cat] });
    }
  }
  return out;
}

// The uptime-monitor Worker's 'ipv6_data' row, trimmed to the sparkline window.
// Stale only when the row exists, so a setup without uptime-monitor shows no alert.
function ipv6Monitor(raw, nowS) {
  const doc = raw && typeof raw === 'object' ? raw : null;
  const history = (Array.isArray(doc?.history) ? doc.history : []).filter(h => h && h.time > nowS - IPV6_WINDOW_S);
  const lastCheck = Number.isFinite(doc?.last_check) ? doc.last_check : (doc?.history?.at(-1)?.time ?? null);
  return {
    state: doc?.state || 'unknown',
    since: Number.isFinite(doc?.since) ? doc.since : null,
    last_check: lastCheck,
    stale: !!doc && (!Number.isFinite(lastCheck) || nowS - lastCheck > IPV6_STALE_S),
    history
  };
}

const fmtAge = s => (s < 3600 ? `${Math.max(1, Math.round(s / 60))} min` : `${Math.floor(s / 3600)}h ${Math.round((s % 3600) / 60)}m`);

// Page-only alert for the Global Alerts card. Not part of collectAlerts, so the
// dashboard's Slack never duplicates the uptime-monitor's own IPv6 alerts.
function ipv6Alerts(mon, mutes, nowS) {
  let text = null;
  if (mon.stale) {
    text = Number.isFinite(mon.last_check)
      ? `IPv6 monitor stale (no check for ${fmtAge(nowS - mon.last_check)})`
      : 'IPv6 monitor stale (no checks recorded)';
  } else if (mon.state === 'down') {
    text = 'IPv6 unreachable from Cloudflare edge' + (Number.isFinite(mon.since) ? ` for ${fmtAge(nowS - mon.since)}` : '');
  }
  return text ? [{ host: 'Pi5', text, cat: 'network', muted: !!mutes.network }] : [];
}

// Omit changing readings while preserving numbered host, service, and network identifiers.
const alertRule = text => text.toLowerCase()
  .replace(/-?\d+(?:\.\d+)?(?=%|°c)/g, '#')
  .replace(/^(high zombie processes) \(\d+\)$/, '$1 (#)');
const alertKey = a => JSON.stringify([a.hostId, a.cat, alertRule(a.text)]);

function migrateAlertKey(key, label, alerts) {
  if (key.startsWith('[')) return key;
  const match = alerts.find(a => label.startsWith(a.host + ': ') &&
    alertRule(label.slice(a.host.length + 2)) === alertRule(a.text));
  return match ? alertKey(match) : key;
}

// Slack only on change (new / resolved) plus a periodic reminder for still-active alerts.
// Muting stops new alerts and reminders for a category, but an alert Slack already
// announced stays tracked: it is not reported as resolved just because it was muted,
// and its real resolution is still posted so it never stays open in Slack.
function buildSlackUpdate(alerts, prev = {}, nowMs) {
  const current = new Map(alerts.filter(a => !a.muted).map(a => [alertKey(a), `${a.host}: ${a.text}`]));
  const stillActive = new Set(alerts.map(alertKey));
  const previous = Object.fromEntries(Object.entries(prev.active || {}).map(([key, label]) =>
    [migrateAlertKey(key, label, alerts), label]));
  const carried = Object.entries(previous).filter(([k]) => !current.has(k) && stillActive.has(k));

  const added = [...current].filter(([k]) => !(k in previous)).map(([, label]) => label);
  const resolved = Object.entries(previous).filter(([k]) => !stillActive.has(k)).map(([, label]) => label);
  const reminders = [...current.values()].filter(label => !ONE_SHOT_ALERT.test(label));
  const remindDue = reminders.length > 0 && nowMs - (prev.last_sent || 0) >= REMIND_MS;

  const parts = [];
  if (added.length) parts.push('🚨 *New alerts*\n• ' + added.join('\n• '));
  if (resolved.length) parts.push('✅ *Resolved*\n• ' + resolved.join('\n• '));
  if (!added.length && !resolved.length && remindDue) parts.push(`⏰ *Still active (${reminders.length})*\n• ` + reminders.join('\n• '));
  else if (parts.length && current.size > added.length) parts.push(`_${current.size - added.length} other alert(s) still active_`);

  const message = parts.join('\n\n');
  return {
    message,
    state: { active: { ...Object.fromEntries(carried), ...Object.fromEntries(current) }, last_sent: message ? nowMs : (prev.last_sent || 0) }
  };
}

// ---------------------------------------------------------------------------
// Worker
// ---------------------------------------------------------------------------

export default {
  async scheduled(event, env, ctx) {
    await this.fetchAndStore(env, ctx, 'all', true);
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === '/api/mute' && request.method === 'POST') {
      if (!isAuthorized(request, env)) return new Response('Unauthorized', { status: 401 });

      let category, muted;
      try { ({ category, muted } = await request.json()); } catch (err) { /* handled below */ }
      if (!MUTE_CATEGORIES.includes(category)) return json({ error: 'unknown category' }, 400);
      if (muted !== undefined && typeof muted !== 'boolean') return json({ error: 'muted must be true or false' }, 400);

      const path = '$.' + category;
      try {
        const row = await env.HEALTH_DB.prepare(`
          INSERT INTO store (key, value) VALUES ('mute_prefs', json_set('{}', ?, json(COALESCE(?, 'true'))))
          ON CONFLICT(key) DO UPDATE SET value = json_set(
            store.value, ?, json(COALESCE(?, CASE WHEN json_extract(store.value, ?) THEN 'false' ELSE 'true' END))
          )
          RETURNING value`)
          .bind(path, muted === undefined ? null : JSON.stringify(muted),
                path, muted === undefined ? null : JSON.stringify(muted), path).first();
        return json({ success: true, mutes: JSON.parse(row.value) });
      } catch (err) {
        console.error('Mute preference write failed:', err);
        return json({ error: 'Could not save notification preference' }, 503);
      }
    }

    if (url.pathname === '/') {
      return new Response(renderPage(env), {
        headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }
      });
    }

    if (url.pathname === '/api/data') {
      const force = url.searchParams.get('force');
      const hosts = getHosts(env);
      let data;

      if (force) {
        if (!isAuthorized(request, env)) return new Response('Unauthorized', { status: 401 });
        if (!['all', 'pi5', 'vms'].includes(force)) return json({ error: 'force must be all, pi5 or vms' }, 400);
        data = await this.fetchAndStore(env, ctx, force, false);
      }

      const store = await readStore(env, force ? ['ipv6_data', 'mute_prefs'] : ['dashboard_data', 'ipv6_data', 'mute_prefs']);
      const mutes = store.mute_prefs || {};

      if (!force) {
        data = store.dashboard_data;
        const now = Date.now();
        const stale = !data || hosts.some(h => {
          const m = data[h.id]?._meta;
          return !m || now - new Date(m.attempted_at || m.fetched_at).getTime() >= STALE_MS;
        });
        if (!data) {
          data = await this.refreshOnce(env, ctx);
        } else if (stale) {
          // Serve the cached copy now; refresh in the background.
          ctx.waitUntil(this.refreshOnce(env, ctx).catch(err => console.error('Background refresh failed:', err)));
        }
      }

      const nowS = Math.floor(Date.now() / 1000);
      const ipv6 = ipv6Monitor(store.ipv6_data, nowS);
      const body = {
        ...Object.fromEntries(hosts.filter(h => h.id !== 'pi5' && data[h.id]).map(h => [h.id, data[h.id]])),
        pi5: { ...(hosts.some(h => h.id === 'pi5') ? data.pi5 : {}), ipv6_monitor: ipv6 },
        _mutes: mutes,
        _alerts: [...collectAlerts(data, hosts, mutes), ...ipv6Alerts(ipv6, mutes, nowS)],
        _vms: hosts.filter(h => h.group === 'vms').map(h => h.id),
        _vmNames: Object.fromEntries(hosts.filter(h => h.group === 'vms').map(h => [h.id, h.name]))
      };
      return json(body);
    }

    return new Response('Not Found', { status: 404 });
  },

  refreshOnce(env, ctx) {
    if (!inflightRefresh) {
      inflightRefresh = this.fetchAndStore(env, ctx, 'all', false).finally(() => { inflightRefresh = null; });
    }
    return inflightRefresh;
  },

  async fetchAndStore(env, ctx, target, notify) {
    const started = Date.now();
    const hosts = getHosts(env);
    const targets = hosts.filter(h => target === 'all' || h.group === target);
    const headers = env.WORKER_SECRET ? { 'x-worker-secret': env.WORKER_SECRET } : {};

    // Fetch first, then read-merge-write, to keep the race window with a concurrent poll small.
    const results = await Promise.all(targets.map(h => fetchHealth(h, headers)));

    const store = await readStore(env, ['dashboard_data', 'mute_prefs', 'alert_state']);
    const data = store.dashboard_data || {};
    const now = new Date().toISOString();
    targets.forEach((h, i) => { data[h.id] = mergeHost(h, data[h.id], results[i], now); });

    await writeStore(env, { dashboard_data: data });

    if (notify && env.SLACK_WEBHOOK) {
      const alerts = collectAlerts(data, hosts, store.mute_prefs || {});
      const update = buildSlackUpdate(alerts, store.alert_state, Date.now());
      if (update.message) {
        try {
          const response = await fetch(env.SLACK_WEBHOOK, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ text: update.message }),
            signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
          });
          if (response.ok) await writeStore(env, { alert_state: update.state });
          else console.error(`Slack: HTTP ${response.status}`);
        } catch (err) {
          console.error('Slack error:', err);
        }
      }
    }

    console.log(`fetchAndStore(${target}) ${Date.now() - started}ms, online: ` +
      targets.map((h, i) => `${h.name}=${results[i] ? 'up' : 'down'}`).join(' '));
    return data;
  }
};

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

function renderPage(env) {
  const title = escapeHtml(env.DASHBOARD_TITLE || 'HomeLab');
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>${title}</title>
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <meta name="theme-color" content="#0f1214">
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Public+Sans:wght@400;500;600;700&family=Red+Hat+Mono:wght@400;500&display=swap" rel="stylesheet">
  <style>
    :root {
      --bg:#0f1214; --surface:#171c1f; --raised:#1f2629; --line:#283034; --edge:#3a4248; --link:#56626a;
      --fg:#e9ecea; --sub:#939c9f; --faint:#6b7579; --track:#2a3135; --fill:#b9c2c0;
      --good:#6fbf8e; --warn:#e8a33d; --bad:#ff5a45;
      --mono:'Red Hat Mono', ui-monospace, Menlo, monospace;
    }
    * { box-sizing:border-box; -webkit-tap-highlight-color:transparent; }
    html { background:var(--bg); }
    body { margin:0; background:var(--bg); color:var(--fg); font:15px/1.45 'Public Sans', system-ui, sans-serif; -webkit-font-smoothing:antialiased; }
    button { font:inherit; color:inherit; }
    .mono { font-family:var(--mono); font-variant-numeric:tabular-nums; }

    /* Wide screens: the details column runs the full height beside the header and the map, so at any
       scroll position it starts 16px from the top of the window and ends 16px from the bottom.
       (Below the header it started 93px down but was a window tall, so its end was out of reach.)
       The 16px bottom padding matches its sticky top, so it is never pushed up at the end of the page. */
    .app { max-width:1180px; margin:0 auto; padding:16px; display:grid; grid-template-columns:minmax(0,1fr) 400px; grid-template-rows:auto 1fr; column-gap:28px; row-gap:20px; }
    header { grid-column:1; display:flex; justify-content:space-between; align-items:flex-start; gap:12px; }
    h1 { margin:0; font-size:23px; font-weight:700; letter-spacing:-.3px; line-height:1.2; }
    h1 em { font-style:normal; color:var(--bad); }
    h1 .ok { color:var(--good); }
    h1 .mu { color:var(--warn); }
    .updated { color:var(--sub); font-size:13px; margin-top:3px; }
    .updated.stale { color:var(--warn); }
    .hbtns { display:flex; gap:8px; flex:none; }
    .ibtn { position:relative; width:40px; height:40px; border-radius:10px; border:1px solid var(--line); background:var(--surface); display:grid; place-items:center; cursor:pointer; color:var(--fg); }
    .ibtn:hover { border-color:var(--edge); }
    .ibtn svg { width:19px; height:19px; }
    .ibtn .badge { position:absolute; top:-5px; right:-5px; min-width:18px; height:18px; padding:0 5px; border-radius:9px; background:var(--warn); color:#1b1306; font:700 11px/18px 'Public Sans'; }
    .ibtn.busy svg { animation:spin 1s linear infinite; }
    @keyframes spin { to { transform:rotate(360deg); } }

    .chips { display:flex; gap:6px; flex-wrap:wrap; margin:4px 0 2px; }
    .chip { font-size:13px; padding:6px 11px; border-radius:20px; border:1px solid var(--bad); background:none; display:flex; gap:7px; align-items:center; cursor:pointer; text-align:left; }
    .chip b { color:var(--bad); font:500 12px var(--mono); }
    .chip.muted { border-color:rgba(232,163,61,.5); }
    .chip.muted b { color:var(--warn); }
    .chip i { font-style:normal; font-size:11.5px; color:var(--warn); border:1px solid rgba(232,163,61,.4); border-radius:6px; padding:0 5px; }
    .chip.clear { border-color:#2d4a39; color:var(--good); cursor:default; }

    svg.hub { width:100%; max-width:640px; margin:0 auto; height:auto; display:block; }
    svg.hub text { fill:var(--fg); font-family:'Public Sans', sans-serif; }
    svg.hub .m { font-family:var(--mono); }
    svg.hub .node { cursor:pointer; outline:none; }
    svg.hub .node:focus-visible .frame { stroke:var(--fg); stroke-dasharray:3 3; }
    svg.hub .node.sel .frame { stroke:var(--fg); stroke-width:2; }
    @media (prefers-reduced-motion: reduce) { .pkt { display:none; } }
    .hint { text-align:center; color:var(--sub); font-size:12.5px; margin-top:2px; }
    .views { display:flex; gap:4px; max-width:640px; margin:8px auto 4px; padding:3px; background:var(--surface); border:1px solid var(--line); border-radius:12px; }
    .views button { flex:1; display:flex; align-items:center; justify-content:center; gap:8px; min-height:40px; border:0; border-radius:9px; background:none; color:var(--sub); font:600 14px 'Public Sans'; cursor:pointer; }
    .views button[aria-selected="true"] { background:var(--raised); color:var(--fg); }
    .vd { width:7px; height:7px; border-radius:50%; background:var(--good); }
    .vd.warn { background:var(--warn); } .vd.bad { background:var(--bad); }
    .vd.live { animation:beat 1.6s ease-in-out infinite; }
    @keyframes beat { 50% { box-shadow:0 0 0 4px rgba(111,191,142,.28); } }
    @media (prefers-reduced-motion: reduce) { .vd.live { animation:none; } }
    svg.hub .lbl { cursor:pointer; }
    .legend { display:flex; gap:16px; justify-content:center; flex-wrap:wrap; font-size:12px; color:var(--sub); margin-top:8px; }
    .legend span { display:flex; align-items:center; gap:6px; }
    .strip { margin-top:22px; cursor:pointer; }
    .strip .t { display:flex; justify-content:space-between; gap:10px; font-size:13px; margin-bottom:6px; }
    .strip .t b { font-weight:600; }
    .strip .t span { color:var(--sub); text-align:right; }
    .axis { display:flex; justify-content:space-between; font:11px var(--mono); color:var(--faint); margin-top:4px; }

    /* ---- details: a side column on wide screens, a full screen pushed over the map on phones ---- */
    .sheet { grid-column:2; grid-row:1 / span 2; background:var(--surface); border:1px solid var(--line); border-radius:16px; padding:22px 22px 18px; align-self:start; position:sticky; top:16px; max-height:calc(100vh - 32px); overflow:auto; overscroll-behavior:contain; }
    /* Charts you can tap or drag along (or hover with a mouse) to read a time and value. */
    .scrub { touch-action:pan-y; cursor:crosshair; -webkit-tap-highlight-color:transparent; }
    .scrub.picked rect:not(.on) { opacity:.4; }
    .scrub .mk { display:none; }
    .scrub.picked .mk { display:inline; }
    .readout { font:12px var(--mono); color:var(--sub); margin-top:6px; min-height:17px; }
    .readout.hint { color:var(--faint); font-family:'Public Sans', sans-serif; }
    .stat .readout { margin-top:2px; font-size:11px; }
    .sheet:empty { display:none; }
    .navbar, .pager { display:none; }
    .d-head { display:flex; align-items:flex-start; gap:12px; margin-bottom:18px; }
    .d-head .ttl { flex:1; min-width:0; }
    .eyebrow { font-size:13px; color:var(--sub); }
    .d-head h2 { margin:1px 0 0; font-size:26px; letter-spacing:-.5px; line-height:1.15; }
    .pill { font-size:12.5px; font-weight:600; padding:5px 11px; border-radius:20px; white-space:nowrap; margin-top:3px; }
    .pill.ok { background:rgba(111,191,142,.13); color:var(--good); }
    .pill.warn { background:rgba(232,163,61,.14); color:var(--warn); }
    .pill.bad { background:rgba(255,90,69,.14); color:var(--bad); }
    .pill.off { background:var(--raised); color:var(--sub); }
    .textbtn { border:0; background:none; color:var(--fg); font:600 14px 'Public Sans'; padding:6px 2px; margin-top:2px; cursor:pointer; }
    .textbtn:hover { color:var(--good); }

    .alert { border-radius:12px; padding:12px 14px; margin-bottom:18px; background:rgba(255,90,69,.09); border:1px solid rgba(255,90,69,.3); }
    .alert.muted { background:rgba(232,163,61,.07); border-color:rgba(232,163,61,.3); }
    .alert p { margin:0 0 6px; font-weight:500; }
    .alert .mute-row { margin-top:10px; padding-top:10px; border-top:1px solid rgba(255,255,255,.08); }
    .alert.muted .mute-row .k { color:var(--warn); }

    .hero { margin:2px 0 18px; }
    .hero svg { width:100%; height:auto; display:block; }
    .hero svg text { font-family:'Public Sans', sans-serif; fill:var(--fg); }
    .hero .note { text-align:center; margin-top:4px; }

    .stats { display:grid; grid-template-columns:repeat(var(--n, 3), minmax(0, 1fr)); border-top:1px solid var(--line); border-bottom:1px solid var(--line); margin-bottom:4px; }
    .stat { padding:13px 10px 13px 0; min-width:0; }
    .stat + .stat { padding-left:14px; border-left:1px solid var(--line); }
    .stats.n4 .stat:nth-child(3) { padding-left:0; border-left:0; }
    .stats.n4 .stat:nth-child(n+3) { border-top:1px solid var(--line); }
    .stat .l { font-size:12.5px; color:var(--sub); }
    .stat .v { font:500 24px/1.15 var(--mono); margin-top:3px; letter-spacing:-.5px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
    .stat .v small { font-size:13px; color:var(--sub); margin-left:2px; letter-spacing:0; }
    .stat .s { font-size:12px; color:var(--sub); margin-top:3px; }
    .stat svg { display:block; margin-top:6px; width:100%; height:24px; }
    .stat.bad .v { color:var(--bad); } .stat.warn .v { color:var(--warn); } .stat.good .v { color:var(--good); }

    .sec { font-size:13px; font-weight:600; color:var(--sub); margin:24px 0 2px; display:flex; justify-content:space-between; gap:10px; }
    .sec span + span { font-weight:400; }
    .list .row { display:flex; align-items:center; gap:10px; padding:11px 0; min-height:46px; font-size:14.5px; border-bottom:1px solid var(--line); }
    .list .row:last-child { border-bottom:0; }
    .row .k { flex:1; min-width:0; }
    .row .k small { display:block; color:var(--sub); font-size:12.5px; margin-top:1px; overflow-wrap:anywhere; }
    .row .v { font:13.5px var(--mono); color:var(--fg); text-align:right; }
    .row .v.bad { color:var(--bad); } .row .v.warn { color:var(--warn); } .row .v.good { color:var(--good); } .row .v.dim { color:var(--sub); }
    .row.tap { cursor:pointer; }
    .row.tap > svg { width:16px; height:16px; flex:none; color:var(--faint); }
    .sess { padding:12px 0; border-bottom:1px solid var(--line); }
    .sess .sh { display:flex; gap:10px; align-items:flex-start; justify-content:space-between; }
    .sess .sh b { font-weight:600; font-size:15px; }
    .sess .sh .pill { margin-top:0; }
    .sess .chain { font-size:13.5px; margin-top:6px; }
    .sess .chain i { font-style:normal; color:var(--good); margin:0 6px; }
    .sess .ss { font-size:12.5px; color:var(--sub); margin-top:3px; }
    .bar.thin { height:4px; margin-top:8px; }
    .bar.thin i { background:var(--good); }
    .dot { width:8px; height:8px; border-radius:50%; flex:none; background:var(--good); }
    .dot.warn { background:var(--warn); } .dot.bad { background:var(--bad); } .dot.off { background:var(--faint); }

    .cap { margin:0 0 16px; }
    .cap .big { display:flex; align-items:baseline; justify-content:space-between; }
    .cap .big b { font:500 40px/1 var(--mono); letter-spacing:-1px; }
    .cap .big span { color:var(--sub); font-size:13px; }
    .bar { height:8px; background:var(--track); border-radius:4px; position:relative; margin-top:10px; }
    .bar i { position:absolute; inset:0 auto 0 0; border-radius:4px; background:var(--fill); }
    .bar i.warn { background:var(--warn); } .bar i.bad { background:var(--bad); }
    .bar b { position:absolute; top:-4px; bottom:-4px; width:2px; background:var(--sub); border-radius:1px; }
    .bar-l { display:flex; justify-content:space-between; font-size:12px; color:var(--sub); margin-top:6px; }

    /* switch */
    .sw { position:relative; width:44px; height:26px; flex:none; border:0; padding:0; border-radius:13px; background:var(--track); cursor:pointer; transition:background .15s; }
    .sw::after { content:''; position:absolute; top:3px; left:3px; width:20px; height:20px; border-radius:50%; background:#cfd6d4; transition:transform .15s; }
    .sw[aria-checked="true"] { background:var(--warn); }
    .sw[aria-checked="true"]::after { transform:translateX(18px); background:#1b1306; }
    .sw:disabled { opacity:.5; }
    /* The switch looks 26px tall but answers taps across a finger-sized 44px area. */
    .sw::before { content:''; position:absolute; inset:-9px -6px; }
    .mute-row { display:flex; align-items:center; gap:12px; font-size:14px; }
    .mute-row .k { flex:1; }
    .note { font-size:12.5px; color:var(--sub); margin:12px 2px 0; }

    form.auth { display:grid; gap:10px; }
    form.auth label { font-size:13px; color:var(--sub); display:grid; gap:5px; }
    form.auth input { font:16px 'Public Sans'; background:var(--raised); color:var(--fg); border:1px solid var(--line); border-radius:10px; padding:11px 12px; }
    form.auth input:focus { outline:none; border-color:var(--edge); }
    .primary { font:600 15px 'Public Sans'; background:var(--fg); color:var(--bg); border:0; border-radius:10px; padding:12px; cursor:pointer; }
    .err { color:var(--bad); font-size:13px; min-height:18px; }

    .toast { position:fixed; left:50%; bottom:calc(20px + env(safe-area-inset-bottom)); transform:translateX(-50%); background:var(--raised); border:1px solid var(--edge); padding:10px 16px; border-radius:10px; font-size:14px; z-index:30; }
    .loading { color:var(--sub); text-align:center; padding:60px 0; }

    @media (max-width: 860px) {
      .app { grid-template-columns:1fr; grid-template-rows:none; padding:14px 12px 28px; gap:10px; }
      header { grid-column:1 / -1; }
      h1 { font-size:20px; }
      /* Details slide in over the map as their own screen; the phone's back gesture or "Map" returns.
         align-self:normal undoes the column's "start", which would size a fixed box to its content. */
      .sheet { grid-column:auto; grid-row:auto; position:fixed; inset:0; align-self:normal; max-height:none; border:0; border-radius:0; background:var(--bg); padding:0 18px calc(26px + env(safe-area-inset-bottom));
        transform:translateX(100%); visibility:hidden; z-index:20; box-shadow:-24px 0 48px rgba(0,0,0,.45);
        transition:transform .3s cubic-bezier(.2,.8,.2,1), visibility 0s linear .3s; }
      .sheet:empty { display:block; }
      .sheet.open { transform:none; visibility:visible; transition:transform .3s cubic-bezier(.2,.8,.2,1), visibility 0s; }
      .navbar { display:flex; align-items:center; position:sticky; top:0; z-index:2; margin:0 -18px 10px; padding:calc(4px + env(safe-area-inset-top)) 8px 4px;
        background:rgba(15,18,20,.92); -webkit-backdrop-filter:blur(14px); backdrop-filter:blur(14px); }
      .back { display:flex; align-items:center; gap:2px; min-height:44px; padding:0 14px 0 2px; border:0; background:none; color:var(--fg); font:600 16px 'Public Sans'; cursor:pointer; }
      .back svg { width:22px; height:22px; }
      .d-head .textbtn { display:none; }
      .pager { display:flex; gap:10px; margin-top:28px; }
      .pager button { flex:1; min-width:0; min-height:50px; display:flex; align-items:center; gap:6px; padding:0 14px; border:1px solid var(--line); border-radius:12px; background:var(--surface); color:var(--fg); font:600 14.5px 'Public Sans'; cursor:pointer; }
      .pager button.next { justify-content:flex-end; }
      .pager button span { white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
      .pager svg { width:18px; height:18px; flex:none; color:var(--sub); }
    }
    @media (prefers-reduced-motion: reduce) { .sheet, .sheet.open { transition:none; } }
  </style>
</head>
<body>
  <div class="app" id="app"><div class="loading">Loading…</div></div>
  <script>(${clientMain})();</script>
</body>
</html>`;
}

// ---------------------------------------------------------------------------
// Browser code. Serialized into the page with Function.prototype.toString, so
// it must stay self-contained (no references to Worker-scope identifiers).
// ---------------------------------------------------------------------------

function clientMain() {
  const state = { data: null, creds: null, sel: null, auth: false, pending: null, busy: false, toast: '', pushed: false, view: 'net', pick: {} };
  const $ = id => document.getElementById(id);
  const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const num = v => { const n = parseFloat(v); return Number.isFinite(n) ? n : null; };
  const narrow = () => window.innerWidth <= 860;
  // up = a healthy link; idle = a link with no data moving in the hero diagrams
  const COL = { fg: '#e9ecea', good: '#6fbf8e', warn: '#e8a33d', bad: '#ff5a45', up: '#4e8a66', edge: '#3a4248', sub: '#939c9f', faint: '#6b7579', off: '#4a5357', pkt: '#dcefe3', pktBad: '#ffb4a9' };
  // Average rates (bytes/s) below which a link shows no moving dots. Network links: just above the
  // idle background (WireGuard keepalives plus the health pings come to ~80 B/s per tunnel), so any
  // real use shows. One slow dot is a trickle; more and faster dots mean more data (packets()).
  // Drives: the OS and containers keep the boot SSD reading ~0.5 MB/s on average, so the floor
  // sits above that; a normal 1080p stream from a hard drive is well over 1 MB/s.
  // Streams: 50 KB/s, well under any video bitrate, so every playing stream shows.
  const BUSY = { disk: 1e6, tunnel: 200, wan: 1e3, vpn: 200, ts: 200, stream: 50e3 };

  const CATS = [
    ['global', 'Machine unreachable', 'A host stopped answering the dashboard'],
    ['compute', 'Compute', 'Temperature, memory, load, throttling, out-of-memory kills, CPU steal'],
    ['storage', 'Storage', 'Disk space, USB links, SMART, read-only filesystem'],
    ['network', 'Network', 'Tunnels, DNS, IPv4/IPv6, PiVPN, Tailscale. Also silences the IPv6 monitor'],
    ['services', 'Services', 'systemd services and Docker containers'],
  ];
  const catName = c => (CATS.find(x => x[0] === c) || [c, c])[1];

  // ---------- formatting ----------
  const ist = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true });
  const istTime = new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit', hour12: true });
  const fmtAge = s => {
    if (s == null || !Number.isFinite(s)) return 'never';
    if (s < 60) return Math.max(0, Math.round(s)) + ' s';
    if (s < 3600) return Math.round(s / 60) + ' min';
    if (s < 86400) return Math.floor(s / 3600) + ' h ' + Math.round((s % 3600) / 60) + ' min';
    return Math.floor(s / 86400) + ' d';
  };
  const ago = iso => { const t = iso ? new Date(iso).getTime() : NaN; return Number.isFinite(t) ? fmtAge((Date.now() - t) / 1000) + ' ago' : 'never'; };
  const fmtBytes = b => {
    if (b == null) return '—';
    const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0;
    while (b >= 1000 && i < u.length - 1) { b /= 1000; i++; }
    return (b >= 100 || i === 0 ? Math.round(b) : b.toFixed(1)) + ' ' + u[i];
  };
  const fmtRate = bps => bps == null ? '—' : fmtBytes(bps) + '/s';
  const shortUptime = s => String(s || '').replace(/ weeks?/, 'w').replace(/ days?/, 'd').replace(/ hours?/, 'h').replace(/ minutes?/, 'm').split(', ').slice(0, 2).join(' ');
  const lvl = (v, w, b) => v == null ? '' : v >= b ? 'bad' : v >= w ? 'warn' : '';
  const colOf = cls => cls === 'bad' ? COL.bad : cls === 'warn' ? COL.warn : COL.sub;

  // ---------- normalise the snapshot (new structured fields, falling back to the old strings) ----------
  function model(d) {
    const pi = d.pi5 || {};
    const sys = pi.system || {}, st = pi.storage || {}, net = pi.network || {}, io = pi.io_speeds || {};
    const piOnline = pi._online !== false && !!pi.system;
    const vmIds = d._vms || Object.keys(d).filter(k => /^vm\d+$/.test(k)).sort();
    const vmName = id => d._vmNames?.[id] || id.toUpperCase();
    // Average bytes/s since the previous poll, from health.sh's cumulative counters (worker.js counterRates).
    const rates = pi._rates || {};
    const rate = k => (Number.isFinite(rates[k]) ? rates[k] : null);

    const disks = (Array.isArray(st.disks) && st.disks.length ? st.disks.map(x => ({ ...x }))
      : [['boot', 'Boot SSD', st.boot_pct, io.boot, st.usb_boot], ['wd', 'WD HDD', st.wd_pct, io.wd, st.usb_wd], ['toshiba', 'Toshiba HDD', st.toshiba_pct, io.toshiba, st.usb_tosh]]
        .map(([id, label, pct, ios, usb]) => {
          const m = String(ios || '').match(/([\d.]+)\s*R\s*\|\s*([\d.]+)\s*W/);
          return { id, label, pct: num(pct), read_mbs: m ? +m[1] : null, write_mbs: m ? +m[2] : null, usb_mbps: num(usb), usb_driver: (String(usb || '').match(/\[(.+)\]/) || [])[1] || null, online: usb !== 'OFFLINE', smart: 'ok' };
        }))
      // rd/wr are poll-window averages. The 1-second iostat sample (read_mbs) is not used for the map:
      // it is taken while health.sh itself runs, so the boot SSD always looked busy reading.
      .map(dk => ({ ...dk, rd: rate('disk.' + dk.id + '.read'), wr: rate('disk.' + dk.id + '.write') }));

    const tunnels = vmIds.map(id => {
      const name = vmName(id);
      const t = (net.tunnels || []).find(x => x.name === name);
      const s = net['oci_' + id] || '';
      const r = (pi._tunnel_rates || {})[name] || null;
      // `oci_vmN` strings: snapshots from health.sh before the structured fields
      return t ? { name, ip: t.ip, up: t.ping === 'REACHABLE', ms: t.latency_ms, hs: t.handshake_age_s, rx: t.rx_bytes, tx: t.tx_bytes, rate: r, endpoint: t.endpoint }
        : { name, up: s.includes('[REACHABLE]'), ms: null, hs: null, hsText: s.split('HS: ')[1] || null, rate: r };
    });

    let vpn = Array.isArray(net.pivpn_clients) ? net.pivpn_clients : null;
    if (!vpn) vpn = String(net.pivpn || '').split(' | ').filter(Boolean).map(x => {
      const m = x.match(/^(\S+) \[RX:(\S+) TX:(\S+)\]/); return m ? { name: m[1], rx: m[2], tx: m[3], online: null } : null;
    }).filter(Boolean);

    const vms = vmIds.map(id => {
      const v = d[id] || {}, vs = v.system || {}, vn = v.network || {}, cache = v.cache_stats || {};
      return {
        id, name: vmName(id), host: v.hostname || id, online: v._online !== false && !!v.system, meta: v._meta,
        uptime: vs.uptime, load: vs.load, ram: num(vs.ram_pct), ram_u: num(vs.ram_u), ram_t: num(vs.ram_t),
        disk: num(vs.disk_pct), diskInfo: vs.disk_info, steal: num(vs.cpu_steal), stealTrend: v._trends?.steal || [], stealAt: v._trends?.at || [],
        oom: vs.oom_kills, oomVictims: vs.oom_victims,
        cache: num(cache.hit_rate_pct), hits: cache.hits_formatted, misses: cache.misses_formatted || cache.misses,
        hitsN: num(cache.hits) || 0, missesN: num(cache.misses) || 0,
        tunnelOk: vn.pi_tunnel === 'REACHABLE', tunnelIp: vn.pi_tunnel_ip, piMs: vn.pi_latency_ms,
        services: services(v.services),
      };
    });

    const mon = pi.ipv6_monitor || null;
    return {
      pi: { online: piOnline, meta: pi._meta, sys, procs: pi.processes || {}, trends: pi._trends || {}, docker: pi.docker || {}, services: services(pi.services), st },
      disks, tunnels, vms, vpn, window: rates._window_s || null,
      vpnRate: { rx: rate('if.wg0.rx'), tx: rate('if.wg0.tx') },
      ts: { state: net.tailscale_state || (net.tailscale ? '' : 'OFFLINE'), self: net.tailscale, peers: net.tailscale_peers, rx: rate('if.tailscale0.rx'), tx: rate('if.tailscale0.tx') },
      net: {
        dns4: net.dns4 === '✓', dns6: net.dns6 === '✓', ip4: net.ipv4 === '✓', ip6: net.ipv6 === '✓', ms: net.internet_latency_ms,
        traffic: net.traffic_detail || null, trafficText: net.traffic, mon, down: rate('if.wan.rx'), up: rate('if.wan.tx'),
      },
      alerts: d._alerts || [], mutes: d._mutes || {}, rates,
      // services map (health.sh `apps`, `backups`, `docker.containers`); absent on older scripts
      apps: pi.apps && Object.keys(pi.apps).length ? pi.apps : null, backups: pi.backups || null,
      containers: Array.isArray(pi.docker?.containers) ? pi.docker.containers : [],
      // VMs the load balancer sends Jellyfin to (health.env JELLYFIN_RELAYS); unset = every VM
      jfRelays: pi.apps?.jellyfin?.relays?.length ? pi.apps.jellyfin.relays : vmIds.map(vmName),
    };
  }

  // Status colour follows what the state means, not the raw systemd word:
  // green = running or finished fine, amber = running but logged an error in the last hour,
  // red = down, grey = switched off on purpose or idle.
  function services(obj) {
    return Object.entries(obj || {}).map(([name, s]) => {
      const health = s.health || '', st = s.status || 'unknown', err = s.last_error || '';
      const disabled = health === 'DISABLED' || (health === 'INFO' && /service is disabled/i.test(err));
      let cls, label = st;
      if (health === 'DOWN' || health === 'ERRORS_FOUND') cls = 'bad';
      else if (disabled) { cls = 'off'; label = 'disabled'; }
      else if (health === 'INFO') cls = 'warn';
      else if (st === 'active' || st === 'running') cls = 'good';
      else if (st === 'exited') { cls = 'good'; label = 'ran ok'; }
      else cls = 'off';
      return { name, status: label, cls, err: disabled ? '' : err, grabbed: s.grabbed === 'yes' };
    });
  }

  // Which hub node an alert belongs to, so tapping the alert opens the right place.
  function alertNode(a, m) {
    const t = a.text.toLowerCase();
    const vm = m.vms.find(v => a.hostId ? v.id === a.hostId : v.host === a.host || v.name === a.host);
    if (vm) return vm.id;
    if (m.apps && (a.cat === 'services' || a.cat === 'network')) {
      if (/cloudflared/.test(t)) return 'svc:cf';
      if (/jellyseerr/.test(t)) return 'svc:jellyseerr';
      if (/jellyfin/.test(t)) return 'svc:jellyfin';
      if (/pihole|pi-hole/.test(t)) return 'svc:pihole';
      if (/aria2|ariang/.test(t)) return 'svc:aria2';
      if (/sonarr|radarr|prowlarr|bazarr/.test(t)) return 'svc:arr';
    }
    if (a.cat === 'storage') {
      if (/\bwd\b/.test(t)) return 'disk:wd';
      if (/toshiba/.test(t)) return 'disk:toshiba';
      if (/boot/.test(t)) return 'disk:boot';
    }
    if (a.cat === 'network') {
      if (/tailscale/.test(t)) return 'ts';
      if (/pivpn|wg0/.test(t)) return 'vpn';
      if (/dns|ipv4|ipv6|internet/.test(t)) return 'net';
    }
    return 'pi5';
  }

  // Jellyfin streams that are playing (not paused), at their media bitrate in bytes/s.
  const playingOf = m => (m.apps?.jellyfin?.sessions || []).filter(s => !s.paused);
  const sbps = s => (s.bitrate_bps || 8e6) / 8;   // unknown bitrate: count it as 1 MB/s so it still shows
  const streamSum = xs => xs.reduce((t, s) => t + sbps(s), 0);
  const stoppedIn = (m, name) => { const c = m.containers.find(x => x.name === name); return !!c && c.state !== 'running'; };

  // ---------- hub nodes ----------
  // fin = bytes/s flowing towards the Pi, fout = away from it; link = state of the line itself.
  function nodes(m) {
    const ofNode = id => m.alerts.filter(a => alertNode(a, m) === id);
    const status = (id, extraBad) => {
      const al = ofNode(id);
      if (extraBad || al.some(a => !a.muted)) return 'bad';
      return al.length ? 'warn' : 'ok';
    };
    const vpnOn = m.vpn.filter(c => c.online).length;
    const tsP = m.ts.peers, tsRun = !m.ts.state || m.ts.state === 'Running';
    // "online" only means a device can reach the Pi; ", idle" says so when no data is moving (no dots).
    const online = (on, total, r, busy) => on + '/' + total + ' online' + (on && r.rx != null && Math.max(r.rx || 0, r.tx || 0) < busy ? ', idle' : '');
    const jf = m.apps?.jellyfin, playing = playingOf(m), jfDown = jf && (!jf.up || stoppedIn(m, 'jellyfin'));
    const netBad = !m.net.ip4 || !m.net.dns4 || !m.net.dns6 || (m.net.mon && (m.net.mon.stale || (m.net.mon.history?.length && m.net.mon.state !== 'up')));
    // Clockwise from the top: the ways in, the VMs down the right, Jellyfin at the bottom between
    // its relays and its drives, the drives up the left, Tailscale back at the top.
    const list = [
      { id: 'net', name: 'Internet', val: m.net.ms != null ? m.net.ms.toFixed(0) + ' ms' : (m.net.ip4 && m.net.ip6 ? 'v4 ✓ v6 ✓' : 'check'), st: status('net', netBad),
        link: m.net.ip4 ? 'ok' : 'bad', fin: m.net.down, fout: m.net.up, busy: BUSY.wan },
      { id: 'vpn', name: 'PiVPN', val: m.vpn.length ? online(vpnOn, m.vpn.length, m.vpnRate, BUSY.vpn) : 'no clients', st: status('vpn'),
        link: 'ok', fin: m.vpnRate.rx, fout: m.vpnRate.tx, busy: BUSY.vpn },
      ...m.vms.map((v, i) => {
        const t = m.tunnels[i];
        const link = !v.online ? 'off' : (!t.up || !v.tunnelOk) ? 'bad' : 'ok';
        return { id: v.id, name: v.name, val: !v.online ? 'offline' : link === 'bad' ? 'tunnel down' : 'RAM ' + v.ram + '%', valCls: lvl(v.ram, 75, 85),
          st: !v.online ? 'off' : status(v.id, link === 'bad'), link, fin: t.rate?.rx_bps, fout: t.rate?.tx_bps, busy: BUSY.tunnel };
      }),
      // Jellyfin runs on the Pi; its dots are the streams playing now, flowing into the Pi and out
      // along the viewer's way in (a VM tunnel, the internet or a VPN).
      ...(jf ? [{ id: 'svc:jellyfin', name: 'Jellyfin', val: jfDown ? 'down' : playing.length ? playing.length + ' watching' : 'idle',
        st: status('svc:jellyfin', jfDown), link: jfDown ? 'bad' : 'ok', fin: jfDown ? 0 : streamSum(playing), fout: 0, busy: BUSY.stream }] : []),
      ...m.disks.slice().reverse().map(dk => ({ id: 'disk:' + dk.id, name: dk.label.replace(' HDD', ''),
        val: !dk.online ? 'offline' : dk.pct == null ? 'error' : dk.pct + '%' + (dk.temp_c != null ? ' · ' + dk.temp_c + '°' : ' full'),
        valCls: lvl(dk.pct, 80, 90) || lvl(dk.temp_c, 50, 55), st: status('disk:' + dk.id, !dk.online), link: dk.online ? 'ok' : 'bad',
        fin: dk.rd, fout: dk.wr, busy: BUSY.disk })),
      { id: 'ts', name: 'Tailscale', val: !tsRun ? (m.ts.state || 'offline').toLowerCase() : tsP ? online(tsP.online, tsP.total, m.ts, BUSY.ts) : 'running',
        st: status('ts', !tsRun), link: tsRun ? 'ok' : 'bad', fin: m.ts.rx, fout: m.ts.tx, busy: BUSY.ts },
    ];
    const pos = ring(list.length);
    // Boxes grow to fit their value (11 px mono is ~6.6 px a character).
    list.forEach((n, i) => { [n.x, n.y] = pos[i]; n.w = Math.max(88, Math.round(String(n.val).length * 6.7 + 20)); });
    return list;
  }

  // Spread the boxes round the Pi evenly by the room they need rather than by angle: near the top
  // and bottom they sit side by side (a box width apart), down the sides they stack (a box height
  // apart), so 11 boxes fit where equal angles would overlap them at the top and bottom.
  const ringCache = {};
  function ring(N) {
    if (ringCache[N]) return ringCache[N];
    const CX = 210, CY = 215, RX = 160, RY = 175, BW = 94, BH = 48, S = 720, pts = [], cum = [0];
    for (let i = 0; i <= S; i++) { const a = -Math.PI / 2 + i * 2 * Math.PI / S; pts.push([CX + RX * Math.cos(a), CY + RY * Math.sin(a)]); }
    for (let i = 1; i <= S; i++) cum.push(cum[i - 1] + Math.max(Math.abs(pts[i][0] - pts[i - 1][0]) / BW, Math.abs(pts[i][1] - pts[i - 1][1]) / BH));
    const out = []; let j = 0;
    for (let k = 0; k < N; k++) { const t = k * cum[S] / N; while (cum[j] < t) j++; out.push(pts[j]); }
    return (ringCache[N] = out);
  }

  const stroke = s => s === 'bad' ? COL.bad : s === 'warn' ? COL.warn : s === 'off' ? COL.off : COL.edge;
  const dotCol = s => s === 'bad' ? COL.bad : s === 'warn' ? COL.warn : s === 'off' ? COL.off : COL.good;

  // Moving dots along a straight path: more and faster dots the further the rate is above `busy`.
  function packets(x1, y1, x2, y2, bps, busy, fill, path) {
    if (!(bps >= busy)) return '';
    const k = Math.log10(bps / busy);
    const n = Math.min(1 + Math.round(k), 4), dur = Math.max(0.9, 3.2 - k * 0.6);
    let out = '';
    for (let i = 0; i < n; i++) {
      out += `<circle class="pkt" r="2.6" fill="${fill}"><animateMotion dur="${dur.toFixed(2)}s" begin="-${(i * dur / n + 0.01).toFixed(2)}s" repeatCount="indefinite" path="${path || `M${x1.toFixed(1)} ${y1.toFixed(1)} L${x2.toFixed(1)} ${y2.toFixed(1)}`}"/></circle>`;
    }
    return out;
  }

  function spoke(n) {
    const CX = 210, CY = 215, NW = n.w || 88, NH = 42;
    const dx = n.x - CX, dy = n.y - CY, len = Math.hypot(dx, dy), ux = dx / len, uy = dy / len;
    const x1 = CX + ux * 58, y1 = CY + uy * 58;
    const k = Math.min((NW / 2 + 3) / Math.abs(ux || 1e-6), (NH / 2 + 3) / Math.abs(uy || 1e-6));
    const x2 = n.x - ux * k, y2 = n.y - uy * k, mx = (x1 + x2) / 2, my = (y1 + y2) / 2;
    if (n.link === 'bad' || n.link === 'off') {
      const c = n.link === 'bad' ? COL.bad : COL.off;
      return `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${c}" stroke-width="2" stroke-dasharray="5 4"/>` +
        (n.link === 'bad' ? `<g transform="translate(${mx},${my})"><circle r="9" fill="#0f1214" stroke="${c}" stroke-width="1.5"/><path d="M-3.5 -3.5 L3.5 3.5 M3.5 -3.5 L-3.5 3.5" stroke="${c}" stroke-width="1.8"/></g>` : '');
    }
    const bad = n.st === 'bad', fill = bad ? COL.pktBad : COL.pkt;
    // Two lanes 2.4 px either side of the line: towards the Pi and away from it.
    const px = -uy * 2.4, py = ux * 2.4;
    return `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${bad ? COL.bad : COL.up}" stroke-width="1.8" stroke-linecap="round"/>` +
      packets(x2 + px, y2 + py, x1 + px, y1 + py, n.fin, n.busy, fill) +
      packets(x1 - px, y1 - py, x2 - px, y2 - py, n.fout, n.busy, fill);
  }

  function nodeSvg(n) {
    const NW = n.w || 88, NH = n.h || 42, x = n.x - NW / 2, y = n.y - NH / 2;
    const valFill = n.st === 'bad' && !n.valCls ? COL.bad : colOf(n.valCls);
    return `<g class="node ${state.sel === n.id ? 'sel' : ''}" data-open="${esc(n.id)}" role="button" tabindex="0" aria-label="${esc(n.name + ', ' + n.val)}">
      <rect class="frame" x="${x}" y="${y}" width="${NW}" height="${NH}" rx="10" fill="#171c1f" stroke="${stroke(n.st)}" stroke-width="1.3"/>
      <circle cx="${x + 12}" cy="${y + NH / 2 - 7}" r="3.5" fill="${dotCol(n.st)}"/>
      <text x="${x + 21}" y="${y + NH / 2 - 3}" font-size="12.5" font-weight="600">${esc(n.name)}</text>
      <text x="${x + 10}" y="${y + NH / 2 + 12}" font-size="11" class="m" fill="${valFill}">${esc(n.val)}</text>
    </g>`;
  }

  function hub(m, ns) {
    const CX = 210, CY = 215, r = 50, s = m.pi.sys;
    const ram = (num(s.ram_pct) || 0) / 100, a0 = -Math.PI / 2, a1 = a0 + ram * 2 * Math.PI;
    const arc = ram > 0 ? `<path d="M${CX + r * Math.cos(a0)} ${CY + r * Math.sin(a0)} A${r} ${r} 0 ${ram > .5 ? 1 : 0} 1 ${CX + r * Math.cos(a1)} ${CY + r * Math.sin(a1)}" fill="none" stroke="${ram >= .85 ? COL.bad : ram >= .75 ? COL.warn : '#b9c2c0'}" stroke-width="3" stroke-linecap="round"/>` : '';
    const piAl = m.alerts.filter(a => alertNode(a, m) === 'pi5');
    const piSt = !m.pi.online ? 'off' : piAl.some(a => !a.muted) ? 'bad' : piAl.length ? 'warn' : 'ok';
    return `<svg class="hub" viewBox="0 0 420 430" aria-label="Network map">
      ${ns.map(spoke).join('')}
      <g class="node ${state.sel === 'pi5' ? 'sel' : ''}" data-open="pi5" role="button" tabindex="0" aria-label="Raspberry Pi 5">
        <circle class="frame" cx="${CX}" cy="${CY}" r="57" fill="#171c1f" stroke="${stroke(piSt)}" stroke-width="1.5"/>
        <circle cx="${CX}" cy="${CY}" r="${r}" fill="none" stroke="#2a3135" stroke-width="3"/>${arc}
        <text x="${CX}" y="${CY - 8}" text-anchor="middle" font-size="17" font-weight="700">Pi 5</text>
        ${m.pi.online ? `<text x="${CX}" y="${CY + 10}" text-anchor="middle" font-size="11.5" class="m" fill="${colOf(lvl(num(s.temp), 70, 75))}">${esc(s.temp)}°C</text>
        <text x="${CX}" y="${CY + 25}" text-anchor="middle" font-size="11.5" class="m" fill="${colOf(lvl(num(s.ram_pct), 75, 85))}">mem ${esc(s.ram_pct)}%</text>`
        : `<text x="${CX}" y="${CY + 14}" text-anchor="middle" font-size="12" class="m" fill="${COL.bad}">offline</text>`}
      </g>
      ${ns.map(nodeSvg).join('')}
    </svg>`;
  }

  // ---------- services map ----------
  // Ways in along the top, the apps they reach, the drives, and the request → download pipeline
  // along the bottom feeding the drives from below. Links are short and none cross. Jellyseerr's
  // ways in (Cloudflare and every VM) are listed on its screen instead of drawn.
  // [centre x, centre y, width] of each box; the VMs sit in a two-wide grid inside one frame.
  const SVC_POS = {
    'svc:home': [54, 64, 100], 'svc:cf': [159, 64, 94],
    'svc:pihole': [54, 178, 100], 'svc:jellyfin': [232, 178, 140],
    'disk:toshiba': [56, 292, 92], 'disk:wd': [190, 292, 92], 'disk:boot': [346, 292, 92],
    'svc:jellyseerr': [52, 404, 96], 'svc:arr': [200, 404, 118], 'svc:aria2': [346, 404, 96],
  };
  const VM_GRID = { x: 262, dx: 88, y: 46, dy: 46, w: 84, h: 38 };
  // Floors for moving dots on this map: streams and downloads in bytes/s, DNS in queries/s.
  const SVC_BUSY = { stream: BUSY.stream, dl: 20e3, dns: 0.2 };

  // Nodes, links and their rates. Stream rates come from Jellyfin's sessions (media bitrate),
  // so a link lights up exactly along the chain a viewer is using: drive → Jellyfin → way out.
  function svcGraph(m, hubNs) {
    const A = m.apps || {}, jf = A.jellyfin, ar = A.aria2, son = A.sonarr, rad = A.radarr, seerr = A.jellyseerr, ph = A.pihole, cf = A.cloudflared;
    const playing = playingOf(m), sum = streamSum;
    const via = v => sum(playing.filter(s => s.via === v)), viaVm = name => sum(playing.filter(s => s.vm === name));
    const fromDrive = d => sum(playing.filter(s => s.drive === d));
    const stopped = name => stoppedIn(m, name);
    const alertSt = id => { const al = m.alerts.filter(a => alertNode(a, m) === id); return al.some(a => !a.muted) ? 'bad' : al.length ? 'warn' : null; };
    const node = (id, name, val, down, warn) => ({ id, name, val, down: !!down, st: down ? 'bad' : alertSt(id) || (warn ? 'warn' : 'ok'),
      x: SVC_POS[id][0], y: SVC_POS[id][1], w: SVC_POS[id][2], h: 46 });
    const cfRpm = m.rates['cf.requests'] != null ? Math.round(m.rates['cf.requests'] * 60) : null;
    const homeView = playing.filter(s => s.via === 'home'), cfView = playing.filter(s => s.via === 'cloudflare');
    const queue = (son?.queue || 0) + (rad?.queue || 0);
    // Jellyfin relays go on the frame's lower row, so their links drop straight down to Jellyfin.
    const relay = v => m.jfRelays.includes(v.name) || playing.some(s => s.vm === v.name);
    const vms = [...m.vms.filter(v => !relay(v)), ...m.vms.filter(relay)].map((v, i) => {
      const h = hubNs.find(x => x.id === v.id), n = playing.filter(s => s.vm === v.name).length;
      return { ...h, vm: v.name, relay: relay(v), down: h.link === 'bad', off: h.link === 'off', valCls: '',
        // these boxes fit 10 characters: "no tunnel" rather than the hub's "tunnel down"
        val: !v.online ? 'offline' : h.link === 'bad' ? 'no tunnel' : n ? n + ' watching' : relay(v) ? 'Jellyfin' : 'Seerr, VPN',
        x: VM_GRID.x + (i % 2) * VM_GRID.dx, y: VM_GRID.y + Math.floor(i / 2) * VM_GRID.dy, w: VM_GRID.w, h: VM_GRID.h };
    });
    const nodes = [
      node('svc:home', 'Home & VPN', homeView.length ? homeView.length + ' watching' : 'Wi-Fi · VPNs'),
      node('svc:cf', 'Cloudflare', !cf ? 'no data' : !cf.up ? 'not answering' : cfView.length ? cfView.length + ' watching' : cfRpm && cf.edge_links >= 4 ? cfRpm + ' req/min' : cf.edge_links + ' links up',
        cf && (!cf.up || !cf.edge_links), cf && cf.edge_links < 4),
      ...vms,
      node('svc:pihole', 'Pi-hole', !ph ? 'no data' : !ph.up ? 'not answering' : ph.queries_15m + ' queries', (ph && !ph.up) || stopped('pihole')),
      node('svc:jellyfin', 'Jellyfin', !jf ? 'no data' : !jf.up ? 'not answering' : playing.length ? playing.length + ' watching' : 'nobody watching', (jf && !jf.up) || stopped('jellyfin')),
      ...['toshiba', 'wd', 'boot'].map(d => hubNs.find(x => x.id === 'disk:' + d)).filter(Boolean)
        .map(h => ({ ...h, down: h.link === 'bad', x: SVC_POS[h.id][0], y: SVC_POS[h.id][1], w: SVC_POS[h.id][2], h: 46 })),
      node('svc:jellyseerr', 'Jellyseerr', !seerr ? 'no data' : !seerr.up ? 'not answering' : seerr.pending ? seerr.pending + ' pending' : seerr.processing ? seerr.processing + ' in progress' : 'no requests',
        (seerr && !seerr.up) || stopped('jellyseerr'), seerr && seerr.pending > 0),
      node('svc:arr', 'Sonarr/Radarr', !(son || rad) ? 'no data' : (son && !son.up) || (rad && !rad.up) ? 'not answering' : queue ? queue + ' in queue' : 'queue empty',
        (son && !son.up) || (rad && !rad.up) || stopped('sonarr') || stopped('radarr')),
      node('svc:aria2', 'aria2', !ar ? 'no data' : !ar.up ? 'not answering' : ar.active ? '↓ ' + fmtRate(ar.down_bps) : 'idle', ar && !ar.up),
    ];
    // ab = rate drawn from a to b, ba = the other way; `step` links carry no data and show which way work moves
    const E = (a, b, ab, ba, busy, step) => ({ a, b, ab: ab || 0, ba: ba || 0, busy: busy || Infinity, step: !!step });
    // The boot SSD feeding the hard drives: imports and backups (average write rate, or a backup running now)
    const bk = m.backups || {}, nowS = Date.now() / 1000;
    const running = Object.values(bk).some(b => b && b.running);
    const overdue = Object.entries(bk).filter(([, b]) => b && !b.running && (b.ok_at == null || nowS - b.ok_at > b.max_days * 86400)).map(([k]) => k);
    const edges = [
      E('svc:home', 'svc:pihole', ph?.up ? ph.queries_15m / 900 : 0, 0, SVC_BUSY.dns),
      E('svc:home', 'svc:jellyfin', 0, via('home'), SVC_BUSY.stream),
      E('svc:cf', 'svc:jellyfin', 0, via('cloudflare'), SVC_BUSY.stream),
      ...vms.filter(v => v.relay).map(v => E(v.id, 'svc:jellyfin', 0, viaVm(v.vm), SVC_BUSY.stream)),
      E('disk:wd', 'svc:jellyfin', fromDrive('wd'), 0, SVC_BUSY.stream),
      E('disk:toshiba', 'svc:jellyfin', fromDrive('toshiba'), 0, SVC_BUSY.stream),
      E('svc:jellyseerr', 'svc:arr', 0, 0, 0, true), E('svc:arr', 'svc:aria2', 0, 0, 0, true),
      E('svc:aria2', 'disk:boot', ar?.down_bps, 0, SVC_BUSY.dl),
      { ...E('disk:boot', 'disk:wd', Math.max(m.rates['disk.wd.write'] || 0, running ? 2e6 : 0), 0, BUSY.disk), label: overdue.length ? 'backup late' : 'backups', warn: overdue.length > 0 },
    ];
    const arcs = [{ to: 'disk:toshiba', bps: m.rates['disk.toshiba.write'] || 0, label: 'imports' }];
    const active = edges.some(e => e.ab >= e.busy || e.ba >= e.busy) || arcs.some(a => a.bps >= BUSY.disk);
    return { nodes, edges, arcs, active, overdue, playing, sessions: jf?.sessions || [] };
  }

  // Point just outside node a's box on the line from its centre towards (bx, by).
  function edgePt(a, bx, by) {
    const dx = bx - a.x, dy = by - a.y;
    const k = Math.min((a.w / 2 + 3) / Math.abs(dx || 1e-6), (a.h / 2 + 3) / Math.abs(dy || 1e-6));
    return [a.x + dx * k, a.y + dy * k];
  }
  const crossMark = (x, y) => `<g transform="translate(${x},${y})"><circle r="8" fill="#0f1214" stroke="${COL.bad}" stroke-width="1.5"/><path d="M-3 -3 L3 3 M3 -3 L-3 3" stroke="${COL.bad}" stroke-width="1.8"/></g>`;
  const faintText = (x, y, t, o = {}) => `<text x="${x}" y="${y}" font-size="10.5" text-anchor="${o.anchor || 'middle'}" fill="${o.fill || COL.sub}"${o.open ? ` class="lbl" data-open="${o.open}" role="button" tabindex="0"` : ''}>${esc(t)}</text>`;

  function svcMap(m, g) {
    const byId = Object.fromEntries(g.nodes.map(n => [n.id, n]));
    let out = '';
    // one frame around the Oracle VMs
    const vms = g.nodes.filter(n => n.vm);
    if (vms.length) {
      const x0 = Math.min(...vms.map(n => n.x - n.w / 2)) - 6, x1 = Math.max(...vms.map(n => n.x + n.w / 2)) + 6;
      const y0 = Math.min(...vms.map(n => n.y - n.h / 2)) - 20, y1 = Math.max(...vms.map(n => n.y + n.h / 2)) + 6;
      out += `<rect x="${x0}" y="${y0}" width="${x1 - x0}" height="${y1 - y0}" rx="12" fill="none" stroke="${COL.edge}" stroke-dasharray="3 3"/>` +
        faintText(x0 + 10, y0 + 13, 'ORACLE VMs', { anchor: 'start', fill: COL.faint });
    }
    for (const e of g.edges) {
      const a = byId[e.a], b = byId[e.b];
      if (!a || !b) continue;
      const [x1, y1] = edgePt(a, b.x, b.y), [x2, y2] = edgePt(b, a.x, a.y), mx = (x1 + x2) / 2, my = (y1 + y2) / 2;
      if (a.down || b.down || a.off || b.off) {
        const c = a.down || b.down ? COL.bad : COL.off;
        out += `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${c}" stroke-width="2" stroke-dasharray="5 4"/>` + (c === COL.bad ? crossMark(mx, my) : '');
        continue;
      }
      const len = Math.hypot(x2 - x1, y2 - y1) || 1, ux = (x2 - x1) / len, uy = (y2 - y1) / len, px = -uy * 2.4, py = ux * 2.4;
      const c = e.warn ? COL.warn : COL.up;
      out += `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${c}" stroke-width="1.8" stroke-linecap="round"/>`;
      // a chevron on links that carry no data, pointing the way work moves along the pipeline
      if (e.step) out += `<path d="M${mx - ux * 3 - uy * 4} ${my - uy * 3 + ux * 4} L${mx + ux * 3} ${my + uy * 3} L${mx - ux * 3 + uy * 4} ${my - uy * 3 - ux * 4}" fill="none" stroke="${c}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>`;
      else out += packets(x1 + px, y1 + py, x2 + px, y2 + py, e.ab, e.busy, COL.pkt) + packets(x2 - px, y2 - py, x1 - px, y1 - py, e.ba, e.busy, COL.pkt);
      if (e.label) out += faintText(mx, my - 8, e.label, { fill: e.warn ? COL.warn : COL.sub, open: 'svc:backups' });
    }
    // the boot SSD → Toshiba link runs under WD
    const boot = byId['disk:boot'];
    if (boot) for (const a of g.arcs) {
      const t = byId[a.to];
      if (!t || boot.down || t.down) continue;
      const y = boot.y + boot.h / 2 + 3, x1 = boot.x - 26, x2 = t.x + 26, mx = (x1 + x2) / 2;
      const path = `M${x1} ${y} Q${mx} ${y + 46} ${x2} ${y}`;
      out += `<path d="${path}" fill="none" stroke="${COL.up}" stroke-width="1.8" stroke-linecap="round"/>` + packets(0, 0, 0, 0, a.bps, BUSY.disk, COL.pkt, path) +
        faintText(mx, y + 38, a.label, { open: 'svc:backups' });
    }
    const pih = byId['svc:pihole'], home = byId['svc:home'];
    if (pih && home) out += faintText(home.x + 8, (home.y + pih.y) / 2 + 4, 'DNS', { anchor: 'start' });
    return `<svg class="hub" viewBox="0 0 400 432" aria-label="Services map">${out}${g.nodes.map(nodeSvg).join('')}</svg>`;
  }

  // ---------- charts you can read ----------
  // A chart with `scrub` set registers how many slots it has and what each one says; tapping,
  // dragging or hovering picks the slot under the pointer (see the pointer handlers at the end).
  // The pick is kept per chart, so the 30-second re-render does not wipe what you are reading.
  let scrubbers = {};
  const scrubPick = id => { const i = state.pick[id], s = scrubbers[id]; return s && i != null && i < s.n ? i : null; };
  const readout = (id, hint) => { const i = scrubPick(id); return `<div class="readout ${i == null ? 'hint' : ''}" data-readout="${id}">${esc(i == null ? hint : scrubbers[id].text(i))}</div>`; };

  // 24 h of IPv6 checks (one every 3 min) folded into at most 96 columns of a few checks each;
  // a column is red if any check in it failed.
  function v6Cols(mon) {
    const hist = mon?.history || [], per = Math.max(1, Math.ceil(hist.length / 96)), cols = [];
    for (let i = 0; i < hist.length; i += per) { const xs = hist.slice(i, i + per); cols.push({ ok: xs.every(x => x.status === 1), xs }); }
    return cols;
  }
  function v6Text(c) {
    const a = c.xs[0].time * 1000, b = c.xs[c.xs.length - 1].time * 1000, bad = c.xs.filter(x => x.status !== 1);
    const when = c.xs.length > 1 ? ist.format(a) + ' – ' + istTime.format(b) : ist.format(a);
    return when + ' · ' + (!bad.length ? 'up' : bad.length === c.xs.length ? 'down' : 'down at ' + bad.map(x => istTime.format(x.time * 1000)).join(', '));
  }
  function ipv6Chart(mon, h = 30, scrub) {
    const cols = v6Cols(mon);
    if (!cols.length) return '<div class="note">No IPv6 checks recorded yet.</div>';
    if (scrub) scrubbers[scrub] = { n: cols.length, text: i => v6Text(cols[i]) };
    const w = 300, cw = w / cols.length, pick = scrub ? scrubPick(scrub) : null;
    return `<svg viewBox="0 0 ${w} ${h}" width="100%" height="${h}" preserveAspectRatio="none" style="display:block"${scrub ? ` class="scrub ${pick != null ? 'picked' : ''}" data-scrub="${scrub}" role="img" aria-label="IPv6 checks over the last 24 hours"` : ''}>
      ${cols.map((c, i) => `<rect data-i="${i}"${i === pick ? ' class="on"' : ''} x="${(i * cw).toFixed(2)}" y="${c.ok ? h * .2 : 0}" width="${Math.max(cw - .6, .4).toFixed(2)}" height="${c.ok ? h * .6 : h}" fill="${c.ok ? '#33413a' : '#ff5a45'}"/>`).join('')}
    </svg><div class="axis"><span>${esc(istTime.format(cols[0].xs[0].time * 1000))}</span><span>now</span></div>` +
      (scrub ? readout(scrub, 'Tap or drag along the chart to see times') : '');
  }

  // Each outage: the first failed check until the next good one (checks are 3 min apart), newest first.
  function v6Outages(mon) {
    const out = []; let cur = null;
    for (const x of mon?.history || []) {
      if (x.status !== 1) { if (!cur) cur = { from: x.time, to: null }; }
      else if (cur) { cur.to = x.time; out.push(cur); cur = null; }
    }
    if (cur) out.push(cur);
    return out.reverse();
  }
  const outages = mon => v6Outages(mon).length;

  // Recent readings (one per poll). `at` gives each reading's time; older snapshots kept fewer
  // times than readings, so times line up from the newest end and missing ones fall back to "reading n".
  const spark = (arr, warnAt, scrub, at, fmt) => {
    if (!arr || arr.length < 2) return '';
    const w = 100, h = 24, lo = Math.min(...arr), hi = Math.max(...arr), span = (hi - lo) || 1;
    const pts = arr.map((v, i) => [+(i * (w - 6) / (arr.length - 1) + 3).toFixed(1), +(h - 4 - (v - lo) / span * (h - 8)).toFixed(1)]);
    const last = pts[pts.length - 1], hot = warnAt != null && arr[arr.length - 1] >= warnAt;
    const ts = i => (at || [])[(at || []).length - (arr.length - i)];
    if (scrub) scrubbers[scrub] = { n: arr.length, pts, text: i => (ts(i) ? istTime.format(ts(i) * 1000) : 'reading ' + (i + 1) + ' of ' + arr.length) + ' · ' + fmt(arr[i]) };
    const pick = scrub ? scrubPick(scrub) : null, mk = pts[pick ?? arr.length - 1];
    return `<svg viewBox="0 0 ${w} ${h}" preserveAspectRatio="none"${scrub ? ` class="scrub ${pick != null ? 'picked' : ''}" data-scrub="${scrub}"` : ''}><polyline points="${pts.map(p => p.join(',')).join(' ')}" fill="none" stroke="${hot ? COL.warn : '#7d888c'}" stroke-width="1.5" vector-effect="non-scaling-stroke"/><circle cx="${last[0]}" cy="${last[1]}" r="2.5" fill="#e9ecea"/>` +
      (scrub ? `<line class="mk" x1="${mk[0]}" x2="${mk[0]}" y1="0" y2="${h}" stroke="#e9ecea" stroke-width="1" vector-effect="non-scaling-stroke" opacity=".5"/>` : '') + `</svg>` +
      (scrub ? readout(scrub, 'tap for readings') : '');
  };

  // ---------- detail screen building blocks ----------
  const CHEV_L = '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12.5 4.5 7 10l5.5 5.5"/></svg>';
  const CHEV_R = '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M7.5 4.5 13 10l-5.5 5.5"/></svg>';
  // Phones get a navigation bar ("‹ Map", like any app's back button); wide screens have no
  // back at all, the column just shows whatever is selected on the map.
  const head = (eyebrow, title, pill, pillCls, wideBtn) =>
    `<div class="navbar"><button class="back" data-back>${CHEV_L}<span>${state.auth ? 'Cancel' : 'Map'}</span></button></div>` +
    `<div class="d-head"><div class="ttl"><div class="eyebrow">${esc(eyebrow)}</div><h2>${esc(title)}</h2></div>${pill ? `<span class="pill ${pillCls}">${esc(pill)}</span>` : ''}${wideBtn ? `<button class="textbtn" data-back>${esc(wideBtn)}</button>` : ''}</div>`;
  const stat = (l, v, unit, sub, cls, extra) => `<div class="stat ${cls || ''}"><div class="l">${esc(l)}</div><div class="v">${esc(v ?? '—')}${unit ? `<small>${esc(unit)}</small>` : ''}</div>${sub ? `<div class="s">${esc(sub)}</div>` : ''}${extra || ''}</div>`;
  // A rate as a stat: the number big, the unit small, so "2.1 MB/s" never gets cut off.
  const rateStat = (l, bps, sub, cls) => { const [v, u] = fmtRate(bps).split(' '); return stat(l, v, u || '', sub, cls); };
  const stats = items => { const xs = items.filter(Boolean); return `<div class="stats ${xs.length === 4 ? 'n4' : ''}" style="--n:${xs.length === 4 ? 2 : xs.length}">${xs.join('')}</div>`; };
  const row = (k, v, cls, sub) => `<div class="row"><div class="k">${esc(k)}${sub ? `<small>${esc(sub)}</small>` : ''}</div><div class="v ${cls || ''}">${esc(v)}</div></div>`;
  const list = rows => `<div class="list">${rows.filter(Boolean).join('')}</div>`;
  const sec = (a, b) => `<div class="sec"><span>${esc(a)}</span>${b ? `<span>${esc(b)}</span>` : ''}</div>`;
  const sw = (cat, on) => `<button class="sw" role="switch" aria-checked="${on}" data-mute="${esc(cat)}" aria-label="Mute ${esc(catName(cat))} alerts"></button>`;
  const bar = (pct, w, b) => `<div class="bar"><i class="${lvl(pct, w, b)}" style="width:${Math.min(Math.max(pct || 0, 0), 100)}%"></i><b style="left:${b}%"></b></div>`;
  const windowNote = m => m.window ? 'Averages over the last ' + fmtAge(m.window) : 'Rates appear after two readings';

  // The link a node stands for, drawn the same way as on the map: top arrow left→right,
  // bottom arrow right→left, dots moving while data flows that way.
  function pairHero(a, b, top, bot, note) {
    const box = (x, label) => `<rect x="${x}" y="24" width="76" height="50" rx="11" fill="#171c1f" stroke="${COL.edge}"/><text x="${x + 38}" y="54" text-anchor="middle" font-size="14" font-weight="700">${esc(label)}</text>`;
    const arrow = (y, dir, o) => {
      const [x1, x2] = dir > 0 ? [88, 234] : [234, 88];
      return `<line x1="${x1}" y1="${y}" x2="${x2}" y2="${y}" stroke="${o.c}" stroke-width="2" ${o.dashed ? 'stroke-dasharray="5 4"' : ''}/>` +
        `<path d="M${x2 - dir * 7} ${y - 5} L${x2} ${y} L${x2 - dir * 7} ${y + 5}" fill="none" stroke="${o.c}" stroke-width="2" stroke-linejoin="round"/>` +
        (o.dashed ? '' : packets(x1, y, x2 - dir * 8, y, o.bps, o.busy, COL.pkt));
    };
    return `<div class="hero"><svg viewBox="0 0 322 98" role="img" aria-label="${esc(a + ' to ' + b + ': ' + top.label + '. ' + b + ' to ' + a + ': ' + bot.label)}">
      ${box(4, a)}${box(242, b)}
      ${arrow(38, 1, top)}<text x="161" y="28" text-anchor="middle" font-size="11.5" fill="${top.tc || COL.sub}">${esc(top.label)}</text>
      ${arrow(60, -1, bot)}<text x="161" y="82" text-anchor="middle" font-size="11.5" fill="${bot.tc || COL.sub}">${esc(bot.label)}</text>
    </svg>${note ? `<div class="note">${esc(note)}</div>` : ''}</div>`;
  }

  // Header pill for an item: red while an alert notifies, amber when its alerts are all muted.
  function alertPill(id, m, okText) {
    const al = m.alerts.filter(a => alertNode(a, m) === id), live = al.filter(a => !a.muted).length;
    if (live) return [live + ' alert' + (live > 1 ? 's' : ''), 'bad'];
    if (al.length) return [al.length + ' muted alert' + (al.length > 1 ? 's' : ''), 'warn'];
    return [okText, 'ok'];
  }

  function alertsFor(id, m) {
    const al = m.alerts.filter(a => alertNode(a, m) === id);
    const cats = [...new Set(al.map(a => a.cat))];
    return cats.map(c => {
      const items = al.filter(a => a.cat === c), muted = !!m.mutes[c];
      return `<div class="alert ${muted ? 'muted' : ''}">${items.map(a => `<p>${esc(a.text)}</p>`).join('')}
        <div class="mute-row"><div class="k">${muted ? 'Muted: no Slack messages for ' : 'Mute '}${esc(catName(c).toLowerCase())} alerts</div>${sw(c, muted)}</div></div>`;
    }).join('');
  }

  const svcList = items => items.length ? list(items.map(s => `<div class="row"><span class="dot ${s.cls === 'good' ? '' : s.cls}"></span><div class="k">${esc(s.name)}${s.err ? `<small>${esc(s.err)}</small>` : ''}${s.grabbed ? '<small>ARM instance grabbed</small>' : ''}</div><div class="v ${s.cls === 'off' ? 'dim' : s.cls}">${esc(s.status)}</div></div>`)) : '<div class="note">No services reported.</div>';

  // Previous / next item in map order, so a phone can step through without going back.
  function pager(id, order) {
    const i = order.findIndex(n => n.id === id);
    if (i < 0) return '';
    const p = order[(i - 1 + order.length) % order.length], n = order[(i + 1) % order.length];
    return `<div class="pager"><button data-open="${esc(p.id)}" aria-label="Previous: ${esc(p.name)}">${CHEV_L}<span>${esc(p.name)}</span></button><button class="next" data-open="${esc(n.id)}" aria-label="Next: ${esc(n.name)}"><span>${esc(n.name)}</span>${CHEV_R}</button></div>`;
  }

  function piSheet(m) {
    const s = m.pi.sys, p = m.pi.procs, tr = m.pi.trends;
    if (!m.pi.online) return head('Home server', 'Raspberry Pi 5', 'Offline', 'off') + alertsFor('pi5', m) + `<div class="note">Last good data ${esc(ago(m.pi.meta?.fetched_at))}.</div>`;
    const thr = parseInt(s.throttle, 16), thrNow = Number.isNaN(thr) || (thr & 0xF) !== 0, thrPast = !Number.isNaN(thr) && (thr & 0xF0000) !== 0;
    const pill = alertPill('pi5', m, 'Healthy');
    const svc = m.pi.services, down = svc.filter(x => x.cls === 'bad').length;
    const load = String(s.load || '').split(' ');
    return head('Home server · up ' + shortUptime(s.uptime), 'Raspberry Pi 5', pill[0], pill[1]) +
      alertsFor('pi5', m) +
      stats([
        stat('CPU temp', s.temp, '°C', 'fan level ' + (s.fan ?? '—'), lvl(num(s.temp), 70, 75), spark(tr.temp, 70, 'temp', tr.at, v => v + ' °C')),
        stat('Memory', s.ram_pct, '%', fmtBytes(num(s.ram_u) * 1048576) + ' of ' + fmtBytes(num(s.ram_t) * 1048576), lvl(num(s.ram_pct), 75, 85), spark(tr.ram, 85, 'ram', tr.at, v => v + '%')),
        stat('Load', load[0], '', '5 / 15 min: ' + load.slice(1).join(' / '), lvl(num(load[0]), 4, 6)),
        s.power_w != null ? stat('Power', s.power_w, 'W', 'board only, not the drives') : '',
      ]) +
      list([
        row('Throttling', thrNow ? 'now' : thrPast ? 'earlier since boot' : 'none', thrNow ? 'bad' : thrPast ? 'warn' : 'good', s.throttle_desc && s.throttle_desc !== 'none' ? s.throttle_desc : ''),
        s.input_v != null ? row('Power supply', s.input_v.toFixed(2) + ' V', s.input_v < 4.8 ? 'bad' : s.input_v < 4.95 ? 'warn' : 'good', s.input_v < 4.8 ? 'below 4.8 V: the Pi will under-volt' : '') : '',
        row('Out-of-memory kills', s.oom === 'none' ? 'none' : s.oom_victims, s.oom === 'none' ? 'good' : 'bad'),
        row('Crash log', s.crash_msg === 'none' ? 'clean' : s.crash_msg, s.crash_msg === 'none' ? 'good' : 'bad'),
        row('I/O wait', s.iowait + '%', lvl(num(s.iowait), 20, 50)),
        row('Zombie processes', s.zombies, num(s.zombies) > 5 ? 'bad' : ''),
        row('Swap used', s.swap + ' MiB'),
        m.pi.st.fd ? row('Open file handles', m.pi.st.fd) : '',
      ]) +
      sec('Busiest processes') +
      list([['CPU', p.cpu_top], ['Memory', p.ram_top], ['Disk I/O', p.io_top]].map(([k, v]) => `<div class="row"><div class="k">${esc(k)}<small class="mono">${esc(String(v || 'none').trim().split(/\)\s+/).join(')  ·  '))}</small></div></div>`)) +
      sec('Services', (svc.length - down) + ' of ' + svc.length + ' healthy') + svcList(svc) +
      (m.containers.length ? containerList(m) : sec('Docker') +
      list([
        row('Unhealthy containers', m.pi.docker.unhealthy || 'none', m.pi.docker.unhealthy && m.pi.docker.unhealthy !== 'none' ? 'bad' : 'good'),
        row('Stopped containers', m.pi.docker.down || 'none', m.pi.docker.down && m.pi.docker.down !== 'none' ? 'warn' : 'good'),
      ]));
  }

  function vmSheet(v, m) {
    const t = m.tunnels[m.vms.indexOf(v)];
    const piSide = t.up, vmSide = v.online ? v.tunnelOk : null;
    const hero = pairHero('Pi 5', v.name,
      { c: piSide ? COL.good : COL.bad, dashed: !piSide, tc: piSide ? null : COL.bad, bps: t.rate?.tx_bps, busy: BUSY.tunnel,
        label: piSide ? ['ping ' + (t.ms != null ? t.ms + ' ms' : 'ok'), t.rate ? fmtRate(t.rate.tx_bps) : ''].filter(Boolean).join(' · ') : 'no reply from ' + v.name },
      { c: vmSide == null ? COL.off : vmSide ? COL.good : COL.bad, dashed: !vmSide, tc: vmSide === false ? COL.bad : null, bps: t.rate?.rx_bps, busy: BUSY.tunnel,
        label: vmSide == null ? 'VM not reporting' : vmSide ? ['ping ' + (v.piMs != null ? v.piMs + ' ms' : 'ok'), t.rate ? fmtRate(t.rate.rx_bps) : ''].filter(Boolean).join(' · ') : 'cannot reach the Pi' },
      t.rate ? 'WireGuard tunnel wg1 · ' + windowNote(m).toLowerCase() : 'WireGuard tunnel wg1');
    if (!v.online) return head('Oracle VM · ' + v.host, v.name, 'Offline', 'off') + alertsFor(v.id, m) + hero + `<div class="note">Last good data ${esc(ago(v.meta?.fetched_at))}.</div>`;
    const tunnelDown = !t.up || !v.tunnelOk;
    const pill = tunnelDown ? ['Tunnel down', 'bad'] : alertPill(v.id, m, 'Healthy');
    return head('Oracle VM · ' + v.host, v.name, pill[0], pill[1]) +
      alertsFor(v.id, m) + hero +
      stats([
        stat('Memory', v.ram, '%', v.ram_u != null ? fmtBytes(v.ram_u * 1048576) + ' of ' + fmtBytes(v.ram_t * 1048576) : '', lvl(v.ram, 75, 85)),
        stat('Disk', v.disk, '%', v.diskInfo ? String(v.diskInfo).split(' (')[0] : '', lvl(v.disk, 80, 90)),
        stat('CPU steal', v.steal, '%', 'load ' + String(v.load || '').split(' ')[0], lvl(v.steal, 10, 25), spark(v.stealTrend, null, 'steal-' + v.id, v.stealAt, x => x + '%')),
      ]) +
      list([
        t.hs != null ? row('Last WireGuard handshake', fmtAge(t.hs) + ' ago', t.hs > 300 ? 'bad' : t.hs > 180 ? 'warn' : 'good', 'renews about every 2 min while the tunnel is up') : '',
        row('Relays', vmRelays(v, m).join(', ') || 'nothing', '', m.jfRelays.includes(v.name) ? 'the load balancer sends Jellyfin here' : 'the load balancer sends Jellyfin to ' + m.jfRelays.join(' and ')),
        v.cache != null && m.jfRelays.includes(v.name) ? (v.hitsN + v.missesN ? row('Jellyfin cache hit rate', v.cache + '%', '', (v.hits || 0) + ' hits · ' + (v.misses || 0) + ' misses today')
          : row('Jellyfin cache', 'no requests', 'dim', 'nothing streamed through this VM today')) : '',
        row('Out-of-memory kills', v.oom === 'none' ? 'none' : v.oomVictims, v.oom === 'none' ? 'good' : 'bad'),
        v.load ? row('Load average', String(v.load).split(' ').join(' · '), '', '1, 5 and 15 min') : '',
        row('Uptime', shortUptime(v.uptime)),
        t.endpoint ? row('Public endpoint', t.endpoint, 'dim') : '',
      ]) +
      sec('Services') + svcList(v.services);
  }

  function diskSheet(dk, m) {
    const id = 'disk:' + dk.id, short = dk.label.replace(' HDD', '');
    const free = dk.size_bytes != null && dk.used_bytes != null ? dk.size_bytes - dk.used_bytes : null;
    const pill = !dk.online ? ['Offline', 'bad'] : dk.pct >= 90 ? ['Nearly full', 'bad'] : dk.pct >= 80 ? ['Filling up', 'warn'] : dk.smart !== 'ok' ? ['SMART warning', 'bad'] : ['Healthy', 'ok'];
    const io = (verb, bps) => dk.rd == null ? 'measuring…' : bps >= BUSY.disk ? verb + ' ' + fmtRate(bps) : 'quiet · ' + fmtRate(bps);
    const arrow = bps => dk.online ? { c: COL.good, bps, busy: BUSY.disk, tc: bps >= BUSY.disk ? COL.fg : null } : { c: COL.bad, dashed: true, tc: COL.bad };
    const hero = pairHero('Pi 5', short,
      { ...arrow(dk.wr), label: dk.online ? io('writing', dk.wr) : 'drive offline' },
      { ...arrow(dk.rd), label: dk.online ? io('reading', dk.rd) : 'drive offline' },
      dk.rd != null ? windowNote(m) + (dk.id === 'boot' ? ' · the OS and every container live on this drive' : '') : 'Read and write rates appear after two readings');
    const usbCls = !dk.usb_mbps ? 'bad' : dk.usb_mbps < 5000 ? 'warn' : 'good';
    return head('Drive on the Pi', dk.label, pill[0], pill[1]) + alertsFor(id, m) +
      `<div class="cap"><div class="big"><b>${esc(dk.pct ?? '—')}%</b><span>${free != null ? esc(fmtBytes(free)) + ' free' : ''}</span></div>
        ${bar(dk.pct, 80, 90)}<div class="bar-l"><span>${dk.used_bytes != null ? esc(fmtBytes(dk.used_bytes)) + ' used' : ''}</span><span>${dk.size_bytes != null ? esc(fmtBytes(dk.size_bytes)) : ''} · alert at 90%</span></div></div>` +
      hero +
      list([
        row('Temperature', dk.temp_c != null ? dk.temp_c + ' °C' : 'not reported', dk.temp_c == null ? 'dim' : lvl(dk.temp_c, 50, 55) || 'good', dk.temp_c == null ? 'this drive’s USB adapter does not pass it through' : dk.temp_c >= 55 ? 'hot for a hard drive' : 'from SMART'),
        row('SMART', dk.smart === 'ok' ? 'no problems' : dk.smart, dk.smart === 'ok' ? 'good' : 'bad'),
        row('USB link', dk.usb_mbps ? (dk.usb_mbps >= 5000 ? dk.usb_mbps / 1000 + ' Gbps' : dk.usb_mbps + ' Mbps') : 'offline', usbCls, dk.usb_driver ? 'driver ' + dk.usb_driver + (dk.usb_driver === 'uas' ? ' (fast)' : '') : ''),
        dk.id === 'boot' ? row('Root filesystem', m.pi.st.filesys === 'RW' ? 'read-write' : m.pi.st.filesys, m.pi.st.filesys === 'RW' ? 'good' : 'bad') : '',
        dk.id === 'boot' ? row('Inodes used', m.pi.st.inodes + '%', lvl(num(m.pi.st.inodes), 80, 90)) : '',
        dk.id === 'boot' ? row('Lifetime writes', m.pi.st.boot_tbw || '—', 'dim') : '',
        m.backups && (dk.id === 'boot' || dk.id === 'wd') ? tapRow('svc:backups', 'Backups', dk.id === 'boot' ? 'copied to WD and off-site' : 'snapshots and images of the boot SSD', 'details') : '',
      ]);
  }

  function netSheet(m) {
    const n = m.net, mon = n.mon, ok = (b, t, f) => [b ? t : f, b ? 'good' : 'bad'];
    const v6 = !mon ? ok(n.ip6, 'up', 'down') : mon.stale ? ['monitor stale', 'warn'] : ok(mon.state === 'up', 'up', 'down');
    const tr = n.traffic;
    const bad = !n.ip4 || !n.dns4 || !n.dns6 || v6[1] !== 'good';
    const io = (verb, bps) => bps == null ? 'measuring…' : verb + ' ' + fmtRate(bps);
    const arrow = bps => n.ip4 ? { c: COL.good, bps, busy: BUSY.wan } : { c: COL.bad, dashed: true, tc: COL.bad };
    return head('Checked from the Pi', 'Internet', bad ? 'Problem' : 'Connected', bad ? 'bad' : 'ok') + alertsFor('net', m) +
      pairHero('Pi 5', 'Internet', { ...arrow(n.up), label: n.ip4 ? io('upload', n.up) : 'no IPv4' }, { ...arrow(n.down), label: n.ip4 ? io('download', n.down) : 'no IPv4' },
        n.down != null ? windowNote(m) + ' · includes the VM tunnels and streams' : 'Rates appear after two readings') +
      stats([
        stat('IPv4', n.ip4 ? '✓' : '✗', '', n.ms != null ? n.ms + ' ms to 1.1.1.1' : '', n.ip4 ? 'good' : 'bad'),
        stat('IPv6', v6[1] === 'good' ? '✓' : '✗', '', mon?.since ? (mon.state === 'up' ? 'up' : 'down') + ' since ' + istTime.format(mon.since * 1000) : v6[0], v6[1]),
        stat('DNS', n.dns4 && n.dns6 ? '✓' : '✗', '', 'v4 ' + (n.dns4 ? 'ok' : 'failing') + ' · v6 ' + (n.dns6 ? 'ok' : 'failing'), n.dns4 && n.dns6 ? 'good' : 'bad'),
      ]) +
      sec('IPv6 from Cloudflare, last 24 h', outages(mon) + ' outage' + (outages(mon) === 1 ? '' : 's')) +
      `<div style="margin-top:8px">${ipv6Chart(mon, 34, 'v6')}</div>` +
      (v6Outages(mon).length ? list(v6Outages(mon).slice(0, 6).map(o => row(ist.format(o.from * 1000), o.to ? 'down ' + fmtAge(o.to - o.from) : 'still down', 'bad', o.to ? 'back at ' + istTime.format(o.to * 1000) : 'since the last check'))) : '') +
      sec('Traffic') +
      list(tr ? [row('Today', '↓ ' + tr.today.rx + '  ↑ ' + tr.today.tx), row('This month', '↓ ' + tr.month.rx + '  ↑ ' + tr.month.tx)] : [row('Today', n.trafficText || '—')]);
  }

  function vpnSheet(m) {
    const on = m.vpn.filter(c => c.online).length, r = m.vpnRate;
    return head('WireGuard on wg0', 'PiVPN', on + ' of ' + m.vpn.length + ' connected', on ? 'ok' : 'off') + alertsFor('vpn', m) +
      stats([
        stat('Connected now', on, 'of ' + m.vpn.length, 'handshake in the last 3 min', on ? 'good' : ''),
        r.rx == null ? stat('Traffic', '—', '', 'after two readings') : rateStat('Traffic', (r.rx || 0) + (r.tx || 0), windowNote(m).replace('Averages over', 'average,')),
      ]) +
      sec('Clients') +
      (m.vpn.length ? list(m.vpn.map(c => `<div class="row"><span class="dot ${c.online ? '' : 'off'}"></span><div class="k">${esc(c.name)}<small>${c.online ? 'connected now' : c.last_seen ? 'last seen ' + esc(c.last_seen) : 'never connected'}${c.ip ? ' · ' + esc(c.ip) : ''}</small></div><div class="v dim">↓ ${esc(c.rx)} ↑ ${esc(c.tx)}</div></div>`))
        : '<div class="note">No PiVPN clients configured.</div>');
  }

  function tsSheet(m) {
    const t = m.ts, run = t.state === 'Running', p = t.peers;
    const [ip, host] = String(t.self || '').split(' ');
    const idle = t.rx != null && Math.max(t.rx || 0, t.tx || 0) < BUSY.ts;
    return head('Mesh VPN', 'Tailscale', run ? 'Running' : (t.state || 'Offline'), run ? 'ok' : 'bad') + alertsFor('ts', m) +
      stats([
        stat('State', run ? 'up' : 'down', '', t.state || '', run ? 'good' : 'bad'),
        stat('Peers online', p ? p.online : '—', p ? 'of ' + p.total : '', p && !p.online ? 'none right now' : p && idle ? 'idle, no data moving' : ''),
      ]) +
      list([row('This device', host || '—'), row('Tailscale address', ip && ip !== 'OFFLINE' ? ip : '—', 'dim'),
        t.rx != null ? row('Traffic', fmtRate((t.rx || 0) + (t.tx || 0)), '', windowNote(m)) : '']);
  }

  // ---------- services screens ----------
  const VIA_NAME = s => s.via === 'vm' ? (s.vm || 'VM') + ' relay' : s.via === 'cloudflare' ? 'Cloudflare' : 'home / VPN';
  const DRIVE_NAME = { wd: 'WD', toshiba: 'Toshiba', boot: 'Boot SSD' };
  const METHOD = { DirectPlay: 'Direct play', DirectStream: 'Direct stream', Transcode: 'Transcoding' };
  const RELAY_NAME = { jellyfin: 'Jellyfin', jellyseerr: 'Jellyseerr', pivpn: 'PiVPN', ssh: 'SSH' };
  // What a VM forwards to the Pi: its running *-tunnel services, minus Jellyfin when the load balancer doesn't send it there
  const vmRelays = (v, m) => v.services.filter(x => /-tunnel$/.test(x.name) && x.cls === 'good').map(x => x.name.replace(/-tunnel$/, ''))
    .filter(k => k !== 'jellyfin' || m.jfRelays.includes(v.name)).map(k => RELAY_NAME[k] || k);
  const BK_NAME = { weekly: ['Weekly snapshot', 'rsync of the boot SSD to WD'], cloud: ['Cloud copy', 'weekly archive uploaded off-site'], monthly: ['Monthly image', 'full boot SSD image to WD'] };
  const appPill = (id, m, app, okText) => !app ? ['No data', 'off'] : !app.up ? ['Not answering', 'bad'] : alertPill(id, m, okText);
  function ctrInfo(c) {
    if (c.state === 'running') return c.health === 'unhealthy' ? ['unhealthy', 'bad'] : c.health === 'health: starting' ? ['starting', 'warn'] : [c.health === 'healthy' ? 'healthy' : 'running', 'good'];
    if (c.state === 'restarting' || c.state === 'dead') return [c.state, 'bad'];
    if (c.state === 'created') return ['not started', 'off'];
    return ['stopped', 'off'];   // exited: health.sh treats a stopped container as intentional
  }
  // Every container, problems first, with one coloured word each.
  function containerList(m) {
    const rank = { bad: 0, warn: 1, good: 2, off: 3 };
    const cs = m.containers.map(c => ({ c, info: ctrInfo(c) })).sort((a, b) => rank[a.info[1]] - rank[b.info[1]] || a.c.name.localeCompare(b.c.name));
    return sec('Containers', m.containers.filter(c => c.state === 'running').length + ' of ' + m.containers.length + ' running') +
      list(cs.map(({ c, info: [v, cls] }) => `<div class="row"><span class="dot ${cls === 'good' ? '' : cls}"></span><div class="k">${esc(c.name)}</div><div class="v ${cls === 'off' ? 'dim' : cls}">${esc(v)}</div></div>`));
  }
  const containerRow = (m, name, label) => { const c = m.containers.find(x => x.name === name); if (!c) return ''; const [v, cls] = ctrInfo(c); return row(label || 'Container', v, cls === 'off' ? 'dim' : cls); };
  const serviceRow = (m, name) => { const x = m.pi.services.find(v => v.name === name); return x ? row('Service', x.status, x.cls === 'off' ? 'dim' : x.cls, x.err) : ''; };
  const tapRow = (id, k, sub, v, cls) => `<div class="row tap" data-open="${esc(id)}"><div class="k">${esc(k)}${sub ? `<small>${esc(sub)}</small>` : ''}</div><div class="v ${cls || ''}">${esc(v)}</div>${CHEV_R}</div>`;

  function jellyfinSheet(m, g) {
    const jf = m.apps.jellyfin, ss = g.sessions, n = g.playing.length;
    const p = appPill('svc:jellyfin', m, jf, n ? n + ' watching' : 'Healthy');
    const card = s => `<div class="sess">
        <div class="sh"><b>${esc(s.title)}</b><span class="pill ${s.paused ? 'off' : 'ok'}">${s.paused ? 'paused' : 'playing'}</span></div>
        <div class="chain">${[DRIVE_NAME[s.drive] || 'library', 'Jellyfin', VIA_NAME(s), s.device || s.client || 'viewer'].map(esc).join('<i>→</i>')}</div>
        <div class="ss">${esc([s.user, METHOD[s.method] || s.method, s.bitrate_bps ? fmtRate(s.bitrate_bps / 8) : ''].filter(Boolean).join(' · '))}</div>
        ${s.progress_pct != null ? `<div class="bar thin"><i style="width:${Math.min(100, Math.max(0, s.progress_pct))}%"></i></div>` : ''}
      </div>`;
    // nginx on the relay VMs caches artwork and web files (never video): their hits and misses today, added up
    const relays = m.vms.filter(v => m.jfRelays.includes(v.name));
    const hits = relays.reduce((t, v) => t + v.hitsN, 0), total = hits + relays.reduce((t, v) => t + v.missesN, 0);
    const pct = total ? Math.round(hits * 100 / total) : null;
    const way = (id, name, sub, test, ok) => { const k = g.playing.filter(test).length; return tapRow(id, name, sub, !ok ? 'down' : k ? k + ' watching' : 'nobody', !ok ? 'bad' : k ? 'good' : 'dim'); };
    const cf = m.apps.cloudflared;
    return head('Media server', 'Jellyfin', p[0], p[1]) + alertsFor('svc:jellyfin', m) +
      (jf?.up ? stats([
        stat('Watching', n, '', ss.length > n ? (ss.length - n) + ' paused' : n ? 'right now' : 'nobody right now', n ? 'good' : ''),
        stat('Cache hit rate', pct ?? '—', pct != null ? '%' : '', total ? hits + ' of ' + total + ' today, ' + relays.map(v => v.name).join(' + ') : 'no requests today'),
      ]) : '') +
      (ss.length ? sec('Watching now', ss.length + ' session' + (ss.length > 1 ? 's' : '')) + ss.map(card).join('')
        : '<div class="note" style="margin:0 2px 14px">Nobody is watching. A stream shows here with the drive it reads from and the way it leaves the house, and the same chain lights up on the map.</div>') +
      sec('Ways in') + list([
        way('svc:home', 'Home & VPN', 'Wi-Fi, PiVPN and Tailscale', s => s.via === 'home', true),
        way('svc:cf', 'Cloudflare Tunnel', 'the public web address', s => s.via === 'cloudflare', !cf || (cf.up && cf.edge_links > 0)),
        ...relays.map((v, i) => way(v.id, v.name, 'load balancer · cache ' + (v.hitsN + v.missesN ? v.cache + '% hits' : 'idle today'), s => s.vm === v.name, v.online && m.tunnels[m.vms.indexOf(v)].up && v.tunnelOk)),
      ]) +
      sec('Server') + list([row('Answering', !jf ? 'no data' : jf.up ? 'yes' : 'no', !jf ? 'dim' : jf.up ? 'good' : 'bad'), containerRow(m, 'jellyfin')]) +
      '<p class="note">The Oracle load balancer sends Jellyfin only to ' + esc(relays.map(v => v.name).join(' and ')) + '. Their nginx keeps artwork and web files (never video), so repeat visits load without reaching the Pi.</p>';
  }

  function aria2Sheet(m) {
    const a = m.apps.aria2;
    const p = appPill('svc:aria2', m, a, a?.active ? 'Downloading' : 'Idle');
    return head('Downloader', 'aria2', p[0], p[1]) + alertsFor('svc:aria2', m) +
      (a?.up ? stats([
        rateStat('Download', a.down_bps, 'from torrent peers', a.down_bps > 0 ? 'good' : ''),
        rateStat('Upload', a.up_bps, 'to peers'),
        stat('Active', a.active, '', a.waiting ? a.waiting + ' waiting' : 'none waiting'),
      ]) : '') +
      (a?.items?.length ? sec('Downloading') + list(a.items.map(i => {
        const pct = typeof i.pct === 'number' && Number.isFinite(i.pct) ? Math.max(0, Math.min(100, i.pct)) : 0;
        return `<div class="row"><div class="k">${esc(i.name)}<small>${esc(fmtBytes(i.size))} · ${esc(fmtRate(i.down_bps))}</small><div class="bar thin"><i style="width:${pct}%"></i></div></div><div class="v">${pct}%</div></div>`;
      }))
        : '<p class="note">Nothing downloading. Downloads land on the boot SSD, then Sonarr or Radarr move them to WD or Toshiba.</p>') +
      sec('Server') + list([serviceRow(m, 'aria2c')]);
  }

  function arrSheet(m) {
    const so = m.apps.sonarr, ra = m.apps.radarr, q = (so?.queue || 0) + (ra?.queue || 0);
    const down = (so && !so.up) || (ra && !ra.up);
    const p = !(so || ra) ? ['No data', 'off'] : down ? ['Not answering', 'bad'] : alertPill('svc:arr', m, q ? q + ' in queue' : 'Healthy');
    const app = (name, x) => row(name, !x ? 'no data' : !x.up ? 'not answering' : x.queue ? x.queue + ' in queue' : 'queue empty', !x ? 'dim' : !x.up ? 'bad' : 'good', name === 'Sonarr' ? 'TV' : 'films');
    const items = [...(so?.items || []).map(i => ({ ...i, app: 'TV' })), ...(ra?.items || []).map(i => ({ ...i, app: 'Film' }))];
    return head('Find and import releases', 'Sonarr & Radarr', p[0], p[1]) + alertsFor('svc:arr', m) +
      list([app('Sonarr', so), app('Radarr', ra), containerRow(m, 'prowlarr', 'Prowlarr (indexers)'), containerRow(m, 'bazarr', 'Bazarr (subtitles)')]) +
      (items.length ? sec('Queue') + list(items.map(i => row(i.title, i.pct != null ? i.pct + '%' : '—', '', i.app + (i.state ? ' · ' + i.state : '')))) : '') +
      '<p class="note">Approved Jellyseerr requests land here. They hand torrents to aria2 and move finished files to WD or Toshiba.</p>';
  }

  function seerrSheet(m) {
    const j = m.apps.jellyseerr;
    const p = appPill('svc:jellyseerr', m, j, j?.pending ? j.pending + ' pending' : 'Healthy');
    if (j?.up && j.pending && p[1] === 'ok') p[1] = 'warn';
    return head('Requests', 'Jellyseerr', p[0], p[1]) + alertsFor('svc:jellyseerr', m) +
      (j?.up ? stats([
        stat('Pending', j.pending, '', 'waiting for your approval', j.pending ? 'warn' : ''),
        stat('In progress', j.processing, '', 'approved, not available yet'),
        stat('All time', j.total, '', j.approved + ' approved'),
      ]) : '') +
      list([containerRow(m, 'jellyseerr')]) +
      '<p class="note">Reached from outside through Cloudflare and all ' + m.vms.length + ' Oracle VMs. Approved requests go to Sonarr or Radarr.</p>';
  }

  function piholeSheet(m) {
    const ph = m.apps.pihole;
    const p = appPill('svc:pihole', m, ph, 'Healthy');
    const pct = ph?.up && ph.queries_15m ? Math.round(ph.blocked_15m * 100 / ph.queries_15m) : null;
    return head('DNS for the house', 'Pi-hole', p[0], p[1]) + alertsFor('svc:pihole', m) +
      (ph?.up ? stats([stat('Queries', ph.queries_15m, '', 'last 15 min'), stat('Blocked', ph.blocked_15m, '', 'last 15 min'), stat('Blocked share', pct ?? '—', pct != null ? '%' : '')]) : '') +
      list([row('Answers over IPv4', m.net.dns4 ? 'yes' : 'no', m.net.dns4 ? 'good' : 'bad'), row('Answers over IPv6', m.net.dns6 ? 'yes' : 'no', m.net.dns6 ? 'good' : 'bad'), containerRow(m, 'pihole')]) +
      '<p class="note">Used by devices set to ask the Pi for DNS and by PiVPN clients.</p>';
  }

  function cfSheet(m) {
    const c = m.apps.cloudflared, rpm = m.rates['cf.requests'] != null ? Math.round(m.rates['cf.requests'] * 60) : null;
    const p = !c ? ['No data', 'off'] : !c.up ? ['Not answering', 'bad'] : !c.edge_links ? ['Down', 'bad'] : c.edge_links < 4 ? ['Degraded', 'warn'] : alertPill('svc:cf', m, 'Connected');
    return head('Public doors', 'Cloudflare Tunnel', p[0], p[1]) + alertsFor('svc:cf', m) +
      (c?.up ? stats([
        stat('Edge links', c.edge_links, 'of 4', 'connections to Cloudflare', c.edge_links >= 4 ? 'good' : c.edge_links ? 'warn' : 'bad'),
        stat('Requests', rpm ?? '—', rpm != null ? '/min' : '', rpm != null ? 'average since the last reading' : 'after two readings'),
      ]) : '') +
      list([serviceRow(m, 'cloudflared')]) +
      '<p class="note">The tunnel carries the public Jellyfin and Jellyseerr addresses, SSH, InfluxDB and this page’s feed from the Pi. If it drops, this page shows the Pi as offline, while the Oracle relay keeps serving Jellyfin and Jellyseerr.</p>';
  }

  function homeSheet(m, g) {
    const on = m.vpn.filter(c => c.online).length, tsRun = m.ts.state === 'Running', tp = m.ts.peers, ph = m.apps.pihole;
    const viewers = g.playing.filter(s => s.via === 'home').length;
    return head('Inside the network', 'Home & VPN', 'Connected', 'ok') +
      list([
        tapRow('vpn', 'PiVPN', on + ' of ' + m.vpn.length + ' clients connected', on ? 'in use' : 'idle', on ? 'good' : 'dim'),
        tapRow('ts', 'Tailscale', tp ? tp.online + ' of ' + tp.total + ' peers online' : '', tsRun ? 'running' : 'down', tsRun ? 'good' : 'bad'),
        tapRow('svc:pihole', 'Pi-hole', 'DNS for devices that use it', !ph ? 'no data' : ph.up ? 'answering' : 'not answering', !ph ? 'dim' : ph.up ? 'good' : 'bad'),
        row('Watching Jellyfin from here', viewers || 'nobody', viewers ? 'good' : 'dim'),
      ]);
  }

  function backupsSheet(m) {
    const bk = m.backups || {}, nowS = Date.now() / 1000, ent = Object.entries(bk).filter(([, b]) => b);
    const st = b => b.running ? ['running now', 'good'] : b.ok_at == null ? ['never', 'bad']
      : [fmtAge(nowS - b.ok_at) + ' ago', nowS - b.ok_at > b.max_days * 86400 ? 'warn' : 'good'];
    const late = ent.filter(([, b]) => st(b)[1] !== 'good').length;
    return head('Boot SSD to WD and off-site', 'Backups', !ent.length ? 'No data' : late ? late + ' overdue' : 'Up to date', !ent.length ? 'off' : late ? 'warn' : 'ok') +
      (ent.length ? list(ent.map(([k, b]) => { const [v, c] = st(b), [name, desc] = BK_NAME[k] || [k, '']; return row(name, v, c, [desc, 'expected at least every ' + b.max_days + ' days'].filter(Boolean).join(' · ')); }))
        : '<div class="note">health.sh reports no backup checks (BACKUP_CHECKS in health.env).</div>') +
      '<p class="note">Time of the last successful run, read from each backup’s own log. Amber once one is overdue. On the services map, the boot SSD’s links to WD and Toshiba move while a backup runs or files are imported.</p>';
  }

  function muteSheet(m) {
    const count = c => m.alerts.filter(a => a.cat === c).length;
    return head('Slack', 'Notifications', null, null, 'Done') +
      list(CATS.map(([c, name, desc]) => `<div class="row"><div class="k">${esc(name)}${count(c) ? ` <span style="color:${m.mutes[c] ? 'var(--warn)' : 'var(--bad)'};font-size:12px">· ${count(c)} ${m.mutes[c] ? 'muted' : 'active'}</span>` : ''}<small>${esc(desc)}</small></div>${sw(c, !!m.mutes[c])}</div>`)) +
      '<p class="note">A muted category stops Slack messages for it. Its alerts stay on this page in amber, so nothing is hidden. The setting is shared by every device.</p>';
  }

  function authSheet() {
    return head('Admin', 'Sign in', null, null, 'Cancel') +
      `<form class="auth" id="auth"><label>User<input name="u" autocomplete="username" required></label><label>Password<input name="p" type="password" autocomplete="current-password" required></label>
      <div class="err" id="auth-err">${esc(state.authErr || '')}</div><button class="primary">Continue</button></form>
      <p class="note">${state.pending === sync ? 'Asked every time you refresh.' : 'Kept only while Notifications is open.'} Never stored.</p>`;
  }

  function sheetHtml(m, ns, g) {
    if (state.auth) return authSheet();
    const id = state.sel;
    if (!id) return '';
    if (id === 'notifications') return muteSheet(m);
    let html = '';
    if (id === 'pi5') html = piSheet(m);
    else if (id === 'net') html = netSheet(m);
    else if (id === 'vpn') html = vpnSheet(m);
    else if (id === 'ts') html = tsSheet(m);
    else if (id.startsWith('disk:')) { const dk = m.disks.find(x => 'disk:' + x.id === id); html = dk ? diskSheet(dk, m) : ''; }
    else if (id.startsWith('svc:')) {
      const fn = { 'svc:jellyfin': jellyfinSheet, 'svc:aria2': aria2Sheet, 'svc:arr': arrSheet, 'svc:jellyseerr': seerrSheet, 'svc:pihole': piholeSheet,
        'svc:cf': cfSheet, 'svc:home': homeSheet, 'svc:backups': backupsSheet }[id];
      html = fn && g ? fn(m, g) : '';
    }
    else { const v = m.vms.find(x => x.id === id); html = v ? vmSheet(v, m) : ''; }
    const order = state.view === 'svc' && g ? [...g.nodes, { id: 'svc:backups', name: 'Backups' }] : [{ id: 'pi5', name: 'Pi 5' }, ...ns];
    return html ? html + pager(id, order) : '';
  }

  // ---------- page ----------
  const BELL = '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M5 8a5 5 0 0 1 10 0c0 5 2 6 2 6H3s2-1 2-6"/><path d="M8.5 17a1.7 1.7 0 0 0 3 0"/></svg>';
  const SYNC = '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M16 10a6 6 0 0 1-10.4 4.1M4 10a6 6 0 0 1 10.4-4.1"/><path d="M14.5 2.5v3.6h-3.6M5.5 17.5v-3.6h3.6"/></svg>';

  function newestFetch(d) {
    return [d.pi5, ...(d._vms || []).map(k => d[k])].map(h => h?._meta?.fetched_at).filter(Boolean).sort().pop();
  }

  function render() {
    const d = state.data;
    if (!d) return;
    clearTimeout(slideOut.t);
    const m = model(d);
    scrubbers = {};
    const ns = nodes(m);
    const g = m.apps ? svcGraph(m, ns) : null;
    const view = g && state.view === 'svc' ? 'svc' : 'net';
    // One tab per map; the dot is the worst state on it and pulses while data is moving there.
    const worst = sts => sts.includes('bad') ? 'bad' : sts.includes('warn') ? 'warn' : 'ok';
    const piAl = m.alerts.filter(a => alertNode(a, m) === 'pi5');
    const netSt = worst([...ns.map(n => n.st), piAl.some(a => !a.muted) ? 'bad' : piAl.length ? 'warn' : 'ok']);
    const tabs = g ? `<div class="views" role="tablist">${[['net', 'Network', netSt, ns.some(n => n.fin >= n.busy || n.fout >= n.busy)],
      ['svc', 'Services', worst(g.nodes.map(n => n.st)), g.active]].map(([v, label, st, liveFlow]) =>
      `<button role="tab" aria-selected="${view === v}" data-view="${v}">${label}<i class="vd ${st} ${liveFlow ? 'live' : ''}" aria-hidden="true"></i></button>`).join('')}</div>` : '';
    const live = m.alerts.filter(a => !a.muted), mutedAlerts = m.alerts.length - live.length;
    const mutedCount = Object.values(m.mutes).filter(Boolean).length;
    const newest = newestFetch(d);
    const staleMin = newest ? (Date.now() - new Date(newest)) / 60000 : Infinity;
    const machines = 1 + m.vms.length;
    const key = state.auth ? 'auth' : state.sel;
    const open = narrow() && !!key;
    const prevSheet = document.querySelector('.sheet');
    const keepScroll = prevSheet && state.lastKey === key ? prevSheet.scrollTop : 0;
    const animate = open && !state.wasOpen;
    const focusAuth = state.auth && state.lastKey !== 'auth';
    state.wasOpen = open; state.lastKey = key;
    const title = live.length ? `<em>${live.length} problem${live.length > 1 ? 's' : ''}</em> across ${machines} machines`
      : mutedAlerts ? `<span class="mu">${mutedAlerts} muted problem${mutedAlerts > 1 ? 's' : ''}</span> on ${machines} machines`
      : `<span class="ok">All clear</span> on ${machines} machines`;

    $('app').innerHTML = `
      <header><div><h1>${title}</h1>
        <div class="updated ${staleMin > 30 ? 'stale' : ''}">Updated ${esc(newest ? ago(newest) : 'never')}${newest ? ' · ' + esc(ist.format(new Date(newest))) : ''}</div></div>
        <div class="hbtns"><button class="ibtn" data-mutes aria-label="Notifications">${BELL}${mutedCount ? `<span class="badge">${mutedCount}</span>` : ''}</button>
        <button class="ibtn ${state.busy ? 'busy' : ''}" data-sync aria-label="Refresh now">${SYNC}</button></div></header>
      <div>
        <div class="chips">${m.alerts.length ? m.alerts.map(a => `<button class="chip ${a.muted ? 'muted' : ''}" data-open="${esc(alertNode(a, m))}"><b>${esc((m.vms.find(v => a.hostId ? v.id === a.hostId : v.host === a.host) || {}).name || a.host)}</b>${esc(a.text)}${a.muted ? '<i>muted</i>' : ''}</button>`).join('')
          : '<span class="chip clear">No active alerts</span>'}</div>
        ${tabs}
        ${view === 'svc' ? svcMap(m, g) : hub(m, ns)}
        <div class="hint">Tap anything for details. Dots travel the way data is flowing.</div>
        <div class="legend">
          <span><svg width="26" height="6"><line x1="0" y1="3" x2="26" y2="3" stroke="${COL.up}" stroke-width="2"/></svg>connected</span>
          <span><svg width="26" height="6"><line x1="0" y1="3" x2="26" y2="3" stroke="${COL.bad}" stroke-width="2" stroke-dasharray="5 4"/></svg>down</span>
          <span><svg width="30" height="8"><line x1="0" y1="4" x2="30" y2="4" stroke="${COL.up}" stroke-width="2"/><circle cx="9" cy="4" r="2.6" fill="${COL.pkt}"/><circle cx="21" cy="4" r="2.6" fill="${COL.pkt}"/></svg>data moving</span>
        </div>
        <div class="strip" data-open="net"><div class="t"><b>IPv6, last 24 hours</b><span>${m.net.mon ? (m.net.mon.stale ? 'monitor stale' : (m.net.mon.state === 'up' ? 'up' : 'down') + (m.net.mon.since ? ' since ' + esc(istTime.format(m.net.mon.since * 1000)) : '')) + ' · ' + outages(m.net.mon) + ' outages' : ''}</span></div>${ipv6Chart(m.net.mon)}</div>
      </div>
      <aside class="sheet ${open && !animate ? 'open' : ''}" aria-label="Details">${sheetHtml(m, ns, g)}</aside>
      ${state.toast ? `<div class="toast">${esc(state.toast)}</div>` : ''}`;

    const sh = document.querySelector('.sheet');
    if (sh && keepScroll) sh.scrollTop = keepScroll;
    if (animate) requestAnimationFrame(() => requestAnimationFrame(() => {
      if (!narrow() || !(state.auth || state.sel)) return;   // closed again before the frame
      document.querySelector('.sheet')?.classList.add('open');
      document.querySelector('.sheet .back')?.focus({ preventScroll: true });
    }));
    if (focusAuth) $('auth')?.u.focus();
  }

  // ---------- navigation ----------
  // The selected item lives in the URL hash (#vm2, #disk:wd, #notifications). On a phone,
  // opening details pushes a history entry, so the browser's back gesture or button returns
  // to the map; moving between items replaces it, so one back is always enough.
  const routeId = () => decodeURIComponent(location.hash.slice(1)) || null;
  const baseUrl = () => location.pathname + location.search;

  function setView(v) {
    state.view = v;
    try { localStorage.setItem('hl-view', v); } catch (e) { /* private mode: the choice just isn't remembered */ }
  }

  // The password lives only as long as the thing it was asked for: one refresh, or one visit to Notifications.
  function forget(nextSel) { if (nextSel !== 'notifications') state.creds = null; }

  // Items only on the services map switch to it; Jellyfin is on both maps, so it opens on either.
  const svcOnly = id => !!id && id.startsWith('svc:') && id !== 'svc:jellyfin';

  function go(id) {
    forget(id);
    if (svcOnly(id)) setView('svc');
    if (id === 'notifications' && state.sel !== 'notifications') state.prevSel = state.sel;
    const url = baseUrl() + '#' + encodeURIComponent(id);
    if (narrow() && !state.sel) { history.pushState(null, '', url); state.pushed = true; }
    else history.replaceState(null, '', url);
    state.sel = id; state.auth = false; render();
  }

  // Phone: slide the details away, then drop them from the page.
  function slideOut() {
    const sh = document.querySelector('.sheet');
    state.wasOpen = false;
    if (sh && sh.classList.contains('open')) { sh.classList.remove('open'); clearTimeout(slideOut.t); slideOut.t = setTimeout(render, 320); }
    else render();
  }

  function back() {
    if (state.auth) return cancelAuth();
    state.creds = null;
    if (!narrow()) {
      const to = state.sel === 'notifications' ? (state.prevSel || 'pi5') : 'pi5';
      history.replaceState(null, '', baseUrl() + (to === 'pi5' ? '' : '#' + encodeURIComponent(to)));
      state.sel = to; return render();
    }
    if (state.pushed) { history.back(); return; }   // popstate slides the screen out
    history.replaceState(null, '', baseUrl());
    state.sel = null; slideOut();
  }

  function cancelAuth() {
    state.auth = false; state.pending = null; state.authErr = '';
    if (narrow() && !state.sel) slideOut(); else render();
  }

  function toast(msg) { state.toast = msg; render(); clearTimeout(toast.t); toast.t = setTimeout(() => { state.toast = ''; if (!state.auth) render(); }, 3500); }

  // ---------- network ----------
  function needAuth(then) {
    state.authErr = state.triedCreds ? 'Wrong user or password' : '';
    state.triedCreds = false;
    state.pending = then; state.auth = true; render();
  }

  async function authed(url, opts) {
    if (!state.creds) return 'auth';
    const res = await fetch(url, { ...opts, headers: { ...(opts.headers || {}), Authorization: state.creds } });
    if (res.status === 401) { state.creds = null; return 'auth'; }
    state.triedCreds = false;
    return res;
  }

  async function load() {
    try {
      const res = await fetch('/api/data', { cache: 'no-store' });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      state.data = await res.json();
      if (!state.auth) render();   // never re-render under a half-typed password
    } catch (err) {
      if (state.data) toast('Could not reach the dashboard (' + err.message + ')');
      else $('app').innerHTML = '<div class="loading">Could not load data: ' + esc(err.message) + '</div>';
    }
  }

  async function sync() {
    if (state.busy) return;
    state.busy = true; render();
    try {
      const res = await authed('/api/data?force=all', { cache: 'no-store' });
      if (res === 'auth') { state.busy = false; return needAuth(sync); }
      if (!res.ok) throw new Error('HTTP ' + res.status);
      state.data = await res.json();
      toast('Refreshed from all machines');
    } catch (err) { toast('Refresh failed: ' + err.message); }
    state.busy = false; forget(state.sel); render();
  }

  // Refresh always asks for the password first
  function askRefresh() { if (state.busy) return; state.creds = null; needAuth(sync); }

  async function setMute(cat, muted) {
    const res = await authed('/api/mute', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ category: cat, muted }) });
    if (res === 'auth') return needAuth(() => setMute(cat, muted));
    if (!res.ok) { toast('Could not change notifications (HTTP ' + res.status + ')'); return; }
    const { mutes } = await res.json();
    state.data._mutes = mutes;
    state.data._alerts = (state.data._alerts || []).map(a => ({ ...a, muted: !!mutes[a.cat] }));
    render();
    toast((muted ? 'Muted ' : 'Unmuted ') + catName(cat).toLowerCase() + ' alerts');
  }

  // ---------- events ----------
  document.addEventListener('click', e => {
    const t = e.target.closest('[data-open],[data-back],[data-mute],[data-mutes],[data-sync],[data-view]');
    if (!t) return;
    if (t.hasAttribute('data-view')) { setView(t.dataset.view); return render(); }
    // an alert chip shows its node on the map it lives on
    if (t.classList.contains('chip') && !/^(svc|disk):/.test(t.dataset.open)) setView('net');
    if (t.hasAttribute('data-mute')) { const on = t.getAttribute('aria-checked') !== 'true'; setMute(t.dataset.mute, on); }
    else if (t.hasAttribute('data-open')) go(t.dataset.open);
    else if (t.hasAttribute('data-back')) back();
    else if (t.hasAttribute('data-mutes')) go('notifications');
    else if (t.hasAttribute('data-sync')) askRefresh();
  });

  // Charts: tap or drag along them (touch, pen, or a mouse button), or hover with a mouse, to read a
  // slot. Updates only the chart and its readout, not the page. On touch the finger stays bound to
  // the chart it started on (implicit pointer capture), and touch-action:pan-y keeps vertical swipes
  // scrolling the page.
  function scrubAt(el, x) {
    const id = el.dataset.scrub, s = scrubbers[id];
    if (!s) return;
    const r = el.getBoundingClientRect(), i = Math.min(s.n - 1, Math.max(0, Math.floor((x - r.left) / r.width * s.n)));
    if (state.pick[id] === i && el.classList.contains('picked')) return;
    state.pick[id] = i;
    el.classList.add('picked');
    el.querySelectorAll('rect[data-i]').forEach(b => b.classList.toggle('on', +b.dataset.i === i));
    const mk = el.querySelector('.mk');
    if (mk && s.pts) { mk.setAttribute('x1', s.pts[i][0]); mk.setAttribute('x2', s.pts[i][0]); }
    const ro = document.querySelector(`[data-readout="${id}"]`);
    if (ro) { ro.textContent = s.text(i); ro.classList.remove('hint'); }
  }
  document.addEventListener('pointerdown', e => { const el = e.target.closest?.('[data-scrub]'); if (el) scrubAt(el, e.clientX); });
  document.addEventListener('pointermove', e => {
    const el = e.target.closest?.('[data-scrub]');
    if (el && (e.pointerType === 'mouse' || e.buttons)) scrubAt(el, e.clientX);
  });
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && (state.auth || (narrow() && state.sel) || state.sel === 'notifications')) back();
    const n = e.target.closest && e.target.closest('g[data-open],text[data-open]');
    if (n && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); go(n.dataset.open); }
  });
  document.addEventListener('submit', e => {
    if (e.target.id !== 'auth') return;
    e.preventDefault();
    const f = e.target;
    state.creds = 'Basic ' + btoa(f.u.value + ':' + f.p.value);
    state.auth = false; state.authErr = '';
    const next = state.pending; state.pending = null;
    if (narrow() && !state.sel) slideOut(); else render();
    state.triedCreds = true;
    if (next) next();
  });
  window.addEventListener('popstate', () => {
    const id = routeId();
    state.auth = false; state.pending = null; forget(id);
    if (!narrow()) { state.sel = id || 'pi5'; return render(); }
    state.pushed = !!id;
    if (id) { state.sel = id; render(); } else { state.sel = null; slideOut(); }
  });
  let wasNarrow = narrow();
  window.addEventListener('resize', () => {
    if (narrow() === wasNarrow) return;
    wasNarrow = narrow();
    if (!wasNarrow && !state.sel) state.sel = 'pi5';
    if (wasNarrow && !routeId()) state.sel = null;
    render();
  });
  document.addEventListener('visibilitychange', () => { if (document.hidden) state.creds = null; else load(); });

  try { state.view = localStorage.getItem('hl-view') === 'svc' ? 'svc' : 'net'; } catch (e) { state.view = 'net'; }
  state.sel = routeId() || (narrow() ? null : 'pi5');
  if (svcOnly(state.sel)) state.view = 'svc';
  load();
  setInterval(() => { if (!document.hidden) load(); }, 60000);
  setInterval(() => { if (!document.hidden && state.data && !state.auth) render(); }, 30000);
}
