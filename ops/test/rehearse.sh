#!/usr/bin/env bash
# The life of a server on a throwaway machine: install, use, back up, lose everything, restore, restart.
# Destroys any Trace on the machine it runs on, so it refuses to start where there is one.
# usage: sudo ops/test/rehearse.sh <git url> <commit>
set -euo pipefail
repo=$1 commit=$2
here=$(cd "$(dirname "$0")/.." && pwd)
[[ $(uname) = Linux && ! -e /opt/trace && ! -e /etc/trace ]] || { echo "error: only for a new, throwaway Linux machine" >&2; exit 1; }
step() { printf '\n==== %s (%ss)\n' "$*" "$SECONDS"; }
# "! command" never stops a script, so each refusal is checked like this.
refused() { if "$@" >/dev/null 2>&1; then echo "SHOULD HAVE FAILED: $*" >&2; exit 1; fi; }
as_trace() { runuser -u trace -- env HOME=/tmp "$@"; }
sample=/opt/trace/network/.fabric/fabric-samples
trap '[ $? = 0 ] || { journalctl -u trace -u caddy -n 40 --no-pager; docker ps -a --format "{{.Names}} {{.Status}}" | cut -c1-90; }' EXIT

step "Install on a new machine"
# A carelessly made machine image: everything open to everyone.
umask 000; chmod 777 /opt
mkdir -p /etc/trace /tmp/outside
# Rehearsals must not send fingerprints to the public timestamp servers.
printf 'PUBLIC_URL=https://localhost\nHOST=127.0.0.1\nPORT=8095\nTRUST_PROXY_HOPS=1\nANCHOR=off\nNODE_NO_WARNINGS=1\n' > /etc/trace/trace.env
"$here/install.sh" --site localhost --repo "$repo" --commit "$commit" --no-firewall > /tmp/install.log 2>&1 || { tail -40 /tmp/install.log; exit 1; }

step "Only the web answers from outside, and default passwords are refused"
ss -ltnH | awk '{print $4}' | grep -vE '^(127\.|\[::1\])' | sort -u | tee /tmp/open || true
refused grep -E ':(7050|7051|7053|7054|8054|8095|9051|9054|944[345]|1[789]054)$' /tmp/open
FABRIC_CA_CLIENT_HOME=/tmp/ca "$sample/bin/fabric-ca-client" enroll -u https://admin:adminpw@localhost:7054 --caname ca-org1 \
  --tls.certfiles "$sample/test-network/organizations/fabric-ca/org1/ca-cert.pem" > /tmp/ca.log 2>&1 || true
grep -o 'Authentication failure' /tmp/ca.log
curl -fsSk https://localhost/api/health; echo
curl -fsSkI https://localhost/ | grep -i strict-transport
refused as_trace cat /opt/trace/network/.fabric/ca-secret
refused as_trace cat "$sample/test-network/organizations/peerOrganizations/org1.trace.test/peers/peer0.org1.trace.test/tls/server.key"
refused as_trace cat "$sample/test-network/organizations/fabric-ca/org1/fabric-ca-server.db"
refused as_trace cat "$sample/test-network/organizations/fabric-ca/org1/fabric-ca-server-config.yaml"
refused as_trace touch /opt/trace/server/index.js
refused as_trace touch /opt/trace/ops/new
refused as_trace mv /opt/trace /opt/moved

step "Use it on the real ledger"
cd /opt/trace/server
as_trace node scripts/seed.js > /tmp/seed.log 2>&1 || { tail -20 /tmp/seed.log; exit 1; }
as_trace node scripts/e2e.js
as_trace node /opt/trace/ops/test/secondStep.js set-up /tmp/phone

step "Back it up"
node "$here/test/fakeOutside.js" /tmp/outside & outside=$!
(cd /tmp && node /opt/trace/ops/make-backup-key.mjs | tail -1 > /tmp/recipient)
printf 'BACKUP_RECIPIENT=%s\nB2_KEY_ID=test-id\nB2_KEY=test-key\nB2_BUCKET_ID=test-bucket\nB2_API=http://127.0.0.1:8099\nPING_URL=http://127.0.0.1:8099/ping\n' "$(cat /tmp/recipient)" > /etc/trace/backup.env
start=$SECONDS; /opt/trace/ops/backup.sh full; echo "paused for under $((SECONDS - start)) s"
/opt/trace/ops/backup.sh hourly
as_trace node /opt/trace/ops/check-ledger.js | tee /tmp/before

step "Problems are reported"
/opt/trace/ops/health.sh || true
DISK_LIMIT=1 CERT_DAYS=800 /opt/trace/ops/health.sh || true
grep -qx '/ping/fail The daily fingerprint needs attention. Sign in as the platform administrator to see why' /tmp/outside/pings.txt
grep -q 'certificates run out' /tmp/outside/pings.txt; grep -q 'The disk is' /tmp/outside/pings.txt
sed -i 's/^B2_KEY=.*/B2_KEY=wrong/' /etc/trace/backup.env
refused /opt/trace/ops/backup.sh hourly
sed -i 's/^B2_KEY=.*/B2_KEY=test-key/' /etc/trace/backup.env
ls -l /tmp/outside
docker stop orderer.trace.test >/dev/null
/opt/trace/ops/health.sh > /tmp/health.log 2>&1 || true
grep 'takes no new records' /tmp/health.log
/opt/trace/network/net.sh up >/dev/null 2>&1
refused grep -c 'SQLite format' /tmp/outside/trace-full-*.age

step "Lose everything"
systemctl stop trace trace-backup-hourly.timer trace-backup-nightly.timer trace-health.timer
docker ps -aq | xargs docker rm -f >/dev/null
docker volume ls -q | grep '^trace_' | xargs docker volume rm >/dev/null
docker images --format '{{.Repository}}' | grep '^dev-peer' | xargs docker rmi -f >/dev/null
mv /opt/trace /opt/lost; mv /var/backups/trace /var/backups/lost

step "Restore from the backup alone"
"$here/install.sh" --site localhost --repo "$repo" --commit "$commit" --no-firewall --for-restore > /tmp/install2.log 2>&1 || { tail -40 /tmp/install2.log; exit 1; }
/opt/trace/ops/restore.sh /tmp/outside/trace-full-*.age /tmp/trace-backup-key.txt /tmp/outside/trace-hourly-*.age
as_trace node /opt/trace/ops/check-ledger.js | diff - /tmp/before && echo "the restored ledger is identical"
refused /opt/trace/ops/restore.sh /tmp/outside/trace-full-*.age /tmp/trace-backup-key.txt
(cd /opt/trace/server && as_trace node scripts/e2e.js)
# Its key and the database come from the same backup, or this would fail.
as_trace node /opt/trace/ops/test/secondStep.js sign-in /tmp/phone
(cd /opt/trace/server && as_trace node scripts/account.js reset-code platform)
refused as_trace node /opt/trace/ops/test/secondStep.js sign-in /tmp/phone

step "Everything comes back when Docker and Trace restart"
systemctl restart docker; systemctl restart trace
for _ in $(seq 1 45); do curl -fsSk https://localhost/api/health && break; sleep 2; done
curl -fsSk https://localhost/api/health >/dev/null

step "Updates: a good one stays, a broken one is undone, and one that is not on main is refused"
git clone -q /opt/trace /tmp/work; git -C /tmp/work checkout -q -B main "$commit"
change() { (cd /tmp/work && eval "$1" && git -c user.name=t -c user.email=t@localhost commit -qam "$1" && git rev-parse HEAD); }
git -C /opt/trace remote set-url origin /tmp/work
at() { git -C /opt/trace rev-parse HEAD; }
good=$(change 'echo "// changed" >> contract/index.js')
/opt/trace/ops/deploy.sh "$good" > /tmp/deploy1.log 2>&1 || { tail -30 /tmp/deploy1.log; exit 1; }
[ "$(at)" = "$good" ]; tail -1 /tmp/deploy1.log
refused as_trace touch /opt/trace/contract/index.js
grep -o 'Sequence: [0-9]*' /tmp/deploy1.log | sort -u | tail -1
broken=$(change 'echo "throw new Error(1)" >> server/app.js')
/opt/trace/ops/deploy.sh "$broken" > /tmp/deploy2.log 2>&1 || true
grep "did not start, so the server is back at $good" /tmp/deploy2.log
[ "$(at)" = "$good" ]; curl -fsSk https://localhost/api/health >/dev/null
git -C /tmp/work checkout -q -b elsewhere; stray=$(change 'echo "// stray" >> server/app.js'); git -C /opt/trace fetch -q origin
/opt/trace/ops/deploy.sh "$stray" > /tmp/deploy3.log 2>&1 || true
grep "is not on main" /tmp/deploy3.log
[ "$(at)" = "$good" ]
as_trace node /opt/trace/ops/check-ledger.js
kill "$outside"
step "All passed"
