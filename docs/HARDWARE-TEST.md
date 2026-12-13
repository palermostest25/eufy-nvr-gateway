# Hardware Acceptance Test Plan (Run at Home After GO)

> [!WARNING]
> **Off-site simulation is NOT physical hardware validation.** None of the checks below have been executed against real EufyCam 2C or HomeBase hardware yet. Complete Stage A -> Stage B -> Stage C in order with a single pilot camera before rolling out additional units.

## 1. Physical & Electrical Safety Prerequisites

- **Start indoors or sheltered** with ONE EufyCam 2C paired to its original HomeBase. Leave all existing G5/G6 Protect cameras untouched.
- **Official charging spec:** Use a certified **5V/2A** Micro-USB adapter (or HomeBase rear 5V/2A USB port) and quality cable per [Eufy charging guidance](https://service.eufy.com/article-description/How-to-Charge-eufyCam?urlName=How-to-Charge-eufyCam). Operating/charging temperature range: `0°C–45°C`.
- **Weatherproofing warning:** Opening the EufyCam 2C's Micro-USB rubber cover breaks its IP67 outdoor seal. Do **not** leave an unsealed open USB port exposed to rain/condensation. Final outdoor installation requires weatherproof low-voltage cabling/sealing and a licensed electrician for any new outdoor mains power outlet.
- **Non-damaging mounting:** Do **not** drill screws into a living tree; use an adjustable strap/clamp mount or freestanding stake/pole.
- **Thermal/battery stop condition:** Immediately stop continuous testing and revert to `event` mode if you feel abnormal camera warmth, see charging faults, battery decline while plugged in, physical damage, or recurring HomeBase/rate-limit errors. Never leave experimental externally powered units unattended until Stage B & C pass.

---

## 2. Stage A — First 10 Minutes (Bench Functional Check)

1. Confirm the pilot EufyCam 2C streams live view, fires motion alerts, and shows charging status in the official Eufy app.
2. Run `./scripts/commission.sh --camera front-statue`, sign into the dedicated shared Eufy account in the local web UI, and record the discovered:
   - Camera model & firmware version,
   - HomeBase model & firmware version,
   - Power telemetry availability (`battery`, `charging`, `temperatureC` or `unknown`),
   - Whether native RTSP is available on this camera/HomeBase.
3. If native RTSP is offered, test whether it stays live past 3 minutes with no motion (do not assume event-only RTSP is continuous).
4. Start the pilot in conservative `event` mode, verify first-frame wake latency, then adopt into UniFi Protect via Advanced Adoption and confirm **recorded playback** (not just live view).
5. Pair with Keystone virtual AI Port (`UP AI PORT X`) and have a consenting person walk through the field of view; confirm Protect Person detection timeline event.
6. Run Stage A monitor:
   ```bash
   node scripts/hardware-soak.mjs --url http://127.0.0.1:8099 --camera front-statue --stage A --output stage-a-report.json
   ```

## 3. Stage B — 1-Hour Continuous-Preferred Bench Test

1. Confirm external 5V/2A power in the admin UI (`External 5V/2A power confirmed`) and switch pilot camera mode to `continuous-preferred`.
2. Monitor for 1 hour:
   ```bash
   node scripts/hardware-soak.mjs --url http://127.0.0.1:8099 --camera front-statue --stage B --output stage-b-report.json
   ```
3. Inspect logs to determine **exact session expiry ownership** (natural camera/HomeBase firmware cap vs P2P transport drop vs client).
4. Reboot the Eufy2Protect container (`docker compose restart`) mid-test and confirm automatic recovery with unchanged ONVIF identity.
5. Verify the official Eufy mobile app still receives normal motion/event notifications and HomeBase recording is preserved.
6. Verify in Protect playback that reconnect gaps show explicit `RECONNECTING` / `SOURCE OFFLINE` overlays and are **never** disguised as live footage.
7. If Eufy rate limits or hardware warmth/battery drain occur, stop immediately and revert to `event` mode.

## 4. Stage C — 24-Hour Monitored Soak (Sheltered Initially)

1. Run the 24-hour soak tracker:
   ```bash
   node scripts/hardware-soak.mjs --url http://127.0.0.1:8099 --camera front-statue --stage C --output stage-c-report.json
   ```
2. Observe day/night and IR transitions, charging/battery trend, reported temperature (or flag `unknown`), container CPU/RSS memory, Wi-Fi/HomeBase link stability, and session restart counts.
3. Perform controlled walk-through movements at **known wall-clock timestamps** (e.g., morning, noon, dusk, night) and verify those exact timestamps appear cleanly in **UniFi Protect recorded playback**.
4. In an isolated test, simulate a brief network interruption between the VM and LAN, and verify clean recovery without disturbing existing Protect cameras.
5. Only after the pilot passes Stage C should additional EufyCam 2C cameras be added **one by one**, re-checking HomeBase concurrency (`maxConcurrentPerStation` remains `1` unless hardware proves higher concurrency is stable).

---

## 5. Acceptance Targets (Engineering Targets, Not Hardware Promises)

| Metric | Engineering Target | Measurement Method |
|---|---|---|
| Real source freshness | `>= 99.5%` of observed 24 h wall time (cadence window `2 s`) | `FreshnessTracker` (`sourceFrameCount`, `freshMs / totalWallMs`) |
| Seamless 24/7 | `0` unintended source gaps + verified Protect playback | Classified `truly-continuous` only if `gapCount == 0` |
| Near-continuous | Max unintended gap `<= 10 s`, p95 reconnect `<= 5 s` (if hardware permits) | Report actual coverage %, gap histogram, worst gap, p95 reconnect |
| Endpoint availability | `>= 99.9%` over 24 h (tracked independently of source freshness) | `endpointAvailabilityPct` |
| Stable H.264 decode | Zero persistent corrupt frames, resolution mismatches, or PTS regressions | Protect playback + `ffprobe` inspection |
| Protect playback | Manual verification before/during/after reconnects, day/night, and walk-throughs | Record exact verified minutes/timestamps (never infer from RTSP alone) |
| Keystone | Real Protect Person detection event on timeline; report AI search/descriptions individually | Manual verification in Protect & Keystone UI |
| Power / thermal | No unexplained battery drain, charging faults, or abnormal heat (`< 45°C`) | Battery trend + physical touch check + `temperatureC` (flag if unknown) |
| Existing security | Existing G5/G6 Protect cameras and Eufy HomeBase pairings unaffected | Direct observation |

## 6. Explicit Fallback Order

1. **Proven native continuous RTSP** (only if hardware actually stays live continuously).
2. **Continuous-preferred authenticated P2P sessions** with measured real freshness & gaps.
3. **Reliable event-driven mode** with explicit `CAMERA ASLEEP` slate and ONVIF motion events (useful for statue monitoring, explicitly labeled **event-driven**, NOT continuous 24/7).
4. **Standard Eufy app/HomeBase operation** if integration proves unreliable on the owner's firmware.
