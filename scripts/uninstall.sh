#!/usr/bin/env bash
# Eufy2Protect uninstaller.
# - Preserves persistent state (/opt/eufy2protect/data and backups) by default unless --purge is explicitly passed.
# - NEVER runs host-wide 'docker system prune' or modifies UniFi Protect / Keystone.

set -euo pipefail

INSTALL_DIR="/opt/eufy2protect"
PURGE=false
DRY_RUN=false
NO_DOCKER=false

usage() {
  cat <<'EOF'
Usage: ./scripts/uninstall.sh [--dir /opt/eufy2protect] [--purge] [--no-docker] [--dry-run]

Options:
  --dir <path>   Deployment directory (default: /opt/eufy2protect)
  --purge        Also delete persistent data, identities, and backups inside --dir
  --no-docker    Skip docker compose down (for offline/filesystem cleanup)
  --dry-run      Show what would be removed without deleting anything
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dir) INSTALL_DIR="${2:?missing path}"; shift 2 ;;
    --purge) PURGE=true; shift ;;
    --no-docker) NO_DOCKER=true; shift ;;
    --dry-run) DRY_RUN=true; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

# Guard against accidental root/empty path deletion.
if [[ -z "${INSTALL_DIR}" || "${INSTALL_DIR}" == "/" || "${INSTALL_DIR}" == "/opt" || "${INSTALL_DIR}" == "/home" ]]; then
  echo "[uninstall] ERROR: refusing unsafe install dir '${INSTALL_DIR}'" >&2
  exit 2
fi

if [[ "${DRY_RUN}" == "true" ]]; then
  echo "[uninstall][dry-run] Would stop Docker Compose stack in ${INSTALL_DIR} (no host-wide docker prune)"
  if [[ "${PURGE}" == "true" ]]; then
    echo "[uninstall][dry-run] Would purge entire directory ${INSTALL_DIR} (including data and backups)"
  else
    echo "[uninstall][dry-run] Would remove compose/scripts/src in ${INSTALL_DIR} while preserving ${INSTALL_DIR}/data and ${INSTALL_DIR}/backups"
  fi
  exit 0
fi

if [[ "${NO_DOCKER}" != "true" ]] && command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1 && [[ -f "${INSTALL_DIR}/compose.yaml" ]]; then
  (cd "${INSTALL_DIR}" && docker compose down) || true
fi

if [[ "${PURGE}" == "true" ]]; then
  rm -rf "${INSTALL_DIR}"
  echo "[uninstall] Stopped stack and purged ${INSTALL_DIR}."
else
  rm -rf "${INSTALL_DIR}/src" "${INSTALL_DIR}/scripts" "${INSTALL_DIR}/patches" "${INSTALL_DIR}/assets" \
    "${INSTALL_DIR}/config" "${INSTALL_DIR}/compose.yaml" "${INSTALL_DIR}/Dockerfile" "${INSTALL_DIR}/package.json" \
    "${INSTALL_DIR}/upstream.lock" "${INSTALL_DIR}/.env.example"
  echo "[uninstall] Stopped stack and removed application files. Preserved ${INSTALL_DIR}/data and ${INSTALL_DIR}/backups."
fi
