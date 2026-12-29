#!/usr/bin/env bash
# Sets Trace up on a new Ubuntu 24.04 server. Safe to run again.
# usage: sudo ops/install.sh --site trace.example.com --repo <git url> --commit <commit> [--for-restore] [--no-firewall]
# --for-restore stops before making a ledger, so that ops/restore.sh can bring one back.
set -euo pipefail
source "$(dirname "$0")/lib.sh"
here=$(cd "$(dirname "$0")" && pwd)
site='' repo='' commit='' restore=no firewall=yes
while [ $# -gt 0 ]; do
  case "$1" in
    --site) site=$2; shift 2 ;;
    --repo) repo=$2; shift 2 ;;
    --commit) commit=$2; shift 2 ;;
    --for-restore) restore=yes; shift ;;
    --no-firewall) firewall=no; shift ;;
    *) sed -n 3,5p "$0" >&2; exit 2 ;;
  esac
done
[[ $site =~ ^[a-z0-9.-]+$ && -n $repo && $commit =~ ^[0-9a-f]{40}$ ]] || { sed -n 3,5p "$0" >&2; exit 2; }

echo "== Packages"
export DEBIAN_FRONTEND=noninteractive
apt-get update -q
apt-get install -yq age curl git gnupg jq lsof openssl sqlite3 ufw unattended-upgrades
command -v docker >/dev/null || apt-get install -yq docker.io docker-compose-v2
systemctl start docker
add_source() { # name, key address, source line
  [ -s "/usr/share/keyrings/$1.gpg" ] || curl -fsSL "$2" | gpg --dearmor -o "/usr/share/keyrings/$1.gpg"
  echo "deb [signed-by=/usr/share/keyrings/$1.gpg] $3" > "/etc/apt/sources.list.d/$1.list"
}
add_source nodesource https://deb.nodesource.com/gpgkey/nodesource.gpg.key 'https://deb.nodesource.com/node_24.x nodistro main'
add_source caddy-stable https://dl.cloudsmith.io/public/caddy/stable/gpg.key 'https://dl.cloudsmith.io/public/caddy/stable/deb/debian any-version main'
apt-get update -q
apt-get install -yq nodejs caddy
/usr/bin/node -e 'process.exit(process.versions.node.split(".")[0] === "24" ? 0 : 1)' || die "Node 24 was not installed"
cat > /etc/apt/apt.conf.d/52trace <<'APT'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
Unattended-Upgrade::Origins-Pattern { "site=deb.nodesource.com"; "site=dl.cloudsmith.io"; };
APT

echo "== The machine"
id trace >/dev/null 2>&1 || useradd --system --home-dir /nonexistent --shell /usr/sbin/nologin trace
if ! swapon --show | grep -q .; then
  fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile >/dev/null && swapon /swapfile
  grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi
if [ "$firewall" = yes ]; then
  # Passwords are only turned off once a key is in place, or nobody could get back in.
  login=${SUDO_USER:-root}
  if [ -s "$(getent passwd "$login" | cut -d: -f6)/.ssh/authorized_keys" ]; then
    printf 'PasswordAuthentication no\nKbdInteractiveAuthentication no\nPermitRootLogin prohibit-password\n' > /etc/ssh/sshd_config.d/00-trace.conf
    sshd -t && systemctl reload ssh
  else
    die "add your SSH key to $login first; without it, turning passwords off would lock you out"
  fi
  ufw default deny incoming >/dev/null
  ufw allow OpenSSH >/dev/null; ufw allow 80/tcp >/dev/null; ufw allow 443/tcp >/dev/null
  ufw --force enable
fi

echo "== Trace"
[ -d "$ROOT/.git" ] || git clone -q "$repo" "$ROOT"
chmod 755 "$ROOT"
git -C "$ROOT" fetch -q origin
git -C "$ROOT" checkout -q --detach "$commit"
(cd "$ROOT/contract" && npm ci --omit=dev --no-audit --no-fund)
(cd "$ROOT/server" && npm ci --omit=dev --no-audit --no-fund)
"$ROOT/network/setup.sh"
protect

echo "== Settings"
install -d -m 755 /etc/trace
install -d -m 700 "$BACKUPS"
[ -e "$ENV_FILE" ] || printf 'PUBLIC_URL=https://%s\nHOST=127.0.0.1\nPORT=8095\nTRUST_PROXY_HOPS=1\nANCHOR=on\nNODE_NO_WARNINGS=1\n' "$site" > "$ENV_FILE"
[ -e "$BACKUP_ENV" ] || install -m 600 "$here/backup.env.example" "$BACKUP_ENV"
sed "s/SITE/$site/" "$here/Caddyfile" > /etc/caddy/Caddyfile
install -m 644 "$here"/systemd/* /etc/systemd/system/
systemctl daemon-reload
systemctl enable -q docker caddy trace trace-backup-hourly.timer trace-backup-nightly.timer trace-health.timer
systemctl reload-or-restart caddy

if [ "$restore" = yes ]; then
  echo "Ready for ops/restore.sh"
  exit 0
fi

echo "== The ledger"
# Fabric's script waits for ever when a container can't start.
timeout 900 "$ROOT/network/net.sh" up || die "the ledger did not start within 15 minutes; see the messages above, and: docker ps -a"
grant
protect
# The original workspace's buyer identity also reads the ledger for the daily fingerprint.
as_trace "$ROOT/network/enrol.sh" public
systemctl restart trace
wait_for_trace || { journalctl -u trace -n 30 --no-pager; die "Trace did not start"; }
systemctl start trace-backup-hourly.timer trace-backup-nightly.timer trace-health.timer
echo "Trace is running at https://$site"
