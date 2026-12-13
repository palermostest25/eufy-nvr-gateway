#!/usr/bin/env bash
# Eufy2Protect backup-first pinned update script.
# Refuses unattended `:latest` upgrades; requires an explicit pinned version tag or @sha256 digest.
# Preserves ONVIF identities, wizard state, and configuration across updates.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INSTALL_DIR="/opt/eufy2protect"
NEW_IMAGE=""
DRY_RUN=false
NO_RESTART=false

usage() {
  cat <<'EOF'
Usage: ./scripts/update.sh --image <pinned-image-tag-or-digest> [--dir /opt/eufy2protect] [--no-restart] [--dry-run]

Example:
  ./scripts/update.sh --image ghcr.io/palermostest25/eufy-nvr-gateway:0.8.0-eufy2protect
  ./scripts/update.sh --image ghcr.io/palermostest25/eufy-nvr-gateway@sha256:...
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dir) INSTALL_DIR="${2:?missing path}"; shift 2 ;;
    --image) NEW_IMAGE="${2:?missing image}"; shift 2 ;;
    --no-restart) NO_RESTART=true; shift ;;
    --dry-run) DRY_RUN=true; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

if [[ -z "${NEW_IMAGE}" ]]; then
  echo "[update] ERROR: --image is required (never performs unattended :latest updates)." >&2
  usage >&2
  exit 2
fi

if [[ "${NEW_IMAGE}" == *":latest" ]]; then
  echo "[update] ERROR: refusing ':latest' image. Pin an immutable version tag or @sha256 digest." >&2
  exit 2
fi

ENV_FILE="${INSTALL_DIR}/.env"
if [[ "${DRY_RUN}" == "true" ]]; then
  echo "[update][dry-run] Would run backup.sh for ${INSTALL_DIR}"
  echo "[update][dry-run] Would update EUFY2PROTECT_IMAGE=${NEW_IMAGE} in ${ENV_FILE}"
  echo "[update][dry-run] Would run: docker compose -f ${INSTALL_DIR}/compose.yaml pull && up -d"
  exit 0
fi

if [[ ! -f "${ENV_FILE}" ]]; then
  echo "[update] ERROR: ${ENV_FILE} not found. Run install.sh first." >&2
  exit 1
fi

BACKUP_FILE="$("${SCRIPT_DIR}/backup.sh" --dir "${INSTALL_DIR}")"
echo "[update] Pre-update backup created: ${BACKUP_FILE}"

umask 077
TMP_ENV="${ENV_FILE}.tmp.$$"
if grep -q '^EUFY2PROTECT_IMAGE=' "${ENV_FILE}"; then
  sed "s|^EUFY2PROTECT_IMAGE=.*|EUFY2PROTECT_IMAGE=${NEW_IMAGE}|" "${ENV_FILE}" > "${TMP_ENV}"
else
  cat "${ENV_FILE}" > "${TMP_ENV}"
  printf '\nEUFY2PROTECT_IMAGE=%s\n' "${NEW_IMAGE}" >> "${TMP_ENV}"
fi
chmod 600 "${TMP_ENV}"
mv "${TMP_ENV}" "${ENV_FILE}"

if [[ "${NO_RESTART}" != "true" ]] && command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
  (cd "${INSTALL_DIR}" && docker compose pull && docker compose up -d)
  echo "[update] Updated to ${NEW_IMAGE}. Rollback archive: ${BACKUP_FILE}"
else
  echo "[update] Updated ${ENV_FILE} to ${NEW_IMAGE} (restart skipped; rollback archive: ${BACKUP_FILE})."
fi
