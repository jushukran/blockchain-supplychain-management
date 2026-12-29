#!/usr/bin/env bash
# Renames everything in our copy of the sample network that Docker shares between projects.
# The stock names collide with any other test-network, and its "down" deletes containers by a shared label.
set -euo pipefail
cd "$(dirname "$0")"
source ./versions.sh
net=.fabric/fabric-samples/test-network

grep -rlE 'example\.com|fabric_test|ca_org|ca_orderer|hyperledger-fabric$|:latest' "$net" \
    --include='*.sh' --include='*.yaml' --include='*.json' --exclude-dir=organizations/peerOrganizations \
  | while read -r f; do
      perl -pi -e "
        s/example\\.com/trace.test/g;
        s/fabric_test/fabric_trace/g;
        s/container_name: ca_/container_name: trace_ca_/g;
        s/service: hyperledger-fabric\$/service: trace-fabric/;
        s/label=service=hyperledger-fabric/label=service=trace-fabric/;
        s{fabric-(peer|orderer):latest}{fabric-\$1:$FABRIC_VERSION};
        s{fabric-ca:latest}{fabric-ca:$FABRIC_CA_VERSION};
      " "$f"
    done

# The stock teardown matches every project's chaincode containers and images. Use network/net.sh.
perl -0pi -e 's/function networkDown\(\) \{\n(?!  fatalln)/function networkDown() {\n  fatalln "Use network\/net.sh"\n/' "$net/network.sh"

# The sample is made for a laptop: published default passwords, and every port open to the network. Docker's ports go
# around a firewall, so they are bound to this machine instead.
secret_file=.fabric/ca-secret
if [ ! -s "$secret_file" ]; then
  (umask 077 && printf 'ca-%s' "$(openssl rand -hex 24)" > "$secret_file")
fi
CA_SECRET=$(cat "$secret_file")
export CA_SECRET
for f in "$net"/compose/compose-test-net.yaml "$net"/compose/compose-ca.yaml; do
  perl -0pi -e '
    s/^(\s+- "?)(\d+:\d+"?)$/${1}127.0.0.1:$2/mg;
    s/^(    container_name: \S+\n)(?!    restart:)/$1    restart: unless-stopped\n    logging: { driver: json-file, options: { max-size: 20m, max-file: "3" } }\n/mg;
    s/fabric-ca-server start -b admin:adminpw -d/fabric-ca-server start/g;
  ' "$f"
done
# Certificates last two years instead of one. ops/health.sh warns 60 days before one runs out.
for org in org1 org2 ordererOrg; do
  perl -pi -e 's/^(\s+pass: )adminpw$/$1$ENV{CA_SECRET}/; s/expiry: 8760h$/expiry: 17520h/' "$net/organizations/fabric-ca/$org/fabric-ca-server-config.yaml"
  chmod 600 "$net/organizations/fabric-ca/$org/fabric-ca-server-config.yaml"
done
# "set -x" would print the secret.
perl -pi -e '
  s/^\s*(\{ )?set -x.*\n//;
  s/(https:\/\/[^:@\s]+:)(?!\$\{CA_SECRET\})[^@\s]+pw\@/$1\${CA_SECRET}@/g;
  s/--id\.secret (?!"\$\{CA_SECRET\}")\S+/--id.secret "\${CA_SECRET}"/g;
' "$net/organizations/fabric-ca/registerEnroll.sh"
if grep -hv '^#' "$net/organizations/fabric-ca/registerEnroll.sh" "$net/compose/compose-ca.yaml" "$net"/organizations/fabric-ca/{org1,org2,ordererOrg}/*.yaml \
    | grep -E 'adminpw|[a-z0-9}]pw(@| |$)' >/dev/null; then
  echo "error: a default password is still in the network's setup files" >&2
  exit 1
fi
