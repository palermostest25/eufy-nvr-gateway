# Security Architecture & Operational Controls

## 1. Threat Model & Boundaries

Eufy2Protect bridges private home cameras onto a private LAN for UniFi Protect. It is designed strictly for **trusted LAN / VPN access** using the owner's authorised accounts and hardware.

- **No credential extraction or security bypass:** Uses standard Eufy authentication (including local 2FA / CAPTCHA prompts) and preserves TLS validation everywhere.
- **No public exposure:** Never port-forward ports `8099`, `8554`, `8000+`, or `40000+` to the internet; never enable UPnP.
- **No Docker socket in web UI:** The container has zero access to `/var/run/docker.sock`.
- **Non-root container execution:** `Dockerfile` runs as `USER node` (UID 1000) and `compose.yaml` sets `no-new-privileges:true` and `cap_drop: [ALL]`.

## 2. Eufy Account & Secret Handling

- **Dedicated secondary account (strongly recommended):** Create a separate Eufy account and share *only* the cameras you want bridged (with live-view/notification permissions). Avoid using the primary owner account unless explicitly chosen.
- **No credentials in Git, CLI args, chat, or logs:**
  - `.gitignore` excludes `.env`, `config.json`, `data/`, `backups/`, `*.log`, `identities.json`, `.eufy-session.json`, and clips.
  - Install/commission scripts never accept passwords as command-line arguments (preventing leakage into shell history or `ps` output).
  - Store credentials in a mode-`0600` `.env` file outside the Git checkout (e.g. `/opt/eufy2protect/.env`) or Docker secrets mounts.
  - **Important Docker warning:** Any user with Docker daemon / root access on the VM host can inspect container environment variables and bind-mounted files. Restrict VM SSH/Docker group membership accordingly.
- **Session persistence & revocation:** `ha-eufy-sdk-bridge` persists `.eufy-session.json` and `.eufy-fcm.json` under `/data/bridge/` (mode `0700`) so restarts do not trigger repeated logins or displace the mobile app. Revoke locally with explicit confirmation via `POST /api/account/logout` (`{"confirm": true}`).

## 3. Web Admin UI, API & Stream Authentication

- **Web login (`web.username` / `web.password`):** Enables 30-day `HttpOnly` session cookies (`SameSite=Lax`, plus `Secure` when `web.https: true`) and HTTP Basic for scripts. Changing the password invalidates all active sessions.
- **Privilege separation:** The RTSP/ONVIF stream login (`rtsp.username` / `rtsp.password`) can only read `/api/status`, fetch snapshots, wake/sleep, and check/set Eufy mode. It is **explicitly denied (HTTP 403)** on `/api/wizard`, `/api/diagnostics`, `/api/devices`, `/api/login`, `/api/account/logout`, and camera mode/power changes.
- **CSRF, DNS rebinding & framing defenses:**
  - Cross-site browser requests (`Sec-Fetch-Site: cross-site` or foreign `Origin`) are rejected with HTTP `403`.
  - `X-Frame-Options: DENY`, `Content-Security-Policy: frame-ancestors 'none'`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer` on every response.
  - Shared rate-limiting `login-guard` blocks repeated wrong passwords across Web, RTSP, and ONVIF.
- **No automatic auth on page reload:** Eufy login / 2FA / CAPTCHA submission happens only on explicit user action.
- **RTSP credentials hidden:** The dashboard displays the RTSP host/path and whether authentication is enabled, never embedding RTSP passwords in HTML/JS or diagnostic exports.

## 4. Redaction & Safe Command Execution

- `src/commissioning/redactor.mjs` scrubs passwords, tokens, cookies, Authorization headers, RTSP userinfo credentials, and PEM private keys from diagnostic exports (`GET /api/diagnostics`) and wizard state persistence.
- All FFmpeg invocations use `child_process.spawn` with validated argument arrays (`assertSafeStreamUrl` blocks shell metacharacters and leading `-` option injection) — never `sh -c` with user config values.
