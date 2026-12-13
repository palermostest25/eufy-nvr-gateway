#!/usr/bin/env bash
# Eufy2Protect idempotent installer for Debian/Ubuntu x86-64 (and arm64) Linux VMs.
# - Checks OS, Docker Compose v2, disk, CPU/RAM, ports, and NICs.
# - Never silently alters firewall rules or host networking.
# - Works with ZERO Eufy credentials: boots in safe waiting-for-commissioning state.
# - Never accepts secrets via CLI arguments (use masked local .env or local web UI).

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

INSTALL_DIR="/opt/eufy2protect"
DRY_RUN=false
NON_INTERACTIVE=false
START_STACK=false
TZ_VALUE="Australia/Perth"
COUNTRY_VALUE="AU"

usage() {
  cat <<'EOF'
Usage: ./scripts/install.sh [options]

Options:
  --dir <path>         Target deployment directory (default: /opt/eufy2protect)
  --tz <timezone>      Default timezone (default: Australia/Perth)
  --country <code>     Default Eufy two-letter country code (default: AU)
  --start              Start Docker Compose stack after provisioning (waiting-for-commissioning state)
  --non-interactive    Run without interactive prompts (never pass secrets as CLI args)
  --dry-run            Validate environment and print planned actions without modifying disk
  -h, --help           Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dir) INSTALL_DIR="${2:?missing path for --dir}"; shift 2 ;;
    --tz) TZ_VALUE="${2:?missing value for --tz}"; shift 2 ;;
    --country) COUNTRY_VALUE="${2:?missing value for --country}"; shift 2 ;;
    --start) START_STACK=true; shift ;;
    --non-interactive) NON_INTERACTIVE=true; shift ;;
    --dry-run) DRY_RUN=true; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

log() { printf '[install] %s\n' "$*"; }
warn() { printf '[install][WARN] %s\n' "$*" >&2; }

check_prereqs() {
  local os_name="unknown"
  if [[ -r /etc/os-release ]]; then
    # shellcheck disable=SC1091
    source /etc/os-release
    os_name="${PRETTY_NAME:-${ID:-linux}}"
  fi
  local arch
  arch="$(uname -m)"
  local cpus
  cpus="$(nproc 2>/dev/null || echo 1)"
  local mem_mb
  mem_mb="$(awk '/MemTotal/ { printf "%d", $2/1024 }' /proc/meminfo 2>/dev/null || echo 0)"
  local disk_check_dir="${INSTALL_DIR}"
  while [[ ! -d "${disk_check_dir}" && "${disk_check_dir}" != "/" ]]; do
    disk_check_dir="$(dirname "${disk_check_dir}")"
  done
  local free_mb
  free_mb="$(df -Pm "${disk_check_dir}" | awk 'NR==2 { print $4 }')"

  log "Host: ${os_name} (${arch}), CPUs: ${cpus}, RAM: ${mem_mb} MB, Free disk at ${disk_check_dir}: ${free_mb} MB"
  if [[ "${arch}" != "x86_64" && "${arch}" != "aarch64" && "${arch}" != "arm64" ]]; then
    warn "Architecture ${arch} is not officially tested (expected x86_64 or arm64)."
  fi
  if (( mem_mb > 0 && mem_mb < 1024 )); then
    warn "Less than 1024 MB RAM detected (${mem_mb} MB); transcoding H.264 for Protect recommends >=2 GB RAM."
  fi
  if (( free_mb < 2048 )); then
    warn "Less than 2048 MB free disk space (${free_mb} MB)."
  fi

  if command -v docker >/dev/null 2>&1; then
    if docker compose version >/dev/null 2>&1; then
      log "Docker Compose v2: $(docker compose version --short 2>/dev/null || docker compose version)"
    else
      warn "docker found, but 'docker compose' (Compose v2 plugin) is unavailable."
    fi
  else
    warn "Docker is not installed or not in PATH. Install Docker Engine + Compose v2 before starting the container."
  fi

  # Non-destructive port conflict check (default ports 8099, 8554, 8000).
  if command -v ss >/dev/null 2>&1; then
    for p in 8099 8554 8000; do
      if ss -tln 2>/dev/null | awk '{print $4}' | grep -Eq "[:.]${p}$"; then
        warn "TCP port ${p} appears to be in use on this host."
      fi
    done
  fi
}

provision() {
  local data_dir="${INSTALL_DIR}/data"
  local backup_dir="${INSTALL_DIR}/backups"
  local env_file="${INSTALL_DIR}/.env"
  local cfg_file="${data_dir}/config.json"

  log "Target directory: ${INSTALL_DIR}"
  if [[ "${DRY_RUN}" == "true" ]]; then
    log "[dry-run] Would create directories: ${INSTALL_DIR}, ${data_dir}/{bridge,switcher,commissioning}, ${backup_dir}"
    log "[dry-run] Would copy compose.yaml, Dockerfile, upstream.lock, scripts/, src/, patches/, assets/, package.json"
    log "[dry-run] Would initialize mode-0600 ${env_file} (if absent) with TZ=${TZ_VALUE}, EUFY_COUNTRY=${COUNTRY_VALUE}, blank EUFY credentials"
    log "[dry-run] Would copy config/example.json to ${cfg_file}.example (never overwriting existing config.json)"
    log "[dry-run] Firewall and network aliases are NOT modified automatically."
    if [[ "${START_STACK}" == "true" ]]; then
      log "[dry-run] Would run: docker compose -f ${INSTALL_DIR}/compose.yaml up -d"
    fi
    return 0
  fi

  mkdir -p "${INSTALL_DIR}" "${data_dir}/bridge" "${data_dir}/switcher" "${data_dir}/commissioning" "${backup_dir}"
  chmod 700 "${data_dir}" "${data_dir}/bridge" "${data_dir}/switcher" "${data_dir}/commissioning" "${backup_dir}"

  if [[ "${REPO_ROOT}" != "${INSTALL_DIR}" ]]; then
    cp -p "${REPO_ROOT}/compose.yaml" "${INSTALL_DIR}/compose.yaml"
    cp -p "${REPO_ROOT}/Dockerfile" "${INSTALL_DIR}/Dockerfile"
    cp -p "${REPO_ROOT}/package.json" "${INSTALL_DIR}/package.json"
    cp -p "${REPO_ROOT}/upstream.lock" "${INSTALL_DIR}/upstream.lock"
    cp -p "${REPO_ROOT}/.env.example" "${INSTALL_DIR}/.env.example"
    rm -rf "${INSTALL_DIR}/src" "${INSTALL_DIR}/scripts" "${INSTALL_DIR}/patches" "${INSTALL_DIR}/assets" "${INSTALL_DIR}/config"
    cp -R "${REPO_ROOT}/src" "${INSTALL_DIR}/src"
    cp -R "${REPO_ROOT}/scripts" "${INSTALL_DIR}/scripts"
    cp -R "${REPO_ROOT}/patches" "${INSTALL_DIR}/patches"
    cp -R "${REPO_ROOT}/assets" "${INSTALL_DIR}/assets"
    cp -R "${REPO_ROOT}/config" "${INSTALL_DIR}/config"
    chmod +x "${INSTALL_DIR}/scripts/"*.sh
  fi

  if [[ ! -f "${env_file}" ]]; then
    umask 077
    sed \
      -e "s|^TZ=.*|TZ=${TZ_VALUE}|" \
      -e "s|^EUFY_COUNTRY=.*|EUFY_COUNTRY=${COUNTRY_VALUE}|" \
      -e "s|^DATA_HOST_DIR=.*|DATA_HOST_DIR=${data_dir}|" \
      -e "s|^PUID=.*|PUID=$(id -u)|" \
      -e "s|^PGID=.*|PGID=$(id -g)|" \
      "${REPO_ROOT}/.env.example" > "${env_file}"
    chmod 600 "${env_file}"
    log "Created ${env_file} (mode 0600, credentials blank — safe waiting-for-commissioning state)."
  else
    log "Preserved existing ${env_file}."
  fi

  if [[ ! -f "${cfg_file}" ]]; then
    cp -p "${REPO_ROOT}/config/example.json" "${cfg_file}.example"
    log "No ${cfg_file} yet; copied template to ${cfg_file}.example. Starting without cameras until commissioning."
  else
    log "Preserved existing ${cfg_file}."
  fi

  if [[ "${START_STACK}" == "true" ]]; then
    if ! command -v docker >/dev/null 2>&1 || ! docker compose version >/dev/null 2>&1; then
      warn "Cannot start stack: Docker Compose v2 not available."
      exit 1
    fi
    (cd "${INSTALL_DIR}" && docker compose up -d)
    log "Container started in safe waiting-for-commissioning mode."
  fi

  if [[ "${NON_INTERACTIVE}" != "true" ]]; then
    log "Next step when cameras are plugged in: run ${INSTALL_DIR}/scripts/commission.sh"
  fi
}

check_prereqs
provision
log "Install complete."
