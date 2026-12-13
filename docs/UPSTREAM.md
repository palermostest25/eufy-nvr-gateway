# Upstream Research, Provenance & Timeout Ownership

Verified against primary upstream repositories on **2026-12-13**. Pinned versions and commit SHAs are locked in [`upstream.lock`](../upstream.lock).

## 1. Evaluated Upstream Repositories

| Repository | Status | Verified Tag / Commit SHA | License | Decision & Role |
|---|---|---|---|---|
| [dbanky/eufy-nvr-gateway](https://github.com/dbanky/eufy-nvr-gateway) | Active | `v0.7.1` (`6b627d7ddb7db5d679003a233e6690dd77ff452a`) | MIT | **Primary upstream base.** Provides native RTSP server (TCP/UDP/HTTP), per-camera ONVIF Profile S server (with Protect-tested `transcode: true` H.264 parameter-set continuity), overlay renderer, and LAN web UI. |
| [mega-yfue/ha-eufy-sdk-bridge](https://github.com/mega-yfue/ha-eufy-sdk-bridge) | Active | Pinned `0.7.2` (`350430b742a228f611a8b1b0fac9646b23f9b7fd`); latest `0.8.0` (`3a7dc55b46210f9437d945ef9b15d4523a6e5a3d`) | Apache-2.0 | **Bundled Eufy bridge** (with upstream's `patches/bridge-live-audio.patch`). Owns single shared Eufy cloud session, 2FA/CAPTCHA, realtime events, and per-camera P2P `/stream/<serial>` + `/audio/<serial>`. |
| [mega-yfue/eufy-sdk](https://github.com/mega-yfue/eufy-sdk) | Active | Latest `v0.6.0` (`0e431755e19a28248d032867b5c8544179670b37`) | Apache-2.0 | Transitive SDK dependency locked by `ha-eufy-sdk-bridge/package-lock.json`. |
| [bropat/eufy-security-client](https://github.com/bropat/eufy-security-client) | **Archived** (2026-09-12) | `4.1.1-1` (`3bfef130bdcbff8f2f68286a5f63ec7e48177202`) | MIT | **Not used.** Archived upstream; superseded by `mega-yfue/eufy-sdk`. |
| [bropat/eufy-security-ws](https://github.com/bropat/eufy-security-ws) | **Archived** (2026-09-12) | `3.1.0` (`0bfce386045e2542da60e80c224e87998f60d3a9`) | MIT | **Not used.** Archived upstream; superseded by `mega-yfue/ha-eufy-sdk-bridge`. |
| [rkoh46/eufynized-bridge](https://github.com/rkoh46/eufynized-bridge) | Active | `a7e6a1a8d606edfce1789370cafb51aa8bd8397a` | MIT | **Optional HomeBase 3-only backend** (Swift local LAN P2P bridge on `:18099`). Implemented as opt-in `hb3-local` adapter (disabled by default); never a dependency for HomeBase 2. |
| [AlexxIT/go2rtc](https://github.com/AlexxIT/go2rtc) | Active | `v1.10.0` (`c57d77322084e34d28ae6b1d8a849c858518b2da`) | MIT | **Not required.** `eufy-nvr-gateway` serves RTSP/RTP natively without redundant transcoding or an extra relay process (`GO2RTC_ENABLE=0`). |
| [seeARMS/keystone](https://github.com/seeARMS/keystone) | Active | `v0.1.14` (`4ca066110c893f0e68843fdf85976760f5e5582a`) | Apache-2.0 | **Existing external AI Key / AI Port.** Verified config schema (`aiport.enabled`, `aiport.camera_motion_events: auto`, max resolution `3840x2160`, TCP `443`). Never bundled or reinstalled. |

### Reference Documentation Verified
- [dbanky/eufy-nvr-gateway — UniFi Protect guide](unifi-protect.md): recommends `"transcode": true` for consistent H.264 SPS/PPS across placeholder/live transitions, host networking, one LAN IP per camera, Advanced Adoption, and Protect *Stream Compatibility Mode: Improved*.
- [dbanky/eufy-nvr-gateway — Configuration reference](configuration.md): schema for `/data/config.json`, `bridge/.eufy-session.json`, `switcher/last-<name>.jpg`, `switcher/codec-<name>.txt`, `web/cert.pem`.
- [Docker Hub `dbanky/eufy-nvr-gateway`](https://hub.docker.com/r/dbanky/eufy-nvr-gateway): upstream builds `linux/amd64` and `linux/arm64` from `node:24-alpine`.
- [Ubiquiti Help — Third-Party Cameras in UniFi Protect (26301104828439)](https://help.ui.com/hc/en-us/articles/26301104828439-Third-Party-Cameras-in-UniFi-Protect): ONVIF Profile S, Digest/WS-UsernameToken auth, accurate camera clock required; continuous recording supported; native smart detections/audio/PTZ generally unsupported without AI Port.
- [Eufy Support — How to Charge eufyCam](https://service.eufy.com/article-description/How-to-Charge-eufyCam?urlName=How-to-Charge-eufyCam): 5V/2A Micro-USB via HomeBase USB port or certified 5V/2A wall adapter; safe charging ambient temperature `0°C–45°C`.

---

## 2. Verified Session Timeout & Concurrency Ownership

Inspected directly in `mega-yfue/ha-eufy-sdk-bridge@350430b742a228f611a8b1b0fac9646b23f9b7fd` (`streams.mjs`, `src/config.mjs`, `src/stream-idle.mjs`) and `dbanky/eufy-nvr-gateway@6b627d7` (`src/gateway/service-configs.mjs`):

| Layer | Mechanism & Evidence | Default Behavior | Eufy2Protect Handling |
|---|---|---|---|
| **1. `@mega-yfue/eufy-sdk`** | `streamBatteryBudgetMs` (`src/config.mjs:126-132`) | 45 s + 10 s grace (~55 s) on battery cameras; unset/0 silently falls back to 45 s | Uses upstream's ordinary supported env var `STREAM_BATTERY_BUDGET_MS=86400000` (24 h) in `service-configs.mjs` — no blind SDK patching. |
| **2. `ha-eufy-sdk-bridge`** | `STREAM_IDLE_MS` (`src/config.mjs:104`, `src/stream-idle.mjs`) | **300,000 ms (5 min)** auto-off on battery cameras with no detection, followed by `idleSuspended` returning HTTP 503 for 30 s (`SUSPEND_RELEASE_MS`) | When any camera uses `continuous-preferred` or `auto`, `service-configs.mjs` passes the supported env var `STREAM_IDLE_MS=0` so our per-camera supervisor (with power guard, freshness tracking, and bounded backoff) owns session lifecycle. |
| **3. `ha-eufy-sdk-bridge` native RTSP** | `RTSP_IDLE_OFF_MS` (`src/config.mjs:108`) | Turns device's `rtspStream` property off after 5 min idle | Only relevant if native RTSP is validated continuous on hardware; configurable via `bridge.env`. |
| **4. `ha-eufy-sdk-bridge` concurrency** | `streams.mjs:1-56` | One `EufyMega` stream client per streaming camera sharing the single `.eufy-session.json` file with `autoRealtime: false` (prevents kicking control session or silencing FCM push notifications). Upstream measured 5 concurrent cameras byte-distinct. | Eufy2Protect still enforces `maxConcurrentPerStation: 1` by default via `StationScheduler` until owner's HomeBase hardware is soak-tested in Stage C. |
| **5. EufyCam 2C / HomeBase firmware** | **Unverified off-site** | Many battery EufyCam 2C + HomeBase 2 firmwares enforce hardware/firmware live-view caps (commonly ~3–5 min) or thermal limits. | **Never assumed continuous.** Supervisor never restarts a healthy stream on a guessed timer; detects natural EOF or 8 s source stall, reconnects cleanly with bounded backoff, and measures real freshness % & gap histogram in Stage B/C. |

---

## 3. Upstream Merge / Update Procedure

1. Keep `upstream` git remote pointing at `https://github.com/dbanky/eufy-nvr-gateway.git`:
   ```bash
   git remote add upstream https://github.com/dbanky/eufy-nvr-gateway.git 2>/dev/null || true
   git fetch upstream --tags
   ```
2. Review upstream changelog and commits (`git log --oneline 6b627d7..upstream/main`).
3. Merge upstream into a feature branch (never force-push `main`):
   ```bash
   git checkout -b chore/merge-upstream-<version>
   git merge upstream/<tag>
   ```
4. Re-verify `patches/bridge-live-audio.patch`, `ha-eufy-sdk-bridge` commit pin in `Dockerfile`, and `upstream.lock`.
5. Run `npm run check && npm test && node scripts/synthetic-soak.mjs --duration 20`.
6. Tag a new versioned release to build and publish a pinned GHCR image digest.
