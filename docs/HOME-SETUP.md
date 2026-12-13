# Home Setup Guide (Owner GO Workflow)

Everything that could be built and tested off-site is already finished and verified in Git. When you are back home with your Eufy hardware, follow these steps:

## 1. Physical Prep (Pilot Camera Only)

1. Plug your **HomeBase** into power and LAN.
2. Plug **ONE EufyCam 2C** indoors/sheltered into a certified **5V/2A Micro-USB** power adapter (or the HomeBase rear USB charging port).
3. Verify the camera is paired and viewable in the official Eufy app.
4. Create (or confirm) a **dedicated secondary Eufy account** and share *only* the pilot camera with it.

## 2. Say **GO** (or Run One Command on Your Proxmox Linux VM)

On a dedicated Debian/Ubuntu Linux VM on Proxmox with Docker Engine + Docker Compose v2:

```bash
git clone https://github.com/palermostest25/eufy-nvr-gateway.git
cd eufy-nvr-gateway
./scripts/install.sh --dir /opt/eufy2protect
./scripts/commission.sh --dir /opt/eufy2protect --camera front-statue
```

Then put your dedicated secondary Eufy account credentials in `/opt/eufy2protect/.env` (`chmod 600 /opt/eufy2protect/.env`, never in chat or Git) and start the container:

```bash
cd /opt/eufy2protect && docker compose up -d
```

## 3. Minimal Local UI Steps

1. Open `https://<vm-ip>:8099` (or `http://<vm-ip>:8099` before HTTPS is enabled) on your LAN.
2. Complete any **Eufy email 2FA code or CAPTCHA** challenge directly in the local web UI.
3. Expand **Devices on your eufy account** to see the pilot camera's serial, model, station, and battery/charging telemetry.
4. Configure `/opt/eufy2protect/data/config.json` starting from `config/example.json` (set `"transcode": true`, `"audio": false`, `"mode": "event"` first, and a collision-free LAN IP for `onvif.address`), then restart:
   ```bash
   cd /opt/eufy2protect && docker compose restart
   ```
5. Adopt the pilot camera in **UniFi Protect**:
   - **UniFi Devices -> ? -> Advanced Adoption**
   - Enter the pilot camera's `onvif.address`, port (`8000`), and `rtsp.username` / `rtsp.password`.
   - Set **Stream Compatibility Mode** to **Improved**.
   - Verify live view **and** recorded timeline playback.
6. Pair the adopted camera with your existing **Keystone virtual AI Port (`UP AI PORT X`)** in UniFi Protect (see [docs/KEYSTONE.md](KEYSTONE.md)). Enable **Person** detection.
7. Once Stage A passes, confirm external 5V/2A power in the camera tile's *Continuity & Power* controls, switch mode to `continuous-preferred`, and run Stage B (1 h) & Stage C (24 h) hardware soak tests (see [docs/HARDWARE-TEST.md](HARDWARE-TEST.md)).
8. Only after `Front Statue` passes Stage C, add additional EufyCam 2C cameras one at a time.
