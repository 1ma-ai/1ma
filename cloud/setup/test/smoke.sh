#!/bin/bash
set -euo pipefail
[[ $EUID = 0 && $1 = actions ]]
release=$2
host=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.setup.example
base=/opt/1ma-model
ip netns add company
ip netns add outside
ip link add inside netns company type veth peer name client netns outside
# Documentation-only link between the two network namespaces.
ip -n company address add 192.0.2.1/30 dev inside
ip -n outside address add 192.0.2.2/30 dev client
ip -n company link set lo up
ip -n company link set inside up
ip -n outside link set client up
ip netns exec company nft -D controller=192.0.2.3 -f "$release/cloud/setup/company.nft"
for unit in 1ma-gate@ 1ma-proxy 1ma-setup; do
 dir=/run/systemd/system/$unit.service.d
 mkdir -p "$dir"
 printf '[Service]\nNetworkNamespacePath=/run/netns/company\n' > "$dir/network.conf"
done
SETUP_HOST=$host caddy validate --config "$release/cloud/setup/Caddyfile" --adapter caddyfile
# Local certificate for the offline namespace. No call to a public CA.
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj "/CN=$host" \
 -addext "subjectAltName=DNS:$host,IP:127.0.0.1" -keyout /opt/key.pem -out /opt/cert.pem 2>/dev/null
chmod 0644 /opt/key.pem
install -m 0644 cloud/setup/test/fixture.mjs /opt/
cat >> /run/systemd/system/1ma-proxy.service.d/network.conf <<'UNIT'
Environment=NODE_OPTIONS=--import=/opt/fixture.mjs
Environment=NODE_EXTRA_CA_CERTS=/opt/cert.pem
UNIT
sed '/^ tls {/,/^ }/c\ tls /opt/cert.pem /opt/key.pem' "$release/cloud/setup/Caddyfile" > /opt/Caddyfile
cat >> /run/systemd/system/1ma-setup.service.d/network.conf <<'UNIT'
ExecStart=
ExecStart=/usr/bin/caddy run --config /opt/Caddyfile
UNIT
"$release/cloud/proxy/install" <<JSON
{"company":"Lipa","host":"$host","bot":"42:fixture","policy":{"provider":"Example","endpoint":"https://127.0.0.1:18444/v1/chat/completions","model":"fixture","context":100,"input":2,"output":3,"limit":600}}
JSON
chgrp 1ma-setup /opt/key.pem
chmod 0640 /opt/key.pem
"$base/node" cloud/setup/test/outside.mjs "$host"
