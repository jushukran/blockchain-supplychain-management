#!/usr/bin/env bash
# usage: sudo ops/backup.sh hourly|full
# hourly: label codes, sign-ins and the key to their second steps, timestamp proofs and certificates. full: those, the ledger, and the certificate authorities.
# The file is encrypted to a key whose other half is not on this server, so a thief here can't open old backups.
set -euo pipefail
source "$(dirname "$0")/lib.sh"
kind=${1:-}
[[ $kind = hourly || $kind = full ]] || die "usage: backup.sh hourly|full"
exec 9> /run/trace-backup.lock
flock -w 900 9 || die "another backup is still running"
set -a
# shellcheck source=backup.env.example
source "$BACKUP_ENV"
set +a
[[ ${BACKUP_RECIPIENT:-} == age1* ]] || die "BACKUP_RECIPIENT is not set in $BACKUP_ENV"
umask 077
mkdir -p "$BACKUPS"
work=$(mktemp -d "$BACKUPS/work.XXXXXX")
stopped=no
finish() {
  if [ "$stopped" = yes ]; then
    "$ROOT/network/net.sh" up >/dev/null 2>&1 || echo "error: the ledger did not start again" >&2
    systemctl start trace
  fi
  rm -rf "${work:?}"
}
trap finish EXIT

mkdir "$work/in"
[ "$kind" = hourly ] || { stopped=yes; systemctl stop trace; "$ROOT/network/net.sh" stop >/dev/null; }
sqlite3 "$ROOT/server/data/trace.db" ".backup '$work/in/trace.db'"
[ "$(sqlite3 "$work/in/trace.db" 'PRAGMA integrity_check')" = ok ] || die "the copied database is damaged"
git -C "$ROOT" rev-parse HEAD > "$work/in/commit"
tar -C "$ROOT/network" -cf "$work/in/wallet.tar" wallet
if [ "$kind" = full ]; then
  tar -C "$SAMPLE" -cf "$work/in/organizations.tar" organizations
  cp "$ROOT/network/.fabric/ca-secret" "$work/in/"
  for v in "${VOLUMES[@]}"; do
    tar -C "$(docker volume inspect -f '{{.Mountpoint}}' "trace_$v")" -cf "$work/in/$v.tar" .
  done
fi
name="trace-$kind-$(date -u +%Y%m%dT%H%M%SZ).tar.gz.age"
tar -C "$work/in" -czf - . | age -r "$BACKUP_RECIPIENT" -o "$work/$name"
mv "$work/$name" "$BACKUPS/$name"
if [ "$stopped" = yes ]; then
  "$ROOT/network/net.sh" up >/dev/null 2>&1
  systemctl start trace
  stopped=no
  wait_for_trace || die "Trace did not come back after the backup"
fi

/usr/bin/node "$ROOT/ops/upload.js" "$BACKUPS/$name"
# Marks the last one that is safely away. ops/health.sh raises the alarm when this gets old.
touch "$BACKUPS/last-$kind"
find "$BACKUPS" -maxdepth 1 -name 'trace-hourly-*.age' -mtime +1 -delete
find "$BACKUPS" -maxdepth 1 -name 'trace-full-*.age' -mtime +2 -delete
echo "Backed up $name"
