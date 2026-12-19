#!/bin/bash
set -euo pipefail
test "$GITHUB_ACTIONS" = true
root=/var/lib/1ma-control
sudo useradd --user-group --system --no-create-home --shell /usr/sbin/nologin cloud-agent
cat > "$TMPDIR/1ma" <<'SH'
#!/bin/bash
set -euo pipefail
[[ $(id -un) = cloud-agent && "$1 $2 $3 $4" = 'plugin config 1ma-cloud set' ]]
umask 077
printf '%s' "$6" > "$(dirname "$0")/$5"
SH
sudo install -d -m 700 -o cloud-agent /var/lib/cloud-agent
sudo install -m 755 "$TMPDIR/1ma" /var/lib/cloud-agent/1ma
verify() {
  sudo test -f "$root/orders.db" &&
  sudo test -s "$root/hosting" &&
  sudo test -s "$root/operator" &&
  ! sudo -u cloud-agent test -r "$root/hosting" &&
  ! sudo -u cloud-agent test -r "$root/operator" &&
  ! sudo -u cloud-agent test -r "$root/orders.db" &&
  ! sudo -u cloud-agent test -w "$root/config.json" &&
  ! sudo -u cloud-agent test -w "$root" &&
  ! sudo -u cloud-agent test -w /opt/1ma-control/cloud/controller/main.mjs
}
if verify; then exit 1; fi
install_controller() {
 sudo cloud/controller/install 127.0.0.1 cloud-agent /var/lib/cloud-agent/1ma "$(command -v node)" "$(command -v gh)"
}
install_controller <<< 'HOSTING_SENTINEL'
token=$(sudo -u cloud-agent cat /var/lib/cloud-agent/token)
test -n "$token"
install_controller </dev/null
test "$token" = "$(sudo -u cloud-agent cat /var/lib/cloud-agent/token)"
test "$(sudo -u cloud-agent cat /var/lib/cloud-agent/url)" = http://127.0.0.1:18442
curl --retry 8 --retry-connrefused --retry-delay 1 -fsS -H "Authorization: Bearer $token" -H 'Content-Type: application/json' --data '{"op":"list"}' http://127.0.0.1:18442/v1 | grep -Fx '[]'
verify
pid=$(systemctl show -p MainPID --value 1ma-control)
test "$(ps -p "$pid" -o user:30= | xargs)" = 1ma-control
rss=$(ps -p "$pid" -o rss=)
echo "Idle controller RSS in KiB $rss"
test "$rss" -lt 80000
sudo grep -q '"cap":5' "$root/config.json"
sudo grep -q HOSTING_SENTINEL "$root/hosting"
sudo systemctl stop 1ma-control
