#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
server=$RUNNER_TEMP/server
out=$RUNNER_TEMP/company
root=$RUNNER_TEMP/payload
mkdir -p "$out" "$root/bin"
version=2.6.4
checksum=df2551f1e95cb7f2a2582643303693faf09d0cda16689d5f9f7b1ff380bdd170
archive=$RUNNER_TEMP/opencode.tar.gz
curl -fsSL "https://github.com/anomalyco/opencode/releases/download/v$version/opencode-linux-x64.tar.gz" -o "$archive"
echo "$checksum  $archive" | sha256sum -c -
tar -xzf "$archive" -O opencode > "$out/opencode"
chmod 755 "$out/opencode"
install -m755 "$(command -v node)" "$root/bin/"
cp manifest.mjs policy.mjs provider.mjs service.mjs "$root/"
mkdir -p "$root/cloud/"{proxy,setup}
cp ../proxy/{*.mjs,*.service,install} "$root/cloud/proxy/"
cp ../setup/{*.mjs,*.service,*.socket,*.nft,gate,Caddyfile} "$root/cloud/setup/"
if [[ -f ../worker/provider.json ]]; then
  mkdir -p "$root/cloud/worker"
  cp ../worker/{install,refresh-bwrap,*.py,provider.json,proxy.json,1ma-worker.apparmor} "$root/cloud/worker/"
fi
echo '{"name":"company-server","private":true}' > "$root/package.json"
packages=("$server"/1ma-server-*.tgz)
test "${#packages[@]}" = 1
npm install --prefix "$root" --no-audit --no-fund --omit=dev --no-save "${packages[0]}"
node pack.mjs "$root" "$server/1ma-provenance.json" "${packages[0]}" "$version" "$checksum" "$out/opencode"
cp "$root/manifest.json" "$out/"
tar -C "$root" -cf - . | gzip -1 > "$out/company.tgz"
(cd "$out" && sha256sum company.tgz)
