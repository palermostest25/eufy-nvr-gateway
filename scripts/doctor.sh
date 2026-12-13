#!/usr/bin/env bash
# Eufy2Protect preflight and health diagnostic tool.
# Produces a redacted report suitable for troubleshooting (zero secrets).

set -euo pipefail

INSTALL_DIR="/opt/eufy2protect"
API_URL="http://127.0.0.1:8099"
JSON_OUTPUT=false
OUT_FILE=""
DRY_RUN=false

usage() {
  cat <<'EOF'
Usage: ./scripts/doctor.sh [options]

Options:
  --dir <path>      Deployment directory (default: /opt/eufy2protect)
  --url <url>       Local gateway URL (default: http://127.0.0.1:8099)
  --json            Emit structured JSON report
  --output <file>   Write redacted report to file (mode 0600)
  --dry-run         Skip live HTTP/Docker probes (local host checks only)
  -h, --help        Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dir) INSTALL_DIR="${2:?missing path}"; shift 2 ;;
    --url) API_URL="${2:?missing url}"; shift 2 ;;
    --json) JSON_OUTPUT=true; shift ;;
    --output) OUT_FILE="${2:?missing output path}"; shift 2 ;;
    --dry-run) DRY_RUN=true; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

run_report() {
  local ts arch cpus mem_mb docker_ok compose_ok ffmpeg_ok node_ok health_ok
  ts="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  arch="$(uname -m)"
  cpus="$(nproc 2>/dev/null || echo 0)"
  mem_mb="$(awk '/MemTotal/ { printf "%d", $2/1024 }' /proc/meminfo 2>/dev/null || echo 0)"
  docker_ok=false; compose_ok=false; ffmpeg_ok=false; node_ok=false; health_ok=false

  command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1 && docker_ok=true || true
  command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1 && compose_ok=true || true
  command -v ffmpeg >/dev/null 2>&1 && ffmpeg_ok=true || true
  command -v node >/dev/null 2>&1 && node_ok=true || true

  local ports_busy=()
  if command -v ss >/dev/null 2>&1; then
    for p in 8099 8554 8000 8001; do
      if ss -tln 2>/dev/null | awk '{print $4}' | grep -Eq "[:.]${p}$"; then
        ports_busy+=("${p}")
      fi
    done
  fi

  local ips=()
  if command -v ip >/dev/null 2>&1; then
    while IFS= read -r addr; do
      [[ -n "${addr}" ]] && ips+=("${addr}")
    done < <(ip -4 -o addr show scope global 2>/dev/null | awk '{print $4}' || true)
  fi

  local config_present=false env_present=false env_perms="absent"
  [[ -f "${INSTALL_DIR}/data/config.json" ]] && config_present=true || true
  if [[ -f "${INSTALL_DIR}/.env" ]]; then
    env_present=true
    env_perms="$(stat -c '%a' "${INSTALL_DIR}/.env" 2>/dev/null || echo unknown)"
  fi

  if [[ "${DRY_RUN}" != "true" ]] && command -v curl >/dev/null 2>&1; then
    if curl -fsSk --max-time 3 "${API_URL}/api/health" >/dev/null 2>&1; then
      health_ok=true
    fi
  fi

  if [[ "${JSON_OUTPUT}" == "true" ]]; then
    node -e '
      const report = {
        generatedAt: process.argv[1],
        redacted: true,
        host: {
          arch: process.argv[2],
          cpus: Number(process.argv[3]),
          memMb: Number(process.argv[4]),
          dockerAvailable: process.argv[5] === "true",
          composeV2Available: process.argv[6] === "true",
          ffmpegAvailable: process.argv[7] === "true",
          nodeAvailable: process.argv[8] === "true",
          busyPorts: process.argv[9] ? process.argv[9].split(",") : [],
          ipv4Addresses: process.argv[10] ? process.argv[10].split(",") : [],
        },
        deployment: {
          installDir: process.argv[11],
          configPresent: process.argv[12] === "true",
          envPresent: process.argv[13] === "true",
          envPerms: process.argv[14],
          gatewayHealthReachable: process.argv[15] === "true",
          dryRun: process.argv[16] === "true",
        },
      };
      console.log(JSON.stringify(report, null, 2));
    ' "${ts}" "${arch}" "${cpus}" "${mem_mb}" "${docker_ok}" "${compose_ok}" "${ffmpeg_ok}" "${node_ok}" \
      "$(IFS=,; echo "${ports_busy[*]:-}")" "$(IFS=,; echo "${ips[*]:-}")" \
      "${INSTALL_DIR}" "${config_present}" "${env_present}" "${env_perms}" "${health_ok}" "${DRY_RUN}"
  else
    cat <<EOF
=== Eufy2Protect Doctor (Redacted Report) ===
Timestamp:          ${ts}
Architecture:       ${arch}
CPUs / RAM:         ${cpus} cores / ${mem_mb} MB
Docker daemon:      ${docker_ok}
Docker Compose v2:  ${compose_ok}
FFmpeg (host):      ${ffmpeg_ok}
Node.js (host):     ${node_ok}
Busy TCP ports:     ${ports_busy[*]:-none}
Global IPv4 addrs:  ${ips[*]:-none detected}
Install dir:        ${INSTALL_DIR}
config.json exists: ${config_present}
.env exists/perms:  ${env_present} (${env_perms})
Gateway /api/health:${health_ok} (dry-run=${DRY_RUN})
EOF
    if [[ "${env_present}" == "true" && "${env_perms}" != "600" && "${env_perms}" != "400" ]]; then
      echo "WARNING: ${INSTALL_DIR}/.env permissions are ${env_perms}; run 'chmod 600 ${INSTALL_DIR}/.env'."
    fi
  fi
}

if [[ -n "${OUT_FILE}" ]]; then
  umask 077
  run_report > "${OUT_FILE}"
  chmod 600 "${OUT_FILE}"
  echo "Redacted doctor report written to ${OUT_FILE}"
else
  run_report
fi
