#!/bin/sh
# One-time server setup (Ubuntu 24.04), run as root from the repository root:
#   sudo sh deploy/setup.sh
set -eu
cd "$(dirname "$0")/.."

if ! command -v docker >/dev/null; then
  echo "Installing Docker…"
  curl -fsSL https://get.docker.com | sh
fi

# Folder for checkouts, at the same path inside the worker and on the server.
mkdir -p /srv/ontenure/work /srv/ontenure/backups /srv/ontenure/secrets
chown 1000:1000 /srv/ontenure/work /srv/ontenure/secrets  # the image's "node" user
chmod 700 /srv/ontenure/work /srv/ontenure/backups /srv/ontenure/secrets

# The coding agent's sandbox (bubblewrap) needs unprivileged user namespaces. Ubuntu 24.04
# limits them by default for unconfined programs such as the worker; allow them.
cat > /etc/sysctl.d/60-ontenure-userns.conf <<SYSCTL
kernel.unprivileged_userns_clone = 1
kernel.apparmor_restrict_unprivileged_userns = 0
SYSCTL
sysctl --system >/dev/null 2>&1 || true

# The work containers' network: internet only (see firewall.sh).
docker network inspect aiw-work >/dev/null 2>&1 || docker network create \
  --driver bridge --subnet 172.30.0.0/24 \
  -o com.docker.network.bridge.name=aiw-work \
  -o com.docker.network.bridge.enable_icc=false \
  aiw-work
sh deploy/firewall.sh

cat > /etc/systemd/system/ontenure-firewall.service <<UNIT
[Unit]
Description=Ontenure work container firewall
After=docker.service
Requires=docker.service

[Service]
Type=oneshot
ExecStart=/bin/sh $(pwd)/deploy/firewall.sh

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable ontenure-firewall.service

# The server's own firewall: SSH only. Everything else comes in through the Cloudflare Tunnel.
if command -v ufw >/dev/null; then
  ufw default deny incoming
  ufw default allow outgoing
  ufw allow OpenSSH
  ufw --force enable
fi

[ -f deploy/.env ] || { cp deploy/.env.example deploy/.env; chmod 600 deploy/.env; }
echo "DOCKER_GID is $(getent group docker | cut -d: -f3): put it in deploy/.env."
echo "Next: fill in deploy/.env, then: docker compose -f deploy/docker-compose.yml --env-file deploy/.env up -d --build"
