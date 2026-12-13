#!/usr/bin/env bash
# Eufy2Protect rollback script: restores a previous backup archive (image pin, config,
# ONVIF identities, wizard state) without touching UniFi Protect recordings or Keystone.

set -euo pipefail

INSTALL_DIR="/opt/eufy2protect"
ARCHIVE=""
DRY_RUN=false
NO_RESTART=false

usage() {
  cat <<'EOF'
Usage: ./scripts/rollback.sh --archive <backup.tar.gz> [--dir /opt/eufy2protect] [--no-restart] [--dry-run]
       ./scripts/rollback.sh --latest [--dir /opt/eufy2protect] [--no-restart] [--dry-run]
EOF
}

USE_LATEST=false
while [[ $# -gt 0 ]]; do
  case "$1" in
    --dir) INSTALL_DIR="${2:?missing path}"; shift 2 ;;
    --archive) ARCHIVE="${2:?missing archive}"; shift 2 ;;
    --latest) USE_LATEST=true; shift ;;
    --no-restart) NO_RESTART=true; shift ;;
    --dry-run) DRY_RUN=true; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

if [[ "${USE_LATEST}" == "true" ]]; then
  ARCHIVE="$(ls -1t "${INSTALL_DIR}/backups"/eufy2protect-backup-*.tar.gz 2>/dev/null | head -n 1 || true)"
fi

if [[ -z "${ARCHIVE}" || ! -f "${ARCHIVE}" ]]; then
  echo "[rollback] ERROR: backup archive not found: ${ARCHIVE:-<none>}" >&2
  exit 1
fi

if [[ "${DRY_RUN}" == "true" ]]; then
  echo "[rollback][dry-run] Would restore ${ARCHIVE} into ${INSTALL_DIR}"
  echo "[rollback][dry-run] Contents:"
  tar -tzf "${ARCHIVE}" | head -n 30
  echo "[rollback][dry-run] Would restart stack via docker compose up -d (Protect recordings untouched)."
  exit 0
fi

# Verify archive contains no path traversal entries before extracting.
if tar -tzf "${ARCHIVE}" | grep -Eq '(^/|^\.\./|/\.\./)'; then
  echo "[rollback] ERROR: unsafe path detected in archive ${ARCHIVE}" >&2
  exit 1
fi

if [[ "${NO_RESTART}" != "true" ]] && command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1 && [[ -f "${INSTALL_DIR}/compose.yaml" ]]; then
  (cd "${INSTALL_DIR}" && docker compose down) || true
fi

umask 077
tar -xzf "${ARCHIVE}" -C "${INSTALL_DIR}"
[[ -f "${INSTALL_DIR}/.env" ]] && chmod 600 "${INSTALL_DIR}/.env"

if [[ "${NO_RESTART}" != "true" ]] && command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1 && [[ -f "${INSTALL_DIR}/compose.yaml" ]]; then
  (cd "${INSTALL_DIR}" && docker compose up -d)
fi

echo "[rollback] Restored from ${ARCHIVE}. UniFi Protect recordings and Keystone were not modified."
