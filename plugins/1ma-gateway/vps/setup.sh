#!/bin/bash
# Sets up the gateway VPS (Ubuntu 24.04, run as root). Inputs come as files in
# the folder given as $1, written there by connect.mjs: frps.crt, frps.key,
# token, domain, frps-policy.py, firewall.sh. Safe to run again.
set -euo pipefail
in="$1"
FRP_VERSION=0.72.0
FRP_SHA256=daf719b32ca2778770bb92955e231a07414d754378b9af328aa2642862479804
FRPS_SHA256=4ad311e0630cf12945041143b926f515458836e896ff93c253d43c98cf304b89
POLICY_PORT=7400
domain="$(cat "$in/domain")"
[[ "$domain" =~ ^[a-z0-9.-]+$ ]] || { echo "bad domain" >&2; exit 1; }

# Key login only: connect.mjs runs this script over the key, so it works.
cat > /etc/ssh/sshd_config.d/00-1ma-gateway.conf <<'CONF'
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin prohibit-password
CONF
sshd -t
systemctl reload-or-restart ssh.service

# Security updates on their own.
export DEBIAN_FRONTEND=noninteractive
apt-get -o DPkg::Lock::Timeout=600 update -q
apt-get -o DPkg::Lock::Timeout=600 install -y -q unattended-upgrades ufw python3 curl
systemctl enable --now unattended-upgrades

# frps, pinned by hash: the archive and the executable; nothing else is run.
if ! echo "$FRPS_SHA256  /usr/local/bin/frps" | sha256sum -c --status - 2>/dev/null; then
  work="$(mktemp -d)"
  curl -fsSL -o "$work/frp.tar.gz" \
    "https://github.com/fatedier/frp/releases/download/v${FRP_VERSION}/frp_${FRP_VERSION}_linux_amd64.tar.gz"
  echo "$FRP_SHA256  $work/frp.tar.gz" | sha256sum -c -
  tar -xzf "$work/frp.tar.gz" -C "$work" --no-same-owner "frp_${FRP_VERSION}_linux_amd64/frps"
  echo "$FRPS_SHA256  $work/frp_${FRP_VERSION}_linux_amd64/frps" | sha256sum -c -
  install -m 755 "$work/frp_${FRP_VERSION}_linux_amd64/frps" /usr/local/bin/frps
  rm -rf "$work"
fi
id frps >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin frps
install -d -m 750 -o root -g frps /etc/frp
install -m 640 -o root -g frps "$in/frps.crt" /etc/frp/frps.crt
install -m 640 -o root -g frps "$in/frps.key" /etc/frp/frps.key
install -m 755 "$in/frps-policy.py" /usr/local/bin/frps-policy
token="$(cat "$in/token")"
[[ "$token" =~ ^[A-Za-z0-9_-]{32,128}$ ]] || { echo "bad token" >&2; exit 1; }
umask 027
cat > /etc/frp/frps.toml <<CONF
bindPort = 7000
vhostHTTPSPort = 443
auth.method = "token"
auth.token = "$token"
transport.tls.force = true
transport.tls.certFile = "/etc/frp/frps.crt"
transport.tls.keyFile = "/etc/frp/frps.key"
log.to = "console"
log.level = "info"
log.disablePrintColor = true

[[httpPlugins]]
name = "policy"
addr = "127.0.0.1:${POLICY_PORT}"
path = "/"
ops = ["NewProxy"]
CONF
chgrp frps /etc/frp/frps.toml
umask 022

cat > /etc/systemd/system/frps-policy.service <<CONF
[Unit]
Description=frps registration policy
[Service]
User=frps
ExecStart=/usr/bin/python3 -I /usr/local/bin/frps-policy ${POLICY_PORT} ${domain}
Restart=always
RestartSec=2
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
CapabilityBoundingSet=
[Install]
WantedBy=multi-user.target
CONF
cat > /etc/systemd/system/frps.service <<'CONF'
[Unit]
Description=frp server for the 1ma webhook gateway
After=network-online.target frps-policy.service
Wants=network-online.target
Requires=frps-policy.service
[Service]
User=frps
ExecStart=/usr/local/bin/frps -c /etc/frp/frps.toml
Restart=always
RestartSec=2
AmbientCapabilities=CAP_NET_BIND_SERVICE
CapabilityBoundingSet=CAP_NET_BIND_SERVICE
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
[Install]
WantedBy=multi-user.target
CONF
systemctl daemon-reload
systemctl enable frps-policy frps
systemctl restart frps-policy frps

# Only SSH, the tunnel's control port and HTTPS come in.
source "$in/firewall.sh"
firewall

sleep 2
systemctl is-active frps-policy
systemctl is-active frps
echo "setup done"
