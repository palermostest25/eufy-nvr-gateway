# Troubleshooting Guide

Start by collecting a redacted diagnostic snapshot (safe to inspect/share — contains zero passwords or session tokens):

```bash
./scripts/doctor.sh --dir /opt/eufy2protect
./scripts/status.sh --url http://127.0.0.1:8099
# Or download from the admin UI: Commissioning wizard -> Download redacted diagnostics
```

| Symptom | Likely Cause | Verified Fix |
|---|---|---|
| Container starts, bridge shows disconnected, wizard opens automatically | Safe waiting-for-commissioning state (`EUFY_EMAIL`/`EUFY_PASSWORD` blank). | Expected on first install. Add credentials to `/opt/eufy2protect/.env` (`chmod 600`) and run `docker compose up -d`. |
| Eufy login asks for 2FA or CAPTCHA repeatedly | `.eufy-session.json` missing, or same Eufy account is simultaneously logged in elsewhere. | Use a dedicated secondary shared Eufy account; verify `/data/bridge` is persisted and writable by UID `1000`. |
| Camera stays in `event` mode when set to `continuous-preferred` | Power guard blocked continuous mode (telemetry unknown without manual ack, battery `< 20%`, charging=`false`, or temp `>= 45°C`). | Check *Continuity & Power* warnings on the camera tile. Verify 5V/2A Micro-USB power and check *External 5V/2A power confirmed* only if physically confirmed. |
| Camera enters `DEGRADED` (circuit breaker open) | 5 consecutive failed stream starts (e.g. HomeBase unreachable, Wi-Fi drop, camera asleep/dead). | Wait for the 5-min cooldown or inspect `docker logs eufy2protect`. Use *Pause*/*Resume* after fixing the HomeBase/Wi-Fi issue. |
| Camera enters `AUTH_REQUIRED` | Upstream Eufy session expired or challenged with 2FA/CAPTCHA. | Retries are intentionally halted to prevent lockout. Complete the challenge in the local web UI; do not restart in a loop. |
| Protect cannot adopt ONVIF camera | Missing host networking, ONVIF IP not assigned on VM NIC, or firewall blocking TCP `8000`/`8554`. | Confirm `network_mode: host`, check `ip addr` for the camera's `onvif.address`, and verify firewall rules ([docs/NETWORKING.md](NETWORKING.md)). Use **Advanced Adoption**. |
| Protect recordings smear/freeze or live view stalls | `"transcode": true` is off, or Protect *Stream Compatibility Mode* is not *Improved*. | Set `"transcode": true` in `config.json`, restart container, and set *Stream Compatibility Mode = Improved* in Protect. |
| Second camera on same HomeBase stays in `BACKOFF` | `maxConcurrentPerStation` defaults to `1` to protect HomeBase stability. | Verify pilot stability first; only raise `maxConcurrentPerStation` after Stage C soak evidence supports concurrent streams on your HomeBase model. |
| Keystone AI Port does not pair or shows resolution error | Resolution > `3840x2160`, H.265 stream without transcode, or TCP `443` conflict on Keystone host. | Keep 2C at `1920x1080` with `"transcode": true`; run `./scripts/commission.sh --keystone-host <ip>` to verify TCP 443 and schema ([docs/KEYSTONE.md](KEYSTONE.md)). |
| Update broke config or stream | Incompatible image tag or config edit. | Run `./scripts/rollback.sh --dir /opt/eufy2protect --latest` (restores pinned image + config + identities; Protect recordings are untouched). |
