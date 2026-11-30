# HomeLab Dashboard

A single-file [Cloudflare Worker](https://workers.dev/) + [D1](https://developers.cloudflare.com/d1/)
that polls a Raspberry Pi and four Oracle Cloud VMs and draws them as one network map: the Pi in the
middle, a line to every VM, drive, VPN and the internet, with each line showing whether that link works.
Built for a phone first.

<p>
  <img src="docs/screenshots/mobile-hub.jpg" alt="Phone: hub map with a broken VM2 tunnel, a nearly full WD drive, two Jellyfin streams and PiVPN and Tailscale online but idle" width="260">
  <img src="docs/screenshots/mobile-vm-detail.jpg" alt="Phone: VM2 details screen showing which direction of the tunnel failed" width="260">
</p>
<p>
  <img src="docs/screenshots/mobile-services.jpg" alt="Phone: services map with each Oracle VM in its own box, films streaming from WD and Toshiba through Jellyfin to VM4 and home, and a download into the boot SSD" width="260">
  <img src="docs/screenshots/mobile-jellyfin.jpg" alt="Phone: Jellyfin screen with viewers, the overall cache hit rate across VM3 and VM4, and each stream from drive to way out" width="260">
</p>
<img src="docs/screenshots/desktop.jpg" alt="Laptop: hub map with Jellyfin's details in the right-hand column" width="760">

It is the read side of a small NOC: each node runs a bash health script that emits JSON, the Worker
aggregates them at the edge, and Slack gets the alerts.

## Features

- **Hub map** — the Pi 5 sits in the centre with a memory ring; eleven spokes run clockwise from the top
  to the Internet, PiVPN, VM1–VM4, Jellyfin, the three USB drives and Tailscale. The boxes are spaced by
  the room they need rather than by angle (side by side at the top and bottom, stacked down the sides), and
  a box widens to fit its value. A working link is green, a broken one is a red dashed line with a ✕, an
  offline host is a grey dashed line. Jellyfin's spoke carries the streams playing now (their media
  bitrate) into the Pi, so a stream shows there and on the way out (a VM tunnel, the internet or a VPN);
  its box reads "N watching", "idle" or "down" and opens the same Jellyfin screen as the services map.
  PiVPN and Tailscale read "1/4 online, idle" when a device is connected but no data is moving, since
  online alone draws no dots.
- **Services map** — a second map (the *Network / Services* switch above the map, remembered per
  device), laid out so no two links cross. The ways in run along the top: home & VPN, Cloudflare Tunnel,
  and each Oracle VM as its own box in one frame. Below them sit Pi-hole (with its DNS link from home) and
  Jellyfin, then the three drives, and along the bottom the pipeline Jellyseerr › Sonarr/Radarr › aria2
  feeding the boot SSD from below. Only the VMs the Oracle load balancer sends Jellyfin to (`JELLYFIN_RELAYS`,
  VM3 and VM4 here) link to Jellyfin; the others are marked as relaying Jellyseerr and PiVPN.
  A stream lights up its whole chain: the drive Jellyfin reads from (its library folder), Jellyfin, and the
  way out (home, Cloudflare or the VM relaying it), with the rate from the media's bitrate. Downloads flow
  aria2 → boot SSD; the boot SSD's links to WD ("backups") and Toshiba ("imports") move while files are
  written, and the WD link turns amber when a backup is overdue. Jellyseerr's ways in (Cloudflare and every
  VM) are listed on its screen instead of drawn. Each tab's dot shows the worst state on that map and pulses
  while data moves there. Every box opens its own screen: who is watching what (drive → Jellyfin → way out
  → device, play method, progress), the overall Jellyfin cache hit rate across the relay VMs (their nginx
  caches artwork and web files, never video) and each way in, downloads with progress, the Sonarr/Radarr
  queue, Jellyseerr requests, Pi-hole queries and blocked share, Cloudflare edge connections and requests
  per minute, what each VM relays, and each backup's last good run.
- **Containers** — the Pi screen lists every Docker container with one word each (healthy, running,
  starting, unhealthy, stopped, not started), problems first.
- **Dots are real traffic** — dots move along a spoke only while data is flowing, in the direction it
  flows: into the Pi in one lane (drive reads, downloads, data a VM sends), out in the other (drive writes,
  uploads, streams to a VM). More and faster dots mean a higher rate. Rates are averages since the previous
  poll, from cumulative byte counters (`/proc/diskstats`, interface and WireGuard counters), with a floor
  just above the idle background below which a link counts as quiet: internet 1 KB/s, tunnels and VPNs
  200 B/s (WireGuard keepalives and the health pings come to about 80 B/s per tunnel), Jellyfin streams
  50 KB/s, drives 1 MB/s (the boot SSD idles around 0.5 MB/s of reads from the OS and containers). One slow
  dot is a trickle. The
  1-second `iostat` sample is no longer used for the map: it was taken while the health script itself
  was reading from the boot SSD, which made that drive look busy all the time.
- **Details** — every node opens its details. On a phone they slide in as their own screen with a
  "‹ Map" back button; the phone's back gesture or button works too, and Previous / Next buttons step
  through the map without going back. On a laptop they sit in a column that runs the full height beside
  the header and the map, so it always fits the window and its last line can be scrolled into view, and
  simply follows what is selected (no close button: there is nothing to close). Each screen starts with the link that
  node stands for, drawn like the map (Pi ⇄ VM, Pi ⇄ drive, Pi ⇄ internet, with live dots and rates),
  then key numbers and a flat list. The selection is in the URL (`#vm2`, `#disk:wd`, `#notifications`),
  so a link opens straight to it.
- **Colours mean one thing each** — green: working (an `active` service, a `ran ok` one-shot unit, a
  link that is up); amber: needs a look or is muted (a service that logged an error in the last hour,
  a muted alert, a value past its warning level); red: broken and notifying; grey: off on purpose or
  idle (a disabled unit). Plain measurements stay neutral until they cross a threshold. Node values on the
  map follow the same thresholds (VM RAM 75/85 %, drive fill 80/90 %, Pi temperature 70/75 °C).
- **Both directions of every tunnel** — the VM sheet draws Pi → VM (WireGuard handshake age and ping
  latency) and VM → Pi (the VM's own ping and latency) separately, so you can tell which side broke.
  The tunnel's average throughput since the previous poll comes from the WireGuard byte counters.
- **Drives** — capacity bar with used/free bytes and the 90 % alert line, average read/write rates,
  temperature from SMART (the boot SSD's USB bridge does not report one), USB link speed and driver
  (`uas` vs `usb-storage`), SMART status. The hub node shows fill level and temperature.
- **Pi power** — board power draw in watts (sum of the Pi 5 PMIC rails; the USB drives are powered
  separately and not included) and the 5 V supply voltage, amber below 4.95 V and red below 4.8 V.
- **Internet** — IPv4, IPv6 and DNS checks, latency to 1.1.1.1, the 24-hour IPv6 history from
  `uptime-monitor`, and today's / this month's traffic from vnstat. The IPv6 chart folds 480 checks (one
  every 3 minutes) into 96 bars; tap, drag along it or hover to read each bar's time range and which
  checks failed, and the list under it gives every outage with its start, length and recovery time.
- **Readable trend charts** — the small charts under CPU temperature, memory and VM CPU steal show the
  last five readings; tap or hover one to read its value and when it was taken (`_trends.at`; readings
  from before this was added say "reading n of 5").
- **PiVPN and Tailscale** — each PiVPN client with online state (handshake in the last 3 minutes), last
  seen and data used; Tailscale state, peers online, and "idle" when they are online but sending nothing.
- **Notifications** — the bell opens one switch per alert category (machine unreachable, compute,
  storage, network, services). Every alert in a details screen also has a switch for its category. Muting
  stops Slack messages for that category; the alerts stay on the page in amber, and the headline reads
  "N muted problems" instead of "All clear" while any remain. The setting is
  stored in D1 and shared by every device, and `uptime-monitor` reads the same row, so muting *network*
  also silences its IPv6 Slack alerts.
- **Refresh now** — polls every host immediately. It asks for the admin user and password every time;
  the password is used for that one request and then dropped. Changing notifications asks once and keeps
  it only while the Notifications screen is open. Nothing is stored, and switching away from the tab forgets
  it. The page also reloads the cached snapshot every minute while it is open.
- **Change-based Slack** — only the cron run posts: new and resolved alerts, then a reminder of
  still-active alerts every 6 hours. Numbers are ignored when comparing, so `RAM (86%)` → `RAM (87%)` is
  not a new alert. "ARM instance grabbed" is notified once and never re-reminded.
  Muting a category stops new alerts and reminders for it, but never reports an alert as resolved just
  because it was muted: an alert Slack already announced stays tracked, and its real resolution is
  still posted.
- **Stale-while-revalidate** — `/api/data` answers from the cached snapshot and starts a background
  refresh when any host's last poll is older than 20 minutes. An unreachable host shows as offline with
  the time of its last good data, and contributes one *Host unreachable* alert instead of stale ones.
- **Works with older scripts** — the page prefers the structured fields added to the health scripts but
  falls back to the original string fields, so it renders before the hosts are updated.
- **Escaped rendering** — every value from the health scripts is HTML-escaped; interaction uses event
  delegation with `data-*` attributes.

## Usage

| Action | What happens |
|---|---|
| Tap a node on the map | Opens its details (phone: a screen of its own; laptop: the right-hand column) |
| Tap an alert chip | Opens the node the alert belongs to |
| "‹ Map", back gesture or Esc (phone) | Returns to the map |
| Previous / Next (phone, bottom of details) | Steps to the neighbouring node without going back |
| Bell (top right) | Notification switches per category; the badge counts muted categories |
| Switch inside an alert card | Mutes / unmutes that alert's category |
| Refresh (top right) | Polls all hosts now; asks for the admin user and password every time |
| Tap the IPv6 strip | Opens the Internet details |
| Tap, drag or hover the IPv6 chart (Internet details) | Shows that bar's time range and any failed checks |
| Tap or hover a small trend chart | Shows that reading's value and time |
| Network / Services (above the map) | Switches maps; the choice is remembered on this device |
| Tap "backups" or "imports" by the drives | Opens the backups screen |
| Done (laptop, Notifications) | Returns to the node you were on |
| `…/#vm2`, `…/#disk:wd` | Opens straight to that node's details |

## Architecture

```text
      cron (*/15) ──┐
 stale GET /api/data┴──► fetchHealth (12s timeout, 1 retry, x-worker-secret)
                                │
                    ┌───────────┴────────────┐
                    v                        v
            PI5_HEALTH_URL            VM1..VM4_URL
            (health.sh --json)        (vm_health.sh relays)
                    │                        │
                    └───────────┬────────────┘
                                v
                     ┌──────────────────────┐
                     │ D1 `store`           │
                     │ dashboard_data       │ ← this Worker
                     │ mute_prefs           │ ← this Worker (also read by uptime-monitor)
                     │ alert_state          │ ← this Worker (Slack dedupe)
                     │ ipv6_data            │ ← uptime-monitor (+ ipv6_influx_queue)
                     └──────────┬───────────┘
                                v
                    GET /  → server-rendered HTML
                    GET /api/data → JSON
                                │
                                v
                  Slack (cron only, on change + 6h reminder)
```

The database is **shared** with `uptime-monitor`. That Worker owns the `ipv6_data` and
`ipv6_influx_queue` rows; this one owns `dashboard_data`, `mute_prefs` and `alert_state`. Both bind to
the same `HEALTH_DB`.

Per poll: fetch the requested targets in parallel (a payload without a `system` object counts as a
failure) → read the stored snapshot, mute prefs and alert state in one query → merge and recompute the
trend arrays → on cron runs, diff the unmuted alerts against `alert_state` and post to Slack → write
everything back in one D1 batch.

## Project structure

```text
homelab-dashboard/
├── worker.js            # The entire Worker: poller, aggregation, HTML UI, API
├── docs/screenshots/    # README images
├── schema.sql           # One-time D1 bootstrap (store table)
├── wrangler.toml        # Template: Worker name, cron, D1 binding (copy to wrangler.live.toml)
├── package.json         # npm scripts (dev / deploy / db:init)
├── .dev.vars.example    # Template for local secrets (copy to .dev.vars, never commit)
├── scripts/
│   ├── pi5/
│   │   ├── health.sh                        # Pi5 health JSON/CLI (deployed as ~/scripts/health.sh)
│   │   └── env_files/health.env.example     # → ~/scripts/env_files/health.env
│   └── vm/
│       ├── vm_health.sh                     # VM health JSON/CLI (deployed as ~/vm_health.sh)
│       └── env_files/vm_health.env.example  # → ~/env_files/vm_health.env
├── LICENSE              # MIT
└── README.md            # This file
```

## Node health scripts

The scripts in `scripts/` are byte-for-byte the copies running on the hosts. Everything host-specific
(disk serials, tunnel IPs, the IPv6 resolver, the Worker secret) lives in an `env_files/` folder next to
each script, which is git-ignored; only the `.example` templates are committed. Each script reads
`env_files/<name>.env` relative to its own location, or the path in `$HEALTH_CONFIG` if set.

| Host | Script | Config | Served by |
|---|---|---|---|
| Pi5 | `~/scripts/health.sh --json` | `~/scripts/env_files/health.env` | `pi-health-api.service` (socat, port 2000) behind a Cloudflare Tunnel |
| VM1–4 | `~/vm_health.sh --api` | `~/env_files/vm_health.env` | `vm-health-api.service` (socat, port 2000), checks `x-worker-secret` |

Deploying a change (keep the config folders untouched and at mode `600`):

```bash
# Pi: back up, copy, check
ssh pi5 'cp -p ~/scripts/health.sh ~/scripts/health.sh.pre-<change>'
scp scripts/pi5/health.sh pi5:~/scripts/health.sh
ssh pi5 'curl -s localhost:2000 | jq "{system: (.system != null), counters: (.counters | length)}"'

# VMs: the Pi reaches them over wg1 with ~/scripts/vm_tool.sh
scp scripts/vm/vm_health.sh pi5:/tmp/vm_health.sh
ssh pi5 '~/scripts/vm_tool.sh run "cp ~/vm_health.sh ~/vm_health.sh.bak"; ~/scripts/vm_tool.sh send ~/vm_health.sh /tmp/vm_health.sh'
```

Without `WORKER_SECRET` the VM script answers 403 to every request.

The services map is fed by optional probes in `health.sh --json`, each switched on by its setting in
`health.env` (see `health.env.example`): `JELLYFIN_API_KEY` (+ `JELLYFIN_DRIVES`, `JELLYFIN_RELAYS`), `ARIA2_RPC`,
`SONARR_URL`/`SONARR_CONFIG`, `RADARR_URL`/`RADARR_CONFIG`, `JELLYSEERR_URL`/`JELLYSEERR_SETTINGS`,
`CLOUDFLARED_METRICS`, `PIHOLE_CONTAINER` and `BACKUP_CHECKS`. All of them call apps on the Pi itself
(`localhost` or `docker exec`); the Worker never talks to Jellyfin or any other app, and no app key leaves
the Pi. Sonarr, Radarr and Jellyseerr keys are read from each app's own config file at run time, so a
rotated key needs no change here. The probes run in parallel with the other checks (a run takes about 2.5 s).

## Deploying with wrangler

The committed `wrangler.toml` is a template with placeholders. The real values live in a git-ignored
`wrangler.live.toml` (worker name, D1 id, custom domain). Copy the template, fill it in, then:

```bash
npm run deploy:live        # wrangler deploy -c wrangler.live.toml
```

Keep `keep_vars = true` in it: the endpoint URLs and title are plain-text variables set in the dashboard,
and without it a wrangler deploy deletes them. Also set `workers_dev = false` if the Worker is only served
on a custom domain, or the deploy turns the `*.workers.dev` URL back on. Secrets are never touched by a
deploy.

`no_bundle = true` is required: wrangler's bundler wraps functions in a `__name()` helper, and the
browser code (`clientMain`) is copied into the page with `toString()`, so a bundled build fails in the
browser with `__name is not defined`. Pair it with `find_additional_modules = false`: with `no_bundle`
wrangler otherwise uploads every `.html` and `.sql` file in the folder (the design mock-ups, the schema)
as extra modules.

## Deploying without wrangler

`worker.js` has no build step and no hardcoded values, so the committed file is exactly what you paste
into **Cloudflare Dashboard → Workers & Pages → your Worker → Edit code**. Before the first paste
of this version, add the variables below under **Settings → Variables and Secrets** (use *Secret* for
`ADMIN_PASS`, `WORKER_SECRET` and `SLACK_WEBHOOK`), and set **Settings → Triggers → Cron** to
`*/15 * * * *`. The D1 binding must be named `HEALTH_DB`.

## Prerequisites

- [Node.js](https://nodejs.org/) 18+ and npm
- A Cloudflare account with Workers + D1
- [`wrangler`](https://developers.cloudflare.com/workers/wrangler/) CLI
- Five endpoints that return the expected JSON shape — the Pi's `health.sh --json` on the Pi side, and
  the `vm_health.sh` output on each VM
- A Slack incoming webhook (optional)

## Quickstart

```bash
cd homelab-dashboard

npm install

# 1. Create (or reuse) the shared D1 database and bootstrap the schema
npx wrangler d1 create homelab-health-db
# → paste the returned database_id into wrangler.toml
# → bind the SAME database_id in uptime-monitor/wrangler.toml
npm run db:init

# 2. Set production secrets (Dashboard → Worker → Settings → Variables and Secrets)
#    ADMIN_USER, ADMIN_PASS, WORKER_SECRET, PI5_HEALTH_URL, VM1_URL..VM4_URL, SLACK_WEBHOOK

# 3. Deploy
npm run deploy

# Local development (uses .dev.vars for secrets):
cp .dev.vars.example .dev.vars   # then fill in your values
npm run dev
```

## Configuration

| Secret | Required | Purpose |
|---|---|---|
| `ADMIN_USER` / `ADMIN_PASS` | yes | HTTP Basic credentials for `POST /api/mute` and `?force=` syncs. Unset means every authenticated action 401s |
| `PI5_HEALTH_URL` | yes | Pi5 health JSON endpoint |
| `VM1_URL` … `VM4_URL` | yes | The four Oracle VM health endpoints. A host whose URL is unset is skipped |
| `WORKER_SECRET` | no | Sent as `x-worker-secret` to every health endpoint; blank omits the header |
| `SLACK_WEBHOOK` | no | Incoming webhook; blank disables alerting |
| `DASHBOARD_TITLE` | no | Browser tab title; defaults to `HomeLab` |
| D1 binding `HEALTH_DB` | yes | Must point at the database shared with `uptime-monitor` |

Cron cadence is `*/15 * * * *`. The UI also refreshes opportunistically: `/api/data` starts a background
poll whenever any host's last attempt is older than 20 minutes. Admin credentials typed into the page's
sign-in sheet are kept in memory for that tab only and dropped on a 401.

## Health script contract

The Worker treats any response without a top-level `system` object as a failed fetch. The node
scripts (Pi `~/scripts/health.sh --json`, VM `~/vm_health.sh --api`) build their JSON with `jq`, so
journal lines and process names can't produce invalid JSON. Fields the UI reads beyond the basics:

| Field | Source | Used for |
|---|---|---|
| `network.dns4` / `dns6` / `ipv4` / `ipv6` | Pi | `✓` / `✗`; any `✗` turns the Internet node red |
| `network.tailscale_state` | Pi | Tailscale `BackendState`; anything but `Running` is an error |
| `system.throttle` / `throttle_desc` | Pi | Raw `get_throttled`; bits 0–3 (now) are red, bits 16–19 (since boot) amber |
| `system.iowait`, `io_speeds.*` | Pi | Last-second `iostat -y` sample, not the since-boot average (CLI view; the map uses `counters`) |
| `system.oom_victims` | Pi + VM | Process names from `Out of memory: Killed process` kernel lines |
| `storage.filesys` | Pi | `READ-ONLY` only when the root mount has the bare `ro` option |
| `system.cpu_steal` | VM | Average steal since the previous poll (`/proc/stat` delta) |
| `network.pi_tunnel_ip` | VM | Shown next to the Pi5 tunnel row |
| `services.arm-grabber.grabbed` | VM | `yes` once the success log exists, whether or not the grabber is still running |
| `network.tunnels[]` | Pi | Per VM: `ping`, `latency_ms`, `handshake_age_s`, `rx_bytes` / `tx_bytes` (from `wg show wg1 dump`), `endpoint` |
| `network.pivpn_clients[]` | Pi | `name`, `ip`, `rx`, `tx`, `last_seen`, `online` (wg0 handshake in the last 3 min) |
| `network.tailscale_peers` | Pi | `{ total, online }` from `tailscale status --json` |
| `network.traffic_detail` | Pi | vnstat `{ today: {rx, tx}, month: {rx, tx} }` |
| `network.internet_latency_ms` | Pi | Ping to 1.1.1.1 |
| `storage.disks[]` | Pi | `id`, `label`, `pct`, `used_bytes`, `size_bytes`, `read_mbs`, `write_mbs`, `usb_mbps`, `usb_driver`, `online`, `smart`, `temp_c` |
| `system.power_w` / `input_v` | Pi | `vcgencmd pmic_read_adc`: Σ volts × amps over the rails, and `EXT5V_V` |
| `network.pi_latency_ms` | VM | Ping to the Pi over the tunnel |
| `apps.jellyfin` | Pi | `{up, sessions[]}`: per session `user`, `client`, `device`, `title`, `method`, `paused`, `bitrate_bps`, `progress_pct`, `drive` (from `JELLYFIN_DRIVES`), `via` (`cloudflare` when Jellyfin sees 127.0.0.1, `vm` with `vm` = VMn when it sees a wg1 VM address, else `home`) |
| `apps.aria2` / `sonarr` / `radarr` / `jellyseerr` | Pi | Download speed and active items; queue length and items; request counts. `{up:false}` when the app does not answer |
| `apps.cloudflared` / `apps.pihole` | Pi | `{edge_links, requests}` from cloudflared's metrics; `{queries_15m, blocked_15m}` from Pi-hole's FTL database |
| `backups` | Pi | Per `BACKUP_CHECKS` entry: `{ok_at, max_days, running}` (last line containing the success text in the newest three logs) |
| `docker.containers[]` | Pi | `{name, state, health}` from `docker ps -a` |
| `counters` | Pi | Cumulative bytes: `disk.{boot,wd,toshiba}.{read,write}` from `/proc/diskstats`, `if.{wan,wg0,wg1,tailscale0}.{rx,tx}` from `/sys/class/net` (`wan` is the default-route interface), `cf.requests` from cloudflared. The Worker turns two polls into `_rates` |

`network.oci_vmN`, `network.pivpn` and `summary.zombie_details` were removed from the JSON in favour of
`network.tunnels`, `network.pivpn_clients` and nothing (no consumer read it). The page still understands
`oci_vmN` / `pivpn` if it is handed a snapshot from an older script. The CLI view (`health.sh` with no
arguments) is unchanged.

## API reference

| Method & path | Auth | Description |
|---|---|---|
| `GET /` | — | Dashboard HTML (no-store) |
| `GET /api/data` | — | Cached snapshot (the Pi entry also carries `_tunnel_rates`: bytes/s per tunnel since the previous poll, and `_rates`: bytes/s for every `counters` key plus `_window_s`, the span they average over) + `ipv6_monitor` (`state`, `since`, `last_check`, `stale`, last 24 h of `history`) + `_trends` (last five `temp`/`ram` readings for the Pi, `steal` for each VM, and `at`: when each was taken, epoch seconds) + `_mutes` + `_alerts` (categorised, with `muted` flag; includes the IPv6 alert); refreshes in the background if stale |
| `GET /api/data?force=all\|pi5\|vms` | admin | Forces a live poll for that target set (no Slack); any other value is a 400 |
| `POST /api/mute` | admin | Body `{ "category": "global\|compute\|storage\|network\|services", "muted": true\|false }` sets the mute; without `muted` it toggles. Unknown category or a non-boolean `muted` is a 400 |

## Security notes

- **The dashboard and `/api/data` are unauthenticated.** They expose hostnames, service names, disk
  usage, and error strings, and with the services map also Jellyfin user names, device names and what
  is playing. Put the hostname behind Cloudflare Access, a WAF rule, or an origin-side
  password before pointing a public DNS record at it.
- Admin auth is a timing-safe comparison against `ADMIN_USER`/`ADMIN_PASS` secrets. Nothing is
  hardcoded — the committed copy contains no credentials.
- All endpoint URLs live in `env`, so no hostname, tunnel domain, or private IP is committed.
- `/api/data?force=` and `/api/mute` are the only write-ish paths and both require admin.
- All health data is HTML-escaped before rendering, so a journal line containing `<` or `'` cannot
  break the page or inject markup.

## License

MIT — see [LICENSE](./LICENSE).
