# shellcheck shell=bash disable=SC2034
# Shared by the scripts here. Everything runs from one folder, whose code belongs to root and whose data belongs to "trace".
ROOT=/opt/trace
ENV_FILE=/etc/trace/trace.env
BACKUP_ENV=/etc/trace/backup.env
BACKUPS=/var/backups/trace
SAMPLE=$ROOT/network/.fabric/fabric-samples/test-network
VOLUMES=(orderer.trace.test peer0.org1.trace.test peer0.org2.trace.test)

die() { echo "error: $*" >&2; exit 1; }
[ "$(id -u)" = 0 ] || die "run this with sudo"
# The system's npm cache and git settings, not those of whoever used sudo.
export HOME=/root

as_trace() { runuser -u trace -- env HOME=/tmp "$@"; }
health() { curl -fsS -m 20 http://127.0.0.1:8095/api/health; }
wait_for_trace() {
  for _ in $(seq 1 45); do health >/dev/null 2>&1 && return 0; sleep 2; done
  return 1
}

# Trace may use the certificate authorities' registrar, to add businesses, and must read the nodes' public certificates.
# It gets no node's private key.
grant() {
  local org home
  mkdir -p "$ROOT/network/wallet" "$ROOT/server/data"
  chown -R trace:trace "$ROOT/network/wallet" "$ROOT/server/data"
  chmod 700 "$ROOT/network/wallet" "$ROOT/server/data"
  # Password hashes and the authorities' own keys. Only their public certificates are for others.
  for org in org1 org2 ordererOrg; do
    chmod -R go-rwx "$SAMPLE/organizations/fabric-ca/$org"
    chmod go+x "$SAMPLE/organizations/fabric-ca/$org"
  done
  chmod o+x "$SAMPLE/organizations/peerOrganizations"
  for org in org1 org2; do
    home=$SAMPLE/organizations/peerOrganizations/$org.trace.test
    chgrp -R trace "$home/msp" "$home/fabric-ca-client-config.yaml"
    chmod -R g+rX "$home/msp" "$home/fabric-ca-client-config.yaml"
    chmod o+x "$home" "$home/peers" "$home/peers/peer0.$org.trace.test" "$home/peers/peer0.$org.trace.test/tls"
    chmod o+r "$home/peers/peer0.$org.trace.test/tls/ca.crt" "$SAMPLE/organizations/fabric-ca/$org/ca-cert.pem"
  done
  chown root:root "$ROOT/network/.fabric/ca-secret"
  chmod 600 "$ROOT/network/.fabric/ca-secret"
}
