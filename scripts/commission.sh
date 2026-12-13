#!/usr/bin/env bash
# Eufy2Protect single GO-phase operator entry point (AGENTS.md Section 6 & 9).
#
# Runs preflight checks, ensures safe deployment, checks Keystone compatibility (read-only),
# displays wizard URL and exact manual Protect / Keystone commissioning steps.
# Never logs into Eufy automatically or passes secrets as CLI arguments.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INSTALL_DIR="/opt/eufy2protect"
API_URL="http://127.0.0.1:8099"
DRY_RUN=false
RESUME=false
STATUS_ONLY=false
PILOT_CAMERA="front-statue"
KEYSTONE_HOST=""
KEYSTONE_PORT="443"

usage() {
  cat <<'EOF'
Usage: ./scripts/commission.sh [options]

Options:
  --dir <path>           Deployment directory (default: /opt/eufy2protect)
  --url <url>            Local gateway URL (default: http://127.0.0.1:8099)
  --camera <name>        Pilot camera name (default: front-statue)
  --keystone-host <ip>   Optional existing Keystone host for read-only TCP 443 check
  --keystone-port <port> Optional Keystone AI Port TCP port (default: 443)
  --resume               Resume saved commissioning wizard state
  --status               Print current commissioning & gateway status only
  --dry-run              Run preflight and display commissioning plan without touching network/disk
  -h, --help             Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dir) INSTALL_DIR="${2:?missing path}"; shift 2 ;;
    --url) API_URL="${2:?missing url}"; shift 2 ;;
    --camera) PILOT_CAMERA="${2:?missing camera name}"; shift 2 ;;
    --keystone-host) KEYSTONE_HOST="${2:?missing host}"; shift 2 ;;
    --keystone-port) KEYSTONE_PORT="${2:?missing port}"; shift 2 ;;
    --resume) RESUME=true; shift ;;
    --status) STATUS_ONLY=true; shift ;;
    --dry-run) DRY_RUN=true; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

log() { printf '[commission] %s\n' "$*"; }

DRY_ARGS=()
if [[ "${DRY_RUN}" == "true" ]]; then
  DRY_ARGS=(--dry-run)
fi

if [[ "${STATUS_ONLY}" == "true" ]]; then
  exec "${SCRIPT_DIR}/status.sh" --url "${API_URL}" "${DRY_ARGS[@]}"
fi

log "=== Step 1: Preflight checks ==="
"${SCRIPT_DIR}/doctor.sh" --dir "${INSTALL_DIR}" --url "${API_URL}" "${DRY_ARGS[@]}"

log "=== Step 2: Provision deployment directory ==="
if [[ "${DRY_RUN}" == "true" ]]; then
  "${SCRIPT_DIR}/install.sh" --dir "${INSTALL_DIR}" --dry-run --non-interactive
else
  "${SCRIPT_DIR}/install.sh" --dir "${INSTALL_DIR}" --non-interactive
fi

if [[ "${RESUME}" == "true" ]]; then
  local_state="${INSTALL_DIR}/data/commissioning/state.json"
  if [[ -f "${local_state}" ]]; then
    log "Resuming existing wizard state from ${local_state}:"
    node -e '
      const fs = require("fs");
      const s = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      console.log(`  Current step: ${s.currentStep}, Pilot camera: ${s.pilotCamera || "unset"}`);
      console.log(`  Protect confirmed: ${s.protect?.manualConfirmed}, Keystone confirmed: ${s.keystone?.manualConfirmed}`);
    ' "${local_state}"
  else
    log "No existing wizard state at ${local_state}; starting from step 1 (preflight)."
  fi
fi

if [[ -n "${KEYSTONE_HOST}" && "${DRY_RUN}" != "true" ]]; then
  log "=== Step 3: Read-only Keystone compatibility check (${KEYSTONE_HOST}:${KEYSTONE_PORT}) ==="
  node -e '
    import("./src/commissioning/keystone-check.mjs").then(async ({ runKeystoneCompatibilityCheck }) => {
      const res = await runKeystoneCompatibilityCheck({ host: process.argv[1], port: Number(process.argv[2]) });
      console.log(JSON.stringify({ host: res.host, port: res.port, network: res.network, schema: res.schema }, null, 2));
    });
  ' "${KEYSTONE_HOST}" "${KEYSTONE_PORT}"
fi

cat <<EOF

=== Commissioning Plan for Pilot Camera: ${PILOT_CAMERA} ===
1. Plug in HomeBase and ONE EufyCam 2C indoors/sheltered using a 5V/2A Micro-USB adapter.
2. Put your dedicated shared Eufy account credentials in ${INSTALL_DIR}/.env (chmod 600) — never in chat or CLI args.
3. Start the gateway:
     cd "${INSTALL_DIR}" && docker compose up -d
4. Open the local LAN admin UI: ${API_URL}
   - Complete any Eufy 2FA / CAPTCHA challenge locally.
   - Discover the pilot camera's serial, model, station, and power telemetry.
   - Confirm stable ONVIF IP alias (no LAN collision) and start pilot in conservative 'event' mode first.
5. UniFi Protect Advanced Adoption:
   - UniFi Protect -> UniFi Devices -> ? -> Advanced Adoption
   - Enter pilot ONVIF IP, port (default 8000), and RTSP/ONVIF username/password.
   - Set Stream Compatibility Mode = Improved; verify live view AND recorded playback.
6. Keystone virtual AI Port (existing installation — do NOT reinstall):
   - Verify aiport.enabled: true (backup config.yaml first if editing).
   - Pair adopted ${PILOT_CAMERA} to UP AI PORT X in Protect and enable Person detection.
7. Run hardware acceptance tests:
   - Stage A (10 min): node scripts/hardware-soak.mjs --url "${API_URL}" --camera "${PILOT_CAMERA}" --stage A
   - Stage B (1 hour): node scripts/hardware-soak.mjs --url "${API_URL}" --camera "${PILOT_CAMERA}" --stage B
   - Stage C (24 hour): node scripts/hardware-soak.mjs --url "${API_URL}" --camera "${PILOT_CAMERA}" --stage C
EOF
