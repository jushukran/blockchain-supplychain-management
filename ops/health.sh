#!/usr/bin/env bash
# Runs every five minutes. Tells healthchecks.io that all is well, or what is wrong. If the whole server dies, the silence
# itself raises the alarm there.
set -uo pipefail
source "$(dirname "$0")/lib.sh"
set -a
# shellcheck source=backup.env.example
source "$BACKUP_ENV"
set +a
problems=()

answer=$(health 2>&1) || problems+=("Trace is down, or its two nodes cannot approve records")
"$ROOT/network/net.sh" writable >/dev/null 2>&1 || problems+=("The ledger takes no new records")
[[ $answer != *'"fingerprint":false'* ]] || problems+=("The daily fingerprint needs attention. Sign in as the platform administrator to see why")
systemctl is-active -q caddy || problems+=("The web front door (Caddy) is down")
used=$(df --output=pcent "$ROOT" | tail -1 | tr -dc 0-9)
[ "$used" -lt "${DISK_LIMIT:-85}" ] || problems+=("The disk is ${used}% full")

stale() { # name, minutes
  # A new server gets the same time to make its first one.
  local mark=$BACKUPS/last-$1
  [ -e "$mark" ] || mark=$ENV_FILE
  [ -z "$(find "$mark" -mmin "+$2")" ] || problems+=("There has been no $1 backup for over $(($2 / 60)) hours")
}
stale hourly 180
stale full 1620

ending=0
while IFS= read -r -d '' cert; do
  openssl x509 -checkend $((${CERT_DAYS:-60} * 86400)) -noout -in "$cert" >/dev/null 2>&1 || ending=$((ending + 1))
done < <(find "$ROOT/network/wallet" "$SAMPLE/organizations/peerOrganizations" "$SAMPLE/organizations/ordererOrganizations" \
  \( -name cert.pem -o -name server.crt -o -path '*/signcerts/*' \) -type f -print0)
[ "$ending" = 0 ] || problems+=("$ending certificates run out within ${CERT_DAYS:-60} days")

message=$(printf '%s\n' "${problems[@]}")
if [ -n "${PING_URL:-}" ]; then
  if [ ${#problems[@]} = 0 ]; then curl -fsS -m 10 --retry 3 -o /dev/null "$PING_URL"
  else curl -fsS -m 10 --retry 3 -o /dev/null --data-raw "$message" "$PING_URL/fail"; fi || echo "error: healthchecks.io could not be reached" >&2
else
  echo "error: PING_URL is not set in $BACKUP_ENV, so nobody is told about problems" >&2
fi
[ ${#problems[@]} = 0 ] || { echo "$message" >&2; exit 1; }
