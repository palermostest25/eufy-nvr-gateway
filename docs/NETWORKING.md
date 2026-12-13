# Networking, Proxmox VM & Firewall Plan

## 1. Recommended Topology

Deploy Eufy2Protect on a **dedicated Debian 12 or Ubuntu 24.04 LTS Linux VM** on Proxmox with Docker Engine + Docker Compose v2.

- **Network mode:** `network_mode: host` (required by upstream `eufy-nvr-gateway` for per-camera ONVIF IP binding and shared RTP/RTCP UDP ports).
- **One LAN IPv4 address per camera:** UniFi Protect distinguishes third-party ONVIF cameras by IP address. Assign each camera its own reserved static IPv4 on the camera/management LAN (either secondary IP aliases on the VM NIC or macvlan interfaces via `examples/onvif-addresses.sh`).
- **Never auto-bind arbitrary host IPs:** Eufy2Protect does not mutate host networking or firewall rules automatically. Assign static DHCP reservations or approved static IPs outside your router's DHCP pool first, and check for collisions before enabling ONVIF.

## 2. Exact Pinned Ports (v0.7.1 / Eufy2Protect)

| Port(s) | Protocol | Binding | Purpose | Allowed Sources |
|---|---|---|---|---|
| `8099` | TCP | Host LAN | Admin web UI & JSON API (HTTPS recommended) | Trusted admin LAN / VPN only |
| `8554` | TCP | Host LAN | RTSP server (TCP interleaved & RTSP-over-HTTP) | UniFi Protect console, Keystone host, trusted LAN |
| `8000`+ | TCP | Per-camera IP | Per-camera ONVIF SOAP (`device_service`, `media_service`, `events_service`, snapshot) | UniFi Protect console, Keystone host |
| `40000`–`40003` (then `+4` per cam) | UDP | Host LAN | Per-camera shared RTP/RTCP UDP media (video + audio) | UniFi Protect console, Keystone host |
| `3000` (auto-shifted if busy) | TCP | `127.0.0.1` only | Internal `ha-eufy-sdk-bridge` control + stream API | Loopback only — **never** expose to LAN |
| `3702` | UDP | Multicast `239.255.255.250` | Optional WS-Discovery (disabled by default; Protect uses Advanced Adoption) | Local camera VLAN only (if enabled) |

## 3. Collision Check & Static Alias Procedure (Linux VM)

Before assigning a per-camera ONVIF IP (example `192.0.2.51` — replace with an unused address on your actual LAN):

```bash
# 1. Verify address is unused on the LAN (no ping or ARP response):
ping -c 2 -W 1 192.0.2.51 || true
ip neigh show 192.0.2.51

# 2. Verify host ports are free:
./scripts/doctor.sh --dry-run

# 3. Assign persistent secondary IPv4 alias via netplan or systemd-networkd on the VM NIC
#    (or macvlan via examples/onvif-addresses.sh if your LAN requires distinct MACs per IP).
```

## 4. Firewall Hardening Rules

- **No public exposure:** Do not forward any Eufy2Protect port (`8099`, `8554`, `8000+`, `40000+`) on your WAN router. Disable UPnP for the VM.
- **Admin UI TLS:** Enable `"web": { "username": "...", "password": "...", "https": true }` in `config.json`, or place port `8099` behind your approved LAN reverse proxy (Caddy/Traefik/Nginx) with valid LAN TLS and set `web.allowedHosts` only if needed.
- **Example UFW policy on the dedicated VM** (replace `<PROTECT_IP>`, `<KEYSTONE_IP>`, `<ADMIN_SUBNET>` at commissioning time):
  ```bash
  sudo ufw default deny incoming
  sudo ufw default allow outgoing
  sudo ufw allow from <ADMIN_SUBNET> to any port 22 proto tcp
  sudo ufw allow from <ADMIN_SUBNET> to any port 8099 proto tcp
  sudo ufw allow from <PROTECT_IP> to any port 8554 proto tcp
  sudo ufw allow from <PROTECT_IP> to any port 8000:8010 proto tcp
  sudo ufw allow from <PROTECT_IP> to any port 40000:40039 proto udp
  # Allow Keystone host if on a different IP from Protect:
  sudo ufw allow from <KEYSTONE_IP> to any port 8554 proto tcp
  sudo ufw allow from <KEYSTONE_IP> to any port 8000:8010 proto tcp
  ```
- **No blanket firewall disable** and **no Docker socket mounted into the container**.
