# AGENTS.md — Eufy2Protect

**Mission:** build, test, package and publish a ready-to-deploy bridge for the owner's existing EufyCam 2C cameras, making them individually adoptable into UniFi Protect as ONVIF cameras and compatible with the existing Keystone virtual AI Key / AI Port. Prioritise real, fresh, near-continuous footage while externally powered; keep a reliable event-driven fallback. Complete every task that does not require physical cameras before the owner returns home.

## 0. Instructions to the coding agent

- This is an implementation task, not a request for an architecture proposal. Work autonomously through the phases, create actual files, run tests, fix failures, commit and publish the results. Do not stop after writing a README or proof of concept.
- The owner is away from home. Do not ask for camera serials, passwords, HomeBase model, firmware versions, LAN IPs or physical tests now. Represent these as runtime discovery/configuration. Do not invent them.
- Do not log into Eufy or modify the live home network during the off-site phase. All live commissioning is deferred until the owner explicitly says **GO** after connecting the equipment. Use mocks and synthetic media now.
- Use an existing authorised GitHub workspace/account. Suggested repository: `palermostest25/eufy2protect` (private by default; verify the owner and namespace first). If an appropriate repository already exists, use it rather than creating a duplicate. Never overwrite another project, force-push, or publish private information. If you lack repository creation or push rights, leave a clean local commit and give the exact pending action; do not pretend to have pushed.
- Prefer a thin fork/extension of a working upstream over rewriting ONVIF, RTSP, P2P, codecs or Keystone. Preserve upstream licences, attribution and notices; document the merge/update procedure. Pin reviewed versions/commits and container digests. Use the current upstream documentation and code as the authority for schemas, methods and flags; previous chat examples are not API contracts.
- Use the owner's authorised devices/accounts only. No credential extraction, account-sharing abuse, authentication bypass, TLS-validation disabling, exploit development, destructive firmware modifications, or arbitrary network scans. Support normal MFA/CAPTCHA interaction. No secrets in logs, screenshots, Git, CI, images or chat.
- Never mark a camera hardware test as passed without evidence. Simulated success is not physical validation. Distinguish a persistent RTSP endpoint, repeated placeholder frames, real source footage and actual footage recorded in Protect.

## 1. Environment and outcome

Known: owner has multiple EufyCam 2C units, existing G5/G6 Turrets in UniFi Protect, a Proxmox homelab with Docker capability, and a Keystone installation associated with TrueNAS and an NVIDIA T1000 GPU. Verify actual deployment details when commissioning; do not assume specific IPs, GPU availability, Keystone version or existing AI Port capacity. Default timezone: `Australia/Perth`, Eufy country: `AU` (configurable). HomeBase generation is unknown. Target is monitoring a statue outdoors, without a long Ethernet run.

Target architecture:

```text
EufyCam 2C (Micro-USB power where available)
      | Eufy wireless link
HomeBase (LAN)
      | supported RTSP / authenticated Eufy live-stream session
Eufy2Protect (dedicated Linux VM, Docker Compose)
      | source adapter -> session supervisor -> stable H.264 output
      | one logical ONVIF device + RTSP endpoint per camera
UniFi Protect (existing NVR)
      | native third-party adoption and NVR recording
Existing Keystone virtual AI Port + AI Key
      | compatible Protect smart detections and search where supported
```

The camera will be a **third-party ONVIF camera inside Protect**, not a genuine Ubiquiti G6 device. Do not spoof Ubiquiti camera hardware or claim all native features. Protect is the recorder; do not build a duplicate permanent NVR. Provide a short opt-in local diagnostic capture only.

**Critical constraint:** USB charging does not establish support for constant recording. The 2C may sleep, enforce session timeouts, limit simultaneous streams or have HomeBase/firmware restrictions. A static 24/7 RTSP output is not 24/7 live surveillance. Do not promise zero gaps. Do not fake continuous recording with last frames. Make best effort to deliver actual near-continuous live capture and measure the result.

## 2. Research and upstream selection (do now)

Read the following upstream repositories, release notes, source code and relevant issues. Record verified commit SHAs, licences, supported models, configuration keys, current limitations and links in `docs/UPSTREAM.md`.

- https://github.com/dbanky/eufy-nvr-gateway — primary candidate; existing stable stream, P2P, per-camera ONVIF, motion and sleep placeholders.
- https://github.com/dbanky/eufy-nvr-gateway/blob/main/docs/unifi-protect.md — Protect compatibility, networking, transcoding.
- https://github.com/dbanky/eufy-nvr-gateway/blob/main/docs/configuration.md — verify actual schemas and storage locations.
- https://hub.docker.com/r/dbanky/eufy-nvr-gateway — published images and architecture support.
- https://github.com/bropat/eufy-security-client and https://github.com/bropat/eufy-security-ws — authenticated device capability discovery and supported session APIs; inspect maintenance/archival status and compatible maintained forks before choosing dependencies.
- https://github.com/rkoh46/eufynized-bridge — investigate documented HomeBase 3 local backend only if compatible with actual hardware and ordinary authorised setup; optional, not a dependency for HomeBase 2.
- https://github.com/AlexxIT/go2rtc — optional media bridge if upstream lacks a required feature; avoid redundant transcoding.
- https://github.com/seeARMS/keystone and https://keystone.armstr.ng/docs/features/third-party-cameras/ — existing AI Port pairing and motion handling.
- https://help.ui.com/hc/en-us/articles/26301104828439-Third-Party-Cameras-in-UniFi-Protect — official third-party camera adoption.
- https://service.eufy.com/article-description/How-to-Charge-eufyCam?urlName=How-to-Charge-eufyCam — official charging guidance.

Known from initial research (reverify at pinned revision): gateway normally starts video on events and fills idle periods; its Protect guide recommends `transcode: true` for consistent H.264 parameters across source transitions. Its first login may require email verification or CAPTCHA; session state persists under its data directory. Keystone supports third-party ONVIF pairing to its virtual AI Port, H.264, and optional camera-motion events. These are upstream capabilities, not proof of this specific combination on real hardware.

Inspect the exact session timeout ownership (application, library, camera, HomeBase). If the library provides an ordinary supported maximum-duration setting, use it rather than patching blind. Inspect concurrency limits and how stop/start events identify the session. Document evidence for each claim. Choose the smallest maintained solution that can meet the goal. Do not make unsupported firmware changes to defeat a device's safety, thermal or battery protections.

## 3. Build the streaming implementation (do now)

### 3.1 Source adapters

Implement a common source interface for discovery, capabilities, start, stop, media events, source health, motion and optional power telemetry. Use upstream types/language where possible. Implement:

1. Native RTSP adapter for devices that expose it: discover via normal supported configuration, test whether it actually stays live; prefer only if validated. Treat event-only RTSP as event-only, not constant footage. Do not assume every 2C supports this.
2. Authenticated live-view/P2P adapter using the verified upstream client. Share account and HomeBase sessions correctly; avoid one login per camera and simultaneous duplicate live-view owners. Use local transport if supported, with user-configurable fallback to normal cloud-assisted authentication/connection. No cloud recording requirement.
3. Optional local HomeBase 3 adapter only if upstream integration is documented, compatible and maintainable. Leave disabled unless tested. Never block the main build on this.
4. Mock adapter plus fixture-driven faults for all tests.

Discover model/firmware, station, streaming codecs, supported properties and available power/battery state. Mark unknown as unknown. Never hardcode device serial prefixes as the sole capability check. Preserve existing HomeBase pairings and Eufy event recording.

### 3.2 Per-camera streaming modes

- `event`: upstream-compatible motion-triggered streaming, conservative default, explicit placeholder when idle, configurable hold and wake behaviour.
- `continuous-preferred`: for manually confirmed externally powered cameras only. Maintain one desired running source session, use supported duration/keepalive options if present, and reconnect normal live sessions if they close. This is the mode the owner wants. Default to event mode until power and testing are confirmed.
- `paused`: no source requests; explicit unavailable state.
- Optional `auto`: choose continuous only after capability and power validation; do not equate USB charging status with guaranteed external-power detection.

Build a proper per-camera state machine: `UNCONFIGURED`, `AUTH_REQUIRED`, `IDLE`, `STARTING`, `LIVE`, `RECONNECTING`, `BACKOFF`, `DEGRADED`, `PAUSED`, `ERROR`. State is based on source media arrival, not just command acknowledgement. Use session generation IDs to discard stale events. One in-flight start/stop per camera; per-HomeBase scheduler with bounded concurrency (initially one until hardware evidence supports more); cancellation on shutdown; idempotent reconciliation.

For continuous-preferred, let an active stream run without artificial application idle shutdown if upstream supports it. If a known normal session expiry occurs, renew/restart using supported client APIs. Use a monotonic clock and first/last source frame deadlines. On stalled source or session end, attempt graceful stop then reconnect if necessary. Avoid restarting a healthy stream just because a guessed three-minute timeout elapsed. Detect authentication/rate-limit errors; stop retries pending user interaction or service recovery. Use capped exponential backoff with jitter, per-camera attempt budget, station-wide limiter, circuit breaker, recovery after stable playback and explicit pause. Suggested initial settings (tune and document): first frame timeout 20 s, stall threshold 8 s, reconnect backoff 2–60 s, circuit break after 5 consecutive failed starts, cooldown 5 min. Respect stricter upstream/service limits. No rapid reconnect flood.

Power guard: if telemetry proves external power lost or battery low, automatically fall back to event mode unless the operator explicitly chooses a safe alternative; for unknown telemetry require manual external-power acknowledgement and prominently flag unknown status. Warn if battery declines while powered. Surface available temperature telemetry, but do not invent it. Stop continuous testing on abnormal heat, charging faults, physical damage or recurring station errors. Never disable device protective limits.

### 3.3 Video pipeline and stream truth

Retain gateway's ONVIF/RTSP machinery where practical. Ensure a single stable H.264 encoder configuration across live/reconnect/idle transitions for Protect (upstream recommends transcoding). Use 1080p target for 2C, derive actual FPS/audio/format from real source or validated metadata; do not upscale unnecessarily. Configurable frame rate, bitrate, keyframe interval, optional audio (off by default for front-yard privacy). Validate monotonic PTS/DTS, SPS/PPS consistency, IDR recovery, bounded buffering, low latency and memory limits. Prefer CPU encoder initially; optional hardware acceleration only if verified, with CPU fallback. No requirement to use the T1000 for the bridge; leave existing Keystone GPU allocation intact.

Keep RTSP endpoint alive across session restarts where possible so Protect does not continually lose its camera. On no fresh media, explicitly overlay `CAMERA ASLEEP`, `RECONNECTING`, or `SOURCE OFFLINE — LAST LIVE FRAME HH:MM:SS` on an optional placeholder, or emit a clear unavailable slate. Do not present a cached frame as fresh live footage. No overlay on normal footage unless operator enables it. Use a separate source-freshness counter/time from output encoder frame counters. Preserve source timestamps when available and flag unavailable timing. Hash-based identical frames alone must not declare a static scene offline; track source packet/frame arrival independently. Measure both fresh-source and NVR-recording continuity. Do not buffer indefinitely or silently substitute historical clips for live.

### 3.4 ONVIF devices and networking

Reuse upstream Profile S implementation and Protect-tested settings. Stable identity per camera across restart/updates: UUID, name, MAC where required (locally administered, non-conflicting; do not impersonate a vendor), endpoint address and port. Use persistent mapping keyed by station+serial. One logical device per camera, with unique reachable IPs if required by the installed Protect version. Verify ONVIF device/media services, profiles, stream URI, snapshots, WS-Discovery, authentication and PullPoint motion events where supported. Return legitimate source motion transitions; do not fabricate detection events from frozen placeholder frames or reconnect overlays.

Default deployment: separate Linux VM on existing Proxmox, Docker Compose, LAN connectivity. Follow upstream's supported host-network/per-camera IP design; use dedicated VM or explicit aliases/macvlan if needed. Do not bind arbitrary host IPs automatically. Provide a network plan with collision checks, DHCP reservation/approved static addresses, routing, multicast scope and only necessary firewall ports. If upstream defaults remain 8099 admin, 8554 RTSP, 8000+ ONVIF, and 40000+ RTP/RTCP, document exactly which are used by the pinned version; avoid hardcoding if changed. No public-facing camera streams, admin port forwarding, UPnP, or blanket firewall disable. Restrict admin UI to trusted LAN/VPN, stream/ONVIF endpoints to Protect and authorised Keystone/management hosts where feasible. TLS for administration via approved LAN reverse proxy or equivalent. Avoid shelling out with unvalidated config values. Run non-root with minimum privileges wherever upstream supports it; separate privileged network setup from runtime. No Docker socket in web UI.

## 4. Keystone integration (do now, apply only at GO)

Keystone is already part of the owner's system. Do not reinstall it, reset its adoption or change existing cameras. Build a compatibility checker and integration guide, not a new AI engine.

- Verify the installed Keystone/Protect versions, virtual AI Key and optional AI Port state, network reachability and capacity at runtime. If missing AI Port, propose minimal config diff and backup before applying. Upstream documents `aiport.enabled: true`; `aiport.camera_motion_events: auto` is optional, after verifying gateway events. Read current schema at pinned version; do not blindly apply example keys.
- Use the existing Keystone instance and its GPU/model config. A standalone AI-Port-only instance is an optional capacity fallback if required and explicitly approved, not a second default install. Avoid conflicts on TCP 443 and existing service IPs. Retain existing AI Key database, identity, face gallery, pairing and settings.
- Adopt the Eufy virtual ONVIF camera into Protect, then pair it with Keystone AI Port using supported UI or verified supported interfaces. Automate only operations backed by documented/verified authorised APIs; otherwise provide a concise interactive commissioning card with exact clicks, addresses and progress checks. Never invent API endpoints or spoof adoption.
- Test native motion events, Protect person detection, timeline events, live view, recordings and supported AI search/event descriptions. Face/LPR and audio features are optional and dependent on configuration/quality; do not promise them. No need to enable face recognition or audio for statue monitoring. Avoid AI classification of placeholder overlays; use verified ONVIF motion events if appropriate and document limitations if Keystone cannot suppress placeholder analysis.
- If Keystone pairing fails, leave normal ONVIF recording operational. Report exact blocker and rollback only the changes made by this project.

## 5. Management and commissioning UX (do now)

Build a simple authenticated mobile-friendly LAN admin screen (reuse upstream UI and extend if feasible). No cloud-hosted admin UI. Provide setup wizard and camera inventory showing camera name, model, station, online, last real frame, freshness %, source mode, session state, current stream FPS/bitrate, power telemetry (if available), restart count, motion, ONVIF endpoint, Protect/Keystone status (observed vs manual confirmation). Display separate flags for endpoint up and live footage up. Include per-camera pause/resume, external-power acknowledgement, mode switch, preview, diagnostic export, and retry login. No automatic authentication attempts on page refresh. No secrets embedded in frontend or diagnostic exports. Protect against CSRF, enforce sessions/access control, and use authenticated requests for camera actions. Use existing upstream admin authentication if adequate; harden gaps. Do not expose RTSP credentials on default dashboard; allow secure local retrieval.

Wizard states: host/network checks -> secure account setup -> login/MFA/CAPTCHA -> device discovery -> choose cameras -> check power and source -> generate stable ONVIF settings -> start single pilot -> Protect adoption -> Keystone pairing -> hardware soak -> optional rollout. Persist state atomically and resume after interruptions. Redact all logs. If a manual action is unavoidable, give a single precise action with validation, not a long troubleshooting wall.

Account handling: support a secondary Eufy account shared with only selected cameras with sufficient permission, or owner account if necessary and explicitly chosen. Use normal login, prompt for 2FA/CAPTCHA locally, save session state in restricted persistent storage, avoid repeatedly logging in or invalidating the mobile app session. If the user has an authorised local secret store, integrate an explicit local retrieval option (no enumeration or printing). Otherwise use a masked prompt or secure UI. No credentials in command-line args or shell history. Avoid adding real secrets to environment examples; use Docker secrets/file mounts where supported, otherwise a mode-0600 local config/env file outside the repo. Warn that Docker administrators can access container secrets. Gitignore real configs, tokens, backups, clips and logs. Provide session logout/revocation with user confirmation.

## 6. Deployment deliverables (do now)

Create actual working deployment files, not just sketches. Adapt directory names to upstream, but deliver equivalents of:

```text
eufy2protect/
  AGENTS.md
  README.md
  LICENSE / NOTICE
  compose.yaml
  .env.example
  .gitignore
  Dockerfile (if upstream patch required)
  upstream.lock (commit / image digest / version provenance)
  config/example.json (no real credentials)
  src/ or upstream extension (source adapters, supervisor, UI)
  scripts/install.sh
  scripts/doctor.sh
  scripts/commission.sh
  scripts/status.sh
  scripts/backup.sh
  scripts/update.sh
  scripts/rollback.sh
  scripts/uninstall.sh
  tests/ (unit, integration, synthetic media, fault injection)
  docs/UPSTREAM.md
  docs/NETWORKING.md
  docs/KEYSTONE.md
  docs/HARDWARE-TEST.md
  docs/SECURITY.md
  docs/HOME-SETUP.md
  docs/TROUBLESHOOTING.md
  .github/workflows/ci.yml
  .github/workflows/release.yml
  HANDOFF.md
```

Installer: support Debian/Ubuntu x86-64 VM with Docker Compose v2, plus arm64 images if CI actually tests/builds them. Detect OS, prerequisites, free disk, CPU/RAM, port conflicts, NIC/address; never silently alter production firewall/network. Prefer dedicated VM and existing Docker installation. Installation and dry run must work without Eufy credentials or devices. Start in safe waiting-for-commissioning state; no login retry loop. Configure restart policy, health checks, bounded logs, persistent data, startup reconciliation and restart recovery. Install commands must be idempotent and quote paths. Provide a noninteractive config option for automation, but never put secrets in CLI args. Default deployment directory `/opt/eufy2protect` on new VM (configurable). Include update path and backups before migrations; preserve identities and state on updates. No unattended `latest` upgrades. Rollback must restore image/config version with compatible state and no deletion of Protect recordings. Uninstall preserves persistent state unless an explicit purge is requested. No host-wide prune.

Provide one operator entry point for the GO phase, ideally `./scripts/commission.sh` or `eufy2protect commission`, that runs preflight, opens wizard, provisions bridge, discovers cameras, generates settings, tests and presents remaining manual steps. Implement `--dry-run`, `--resume`, `--camera`, `--status` or equivalents. Include a clear `doctor` command and downloadable redacted report. All commands must match the final implementation and be tested; do not leave pseudo-commands in README.

## 7. Tests and quality gates (do now)

Run real local/CI tests. Do not require a real Eufy account in GitHub Actions. Synthetic video should include a visible moving clock/frame counter, alternating scenes and simulated motion; add static-scene tests so real source packets with unchanged pixels remain healthy. Include live-to-placeholder-to-live transitions and confirm `ffprobe`/decoder can continuously decode H.264. Simulate normal session expiry, no first frame, frozen packets, abrupt end, auth failure, HomeBase offline, service rate limiting, reconnect recovery, duplicate events, multiple cameras, clock jumps, reboot, container restart, config errors, lost power and low battery. Use a fake clock for retry logic. Test bounded retries and station concurrency, persistent IDs, ONVIF discovery/profile/stream URIs/snapshots, motion start/end, authentication, no leaked credentials, safe config paths, invalid inputs, and UI commissioning state recovery.

Integration test with containerised synthetic source, actual bridge/ONVIF stack, RTSP reader and ONVIF client on isolated CI network. Use real upstream stream pipeline where possible; mock only unavailable Eufy service and Protect/Keystone hardware. Run a synthetic soak (at least 30 min if runner permits) across many session rotations with measured fresh-source ratio, gaps, decode errors, CPU/memory and recovery. Add short deterministic CI version plus optional longer manually dispatched soak. Test image startup without credentials. Test update/rollback using temporary data. Add lint/type checks, lockfiles, dependency vulnerability scanning, secret scanning and image build. Publish versioned image(s) to GHCR when authorised, pin immutable digest in deployment manifest, and record commit and build provenance. CI must actually report passing tests; never hide genuine failures, blanket continue-on-error, or declare an untested architecture supported. If CI restrictions prevent a test, document exactly what was run locally and what remains.

## 8. Hardware acceptance plan (prepare now; run at home)

Start with one camera indoors or sheltered, paired to its original HomeBase. Use official 5V/2A Micro-USB charging guidance and suitable equipment; check battery condition, charging and abnormal heat. Opening the USB cover compromises outdoor sealing; do not expose open port to weather. Use weatherproof low-voltage installation and qualified electrician for any new outdoor mains outlet. Avoid drilling into a living tree; use appropriate adjustable non-damaging mounting. Do not leave experimental externally powered units unattended until stable. Leave existing G5/G6 security coverage untouched.

Stage A — first 10 minutes: confirm Eufy app live view, motion and charge; discover correct model/firmware/HomeBase; verify native RTSP capability if present; test ordinary P2P live view; check first-frame latency and actual source media. Adopt pilot ONVIF camera into Protect and enable Always recording for continuous test. Verify recorded playback, not just live view. Check Keystone pairing and a real person walking through the statue zone (owner/consenting person).

Stage B — 1-hour bench test: measure normal session durations, identify source vs client vs transport expiry using logs, test continuous-preferred under supported session control, reboot bridge and confirm recovery; test Eufy app event notifications still work. If rate limits or hardware distress appear, stop and revert to event mode. Verify no missed reconnect gaps hidden as repeated frames.

Stage C — 24-hour soak (initially sheltered/monitored; stop for safety): day/night, IR transitions, actual fresh media availability, charging/battery trend, temperature if available, CPU/memory, Wi-Fi/HomeBase link, session expiry/restarts, no accumulated resource leaks. Make a controlled movement at known times; verify those exact times in Protect playback. Simulate brief network loss in an isolated test and check recovery without disturbing other cameras. Compare source telemetry with NVR playback evidence. Then add additional cameras one by one and repeat concurrency tests. Do not overload HomeBase or invalidate existing pairings.

Acceptance metrics (engineering targets, not promised hardware specs):

| Metric | Target / meaning |
|---|---|
| Real source freshness | >=99.5% of observed wall time over 24h, excluding only documented intentional maintenance; separately count all downtime |
| Seamless 24/7 | No missing source intervals beyond expected frame cadence and confirmed Protect playback; any reconnect gap means not seamless |
| Near-continuous | Report actual coverage, gap count, worst gap and p95 recovery; initial target max unintended gap <=10 s and p95 reconnect <=5 s if hardware permits |
| Endpoint availability | >=99.9% over soak, independent of source freshness |
| Stable decode | No persistent corrupt video, resolution mismatch or encoder timestamp regressions |
| Protect playback | Verify samples before/during/after reconnections, day/night and controlled events; do not infer NVR continuity from RTSP alone |
| Keystone | Actual Protect detection timeline event verified with pilot; search/other features reported individually |
| Power / heat | No unexplained battery drain, charging faults or abnormal heat; unknown telemetry flagged |
| Other cameras | Existing Protect and Eufy service unaffected |

Define freshness window relative to expected source cadence (document threshold, e.g. 2 s for normal streaming), measure actual source frame arrivals, and count all unavailable intervals, including reconnects. Produce coverage %, total duration, gap histogram, max gap, session count, errors, firmware/model and configuration (redacted). Report exactly how much footage was verified inside Protect; manual sampling is not a full automated playback audit. If real 24/7 is impossible, report the evidence and limitation precisely, and make the best stable fallback available rather than endless retries. Do not claim 24/7 live based on a continuously recording placeholder.

Fallback order: proven native continuous RTSP if available -> stable authenticated live sessions with measured gaps -> reliable event-driven mode with explicit idle slate and ONVIF motion -> leave cameras on normal Eufy system if integration unreliable. Do not buy hardware or modify firmware without owner request. A working event-driven bridge is useful for statue monitoring but does not satisfy the continuous objective; label it as such.

## 9. Off-site completion and single GO workflow

Before the owner returns, complete implementation, upstream review, local tests, synthetic CI, package release, deployment docs, commissioning wizard, dry run and hardware-test scripts. Save progress in Git, not only in agent conversation. `HANDOFF.md` must contain current branch/commit, upstream SHAs, image tag/digest, CI result links, exact commands, design decisions, known bugs, outstanding hardware tests, security assumptions and any actual blockers. Leave no routine coding work for the owner. If sandbox permissions prevent an action, finish all independent tasks and record the minimal unblock step.

When the owner returns and says **GO**, use the repository and `HANDOFF.md` to resume without repeating research or rebuilding from scratch. Confirm the owner has plugged in HomeBase and one camera, and authorises live setup. Discover only on approved local network, via supported discovery and known endpoints. If authorised homelab access is available, provision/deploy to an approved dedicated VM; otherwise provide the one install command. Reuse an authorised local credential store only if explicitly available; otherwise have owner enter Eufy credentials/verification code into the local UI. Never request credentials in GitHub issues or agent chat. Ask only for missing essentials at point of need. Adopt pilot camera in Protect via supported interfaces or guide necessary UI clicks; pair with existing Keystone AI Port; enable Always recording and start soak. Do not overwrite existing settings, broadly change network, or expand to all cameras until pilot passes initial checks. Report actual status and leave any longer-running tests as an explicit locally running service/command with a report path; do not imply an agent can stay active after its session ends.

Expected owner experience:

1. Plug in HomeBase and one EufyCam 2C with suitable power; verify existing pairing or use Eufy app to pair if required.
2. Tell agent **GO**.
3. Open local wizard only if credentials, MFA, Protect adoption or Keystone UI confirmation is necessary.
4. View `Front Statue` in Protect, verify actual recordings, then approve rollout of additional cameras.

Some physical pairing, login challenges and vendor UI adoption clicks cannot responsibly be eliminated; minimise them, do not bypass them.

## 10. Definition of done and final agent response

Off-site done means: repository contains implementation and tests; clean commits; build and synthetic tests actually run; versioned deployable image/Compose where permissions permit; dry-run install/commission tested; source freshness/reconnect features implemented; no real credentials required; documentation contains verified commands; all remaining physical dependencies are explicit. Hardware done is a separate milestone and requires actual evidence from Section 8.

End the off-site task with a concise report:

- Repository URL, branch, commit, image and CI status (actual, not assumed).
- What is built and tested, including freshness and ONVIF synthetic results.
- What remains impossible to verify until the cameras are connected.
- Exactly what the owner must do at home (ideally plug in, say GO, supply local verification if needed).
- Known limitations/risks and whether continuous mode is unverified, near-continuous, or truly continuous based on evidence.

Do not stop at speculation. Build everything feasible now. Preserve the owner's time, existing security system, and future ability to maintain the project.
