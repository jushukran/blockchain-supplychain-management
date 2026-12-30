#!/usr/bin/env bash
# Brings Trace back on a new server, after: install.sh --for-restore
# usage: sudo ops/restore.sh <trace-full-….age> <backup key file> [trace-hourly-….age]
# The hourly file, if newer, brings label codes and sign-ins made since the full backup.
set -euo pipefail
source "$(dirname "$0")/lib.sh"
full=${1:-} key=${2:-} hourly=${3:-}
[[ -r $full && -r $key ]] || die "usage: restore.sh <full backup> <backup key file> [hourly backup]"
for v in "${VOLUMES[@]}"; do
  ! docker volume inspect "trace_$v" >/dev/null 2>&1 || die "this server already has a ledger (trace_$v). Restore onto a new server"
done
[ ! -e "$ROOT/server/data/trace.db" ] || die "this server already has a database. Restore onto a new server"
umask 077
work=$(mktemp -d "$BACKUPS/restore.XXXXXX")
trap 'rm -rf "${work:?}"' EXIT
mkdir "$work/full" "$work/hourly"
age -d -i "$key" "$full" | tar -C "$work/full" -xzf -
[ -z "$hourly" ] || age -d -i "$key" "$hourly" | tar -C "$work/hourly" -xzf -
[ "$(git -C "$ROOT" rev-parse HEAD)" = "$(cat "$work/full/commit")" ] || echo "note: the backup was made by commit $(cat "$work/full/commit")"

systemctl stop trace
cp "$work/full/ca-secret" "$ROOT/network/.fabric/ca-secret"
tar -C "$SAMPLE" -xpf "$work/full/organizations.tar"
"$ROOT/network/net.sh" create
for v in "${VOLUMES[@]}"; do
  tar -C "$(docker volume inspect -f '{{.Mountpoint}}' "trace_$v")" -xpf "$work/full/$v.tar"
done
# The wallet holds the key to the second sign-in steps, so it must come from the same backup as the database.
newest=$work/full
[ -z "$hourly" ] || newest=$work/hourly
tar -C "$ROOT/network" -xpf "$newest/wallet.tar"
mkdir -p "$ROOT/server/data"
cp "$newest/trace.db" "$ROOT/server/data/trace.db"
grant
protect
"$ROOT/network/net.sh" up
systemctl start trace
wait_for_trace || { journalctl -u trace -n 30 --no-pager; die "Trace did not start"; }
as_trace /usr/bin/node --no-warnings "$ROOT/ops/check-ledger.js"
systemctl start trace-backup-hourly.timer trace-backup-nightly.timer trace-health.timer
echo "Restored. Point the web address at this server when you are happy with it."
