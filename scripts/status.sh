#!/usr/bin/env bash
# Eufy2Protect live status reader (separates Endpoint Up vs Live Footage Freshness).

set -euo pipefail

API_URL="http://127.0.0.1:8099"
DRY_RUN=false

while [[ $# -gt 0 ]]; do
  case "$1" in
    --url) API_URL="${2:?missing url}"; shift 2 ;;
    --dry-run) DRY_RUN=true; shift ;;
    -h|--help) echo "Usage: ./scripts/status.sh [--url http://127.0.0.1:8099] [--dry-run]"; exit 0 ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
done

if [[ "${DRY_RUN}" == "true" ]]; then
  echo "[status][dry-run] Would query ${API_URL}/api/health and ${API_URL}/api/status"
  exit 0
fi

if ! curl -fsSk --max-time 4 "${API_URL}/api/health" >/dev/null 2>&1; then
  echo "[status] Gateway not reachable at ${API_URL}/api/health" >&2
  exit 1
fi

STATUS_JSON="$(curl -fsSk --max-time 5 "${API_URL}/api/status" 2>/dev/null || true)"
if [[ -z "${STATUS_JSON}" ]]; then
  echo "[status] Gateway healthy at ${API_URL}, but /api/status requires authentication (sign in on the web UI or pass credentials via netrc)."
  exit 0
fi

node -e '
  const data = JSON.parse(process.argv[1]);
  console.log(`Gateway v${data.gateway?.version ?? "?"} | Bridge connected: ${data.bridge?.connected} | Eufy login: ${data.bridge?.login}`);
  for (const c of data.cameras ?? []) {
    const f = c.freshness ?? {};
    console.log(
      `  - ${c.name} [${c.model ?? "unknown"}]: state=${c.supervisorState ?? c.state} mode=${c.effectiveMode ?? c.mode ?? "event"} ` +
      `endpointUp=${c.endpointUp ?? true} liveFootageUp=${c.liveFootageUp ?? false} freshness=${f.freshnessPct ?? 0}% ` +
      `gaps=${f.gapCount ?? 0} battery=${c.battery ?? "?"}% charging=${c.charging ?? "unknown"}`
    );
  }
' "${STATUS_JSON}"
