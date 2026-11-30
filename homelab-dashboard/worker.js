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

function trendsFor(host, old, fresh) {
  if (host.id === 'pi5') {
    return { temp: appendTrend(old.temp, fresh.system.temp), ram: appendTrend(old.ram, fresh.system.ram_pct) };
  }
  return { steal: appendTrend(old.steal, fresh.system.cpu_steal) };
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

// fetched_at = last successful fetch; attempted_at = last try (success or not).
function mergeHost(host, old = {}, fresh, now) {
  if (fresh) {
    if (host.id === 'pi5') fresh._tunnel_rates = tunnelRates(old, fresh, now);
    fresh._trends = trendsFor(host, old._trends || {}, fresh);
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
      out.push({ host: label, text, cat, muted: !!mutes[cat] });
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

// Numbers are stripped from the dedupe key so "RAM (86%)" -> "RAM (87%)" isn't a new alert.
const alertKey = a => `${a.host}: ${a.text}`.toLowerCase().replace(/\d+(\.\d+)?/g, '#');

// Slack only on change (new / resolved) plus a periodic reminder for still-active alerts.
// Muting stops new alerts and reminders for a category, but an alert Slack already
// announced stays tracked: it is not reported as resolved just because it was muted,
// and its real resolution is still posted so it never stays open in Slack.
function buildSlackUpdate(alerts, prev = {}, nowMs) {
  const current = new Map(alerts.filter(a => !a.muted).map(a => [alertKey(a), `${a.host}: ${a.text}`]));
  const stillActive = new Set(alerts.map(alertKey));
  const previous = prev.active || {};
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
  const changed = added.length > 0 || resolved.length > 0;
  return {
    message,
    state: { active: { ...Object.fromEntries(carried), ...Object.fromEntries(current) }, last_sent: message ? nowMs : (prev.last_sent || 0) },
    dirty: changed || !!message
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

      const { mute_prefs: mutes = {} } = await readStore(env, ['mute_prefs']);
      // An explicit value is idempotent (safe to retry); without one it toggles, as before.
      mutes[category] = muted ?? !mutes[category];
      await writeStore(env, { mute_prefs: mutes });
      return json({ success: true, mutes });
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
        ...data,
        pi5: { ...(data.pi5 || {}), ipv6_monitor: ipv6 },
        _mutes: mutes,
        _alerts: [...collectAlerts(data, hosts, mutes), ...ipv6Alerts(ipv6, mutes, nowS)],
        _vms: VM_DEFS.map(v => v.id)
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

    const writes = { dashboard_data: data };

    if (notify && env.SLACK_WEBHOOK) {
      const alerts = collectAlerts(data, hosts, store.mute_prefs || {});
      const update = buildSlackUpdate(alerts, store.alert_state, Date.now());
      if (update.message) {
        ctx.waitUntil(
          fetch(env.SLACK_WEBHOOK, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ text: update.message })
          }).then(r => { if (!r.ok) console.error(`Slack: HTTP ${r.status}`); })
            .catch(err => console.error('Slack error:', err))
        );
      }
      if (update.dirty) writes.alert_state = update.state;
    }

    await writeStore(env, writes);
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

    .app { max-width:1180px; margin:0 auto; padding:16px 16px 40px; display:grid; grid-template-columns:minmax(0,1fr) 400px; gap:28px; }
    header { grid-column:1 / -1; display:flex; justify-content:space-between; align-items:flex-start; gap:12px; }
    h1 { margin:0; font-size:23px; font-weight:700; letter-spacing:-.3px; line-height:1.2; }
    h1 em { font-style:normal; color:var(--bad); }
    h1 .ok { color:var(--good); }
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
    .chip.muted { border-color:var(--line); color:var(--sub); }
    .chip.muted b { color:var(--sub); }
    .chip.clear { border-color:#2d4a39; color:var(--good); cursor:default; }

    svg.hub { width:100%; max-width:640px; margin:0 auto; height:auto; display:block; }
    svg.hub text { fill:var(--fg); font-family:'Public Sans', sans-serif; }
    svg.hub .m { font-family:var(--mono); }
    svg.hub .node { cursor:pointer; outline:none; }
    svg.hub .node:focus-visible .frame { stroke:var(--fg); stroke-dasharray:3 3; }
    svg.hub .node.sel .frame { stroke:var(--fg); stroke-width:2; }
    @media (prefers-reduced-motion: reduce) { .pkt { display:none; } }
    .hint { text-align:center; color:var(--sub); font-size:12.5px; margin-top:2px; }
    .legend { display:flex; gap:16px; justify-content:center; flex-wrap:wrap; font-size:12px; color:var(--sub); margin-top:8px; }
    .legend span { display:flex; align-items:center; gap:6px; }
    .strip { margin-top:22px; cursor:pointer; }
    .strip .t { display:flex; justify-content:space-between; gap:10px; font-size:13px; margin-bottom:6px; }
    .strip .t b { font-weight:600; }
    .strip .t span { color:var(--sub); text-align:right; }
    .axis { display:flex; justify-content:space-between; font:11px var(--mono); color:var(--faint); margin-top:4px; }

    /* ---- detail sheet: side column on wide screens, bottom sheet on phones ---- */
    .sheet { background:var(--surface); border:1px solid var(--line); border-radius:16px; padding:20px; align-self:start; position:sticky; top:16px; max-height:calc(100vh - 32px); overflow:auto; }
    .sheet:empty { display:none; }
    .grab { display:none; }
    .sh-head { display:flex; align-items:flex-start; gap:12px; margin-bottom:16px; }
    .sh-head .ttl { flex:1; min-width:0; }
    .eyebrow { font-size:12px; color:var(--sub); text-transform:uppercase; letter-spacing:.7px; }
    .sh-head h2 { margin:2px 0 0; font-size:22px; letter-spacing:-.3px; line-height:1.2; }
    .pill { font-size:12px; font-weight:600; padding:4px 10px; border-radius:20px; white-space:nowrap; margin-top:2px; }
    .pill.ok { background:rgba(111,191,142,.13); color:var(--good); }
    .pill.warn { background:rgba(232,163,61,.14); color:var(--warn); }
    .pill.bad { background:rgba(255,90,69,.14); color:var(--bad); }
    .pill.off { background:var(--raised); color:var(--sub); }
    .x { width:32px; height:32px; border-radius:50%; border:0; background:var(--raised); cursor:pointer; display:grid; place-items:center; flex:none; color:var(--sub); }
    .x svg { width:14px; height:14px; }

    .alert { background:rgba(255,90,69,.08); border:1px solid rgba(255,90,69,.25); border-radius:12px; padding:12px 14px; margin-bottom:10px; }
    .alert.muted { background:var(--raised); border-color:var(--line); }
    .alert p { margin:0 0 6px; font-weight:500; }
    .alert .mute-row { margin-top:10px; padding-top:10px; border-top:1px solid rgba(255,255,255,.07); }
    .alert.muted p { color:var(--sub); }

    .tiles { display:grid; grid-template-columns:repeat(auto-fit, minmax(105px, 1fr)); gap:8px; margin-bottom:14px; }
    .tiles.four { grid-template-columns:repeat(2, minmax(0, 1fr)); }
    .tile { background:var(--raised); border-radius:12px; padding:12px; min-width:0; }
    .tile .l { font-size:12px; color:var(--sub); }
    .tile .v { font:500 24px/1.15 var(--mono); margin-top:4px; letter-spacing:-.5px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
    .tile .v small { font-size:13px; color:var(--sub); margin-left:2px; letter-spacing:0; }
    .tile .s { font-size:12px; color:var(--sub); margin-top:4px; }
    .tile svg { display:block; margin-top:6px; width:100%; height:26px; }
    .tile.bad .v { color:var(--bad); } .tile.warn .v { color:var(--warn); } .tile.good .v { color:var(--good); }

    .sec { font-size:12px; color:var(--sub); text-transform:uppercase; letter-spacing:.7px; margin:18px 0 8px; display:flex; justify-content:space-between; }
    .group { background:var(--raised); border-radius:12px; overflow:hidden; }
    .row { display:flex; align-items:center; gap:10px; padding:11px 14px; min-height:44px; font-size:14px; }
    .row + .row { border-top:1px solid var(--line); }
    .row .k { flex:1; min-width:0; }
    .row .k small { display:block; color:var(--sub); font-size:12px; margin-top:1px; overflow-wrap:anywhere; }
    .row .v { font:13px var(--mono); color:var(--fg); text-align:right; }
    .row .v.bad { color:var(--bad); } .row .v.warn { color:var(--warn); } .row .v.good { color:var(--good); } .row .v.dim { color:var(--sub); }
    .dot { width:8px; height:8px; border-radius:50%; flex:none; background:var(--good); }
    .dot.warn { background:var(--warn); } .dot.bad { background:var(--bad); } .dot.off { background:var(--faint); }

    .cap { margin-bottom:14px; }
    .cap .big { display:flex; align-items:baseline; justify-content:space-between; }
    .cap .big b { font:500 40px/1 var(--mono); letter-spacing:-1px; }
    .cap .big span { color:var(--sub); font-size:13px; }
    .bar { height:8px; background:var(--track); border-radius:4px; position:relative; margin-top:10px; }
    .bar i { position:absolute; inset:0 auto 0 0; border-radius:4px; background:var(--fill); }
    .bar i.warn { background:var(--warn); } .bar i.bad { background:var(--bad); }
    .bar b { position:absolute; top:-4px; bottom:-4px; width:2px; background:var(--sub); border-radius:1px; }
    .bar-l { display:flex; justify-content:space-between; font-size:12px; color:var(--sub); margin-top:6px; }

    .link-hero { background:var(--raised); border-radius:12px; padding:10px 8px 6px; margin-bottom:14px; }
    .link-hero svg { width:100%; height:auto; display:block; }
    .link-hero svg text { font-family:'Public Sans', sans-serif; fill:var(--fg); }

    /* switch */
    .sw { position:relative; width:44px; height:26px; flex:none; border:0; padding:0; border-radius:13px; background:var(--track); cursor:pointer; transition:background .15s; }
    .sw::after { content:''; position:absolute; top:3px; left:3px; width:20px; height:20px; border-radius:50%; background:#cfd6d4; transition:transform .15s; }
    .sw[aria-checked="true"] { background:var(--warn); }
    .sw[aria-checked="true"]::after { transform:translateX(18px); background:#1b1306; }
    .sw:disabled { opacity:.5; }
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
    .scrim { display:none; }
    .loading { color:var(--sub); text-align:center; padding:60px 0; }

    @media (max-width: 860px) {
      .app { grid-template-columns:1fr; padding:14px 12px 28px; gap:10px; }
      h1 { font-size:20px; }
      .sheet { position:fixed; left:0; right:0; bottom:0; top:auto; max-height:85vh; border-radius:20px 20px 0 0; border-bottom:0;
        padding:8px 18px calc(22px + env(safe-area-inset-bottom)); transform:translateY(105%); transition:transform .28s cubic-bezier(.2,.8,.2,1);
        z-index:20; box-shadow:0 -12px 40px rgba(0,0,0,.55); }
      .sheet:empty { display:block; }
      .sheet.open { transform:none; }
      .grab { display:block; width:40px; height:5px; border-radius:3px; background:var(--edge); margin:4px auto 14px; }
      .scrim { display:block; position:fixed; inset:0; background:rgba(0,0,0,.5); opacity:0; pointer-events:none; transition:opacity .2s; z-index:19; }
      .scrim.open { opacity:1; pointer-events:auto; }
    }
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
  const state = { data: null, creds: null, sel: null, sheet: null, pending: null, busy: false, toast: '' };
  const $ = id => document.getElementById(id);
  const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const num = v => { const n = parseFloat(v); return Number.isFinite(n) ? n : null; };
  const narrow = () => window.innerWidth <= 860;
  const COL = { good: '#6fbf8e', warn: '#e8a33d', bad: '#ff5a45', link: '#56626a', edge: '#3a4248', sub: '#939c9f', off: '#4a5357' };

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

  // ---------- normalise the snapshot (new structured fields, falling back to the old strings) ----------
  function model(d) {
    const pi = d.pi5 || {};
    const sys = pi.system || {}, st = pi.storage || {}, net = pi.network || {}, io = pi.io_speeds || {};
    const piOnline = pi._online !== false && !!pi.system;
    const vmIds = d._vms || Object.keys(d).filter(k => /^vm\d+$/.test(k)).sort();

    const disks = Array.isArray(st.disks) && st.disks.length ? st.disks.map(x => ({ ...x }))
      : [['boot', 'Boot SSD', st.boot_pct, io.boot, st.usb_boot], ['wd', 'WD HDD', st.wd_pct, io.wd, st.usb_wd], ['toshiba', 'Toshiba HDD', st.toshiba_pct, io.toshiba, st.usb_tosh]]
        .map(([id, label, pct, ios, usb]) => {
          const m = String(ios || '').match(/([\d.]+)\s*R\s*\|\s*([\d.]+)\s*W/);
          return { id, label, pct: num(pct), read_mbs: m ? +m[1] : null, write_mbs: m ? +m[2] : null, usb_mbps: num(usb), usb_driver: (String(usb || '').match(/\[(.+)\]/) || [])[1] || null, online: usb !== 'OFFLINE', smart: 'ok' };
        });

    const tunnels = vmIds.map((id, i) => {
      const name = 'VM' + (i + 1);
      const t = (net.tunnels || []).find(x => x.name === name);
      const s = net['oci_vm' + (i + 1)] || '';
      const rate = (pi._tunnel_rates || {})[name] || null;
      // `oci_vmN` strings: snapshots from health.sh before the structured fields
      return t ? { name, ip: t.ip, up: t.ping === 'REACHABLE', ms: t.latency_ms, hs: t.handshake_age_s, rx: t.rx_bytes, tx: t.tx_bytes, rate, endpoint: t.endpoint }
        : { name, up: s.includes('[REACHABLE]'), ms: null, hs: null, hsText: s.split('HS: ')[1] || null, rate };
    });

    let vpn = Array.isArray(net.pivpn_clients) ? net.pivpn_clients : null;
    if (!vpn) vpn = String(net.pivpn || '').split(' | ').filter(Boolean).map(x => {
      const m = x.match(/^(\S+) \[RX:(\S+) TX:(\S+)\]/); return m ? { name: m[1], rx: m[2], tx: m[3], online: null } : null;
    }).filter(Boolean);

    const vms = vmIds.map((id, i) => {
      const v = d[id] || {}, vs = v.system || {}, vn = v.network || {}, cache = v.cache_stats || {};
      return {
        id, name: 'VM' + (i + 1), host: v.hostname || id, online: v._online !== false && !!v.system, meta: v._meta,
        uptime: vs.uptime, load: vs.load, ram: num(vs.ram_pct), ram_u: num(vs.ram_u), ram_t: num(vs.ram_t),
        disk: num(vs.disk_pct), diskInfo: vs.disk_info, steal: num(vs.cpu_steal), stealTrend: v._trends?.steal || [],
        oom: vs.oom_kills, oomVictims: vs.oom_victims,
        cache: num(cache.hit_rate_pct), hits: cache.hits_formatted, misses: cache.misses_formatted || cache.misses,
        tunnelOk: vn.pi_tunnel === 'REACHABLE', tunnelIp: vn.pi_tunnel_ip, piMs: vn.pi_latency_ms,
        services: services(v.services),
      };
    });

    const mon = pi.ipv6_monitor || null;
    return {
      pi: { online: piOnline, meta: pi._meta, sys, procs: pi.processes || {}, trends: pi._trends || {}, docker: pi.docker || {}, services: services(pi.services), st },
      disks, tunnels, vms, vpn,
      ts: { state: net.tailscale_state || (net.tailscale ? '' : 'OFFLINE'), self: net.tailscale, peers: net.tailscale_peers },
      net: {
        dns4: net.dns4 === '✓', dns6: net.dns6 === '✓', ip4: net.ipv4 === '✓', ip6: net.ipv6 === '✓', ms: net.internet_latency_ms,
        traffic: net.traffic_detail || null, trafficText: net.traffic, mon,
      },
      alerts: d._alerts || [], mutes: d._mutes || {},
    };
  }

  function services(obj) {
    return Object.entries(obj || {}).map(([name, s]) => {
      const health = s.health || '', status = s.status || 'unknown';
      let cls = '';
      if (health === 'DOWN' || health === 'ERRORS_FOUND') cls = 'bad';
      else if (health === 'DISABLED') cls = 'off';
      else if (status === 'inactive' || status === 'not running') cls = 'warn';
      else if (health === 'INFO') cls = 'off';
      return { name, status: health === 'DISABLED' ? 'disabled' : status, cls, err: s.last_error || '', grabbed: s.grabbed === 'yes' };
    });
  }

  // Which hub node an alert belongs to, so tapping the alert opens the right place.
  function alertNode(a, m) {
    const t = a.text.toLowerCase();
    const vm = m.vms.find(v => v.host === a.host || v.name === a.host);
    if (vm) return vm.id;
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

  // ---------- hub nodes ----------
  function nodes(m) {
    const ofNode = id => m.alerts.filter(a => alertNode(a, m) === id);
    const status = (id, extraBad) => {
      const al = ofNode(id);
      if (extraBad || al.some(a => !a.muted)) return 'bad';
      return al.length ? 'warn' : 'ok';
    };
    const vpnOn = m.vpn.filter(c => c.online).length;
    const tsP = m.ts.peers;
    const netBad = !m.net.ip4 || !m.net.dns4 || !m.net.dns6 || (m.net.mon && (m.net.mon.stale || (m.net.mon.history?.length && m.net.mon.state !== 'up')));
    const list = [
      { id: 'net', name: 'Internet', val: m.net.ms != null ? m.net.ms.toFixed(0) + ' ms' : (m.net.ip4 && m.net.ip6 ? 'v4 ✓ v6 ✓' : 'check'), st: status('net', netBad), flow: 6 },
      { id: 'vpn', name: 'PiVPN', val: m.vpn.length ? vpnOn + '/' + m.vpn.length + ' online' : 'no clients', st: status('vpn'), flow: vpnOn ? 2 : 0 },
      ...m.vms.map((v, i) => {
        const t = m.tunnels[i];
        const down = !v.online ? 'off' : (!t.up || !v.tunnelOk) ? 'bad' : '';
        return { id: v.id, name: v.name, val: !v.online ? 'offline' : down ? 'tunnel down' : 'RAM ' + v.ram + '%', st: !v.online ? 'off' : status(v.id, down === 'bad'),
          link: down || 'ok', flow: down ? 0 : 1 + Math.min(((t.rate?.rx_bps || 0) + (t.rate?.tx_bps || 0)) / 4000, 6) };
      }),
      { id: 'ts', name: 'Tailscale', val: m.ts.state !== 'Running' ? (m.ts.state || 'offline').toLowerCase() : tsP ? tsP.online + '/' + tsP.total + ' peers' : 'running',
        st: status('ts', m.ts.state && m.ts.state !== 'Running'), flow: tsP && tsP.online ? 2 : 0 },
      ...m.disks.slice().reverse().map(dk => ({ id: 'disk:' + dk.id, name: dk.label.replace(' HDD', ''), val: !dk.online ? 'offline' : dk.pct == null ? 'error' : dk.pct + '%' + (dk.temp_c != null ? ' · ' + dk.temp_c + '°' : ' full'),
        st: status('disk:' + dk.id, !dk.online), flow: (dk.read_mbs || 0) + (dk.write_mbs || 0), wide: Math.min(((dk.read_mbs || 0) + (dk.write_mbs || 0)) / 25, 3) })),
    ];
    const N = list.length, CX = 210, CY = 215, RX = 160, RY = 175;
    list.forEach((n, i) => { const a = (-90 + i * 360 / N) * Math.PI / 180; n.x = CX + RX * Math.cos(a); n.y = CY + RY * Math.sin(a); });
    return list;
  }

  const stroke = s => s === 'bad' ? COL.bad : s === 'warn' ? COL.warn : s === 'off' ? COL.off : COL.edge;
  const dotCol = s => s === 'bad' ? COL.bad : s === 'warn' ? COL.warn : s === 'off' ? COL.off : COL.good;

  function spoke(n) {
    const CX = 210, CY = 215, NW = 88, NH = 42;
    const dx = n.x - CX, dy = n.y - CY, len = Math.hypot(dx, dy), ux = dx / len, uy = dy / len;
    const x1 = CX + ux * 58, y1 = CY + uy * 58;
    const k = Math.min((NW / 2 + 3) / Math.abs(ux || 1e-6), (NH / 2 + 3) / Math.abs(uy || 1e-6));
    const x2 = n.x - ux * k, y2 = n.y - uy * k, mx = (x1 + x2) / 2, my = (y1 + y2) / 2;
    if (n.link === 'bad' || n.link === 'off') {
      const c = n.link === 'bad' ? COL.bad : COL.off;
      return `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${c}" stroke-width="2" stroke-dasharray="5 4"/>` +
        (n.link === 'bad' ? `<g transform="translate(${mx},${my})"><circle r="9" fill="#0f1214" stroke="${c}" stroke-width="1.5"/><path d="M-3.5 -3.5 L3.5 3.5 M3.5 -3.5 L-3.5 3.5" stroke="${c}" stroke-width="1.8"/></g>` : '');
    }
    const bad = n.st === 'bad';
    let out = `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${bad ? COL.bad : COL.link}" stroke-width="${1.6 + (n.wide || 0)}" stroke-linecap="round"/>`;
    if (n.flow > 0) {
      const dur = Math.max(1, 4.5 - n.flow / 4).toFixed(2);
      for (let i = 0; i < 2; i++) out += `<circle class="pkt" r="2.6" fill="${bad ? COL.bad : '#cfd6d4'}"><animateMotion dur="${dur}s" begin="-${(i * dur / 2 + 0.01).toFixed(2)}s" repeatCount="indefinite" path="M${x2} ${y2} L${x1} ${y1}"/></circle>`;
    }
    return out;
  }

  function nodeSvg(n) {
    const NW = 88, NH = 42, x = n.x - NW / 2, y = n.y - NH / 2;
    return `<g class="node ${state.sel === n.id ? 'sel' : ''}" data-open="${esc(n.id)}" role="button" tabindex="0" aria-label="${esc(n.name + ', ' + n.val)}">
      <rect class="frame" x="${x}" y="${y}" width="${NW}" height="${NH}" rx="10" fill="#171c1f" stroke="${stroke(n.st)}" stroke-width="1.3"/>
      <circle cx="${x + 12}" cy="${y + 14}" r="3.5" fill="${dotCol(n.st)}"/>
      <text x="${x + 21}" y="${y + 18}" font-size="12.5" font-weight="600">${esc(n.name)}</text>
      <text x="${x + 10}" y="${y + 33}" font-size="11" class="m" fill="${n.st === 'bad' ? COL.bad : COL.sub}">${esc(n.val)}</text>
    </g>`;
  }

  function hub(m, ns) {
    const CX = 210, CY = 215, r = 50, s = m.pi.sys;
    const ram = (num(s.ram_pct) || 0) / 100, a0 = -Math.PI / 2, a1 = a0 + ram * 2 * Math.PI;
    const arc = ram > 0 ? `<path d="M${CX + r * Math.cos(a0)} ${CY + r * Math.sin(a0)} A${r} ${r} 0 ${ram > .5 ? 1 : 0} 1 ${CX + r * Math.cos(a1)} ${CY + r * Math.sin(a1)}" fill="none" stroke="${ram >= .85 ? COL.bad : '#b9c2c0'}" stroke-width="3" stroke-linecap="round"/>` : '';
    const piAl = m.alerts.filter(a => alertNode(a, m) === 'pi5');
    const piSt = !m.pi.online ? 'off' : piAl.some(a => !a.muted) ? 'bad' : piAl.length ? 'warn' : 'ok';
    return `<svg class="hub" viewBox="0 0 420 430" aria-label="Network map">
      ${ns.map(spoke).join('')}
      <g class="node ${state.sel === 'pi5' ? 'sel' : ''}" data-open="pi5" role="button" tabindex="0" aria-label="Raspberry Pi 5">
        <circle class="frame" cx="${CX}" cy="${CY}" r="57" fill="#171c1f" stroke="${stroke(piSt)}" stroke-width="1.5"/>
        <circle cx="${CX}" cy="${CY}" r="${r}" fill="none" stroke="#2a3135" stroke-width="3"/>${arc}
        <text x="${CX}" y="${CY - 8}" text-anchor="middle" font-size="17" font-weight="700">Pi 5</text>
        ${m.pi.online ? `<text x="${CX}" y="${CY + 10}" text-anchor="middle" font-size="11.5" class="m" fill="${COL.sub}">${esc(s.temp)}°C</text>
        <text x="${CX}" y="${CY + 25}" text-anchor="middle" font-size="11.5" class="m" fill="${COL.sub}">mem ${esc(s.ram_pct)}%</text>`
        : `<text x="${CX}" y="${CY + 14}" text-anchor="middle" font-size="12" class="m" fill="${COL.bad}">offline</text>`}
      </g>
      ${ns.map(nodeSvg).join('')}
    </svg>`;
  }

  function ipv6Chart(mon, h = 30) {
    const hist = mon?.history || [];
    if (!hist.length) return '<div class="note">No IPv6 checks recorded yet.</div>';
    // fold into 96 columns; a column is red if any check in it failed
    const per = Math.max(1, Math.ceil(hist.length / 96)), cols = [];
    for (let i = 0; i < hist.length; i += per) cols.push(hist.slice(i, i + per).every(x => x.status === 1));
    const w = 300, cw = w / cols.length;
    const first = hist[0].time * 1000;
    return `<svg viewBox="0 0 ${w} ${h}" width="100%" height="${h}" preserveAspectRatio="none" style="display:block">
      ${cols.map((ok, i) => `<rect x="${(i * cw).toFixed(2)}" y="${ok ? h * .2 : 0}" width="${Math.max(cw - .6, .4).toFixed(2)}" height="${ok ? h * .6 : h}" fill="${ok ? '#33413a' : '#ff5a45'}"/>`).join('')}
    </svg><div class="axis"><span>${esc(istTime.format(first))}</span><span>now</span></div>`;
  }

  const outages = mon => { let n = 0, prev = 1; for (const x of mon?.history || []) { if (x.status !== 1 && prev === 1) n++; prev = x.status === 1 ? 1 : 0; } return n; };

  const spark = (arr, warnAt) => {
    if (!arr || arr.length < 2) return '';
    const w = 100, h = 26, lo = Math.min(...arr), hi = Math.max(...arr), span = (hi - lo) || 1;
    const pts = arr.map((v, i) => [(i * (w - 6) / (arr.length - 1) + 3).toFixed(1), (h - 4 - (v - lo) / span * (h - 8)).toFixed(1)]);
    const last = pts[pts.length - 1], hot = warnAt != null && arr[arr.length - 1] >= warnAt;
    return `<svg viewBox="0 0 ${w} ${h}" preserveAspectRatio="none"><polyline points="${pts.map(p => p.join(',')).join(' ')}" fill="none" stroke="${hot ? COL.warn : '#7d888c'}" stroke-width="1.5" vector-effect="non-scaling-stroke"/><circle cx="${last[0]}" cy="${last[1]}" r="2.5" fill="#e9ecea"/></svg>`;
  };

  // ---------- detail sheet building blocks ----------
  const X = '<svg viewBox="0 0 14 14"><path d="M2 2l10 10M12 2L2 12" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>';
  const head = (eyebrow, title, pill, pillCls) => `<div class="grab"></div><div class="sh-head"><div class="ttl"><div class="eyebrow">${esc(eyebrow)}</div><h2>${esc(title)}</h2></div>${pill ? `<span class="pill ${pillCls}">${esc(pill)}</span>` : ''}<button class="x" data-close aria-label="Close">${X}</button></div>`;
  const tile = (l, v, unit, sub, cls, extra) => `<div class="tile ${cls || ''}"><div class="l">${esc(l)}</div><div class="v">${esc(v)}${unit ? `<small>${esc(unit)}</small>` : ''}</div>${sub ? `<div class="s">${esc(sub)}</div>` : ''}${extra || ''}</div>`;
  const row = (k, v, cls, sub) => `<div class="row"><div class="k">${esc(k)}${sub ? `<small>${esc(sub)}</small>` : ''}</div><div class="v ${cls || ''}">${esc(v)}</div></div>`;
  const sw = (cat, on) => `<button class="sw" role="switch" aria-checked="${on}" data-mute="${esc(cat)}" aria-label="Mute ${esc(catName(cat))} alerts"></button>`;
  const bar = (pct, w, b) => `<div class="bar"><i class="${lvl(pct, w, b)}" style="width:${Math.min(Math.max(pct || 0, 0), 100)}%"></i><b style="left:${b}%"></b></div>`;

  function alertsFor(id, m) {
    const al = m.alerts.filter(a => alertNode(a, m) === id);
    const cats = [...new Set(al.map(a => a.cat))];
    return cats.map(c => {
      const list = al.filter(a => a.cat === c), muted = !!m.mutes[c];
      return `<div class="alert ${muted ? 'muted' : ''}">${list.map(a => `<p>${esc(a.text)}</p>`).join('')}
        <div class="mute-row"><div class="k">${muted ? 'Muted: no Slack messages for ' : 'Mute '}${esc(catName(c).toLowerCase())} alerts</div>${sw(c, muted)}</div></div>`;
    }).join('');
  }

  const svcList = list => list.length ? `<div class="group">${list.map(s => `<div class="row"><span class="dot ${s.cls}"></span><div class="k">${esc(s.name)}${s.err ? `<small>${esc(s.err)}</small>` : ''}${s.grabbed ? '<small>ARM instance grabbed</small>' : ''}</div><div class="v ${s.cls === 'bad' ? 'bad' : s.cls === 'warn' ? 'warn' : 'dim'}">${esc(s.status)}</div></div>`).join('')}</div>` : '<div class="note">No services reported.</div>';

  function piSheet(m) {
    const s = m.pi.sys, p = m.pi.procs, tr = m.pi.trends;
    if (!m.pi.online) return head('Home server', 'Raspberry Pi 5', 'Offline', 'off') + alertsFor('pi5', m) + `<div class="note">Last good data ${esc(ago(m.pi.meta?.fetched_at))}.</div>`;
    const thr = parseInt(s.throttle, 16), thrNow = Number.isNaN(thr) || (thr & 0xF) !== 0, thrPast = !Number.isNaN(thr) && (thr & 0xF0000) !== 0;
    const al = m.alerts.filter(a => alertNode(a, m) === 'pi5' && !a.muted).length;
    const down = m.pi.services.filter(x => x.cls === 'bad').length;
    return head('Home server · up ' + shortUptime(s.uptime), 'Raspberry Pi 5', al ? al + ' alert' + (al > 1 ? 's' : '') : 'Healthy', al ? 'bad' : 'ok') +
      alertsFor('pi5', m) +
      `<div class="tiles ${s.power_w != null ? 'four' : ''}">
        ${tile('CPU temp', s.temp, '°C', 'fan level ' + (s.fan ?? '—'), lvl(num(s.temp), 70, 75), spark(tr.temp, 70))}
        ${tile('Memory', s.ram_pct, '%', fmtBytes(num(s.ram_u) * 1048576) + ' of ' + fmtBytes(num(s.ram_t) * 1048576), lvl(num(s.ram_pct), 75, 85), spark(tr.ram, 85))}
        ${tile('Load', String(s.load || '').split(' ')[0], '', '5 / 15 min: ' + String(s.load || '').split(' ').slice(1).join(' / '))}
        ${s.power_w != null ? tile('Power', s.power_w, 'W', 'board only, not the drives') : ''}
      </div>
      <div class="group">
        ${row('Throttling', thrNow ? 'now' : thrPast ? 'earlier since boot' : 'none', thrNow ? 'bad' : thrPast ? 'warn' : 'good', s.throttle_desc && s.throttle_desc !== 'none' ? s.throttle_desc : '')}
        ${row('I/O wait', s.iowait + '%', num(s.iowait) > 50 ? 'bad' : '')}
        ${row('Out-of-memory kills', s.oom === 'none' ? 'none' : s.oom_victims, s.oom === 'none' ? 'good' : 'bad')}
        ${row('Zombie processes', s.zombies, num(s.zombies) > 5 ? 'bad' : '')}
        ${s.input_v != null ? row('Power supply', s.input_v.toFixed(2) + ' V', s.input_v < 4.8 ? 'bad' : s.input_v < 4.95 ? 'warn' : 'good', s.input_v < 4.8 ? 'below 4.8 V: the Pi will under-volt' : '') : ''}
        ${row('Swap used', s.swap + ' MiB')}
        ${row('Crash log', s.crash_msg === 'none' ? 'clean' : s.crash_msg, s.crash_msg === 'none' ? 'good' : 'bad')}
      </div>
      <div class="sec"><span>Busiest processes</span></div>
      <div class="group">${[['CPU', p.cpu_top], ['Memory', p.ram_top], ['Disk I/O', p.io_top]].map(([k, v]) => `<div class="row"><div class="k">${esc(k)}<small class="mono">${esc(String(v || 'none').trim().split(/\)\s+/).join(')  ·  '))}</small></div></div>`).join('')}</div>
      <div class="sec"><span>Services</span><span>${m.pi.services.length - down} of ${m.pi.services.length} healthy</span></div>
      ${svcList(m.pi.services)}
      <div class="group" style="margin-top:8px">${row('Unhealthy containers', m.pi.docker.unhealthy || 'none', m.pi.docker.unhealthy && m.pi.docker.unhealthy !== 'none' ? 'bad' : 'good')}${row('Stopped containers', m.pi.docker.down || 'none', m.pi.docker.down && m.pi.docker.down !== 'none' ? 'warn' : 'good')}</div>`;
  }

  // Pi ⇄ VM diagram: the top arrow is what the Pi sees (WireGuard handshake + ping),
  // the bottom arrow is the VM pinging the Pi back.
  function linkHero(v, t) {
    const piSide = t.up, vmSide = v.online ? v.tunnelOk : null;
    const c1 = piSide ? COL.good : COL.bad, c2 = vmSide == null ? COL.off : vmSide ? COL.good : COL.bad;
    const l1 = piSide ? (t.hs != null ? 'handshake ' + fmtAge(t.hs) + ' ago' : t.hsText || 'reachable') + (t.ms != null ? ' · ' + t.ms + ' ms' : '') : 'no reply from ' + v.name;
    const l2 = vmSide == null ? 'VM not reporting' : vmSide ? 'ping ok' + (v.piMs != null ? ' · ' + v.piMs + ' ms' : '') : 'cannot reach the Pi';
    const box = (x, label) => `<rect x="${x}" y="22" width="70" height="50" rx="10" fill="#171c1f" stroke="${COL.edge}"/><text x="${x + 35}" y="52" text-anchor="middle" font-size="14" font-weight="700">${esc(label)}</text>`;
    const arrow = (y, dir, c, dashed) => {
      const [a, b] = dir > 0 ? [80, 240] : [240, 80];
      const head = dir > 0 ? `M${b - 7} ${y - 5} L${b} ${y} L${b - 7} ${y + 5}` : `M${b + 7} ${y - 5} L${b} ${y} L${b + 7} ${y + 5}`;
      return `<line x1="${a}" y1="${y}" x2="${b}" y2="${y}" stroke="${c}" stroke-width="2" ${dashed ? 'stroke-dasharray="5 4"' : ''}/><path d="${head}" fill="none" stroke="${c}" stroke-width="2"/>`;
    };
    return `<div class="link-hero"><svg viewBox="0 0 320 94">
      ${box(5, 'Pi 5')}${box(245, v.name)}
      ${arrow(36, 1, c1, !piSide)}<text x="160" y="28" text-anchor="middle" font-size="11" fill="${piSide ? COL.sub : COL.bad}">${esc(l1)}</text>
      ${arrow(60, -1, c2, !vmSide)}<text x="160" y="80" text-anchor="middle" font-size="11" fill="${vmSide === false ? COL.bad : COL.sub}">${esc(l2)}</text>
    </svg></div>`;
  }

  function vmSheet(v, m) {
    const t = m.tunnels[m.vms.indexOf(v)];
    if (!v.online) return head('Oracle VM · ' + v.host, v.name, 'Offline', 'off') + alertsFor(v.id, m) + linkHero(v, t) + `<div class="note">Last good data ${esc(ago(v.meta?.fetched_at))}.</div>`;
    const bad = m.alerts.filter(a => alertNode(a, m) === v.id && !a.muted).length || !t.up || !v.tunnelOk;
    return head('Oracle VM · ' + v.host, v.name, bad ? (!t.up || !v.tunnelOk ? 'Tunnel down' : 'Needs attention') : 'Healthy', bad ? 'bad' : 'ok') +
      alertsFor(v.id, m) +
      '<div class="sec" style="margin-top:0"><span>Tunnel to the Pi</span></div>' + linkHero(v, t) +
      `<div class="tiles">
        ${tile('Memory', v.ram, '%', v.ram_u != null ? fmtBytes(v.ram_u * 1048576) + ' of ' + fmtBytes(v.ram_t * 1048576) : '', lvl(v.ram, 75, 85))}
        ${tile('Disk', v.disk, '%', v.diskInfo ? String(v.diskInfo).split(' (')[0] : '', lvl(v.disk, 80, 90))}
        ${tile('CPU steal', v.steal, '%', 'load ' + String(v.load || '').split(' ')[0], '', spark(v.stealTrend))}
      </div>
      <div class="group">
        ${t.rate ? row('Tunnel traffic', '↓ ' + fmtRate(t.rate.tx_bps) + '  ↑ ' + fmtRate(t.rate.rx_bps), '', 'average since the last poll, from the Pi') : ''}
        ${v.cache ? row('Stream cache hit rate', v.cache + '%', '', (v.hits || 0) + ' hits · ' + (v.misses || 0) + ' misses today') : ''}
        ${row('Out-of-memory kills', v.oom === 'none' ? 'none' : v.oomVictims, v.oom === 'none' ? 'good' : 'bad')}
        ${row('Uptime', shortUptime(v.uptime))}
        ${t.endpoint ? row('Public endpoint', t.endpoint, 'dim') : ''}
      </div>
      <div class="sec"><span>Services</span></div>${svcList(v.services)}`;
  }

  function diskSheet(dk, m) {
    const id = 'disk:' + dk.id;
    const free = dk.size_bytes != null && dk.used_bytes != null ? dk.size_bytes - dk.used_bytes : null;
    const pill = !dk.online ? ['Offline', 'bad'] : dk.pct >= 90 ? ['Nearly full', 'bad'] : dk.pct >= 80 ? ['Filling up', 'warn'] : dk.smart !== 'ok' ? ['SMART warning', 'bad'] : ['Healthy', 'ok'];
    return head('Drive on the Pi', dk.label, pill[0], pill[1]) + alertsFor(id, m) +
      `<div class="cap"><div class="big"><b>${esc(dk.pct ?? '—')}%</b><span>${free != null ? esc(fmtBytes(free)) + ' free' : ''}</span></div>
        ${bar(dk.pct, 80, 90)}<div class="bar-l"><span>${dk.used_bytes != null ? esc(fmtBytes(dk.used_bytes)) + ' used' : ''}</span><span>${dk.size_bytes != null ? esc(fmtBytes(dk.size_bytes)) : ''} · alert at 90%</span></div></div>
      <div class="tiles">${tile('Reading · MB/s', dk.read_mbs ?? '—', '', 'right now')}${tile('Writing · MB/s', dk.write_mbs ?? '—', '', 'right now')}${tile('Temperature', dk.temp_c ?? '—', dk.temp_c != null ? '°C' : '', dk.temp_c == null ? 'not reported by this drive' : dk.temp_c >= 55 ? 'hot for a hard drive' : 'from SMART', lvl(dk.temp_c, 50, 55))}</div>
      <div class="group">
        ${row('USB link', dk.usb_mbps ? (dk.usb_mbps >= 5000 ? dk.usb_mbps / 1000 + ' Gbps' : dk.usb_mbps + ' Mbps') : 'offline', dk.usb_mbps ? (dk.usb_mbps < 5000 ? 'warn' : '') : 'bad', dk.usb_driver ? 'driver ' + dk.usb_driver + (dk.usb_driver === 'uas' ? ' (fast)' : '') : '')}
        ${row('SMART', dk.smart === 'ok' ? 'no problems' : dk.smart, dk.smart === 'ok' ? 'good' : 'bad')}
        ${dk.id === 'boot' ? row('Lifetime writes', m.pi.st.boot_tbw || '—', 'dim') + row('Root filesystem', m.pi.st.filesys === 'RW' ? 'read-write' : m.pi.st.filesys, m.pi.st.filesys === 'RW' ? 'good' : 'bad') + row('Inodes used', m.pi.st.inodes + '%', num(m.pi.st.inodes) >= 90 ? 'bad' : '') : ''}
      </div>`;
  }

  function netSheet(m) {
    const n = m.net, mon = n.mon, ok = (b, t, f) => [b ? t : f, b ? 'good' : 'bad'];
    const v6 = !mon ? ok(n.ip6, 'up', 'down') : mon.stale ? ['monitor stale', 'warn'] : ok(mon.state === 'up', 'up', 'down');
    const tr = n.traffic;
    const bad = !n.ip4 || !n.dns4 || !n.dns6 || v6[1] !== 'good';
    return head('Checked from the Pi', 'Internet', bad ? 'Problem' : 'Connected', bad ? 'bad' : 'ok') + alertsFor('net', m) +
      `<div class="tiles">
        ${tile('IPv4', n.ip4 ? '✓' : '✗', '', n.ms != null ? n.ms + ' ms to 1.1.1.1' : '', n.ip4 ? 'good' : 'bad')}
        ${tile('IPv6', v6[1] === 'good' ? '✓' : '✗', '', mon?.since ? (mon.state === 'up' ? 'up' : 'down') + ' since ' + istTime.format(mon.since * 1000) : v6[0], v6[1])}
        ${tile('DNS', n.dns4 && n.dns6 ? '✓' : '✗', '', 'v4 ' + (n.dns4 ? 'ok' : 'failing') + ' · v6 ' + (n.dns6 ? 'ok' : 'failing'), n.dns4 && n.dns6 ? 'good' : 'bad')}
      </div>
      <div class="sec"><span>IPv6 from Cloudflare, last 24 h</span><span>${outages(mon)} outage${outages(mon) === 1 ? '' : 's'}</span></div>
      ${ipv6Chart(mon, 34)}
      <div class="sec"><span>Traffic</span></div>
      <div class="group">${tr ? row('Today', '↓ ' + tr.today.rx + '  ↑ ' + tr.today.tx) + row('This month', '↓ ' + tr.month.rx + '  ↑ ' + tr.month.tx) : row('Today', n.trafficText || '—')}</div>`;
  }

  function vpnSheet(m) {
    const on = m.vpn.filter(c => c.online).length;
    return head('WireGuard on wg0', 'PiVPN', on + ' of ' + m.vpn.length + ' connected', on ? 'ok' : 'off') + alertsFor('vpn', m) +
      (m.vpn.length ? `<div class="group">${m.vpn.map(c => `<div class="row"><span class="dot ${c.online ? '' : 'off'}"></span><div class="k">${esc(c.name)}<small>${c.online ? 'connected now' : c.last_seen ? 'last seen ' + esc(c.last_seen) : 'never connected'}${c.ip ? ' · ' + esc(c.ip) : ''}</small></div><div class="v dim">↓ ${esc(c.rx)} ↑ ${esc(c.tx)}</div></div>`).join('')}</div>`
        : '<div class="note">No PiVPN clients configured.</div>') +
      '<div class="note">“Connected” means a WireGuard handshake in the last 3 minutes.</div>';
  }

  function tsSheet(m) {
    const t = m.ts, run = t.state === 'Running', p = t.peers;
    const [ip, host] = String(t.self || '').split(' ');
    return head('Mesh VPN', 'Tailscale', run ? 'Running' : (t.state || 'Offline'), run ? 'ok' : 'bad') + alertsFor('ts', m) +
      `<div class="tiles">${tile('Peers online', p ? p.online : '—', p ? 'of ' + p.total : '', '', p && p.online ? 'good' : '')}${tile('State', run ? 'up' : 'down', '', t.state || '', run ? 'good' : 'bad')}</div>
      <div class="group">${row('This device', host || '—')}${row('Tailscale address', ip && ip !== 'OFFLINE' ? ip : '—', 'dim')}</div>`;
  }

  function muteSheet(m) {
    const count = c => m.alerts.filter(a => a.cat === c).length;
    return `<div class="grab"></div><div class="sh-head"><div class="ttl"><div class="eyebrow">Slack</div><h2>Notifications</h2></div><button class="x" data-close aria-label="Close">${X}</button></div>
      <div class="group">${CATS.map(([c, name, desc]) => `<div class="row"><div class="k">${esc(name)}${count(c) ? ` <span style="color:${m.mutes[c] ? 'var(--sub)' : 'var(--bad)'};font-size:12px">· ${count(c)} ${m.mutes[c] ? 'muted' : 'active'}</span>` : ''}<small>${esc(desc)}</small></div>${sw(c, !!m.mutes[c])}</div>`).join('')}</div>
      <p class="note">A muted category stops Slack messages for it. Its alerts still show on this page, greyed out, so nothing is hidden. The setting is shared by every device.</p>`;
  }

  function authSheet() {
    return `<div class="grab"></div><div class="sh-head"><div class="ttl"><div class="eyebrow">Admin</div><h2>Sign in</h2></div><button class="x" data-close aria-label="Close">${X}</button></div>
      <form class="auth" id="auth"><label>User<input name="u" autocomplete="username" required></label><label>Password<input name="p" type="password" autocomplete="current-password" required></label>
      <div class="err" id="auth-err">${esc(state.authErr || '')}</div><button class="primary">Continue</button></form>
      <p class="note">Needed to refresh now or change notifications. Kept for this tab only.</p>`;
  }

  function sheetHtml(m) {
    if (state.sheet === 'auth') return authSheet();
    if (state.sheet === 'mutes') return muteSheet(m);
    const id = state.sel;
    if (!id) return '';
    if (id === 'pi5') return piSheet(m);
    if (id === 'net') return netSheet(m);
    if (id === 'vpn') return vpnSheet(m);
    if (id === 'ts') return tsSheet(m);
    if (id.startsWith('disk:')) { const dk = m.disks.find(x => 'disk:' + x.id === id); return dk ? diskSheet(dk, m) : ''; }
    const v = m.vms.find(x => x.id === id);
    return v ? vmSheet(v, m) : '';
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
    const m = model(d);
    const ns = nodes(m);
    const live = m.alerts.filter(a => !a.muted);
    const mutedCount = Object.values(m.mutes).filter(Boolean).length;
    const newest = newestFetch(d);
    const staleMin = newest ? (Date.now() - new Date(newest)) / 60000 : Infinity;
    const machines = 1 + m.vms.length;
    const open = narrow() && !!(state.sheet || state.sel);
    const prevSheet = document.querySelector('.sheet');
    const keepScroll = prevSheet && state.lastKey === (state.sheet || state.sel) ? prevSheet.scrollTop : 0;
    const animate = open && !state.wasOpen;
    state.wasOpen = open; state.lastKey = state.sheet || state.sel;

    $('app').innerHTML = `
      <header><div><h1>${live.length ? `<em>${live.length} problem${live.length > 1 ? 's' : ''}</em> across ${machines} machines` : `<span class="ok">All clear</span> on ${machines} machines`}</h1>
        <div class="updated ${staleMin > 30 ? 'stale' : ''}">Updated ${esc(newest ? ago(newest) : 'never')}${newest ? ' · ' + esc(ist.format(new Date(newest))) : ''}</div></div>
        <div class="hbtns"><button class="ibtn" data-mutes aria-label="Notifications">${BELL}${mutedCount ? `<span class="badge">${mutedCount}</span>` : ''}</button>
        <button class="ibtn ${state.busy ? 'busy' : ''}" data-sync aria-label="Refresh now">${SYNC}</button></div></header>
      <div>
        <div class="chips">${m.alerts.length ? m.alerts.map(a => `<button class="chip ${a.muted ? 'muted' : ''}" data-open="${esc(alertNode(a, m))}"><b>${esc((m.vms.find(v => v.host === a.host) || {}).name || a.host)}</b>${esc(a.text)}${a.muted ? ' · muted' : ''}</button>`).join('')
          : '<span class="chip clear">No active alerts</span>'}</div>
        ${hub(m, ns)}
        <div class="hint">Tap anything for details · moving dots show live traffic</div>
        <div class="legend">
          <span><svg width="26" height="6"><line x1="0" y1="3" x2="26" y2="3" stroke="${COL.link}" stroke-width="2"/></svg>connected</span>
          <span><svg width="26" height="6"><line x1="0" y1="3" x2="26" y2="3" stroke="${COL.bad}" stroke-width="2" stroke-dasharray="5 4"/></svg>down</span>
          <span><svg width="26" height="6"><line x1="0" y1="3" x2="26" y2="3" stroke="${COL.link}" stroke-width="4.5"/></svg>busy drive</span>
        </div>
        <div class="strip" data-open="net"><div class="t"><b>IPv6, last 24 hours</b><span>${m.net.mon ? (m.net.mon.stale ? 'monitor stale' : (m.net.mon.state === 'up' ? 'up' : 'down') + (m.net.mon.since ? ' since ' + esc(istTime.format(m.net.mon.since * 1000)) : '')) + ' · ' + outages(m.net.mon) + ' outages' : ''}</span></div>${ipv6Chart(m.net.mon)}</div>
      </div>
      <div class="scrim ${open && !animate ? 'open' : ''}" data-close></div>
      <aside class="sheet ${open && !animate ? 'open' : ''}" aria-live="polite">${sheetHtml(m)}</aside>
      ${state.toast ? `<div class="toast">${esc(state.toast)}</div>` : ''}`;

    const sh = document.querySelector('.sheet');
    if (sh && keepScroll) sh.scrollTop = keepScroll;
    if (animate) requestAnimationFrame(() => requestAnimationFrame(() => {
      document.querySelector('.sheet')?.classList.add('open');
      document.querySelector('.scrim')?.classList.add('open');
    }));
    if (state.sheet === 'auth') { const f = $('auth'); f.u.focus(); }
  }

  function openSel(id) { state.sel = id; state.sheet = null; render(); }
  function closeSheet() { state.sheet = null; state.sel = narrow() ? null : 'pi5'; state.authErr = ''; render(); }
  function toast(msg) { state.toast = msg; render(); clearTimeout(toast.t); toast.t = setTimeout(() => { state.toast = ''; render(); }, 3500); }

  // ---------- network ----------
  function needAuth(then) {
    state.authErr = state.triedCreds ? 'Wrong user or password' : '';
    state.triedCreds = false;
    state.pending = then; state.prevSheet = state.sheet; state.sheet = 'auth'; render();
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
      render();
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
    state.busy = false; render();
  }

  async function setMute(cat, muted) {
    const res = await authed('/api/mute', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ category: cat, muted }) });
    if (res === 'auth') return needAuth(() => setMute(cat, muted));
    if (!res.ok) { toast('Could not change notifications (HTTP ' + res.status + ')'); return; }
    const { mutes } = await res.json();
    state.data._mutes = mutes;
    state.data._alerts = (state.data._alerts || []).map(a => ({ ...a, muted: !!mutes[a.cat] }));
    toast((muted ? 'Muted ' : 'Unmuted ') + catName(cat).toLowerCase() + ' alerts');
  }

  // ---------- events ----------
  document.addEventListener('click', e => {
    const t = e.target.closest('[data-open],[data-close],[data-mute],[data-mutes],[data-sync]');
    if (!t) return;
    if (t.hasAttribute('data-mute')) { const on = t.getAttribute('aria-checked') !== 'true'; t.setAttribute('aria-checked', on); setMute(t.dataset.mute, on); }
    else if (t.hasAttribute('data-open')) openSel(t.dataset.open);
    else if (t.hasAttribute('data-close')) closeSheet();
    else if (t.hasAttribute('data-mutes')) { state.sheet = 'mutes'; render(); }
    else if (t.hasAttribute('data-sync')) sync();
  });
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && (state.sheet || (narrow() && state.sel))) closeSheet();
    const n = e.target.closest && e.target.closest('g[data-open]');
    if (n && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); openSel(n.dataset.open); }
  });
  document.addEventListener('submit', e => {
    if (e.target.id !== 'auth') return;
    e.preventDefault();
    const f = e.target;
    state.creds = 'Basic ' + btoa(f.u.value + ':' + f.p.value);
    state.sheet = state.prevSheet || null; state.authErr = '';
    const next = state.pending; state.pending = null;
    render();
    state.triedCreds = true;
    if (next) next();
  });
  let wasNarrow = narrow();
  window.addEventListener('resize', () => { if (narrow() !== wasNarrow) { wasNarrow = narrow(); if (!wasNarrow && !state.sel) state.sel = 'pi5'; render(); } });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) load(); });

  state.sel = narrow() ? null : 'pi5';
  load();
  setInterval(() => { if (!document.hidden) load(); }, 60000);
  setInterval(() => { if (!document.hidden && state.data && !state.sheet) render(); }, 30000);
}
