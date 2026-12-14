#!/bin/sh
# Keep work containers (network aiw-work, 172.30.0.0/24) on the internet only: no access to
# this server's own services, private networks, or the cloud metadata address. Docker reads
# the DOCKER-USER chain before its own rules. Idempotent; setup.sh runs it, and the
# ontenure-firewall systemd unit runs it again at boot.
set -eu
WORK_NET=172.30.0.0/24

iptables -N ONTENURE-WORK 2>/dev/null || iptables -F ONTENURE-WORK
# Replies to connections the container opened.
iptables -A ONTENURE-WORK -m conntrack --ctstate RELATED,ESTABLISHED -j RETURN
for blocked in 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 100.64.0.0/10 169.254.0.0/16 127.0.0.0/8 224.0.0.0/4; do
  iptables -A ONTENURE-WORK -d "$blocked" -j DROP
done
iptables -A ONTENURE-WORK -j RETURN

iptables -C DOCKER-USER -s "$WORK_NET" -j ONTENURE-WORK 2>/dev/null \
  || iptables -I DOCKER-USER -s "$WORK_NET" -j ONTENURE-WORK
# The server itself (its published ports, SSH, the Docker host) through the bridge.
iptables -C INPUT -i aiw-work -j DROP 2>/dev/null || iptables -I INPUT -i aiw-work -j DROP
# Name lookups: allow DNS to public resolvers only (set in the work containers by Docker).
echo "firewall: work network $WORK_NET limited to the internet"
