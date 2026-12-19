#!/bin/bash
set -euo pipefail
artifact="$RUNNER_TEMP/company"
root="$TMPDIR"
digest=$(sha256sum "$artifact/company.tgz" | cut -d' ' -f1)
worker=$(jq -er .opencodeSha256 "$artifact/manifest.json")
# Exercise the release installer against the PR ref without relaxing its main-only CLI.
run_install() {
  bash -c 'source cloud/bundle/install.sh; install_bundle "$@"' installer \
    "$GITHUB_REF" "$1" "$artifact" "$root/$2" "$GITHUB_SHA" "$3"
}
mv "$artifact/attestation.json" "$root/signature"
if run_install service unsigned "$digest"; then exit 1; fi
test ! -e "$root/unsigned"
mv "$root/signature" "$artifact/attestation.json"
cp "$artifact/manifest.json" "$root/original"
echo ' ' >> "$artifact/manifest.json"
if run_install service mismatch "$digest"; then exit 1; fi
test ! -e "$root/mismatch"
mv "$root/original" "$artifact/manifest.json"
printf '\x00' | dd of="$artifact/company.tgz" bs=1 count=1 conv=notrunc
if run_install service tampered "$digest"; then exit 1; fi
test ! -e "$root/tampered"
printf '\x1f' | dd of="$artifact/company.tgz" bs=1 count=1 conv=notrunc
run_install service release "$digest"
run_install worker worker "$worker"
export XDG_CONFIG_HOME="$root/worker/config"
version=$(NO_COLOR=1 "$root/worker/opencode" --version)
echo "Worker version: $version"
test "$version" = "opencode v$(jq -er .opencode "$artifact/manifest.json")"
jq -e '.update=="disable" and .share=="disabled"' "$XDG_CONFIG_HOME/opencode/opencode.json"
# No network except loopback. Run both starts and the fake services without privileges.
sudo unshare --net -- bash -c '
  set -eu
  ip link set lo up
  exec setpriv --reuid="$1" --regid="$2" --clear-groups --no-new-privs \
    env -i HOME="$3" PATH=/usr/bin:/bin "$3/release/bin/node" cloud/bundle/smoke.mjs "$3/release" "$3/home"
' smoke "$(id -u)" "$(id -g)" "$root"

if [[ -f cloud/worker/provider.json ]]; then
  sudo systemctl mask caddy.service
  sudo apt-get update -qq
  sudo apt-get install -y caddy nftables bubblewrap socat python3-seccomp
  sudo useradd --system --create-home cloud-service
  sudo "$root/release/cloud/worker/install" cloud-service "$root/worker/opencode"
  sudo -Hu cloud-service test ! -x /opt/1ma-worker/opencode
  sudo install -m 0644 cloud/bundle/worker.mjs /opt/worker-smoke.mjs
  sudo -Hu cloud-service "$(command -v node)" /opt/worker-smoke.mjs
  sudo bash cloud/setup/test/smoke.sh actions "$root/release"
else
  echo '::notice::Real OpenCode startup requires the worker package from PR 171'
fi
