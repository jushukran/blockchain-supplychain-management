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
