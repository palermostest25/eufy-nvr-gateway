# Eufy2Protect — Off-Site Handoff & GO Resume Guide

## 1. Repository, Provenance & Build Status

- **Repository:** `https://github.com/palermostest25/eufy-nvr-gateway` (fork of `dbanky/eufy-nvr-gateway`)
- **Branch:** `main`
- **Upstream base pinned:** `dbanky/eufy-nvr-gateway` `v0.7.1` (`6b627d7ddb7db5d679003a233e6690dd77ff452a`, MIT)
- **Bundled Eufy bridge pinned:** `mega-yfue/ha-eufy-sdk-bridge` `0.7.2` (`350430b742a228f611a8b1b0fac9646b23f9b7fd`, Apache-2.0) — replaces archived `bropat/eufy-security-client` & `bropat/eufy-security-ws` (both archived 2026-09-12).
- **Verified Keystone schema:** `seeARMS/keystone` `v0.1.14` (`4ca066110c893f0e68843fdf85976760f5e5582a`, Apache-2.0).
- **Full lockfile:** [`upstream.lock`](upstream.lock)
- **Container image & CI (verified green):**
  - Published multi-arch (`linux/amd64`, `linux/arm64`) image with SBOM & provenance attestation:
    `ghcr.io/palermostest25/eufy-nvr-gateway:0.8.0-eufy2protect@sha256:ef946aab7d65917c16b4e96c22bee678d3b7944bbaaf067335815368bfb5cd6f`
  - Passing CI run (726 unit/integration tests + ShellCheck + secret scan + synthetic soak + Docker build + credential-free boot smoke test):
    `https://github.com/palermostest25/eufy-nvr-gateway/actions/runs/49049654995`
  - Passing Release Image (GHCR) run (`v0.8.0-eufy2protect`, built from `206b5ab1e7f808244ac8b4787e3cc2406ec4282c`):
    `https://github.com/palermostest25/eufy-nvr-gateway/actions/runs/49049658477`
  - Immutable digest is already pinned in `compose.yaml`, `.env.example`, and `upstream.lock`.

## 2. What Was Built & Verified Off-Site

1. **Per-camera streaming modes & 10-state supervisor** (`src/supervisor/`):
   - Modes: `event` (safe default), `continuous-preferred`, `paused`, `auto`.
   - 10 states: `UNCONFIGURED`, `AUTH_REQUIRED`, `IDLE`, `STARTING`, `LIVE`, `RECONNECTING`, `BACKOFF`, `DEGRADED`, `PAUSED`, `ERROR`.
   - Monotonic session generation IDs discard stale frames/close events.
   - Per-HomeBase bounded concurrency via `StationScheduler` (default `1` per HomeBase until hardware soak proves more).
   - Bounded exponential backoff with jitter (`2s`–`60s`), hourly attempt budget (`60/h`), circuit breaker (`5` consecutive failed starts -> `5 min` cooldown), stable playback reset (`60s`), immediate halt on auth/rate-limit errors.
   - `PowerGuard`: auto-falls-back to `event` on proven external power loss, low battery (`<20%`), or high temp (`>=45°C`); requires manual `externalPowerConfirmed: true` when telemetry is unknown and flags `unknown-manual-ack`; warns on battery decline while powered.
   - Timeout ownership fixed cleanly using `ha-eufy-sdk-bridge`'s ordinary supported env vars (`STREAM_BATTERY_BUDGET_MS=86400000` and `STREAM_IDLE_MS=0` when any camera runs `continuous-preferred`/`auto`).
2. **Source adapters** (`src/sources/`):
   - `P2pBridgeAdapter` (single shared bridge session, single live-view owner per camera, local P2P preferred with cloud-assisted signalling fallback),
   - `NativeRtspAdapter` (safe argv array, no shell interpolation, explicit `event-only` vs `continuous` continuity classifier),
   - `Hb3LocalAdapter` (optional HomeBase 3 local backend, disabled by default, never blocks HomeBase 2),
   - `MockSourceAdapter` (fixture-driven fault injection for CI/unit tests).
3. **Stream truth, overlays & ONVIF stability**:
   - `FreshnessTracker` (monotonic clock, immune to NTP wall-clock jumps, tracks real source arrivals separately from output/placeholder frames, safe for static statue scenes).
   - Explicit truthful overlays (`CAMERA PAUSED`, `RECONNECTING`, `SOURCE OFFLINE — LAST LIVE FRAME HH:MM:SS`, `UNCONFIGURED`, `AUTH REQUIRED`); cached frames are never presented as live.
   - Persistent `IdentityStore` (`<dataDir>/switcher/identities.json`) keyed by `station+serial` with locally-administered MAC (`02:xx:xx:xx:xx:xx`).
   - ONVIF motion gating fixed (`camera.isMotionActive()`): never fabricates motion on frozen placeholder frames, reconnect overlays, `PAUSED`, `BACKOFF`, or continuous idle streams.
   - Optional WS-Discovery Probe/ProbeMatch module (`src/onvif/ws-discovery.mjs`).
4. **Admin UI, commissioning wizard & security** (`src/commissioning/`, `src/switcher/web/`):
   - Safe credential-free startup: container/gateway boots cleanly into waiting-for-commissioning state with NO bridge login retry loop.
   - Atomic resumable 12-step commissioning wizard (`GET/POST /api/wizard`), separate **Endpoint Up** vs **Live Footage Fresh** badges, per-camera mode/pause/resume/ack-power controls, downloadable redacted diagnostics (`GET /api/diagnostics`), explicit Eufy session revocation (`POST /api/account/logout`), read-only Keystone compatibility check (`GET /api/keystone/check`), privilege separation blocking stream login from admin routes, and deep secret redaction (`src/commissioning/redactor.mjs`).
5. **Deployment & operator tooling**:
   - `compose.yaml`, `.env.example`, `config/example.json`, hardened non-root `Dockerfile`, `scripts/{install,doctor,commission,status,backup,update,rollback,uninstall}.sh`, `scripts/hardware-soak.mjs`, `scripts/synthetic-soak.mjs`.
6. **Tests & synthetic soak verified locally**:
   - All upstream + new unit, integration, and CLI lifecycle tests pass (`npm run check && npm test`).
   - Real FFmpeg + `ffprobe` E2E & synthetic soak verified continuous H.264 decode with monotonic PTS across live -> placeholder -> live rotations, zero false ONVIF motion on placeholders, and bounded memory.

## 3. What Remains Unverified Until GO (Hardware Dependencies)

- **Continuous mode status:** **UNVERIFIED on physical EufyCam 2C / HomeBase hardware.** Whether your specific EufyCam 2C + HomeBase (generation/firmware unknown) permits long-lived P2P live sessions, enforces a ~3–5 min firmware cap, or supports continuous native RTSP can ONLY be determined in Stage A/B/C bench testing.
- Physical electrical/thermal behavior under 5V/2A Micro-USB charging (battery trend, camera warmth, weatherproof sealing).
- Real UniFi Protect adoption, *Stream Compatibility Mode: Improved*, and actual recorded timeline playback audit.
- Real Keystone virtual AI Port pairing (`UP AI PORT X`), Protect Person detections, AI search/descriptions, and whether `aiport.camera_motion_events: auto` cleanly suppresses placeholder-transition analysis.
- HomeBase multi-camera concurrency above `1`.

## 4. Exact Resume Steps When Owner Says **GO**

1. Confirm owner has plugged in HomeBase + ONE EufyCam 2C (5V/2A Micro-USB, indoors/sheltered) and authorises live commissioning on their LAN.
2. Provision dedicated Debian/Ubuntu Linux VM on Proxmox (Docker Engine + Compose v2) and run:
   ```bash
   ./scripts/install.sh --dir /opt/eufy2protect
   ./scripts/commission.sh --dir /opt/eufy2protect --camera front-statue --keystone-host <KEYSTONE_IP>
   ```
3. Owner enters dedicated secondary Eufy account credentials in `/opt/eufy2protect/.env` (`chmod 600`) and completes any local 2FA/CAPTCHA in `https://<vm-ip>:8099`.
4. Configure pilot `front-statue` in `/opt/eufy2protect/data/config.json`, adopt via Protect Advanced Adoption, pair with existing Keystone `UP AI PORT X`, and run Stage A -> B -> C via `node scripts/hardware-soak.mjs` (see [`docs/HARDWARE-TEST.md`](docs/HARDWARE-TEST.md)).
5. Report measured freshness %, gaps, thermal/battery trend, and exact verified Protect playback minutes before approving additional cameras.

## 5. Known Limitations & Risks

- **Public GitHub fork visibility:** Because `palermostest25/eufy-nvr-gateway` is a GitHub fork of a public upstream repository, GitHub keeps it public. Never commit real IPs, serials, credentials, or `.env` files to this repository.
- **Docker host root access:** Docker administrators on the VM can read container env vars and mounted `/data` files (`docs/SECURITY.md`).
- **Firmware limits:** If EufyCam 2C firmware enforces hard live-session drops or thermal throttling, fall back cleanly in documented order (`docs/HARDWARE-TEST.md` Section 6): proven native RTSP -> continuous-preferred P2P with measured gaps -> reliable event-driven mode -> standard Eufy app.
