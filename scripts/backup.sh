#!/usr/bin/env bash
# Creates a timestamped, mode-0600 backup of Eufy2Protect config, ONVIF identities,
# commissioning wizard state, and Eufy session state (never touches Protect recordings).

set -euo pipefail

INSTALL_DIR="/opt/eufy2protect"
OUT_DIR=""
DRY_RUN=false

usage() {
  cat <<'EOF'
Usage: ./scripts/backup.sh [--dir /opt/eufy2protect] [--out <backup-dir>] [--dry-run]
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dir) INSTALL_DIR="${2:?missing path}"; shift 2 ;;
    --out) OUT_DIR="${2:?missing path}"; shift 2 ;;
    --dry-run) DRY_RUN=true; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
done

BACKUP_ROOT="${OUT_DIR:-${INSTALL_DIR}/backups}"
STAMP="$(date -u +%Y%m%d-%H%M%SZ)"
ARCHIVE="${BACKUP_ROOT}/eufy2protect-backup-${STAMP}.tar.gz"

if [[ "${DRY_RUN}" == "true" ]]; then
  echo "[backup][dry-run] Would archive ${INSTALL_DIR}/{compose.yaml,.env,upstream.lock,data} -> ${ARCHIVE} (mode 0600)"
  exit 0
fi

mkdir -p "${BACKUP_ROOT}"
chmod 700 "${BACKUP_ROOT}"

ITEMS=()
for rel in compose.yaml .env upstream.lock data; do
  if [[ -e "${INSTALL_DIR}/${rel}" ]]; then
    ITEMS+=("${rel}")
  fi
done

if [[ ${#ITEMS[@]} -eq 0 ]]; then
  echo "[backup] Nothing found to back up under ${INSTALL_DIR}" >&2
  exit 1
fi

umask 077
tar -czf "${ARCHIVE}" -C "${INSTALL_DIR}" "${ITEMS[@]}"
chmod 600 "${ARCHIVE}"
echo "${ARCHIVE}"
