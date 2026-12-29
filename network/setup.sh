#!/usr/bin/env bash
# Downloads the pinned Fabric samples, binaries and images into network/.fabric.
set -euo pipefail
cd "$(dirname "$0")"
source ./versions.sh
mkdir -p .fabric && cd .fabric

if [ ! -d fabric-samples ]; then
  git clone -q https://github.com/hyperledger/fabric-samples.git
fi
git -C fabric-samples checkout -qf "$SAMPLES_COMMIT"

# Binaries only: the installer's docker step moves the shared hyperledger/*:latest tags,
# which breaks other Fabric projects on the same machine.
if ! fabric-samples/bin/peer version 2>/dev/null | grep -q "v${FABRIC_VERSION}"; then
  curl -fsSL "https://raw.githubusercontent.com/hyperledger/fabric/v${FABRIC_VERSION}/scripts/install-fabric.sh" -o install-fabric.sh
  # Its downloads are named arm64, but it asks for what Linux calls the same processor.
  perl -pi -e 's,s/x86_64/amd64/g,s/x86_64/amd64/g;s/aarch64/arm64/,' install-fabric.sh
  bash install-fabric.sh --fabric-version "$FABRIC_VERSION" --ca-version "$FABRIC_CA_VERSION" binary
  # It reports success even when a download failed.
  fabric-samples/bin/peer version | grep "v${FABRIC_VERSION}" >/dev/null || { echo "error: the Fabric programs did not download" >&2; exit 1; }
fi

pids=()
for image in "peer:$FABRIC_VERSION" "orderer:$FABRIC_VERSION" "ca:$FABRIC_CA_VERSION" nodeenv:2.5; do
  docker pull -q "hyperledger/fabric-$image" & pids+=($!)
done
for pid in "${pids[@]}"; do wait "$pid"; done

../isolate.sh
