#!/usr/bin/env bash
# Issues a certificate for one ledger identity. People get sign-ins from the console, or server/scripts/account.js.
# usage: enrol.sh participant|line <PARTICIPANT-ID> [WORKSPACE] | enrol.sh regulator|overseer|public <name> [WORKSPACE]
# Without a workspace it belongs to the original one. "regulator" is a workspace's owner.
set -euo pipefail
cd "$(dirname "$0")"
root=$PWD
net="$root/.fabric/fabric-samples/test-network"
PATH="$root/.fabric/fabric-samples/bin:$PATH"

kind=${1:-}
name=${2:-}
workspace=${3:-}
[ "$kind" != public ] || name=${name:-public}
[[ $name =~ ^[A-Za-z0-9-]+$ ]] || { sed -n 3p "$0" >&2; exit 2; }
[[ -z $workspace || $workspace =~ ^[A-Z0-9][A-Z0-9-]{1,47}$ ]] || { echo "error: bad workspace $workspace" >&2; exit 1; }

participant=
case "$kind" in
  participant) participant=$name; org=org2; msp=Org2MSP; port=8054; attrs="trace.participant=$name:ecert" ;;
  # Lower-case prefix: participant ids are capitals, so the names can't clash.
  line)        participant=$name; name="line-$name"; org=org2; msp=Org2MSP; port=8054
               attrs="trace.participant=$participant:ecert,trace.role=line:ecert" ;;
  regulator|overseer|public) org=org1; msp=Org1MSP; port=7054; attrs="trace.role=$kind:ecert" ;;
  *) sed -n 3p "$0" >&2; exit 2 ;;
esac
dir="$root/wallet/$name"
login="trace-$name"
if [ -n "$workspace" ]; then
  dir="$root/wallet/workspaces/$workspace/$name"
  # A dot can't appear in either part, so two workspaces can't produce the same login.
  login="trace-$workspace.$name"
  attrs="$attrs,trace.workspace=$workspace:ecert"
fi
[ ! -e "$dir/identity.json" ] || { echo "$name already enrolled"; exit 0; }

ca="$net/organizations/fabric-ca/$org/ca-cert.pem"
secret=$(openssl rand -hex 16)
umask 077
mkdir -p "$dir"
admin="$net/organizations/peerOrganizations/$org.trace.test"
ca_client() { fabric-ca-client "$@" --caname "ca-$org" --tls.certfiles "$ca" >/dev/null 2>"$dir/enrol.log"; }
if ! FABRIC_CA_CLIENT_HOME="$admin" ca_client register -u "https://localhost:$port" \
  --id.name "$login" --id.secret "$secret" --id.type client --id.attrs "$attrs"; then
  # Left over from an attempt that stopped before its certificate was saved: give it a new secret and go on.
  grep -q 'already registered' "$dir/enrol.log" || { cat "$dir/enrol.log" >&2; exit 1; }
  FABRIC_CA_CLIENT_HOME="$admin" ca_client identity modify "$login" -u "https://localhost:$port" --secret "$secret" --attrs "$attrs" \
    || { cat "$dir/enrol.log" >&2; exit 1; }
fi
rm -rf "$dir/msp"
FABRIC_CA_CLIENT_HOME="$dir" ca_client enroll -u "https://$login:$secret@localhost:$port" -M "$dir/msp" || { cat "$dir/enrol.log" >&2; exit 1; }

cp "$dir"/msp/signcerts/*.pem "$dir/cert.pem"
cp "$dir"/msp/keystore/*_sk "$dir/key.pem"
rm -rf "$dir/msp" "$dir/enrol.log" "$dir/fabric-ca-client-config.yaml"
# Written last: its presence means the identity is complete.
printf '{"name":"%s","workspace":"%s","participant":"%s","type":"%s","org":"%s","mspId":"%s"}\n' \
  "$name" "$workspace" "$participant" "$kind" "$org" "$msp" > "$dir/identity.json"
echo "enrolled $name ($msp)"
