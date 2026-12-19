#!/bin/bash
# Run this trusted installer from the controller checkout, never from the archive.
set -euo pipefail
install_bundle() (
  umask 077
  local ref=$1 kind=$2 artifact=$3 dest=$4 revision=$5 digest=$6
  [[ $EUID != 0 && $(uname -sm) == 'Linux x86_64' ]]
  [[ $revision =~ ^[0-9a-f]{40}$ && $digest =~ ^[0-9a-f]{64}$ ]]
  [[ ! -e $dest && ! -L $dest ]]
  local staging subject
  case "$kind" in
    service) subject=company.tgz ;;
    worker) subject=opencode ;;
    *) exit 64 ;;
  esac
  staging=$(mktemp -d -- "$(dirname -- "$dest")/.company.XXXXXXXX")
  trap 'rm -rf -- "$staging"' EXIT
  cp -- "$artifact/$subject" "$staging/$subject"
  echo "$digest  $staging/$subject" | sha256sum -c -
  gh attestation verify "$staging/$subject" --bundle "$artifact/attestation.json" \
    --repo 1ma-ai/1ma --signer-workflow 1ma-ai/1ma/.github/workflows/ci.yml \
    --source-ref "$ref" --source-digest "$revision" --deny-self-hosted-runners
  mkdir "$staging/release"
  if [[ $kind == worker ]]; then
    install -m 700 "$staging/opencode" "$staging/release/opencode"
    mkdir -p "$staging/release/config/opencode"
    echo '{"update":"disable","share":"disabled"}' > "$staging/release/config/opencode/opencode.json"
  else
    tar --no-same-owner -xzf "$staging/company.tgz" -C "$staging/release"
    cmp "$artifact/manifest.json" "$staging/release/manifest.json"
    "$staging/release/bin/node" "$staging/release/manifest.mjs" "$revision"
  fi
  mv -T -- "$staging/release" "$dest"
)
if [[ ${BASH_SOURCE[0]} == "$0" ]]; then
  install_bundle refs/heads/main "$@"
fi
