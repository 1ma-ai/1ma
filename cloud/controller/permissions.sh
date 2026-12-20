#!/bin/bash
set -euo pipefail
test "$GITHUB_ACTIONS" = true
trap 'echo "Controller check failed at line $LINENO" >&2' ERR
test -x cloud/controller/start
if grep -E 'systemctl|sudo ' cloud/controller/install; then exit 1; fi
app=/opt/1ma-control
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
  ! sudo -u cloud-agent test -w "$app/cloud/controller/main.mjs" &&
  ! sudo -u cloud-agent test -w "$app/start" &&
  ! sudo -u cloud-agent test -w "$app/bin/node" &&
  ! sudo -u cloud-agent test -w "$app/bin/gh"
}
if verify; then exit 1; fi
checkout=/root/control-checkout
sudo install -d -m 700 "$checkout"
sudo cp -R cloud "$checkout/"
sudo chmod -R go-w "$checkout/cloud"
install_controller() {
 sudo "$checkout/cloud/controller/install" 127.0.0.1 cloud-agent /var/lib/cloud-agent/1ma "$@"
}
# Hosted Ubuntu images make /opt world-writable. Exercise the refusal before
# securing that directory on this disposable VM, without changing its contents.
stat -c '%n %U %a' /opt
if sudo -u cloud-agent test -w /opt; then
  if install_controller </dev/null >"$TMPDIR/opt" 2>&1; then exit 1; fi
  grep -F 'Unsafe path /opt.' "$TMPDIR/opt"
  sudo chmod go-w /opt
fi
# Neither an agent-owned checkout nor a single replaceable source is safe.
for path in "$checkout" "$checkout/cloud/provision/vm.mjs"; do
  sudo chown cloud-agent "$path"
  if install_controller /missing </dev/null >"$TMPDIR/source" 2>&1; then exit 1; fi
  grep -F "Unsafe path $path." "$TMPDIR/source" || { cat "$TMPDIR/source"; exit 1; }
  sudo chown root "$path"
done
sudo chmod g+w "$checkout/cloud/controller/start"
if install_controller /missing </dev/null >"$TMPDIR/source" 2>&1; then exit 1; fi
grep -F "Unsafe path $checkout/cloud/controller/start." "$TMPDIR/source"
sudo chmod g-w "$checkout/cloud/controller/start"
# Reject even a real Node binary if agents can replace it or its parent.
unsafe=/opt/unsafe-node
sudo install -d -m 755 "$unsafe"
sudo install -m 755 -o cloud-agent "$(command -v node)" "$unsafe/node"
for path in "$unsafe/node" "$unsafe"; do
  sudo chown root "$unsafe/node"
  sudo chown cloud-agent "$path"
  if install_controller "$unsafe/node" </dev/null >"$TMPDIR/unsafe" 2>&1; then exit 1; fi
  grep -F "Unsafe path $path." "$TMPDIR/unsafe" || { cat "$TMPDIR/unsafe"; exit 1; }
done
# No supplied binaries on first install. This also verifies both pinned downloads.
install_controller <<< 'HOSTING_SENTINEL'
token=$(sudo -u cloud-agent cat /var/lib/cloud-agent/token)
test -n "$token"
install_controller "$app/bin/node" "$app/bin/gh" </dev/null
test "$token" = "$(sudo -u cloud-agent cat /var/lib/cloud-agent/token)"
test "$(sudo -u cloud-agent cat /var/lib/cloud-agent/url)" = http://127.0.0.1:18442
check_list() {
  curl --retry 12 --retry-connrefused --retry-delay 1 -fsS -H "Authorization: Bearer $token" -H 'Content-Type: application/json' --data '{"op":"list"}' http://127.0.0.1:18442/v1 | grep -Fx '{"companies":[],"freeTokens":0}'
}
listener() {
  sudo ss -H -ltnp 'sport = :18442' | sed -nE 's/.*pid=([0-9]+),.*/\1/p'
}
check_list
verify
pid=$(listener)
test -n "$pid"
test "$(sudo readlink "/proc/$pid/exe")" = "$app/bin/node"
test "$(ps -p "$pid" -o user:30= | xargs)" = 1ma-control
rss=$(ps -p "$pid" -o rss=)
echo "Idle controller RSS in KiB $rss"
test "$rss" -lt 80000
sudo grep -q '"cap":5' "$root/config.json"
sudo grep -q HOSTING_SENTINEL "$root/hosting"
sudo kill -KILL "$pid"
check_list
replacement=$(listener)
test -n "$replacement"
test "$replacement" != "$pid"
test "$(sudo readlink "/proc/$replacement/exe")" = "$app/bin/node"
test "$(ps -p "$replacement" -o user:30= | xargs)" = 1ma-control
sudo "$app/start" stop
test -z "$(listener)"
# A broken configuration prevents listen(). Installing must fail at the final probe.
sudo sed -i 's/"cap":5/"cap":0/' "$root/config.json"
if install_controller "$app/bin/node" "$app/bin/gh" </dev/null >"$TMPDIR/health" 2>&1; then exit 1; fi
grep -F 'Controller did not answer the authenticated list request' "$TMPDIR/health" || { cat "$TMPDIR/health"; exit 1; }
test -z "$(listener)"
