#!/bin/bash
set -euo pipefail
umask 077
cd /opt/company
revision=$1 service_digest=$2 worker_digest=$3
[[ $revision =~ ^[a-f0-9]{40}$ && $service_digest =~ ^[a-f0-9]{64}$ && $worker_digest =~ ^[a-f0-9]{64}$ ]]
install -d -m 755 releases
install -d -m 700 -o cloud-stage -g cloud-stage stage
work=$(mktemp -d releases/.stage-XXXXXXXX)
trap 'rm -rf "$work" stage/service stage/worker' EXIT
for kind in service worker; do
  digest=$service_digest
  if [[ $kind = worker ]]; then digest=$worker_digest; fi
  runuser -u cloud-stage -- env -i HOME=/opt/company/stage PATH=/opt/company/incoming:/usr/bin:/bin \
    bash install.sh "$kind" /opt/company/incoming "/opt/company/stage/$kind" "$revision" "$digest"
  mv "stage/$kind" "$work/"
  chown -hR root:root "$work/$kind"
  chmod -R go-w "$work/$kind"
done
chmod 755 "$work"
chmod -R a+rX "$work/service"
runuser -u cloud-service -- "$work/service/bin/node" "$work/service/manifest.mjs" "$revision"
echo "$worker_digest  $work/worker/opencode" | sha256sum -c -
(
  cd "$work"
  sha256sum service/{bin/node,manifest.mjs,manifest.json} worker/opencode >seal
)
if id 1ma-worker >/dev/null 2>&1; then
  chgrp 1ma-worker "$work/worker" "$work/worker/opencode"
  chmod 750 "$work/worker" "$work/worker/opencode"
fi
if [[ ! -e releases/$service_digest ]]; then
  mv -T "$work" "releases/$service_digest"
else
  cmp "$work/seal" "releases/$service_digest/seal"
fi
