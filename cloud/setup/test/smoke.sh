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
SETUP_HOST=$host "$release/cloud/setup/caddy" validate --config "$release/cloud/setup/Caddyfile" --adapter caddyfile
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
ExecStart=/opt/1ma-model/setup/caddy run --config /opt/Caddyfile
UNIT
"$release/cloud/proxy/install" <<JSON
{"company":"Lipa","host":"$host","bot":"42:fixture","policy":{"provider":"Example","endpoint":"https://127.0.0.1:18444/v1/chat/completions","model":"fixture","context":32768,"input":2,"output":3,"limit":99204}}
JSON
chgrp 1ma-setup /opt/key.pem
chmod 0640 /opt/key.pem
runtime=/opt/turn-test
home=/var/lib/turn-test
install -d -m 0700 -o cloud-service -g cloud-service "$home"
cp -a "$release" "$runtime"
chown -R root:cloud-service "$runtime"
chmod -R g+rX "$runtime"
cp --parents cloud/proxy/test/turn.mjs e2e/lib/servers.mjs "$runtime/"
cd "$runtime"
as_service=(runuser -u cloud-service -- env -i HOME="$home" PATH=/usr/bin:/bin "$runtime/bin/node")
unshare --net -- bash -ec 'ip link set lo up; exec "$@"' bootstrap "${as_service[@]}" service.mjs bootstrap "$home"
ip netns exec company "${as_service[@]}" cloud/proxy/test/turn.mjs "$runtime" "$home" > /opt/turn.log 2>&1 &
turn=$!
trap 'kill "$turn" 2>/dev/null || true' EXIT
for i in {1..160}; do
  if [[ -e $home/ready ]]; then break; fi
  if ! kill -0 "$turn" 2>/dev/null; then
    grep -Eo '([[:alpha:]]+Error|EADDRINUSE|ECONNREFUSED|ENOENT|EACCES|service.mjs:[0-9]+|launcher exited during startup)' /opt/turn.log | sort -u || true
    exit 1
  fi
  sleep 1
done
test -e "$home/ready"
echo "Server started with installed worker profile"
cd - >/dev/null
"$base/node" cloud/setup/test/outside.mjs "$host"
touch "$home/connected"
if ! wait "$turn"; then
  journalctl --no-pager -u 1ma-proxy -u '1ma-gate@*' -u 1ma-setup | grep -E 'Model service failure|Failed to start|Failed with result' || true
  grep -E '^Error: Turn [12] failed\. Events ' /opt/turn.log || true
  grep -Eo 'Worker protocol or launch failed|[[:alpha:]]+Error:|session/[a-z_]+|401 Unauthorized|invalid model' /opt/turn.log | sort -u || true
  wc -l /var/lib/1ma-proxy/{calls,tool} || true
  echo "Company turn failed"
  exit 1
fi
trap - EXIT
if grep -aFrl 'fixture-vendor-never-disclose' "$home" /var/lib/1ma-worker /opt/turn.log; then
  echo "Vendor sentinel leaked to a task, tool output, worker state or log"
  exit 1
fi
ip netns exec company "$base/node" cloud/proxy/test/audit.mjs
echo "Pinned OpenCode completed a tool call and resumed after server restart"
