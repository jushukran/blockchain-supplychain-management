#!/usr/bin/env bash
# Controls the local two-organisation network: Org1 is the regulator, Org2 is the trade.
set -euo pipefail
cd "$(dirname "$0")"
root=$(cd .. && pwd)
net="$root/network/.fabric/fabric-samples/test-network"
channel=trace
chaincode=trace
export COMPOSE_PROJECT_NAME=trace
ours=(--filter label=com.docker.compose.project=trace)

compose=(docker compose -f compose/compose-test-net.yaml -f compose/docker/docker-compose-test-net.yaml -f compose/compose-ca.yaml)
export DOCKER_SOCK=/var/run/docker.sock

die() { echo "error: $*" >&2; exit 1; }
[ -f "$net/network.sh" ] || die "run network/setup.sh first"
grep -q 'Use network/net.sh' "$net/network.sh" || die "network is not isolated; run network/isolate.sh"

deploy() {
  local version
  version=$(cd "$root/contract" && cat package.json index.js lib/*.js | shasum -a 256 | cut -c1-12)
  (cd "$net" && ./network.sh deployCC -c "$channel" -ccn "$chaincode" -ccp "$root/contract" -ccl javascript -ccv "$version")
}

# After a start the ledger can be read some seconds before it takes new records: the ordering service has to pick a leader.
writable() {
  local metrics
  metrics=$(curl -fsS -m 5 http://127.0.0.1:9443/metrics 2>/dev/null) || return 1
  [[ $metrics == *'consensus_etcdraft_is_leader{channel="trace"} 1'* ]]
}
wait_until_writable() {
  for _ in $(seq 1 60); do writable && return 0; sleep 1; done
  die "the ledger started but takes no new records; see: docker logs orderer.trace.test"
}

case "${1:-}" in
  up)
    grep -q '127.0.0.1:7054' "$net/compose/compose-ca.yaml" || die "the network's ports are open to others; run network/isolate.sh"
    if [ -n "$(docker ps -aq "${ours[@]}")" ]; then
      # Also remakes a container whose settings changed. The ledger is in named volumes, which stay.
      (cd "$net" && "${compose[@]}" up -d)
      wait_until_writable
      exit 0
    fi
    for port in 7050 7051 7053 7054 8054 9051 9054 9443 9444 9445 17054 18054 19054; do
      if lsof -nP -iTCP:"$port" -sTCP:LISTEN >/dev/null 2>&1; then
        die "port $port is in use; is another Fabric network running?"
      fi
    done
    CA_SECRET=$(cat .fabric/ca-secret)
    export CA_SECRET
    (cd "$net" && ./network.sh up createChannel -ca -c "$channel")
    deploy
    wait_until_writable
    ;;
  writable) writable || die "the ledger takes no new records" ;;
  create) (cd "$net" && "${compose[@]}" up --no-start) ;;
  deploy) deploy ;;
  stop)
    # shellcheck disable=SC2046
    docker stop $(docker ps -q "${ours[@]}")
    ;;
  reset)
    [ "${2:-}" = "--delete-ledger" ] || die "this deletes the trace ledger, certificates, wallet and label records; run: net.sh reset --delete-ledger"
    docker ps -aq --filter name='^dev-peer0\.org[12]\.trace\.test-' | xargs docker rm -f
    (cd "$net" && "${compose[@]}" down --volumes)
    git -C "$net" clean -fdxq .
    rm -rf "$root/network/wallet"
    rm -f "$root"/server/data/trace.db*
    ;;
  status)
    docker ps -a --filter name='trace\.test|trace_ca_' --format 'table {{.Names}}\t{{.Status}}' | cut -c1-110
    ;;
  *) echo "usage: net.sh up | create | deploy | stop | status | writable | reset --delete-ledger" >&2; exit 2 ;;
esac
