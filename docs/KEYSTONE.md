# Keystone Virtual AI Port & AI Key Integration Guide

> [!IMPORTANT]
> Keystone is already installed on the owner's system (associated with TrueNAS + NVIDIA T1000 GPU). **Do NOT reinstall Keystone, wipe its AI Key database, reset its adoption, or alter existing G5/G6 Turret cameras.** All checks below are read-only until explicitly approved at **GO**.

## 1. Verified Keystone Upstream Schema

Verified against [seeARMS/keystone](https://github.com/seeARMS/keystone) `v0.1.14` (commit `4ca066110c893f0e68843fdf85976760f5e5582a`, Apache-2.0):

- **Virtual AI Port enable key:**
  ```yaml
  aiport:
    enabled: true
  ```
- **Optional ONVIF camera-motion gating** (enable only *after* verifying gateway ONVIF PullPoint motion events):
  ```yaml
  aiport:
    camera_motion_events: auto
  ```
- **Hard Protect / AI Port constraints (verified in `docs/content/docs/features/third-party-cameras.mdx`):**
  - **ONVIF required:** Protect only adopts third-party cameras over ONVIF.
  - **H.264 required for relay:** Set `"transcode": true` in Eufy2Protect so Keystone copies native H.264 directly without transcoding delay or parameter-set breaks.
  - **Resolution ceiling:** Main stream must be `<= 3840x2160` on each axis (EufyCam 2C is `1920x1080` — well within limits).
  - **Capacity per virtual AI Port (`UP AI PORT X`):** Up to ~10 cameras at 1080p (~3 at 2K, ~2 at 4K). CPU YOLOX runs only during motion (~6% CPU for seven 1080p cameras on modern Intel x86). Eufy2Protect does **not** touch the NVIDIA T1000 GPU allocation.
  - **TCP Port 443:** Protect always adopts a virtual AI Port on TCP `443`. Do not create port-443 conflicts on the Keystone host.

## 2. Read-Only Compatibility Check (Run at GO)

Run Eufy2Protect's non-destructive checker from the VM or admin UI (`Commissioning wizard -> Check Keystone compatibility` or `GET /api/keystone/check?host=<KEYSTONE_IP>`):

```bash
./scripts/commission.sh --keystone-host <KEYSTONE_IP> --keystone-port 443 --camera front-statue
```

Verify on the existing Keystone host (read-only):
1. Existing Keystone version & health (AI Key online, existing G5/G6 cameras intact).
2. Existing `config.yaml`: check whether `aiport.enabled: true` is already set and how many cameras are paired to `UP AI PORT X`.
3. If `aiport.enabled: true` is missing, **back up `config.yaml` first** before adding it:
   ```bash
   cp -p config.yaml "config.yaml.bak.eufy2protect.$(date +%Y%m%d-%H%M%S)"
   ```
4. If the existing virtual AI Port is already at pairing capacity, an optional standalone AI-Port-only Keystone instance on a separate LAN IP (to avoid TCP 443 conflict) is a documented fallback — **never** a second default install.

## 3. Concise Commissioning Card (Pilot Camera: `Front Statue`)

1. **Adopt pilot camera into UniFi Protect** via *UniFi Devices -> ? -> Advanced Adoption* using the camera's dedicated ONVIF IP, port `8000`, and `rtsp.username` / `rtsp.password`.
2. In Protect camera settings, set **Stream Compatibility Mode** to **Improved** and **Recording Mode** to **Always** (for continuous soak) or **Detections** (for event mode).
3. Confirm live view **and** recorded timeline playback work *before* pairing Keystone.
4. In UniFi Protect, open **UP AI PORT X** (your existing Keystone virtual AI Port) and **Pair** the `Front Statue` ONVIF camera.
5. Enable **Person** smart detection on `Front Statue`. Leave Face Recognition, LPR, and Audio **OFF** for outdoor statue monitoring (privacy + reliability).
6. Walk a consenting person through the statue zone and verify:
   - Protect native motion event fires,
   - Protect **Person** smart detection appears on the timeline,
   - Recorded clip plays cleanly,
   - Keystone event description / AI search returns the event (report each feature individually).

## 4. Placeholder Frame & AI Analysis Caveat

- While a camera is offline, paused, or reconnecting, Eufy2Protect outputs an explicit status slate (`RECONNECTING` / `SOURCE OFFLINE — LAST LIVE FRAME HH:MM:SS` / `CAMERA ASLEEP`) and **suppresses ONVIF motion events**.
- If Keystone uses default frame-based motion (`camera_motion_events` off), state transitions into/out of a placeholder slate could briefly trigger pixel-diff analysis. Enabling `aiport.camera_motion_events: auto` (after confirming Eufy2Protect ONVIF PullPoint events work with Keystone's MAC check) lets Keystone park analysis between real motion alarms.
- Document any residual placeholder-frame detections during Stage A/B testing rather than assuming suppression works before observing it.

## 5. Failure & Rollback Isolation

If Keystone pairing fails or behaves unexpectedly:
- **Unpair** only the pilot Eufy camera from `UP AI PORT X` in Protect.
- Leave normal UniFi Protect ONVIF recording operational.
- If `config.yaml` on Keystone was edited, restore the timestamped `config.yaml.bak.eufy2protect.*` backup and restart Keystone. Existing AI Key database, face gallery, and G5/G6 turrets remain completely untouched.
