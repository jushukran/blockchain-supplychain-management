#!/usr/bin/env bash
# Moves the server to another commit of main. If Trace doesn't come back healthy, the previous server code is put back.
# usage: sudo /opt/trace/ops/deploy.sh <commit>
set -euo pipefail
source "$(dirname "$0")/lib.sh"
# Bash reads a script as it runs, and the checkout below replaces this file.
if [ "${TRACE_DEPLOYING:-}" != yes ]; then
  copy=$(mktemp -d)
  cp "$ROOT"/ops/{deploy,lib}.sh "$copy/"
  TRACE_DEPLOYING=yes exec bash "$copy/deploy.sh" "$@"
fi
commit=${1:-}
[[ $commit =~ ^[0-9a-f]{40}$ ]] || die "usage: deploy.sh <full commit id>"
cd "$ROOT"
git fetch -q origin
git merge-base --is-ancestor "$commit" origin/main || die "$commit is not on main"
before=$(git rev-parse HEAD)
bash "$ROOT/ops/backup.sh" hourly || die "the backup before deploying failed, so nothing was changed"

# Joined with "&&", because bash ignores a failed line in a function that an "if" is testing.
use() {
  git checkout -q --detach "$1" \
    && (cd server && npm ci --omit=dev --no-audit --no-fund) \
    && protect \
    && install -m 644 ops/systemd/* /etc/systemd/system/ \
    && systemctl daemon-reload \
    && systemctl restart trace \
    && wait_for_trace
}
# The new server may call functions only the new contract has, so the contract goes first.
if ! git diff --quiet "$before" "$commit" -- contract; then
  git checkout -q --detach "$commit"
  network/net.sh deploy
fi
if use "$commit"; then
  echo "Trace is now at $commit"
else
  journalctl -u trace -n 30 --no-pager
  use "$before" || die "the previous version didn't start either; see journalctl -u trace"
  die "$commit did not start, so the server is back at $before. A new contract, if there was one, stays."
fi
