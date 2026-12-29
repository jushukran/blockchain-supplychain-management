#!/usr/bin/env bash
# Issues a certificate for one ledger identity. People get sign-ins with server/scripts/account.js.
# usage: enrol.sh participant <PARTICIPANT-ID> | enrol.sh line <PARTICIPANT-ID> | enrol.sh regulator <name> | enrol.sh public
set -euo pipefail
cd "$(dirname "$0")"
root=$PWD
net="$root/.fabric/fabric-samples/test-network"
PATH="$root/.fabric/fabric-samples/bin:$PATH"

participant=
case "${1:-}" in
  participant) name=${2:?participant id}; participant=$name; org=org2; msp=Org2MSP; port=8054; attrs="trace.participant=$name:ecert" ;;
  # Lower-case prefix: participant ids are capitals, so the names can't clash.
  line)        participant=${2:?participant id}; name="line-$participant"; org=org2; msp=Org2MSP; port=8054
               attrs="trace.participant=$participant:ecert,trace.role=line:ecert" ;;
  regulator)   name=${2:?name};           org=org1; msp=Org1MSP; port=7054; attrs="trace.role=regulator:ecert" ;;
  public)      name=public;               org=org1; msp=Org1MSP; port=7054; attrs="trace.role=public:ecert" ;;
  *) sed -n 3p "$0" >&2; exit 2 ;;
esac
[[ $name =~ ^[A-Za-z0-9-]+$ ]] || { echo "error: bad name $name" >&2; exit 1; }
dir="$root/wallet/$name"
[ ! -e "$dir/identity.json" ] || { echo "$name already enrolled"; exit 0; }

ca="$net/organizations/fabric-ca/$org/ca-cert.pem"
secret=$(openssl rand -hex 16)
umask 077
mkdir -p "$dir"
FABRIC_CA_CLIENT_HOME="$net/organizations/peerOrganizations/$org.trace.test" fabric-ca-client register \
  --caname "ca-$org" -u "https://localhost:$port" --tls.certfiles "$ca" \
  --id.name "trace-$name" --id.secret "$secret" --id.type client --id.attrs "$attrs" >/dev/null 2>"$dir/enrol.log" \
  || { cat "$dir/enrol.log" >&2; exit 1; }
FABRIC_CA_CLIENT_HOME="$dir" fabric-ca-client enroll -u "https://trace-$name:$secret@localhost:$port" \
  --caname "ca-$org" --tls.certfiles "$ca" -M "$dir/msp" >/dev/null 2>"$dir/enrol.log" \
  || { cat "$dir/enrol.log" >&2; exit 1; }

cp "$dir"/msp/signcerts/*.pem "$dir/cert.pem"
cp "$dir"/msp/keystore/*_sk "$dir/key.pem"
printf '{"name":"%s","participant":"%s","type":"%s","org":"%s","mspId":"%s"}\n' \
  "$name" "$participant" "$1" "$org" "$msp" > "$dir/identity.json"
rm -rf "$dir/msp" "$dir/enrol.log" "$dir/fabric-ca-client-config.yaml"
echo "enrolled $name ($msp)"
