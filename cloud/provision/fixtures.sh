#!/bin/bash
set -euo pipefail
test "$GITHUB_ACTIONS" = true
# Local TLS, Telegram and model for the disposable Actions VM.
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj '/CN=*.setup.example' \
 -addext 'subjectAltName=DNS:*.setup.example,IP:127.0.0.1' \
 -keyout "$TMPDIR/model-key.pem" -out "$TMPDIR/cert.pem" 2>/dev/null
sudo install -m 644 "$TMPDIR/cert.pem" /opt/cert.pem
sudo install -m 644 "$TMPDIR/model-key.pem" /opt/test-key.pem
sudo install -d /run/systemd/system/{1ma-proxy,company,1ma-setup,1ma-health}.service.d
sudo install -m 644 cloud/provision/capabilities.mjs /opt/capabilities.mjs
sudo tee /run/systemd/system/1ma-health.service.d/test.conf >/dev/null <<'UNIT'
[Service]
Environment=NODE_OPTIONS=--import=/opt/capabilities.mjs
UNIT
sudo tee /opt/test-api.mjs >/dev/null <<'JS'
const original = globalThis.fetch;
globalThis.fetch = (url, options) => {
  const local = url.replace("https://api.telegram.org/", "http://127.0.0.1:18431/");
  if (!/^https?:\/\/127\.0\.0\.1:1844?\d+\//.test(local)) throw Error("Unexpected address");
  return original(local, options);
};
JS
sudo tee /run/systemd/system/1ma-proxy.service.d/test.conf >/dev/null <<'UNIT'
[Service]
Environment=NODE_EXTRA_CA_CERTS=/opt/cert.pem
Environment=NODE_OPTIONS=--import=/opt/test-api.mjs
UNIT
sudo tee /run/systemd/system/company.service.d/test.conf >/dev/null <<'UNIT'
[Service]
Environment=E2E_TELEGRAM_API_BASE=http://127.0.0.1:18431
UNIT
sed '/^ tls {/,/^ }/c\ tls /opt/cert.pem /opt/test-key.pem' cloud/setup/Caddyfile | sudo tee /opt/Caddyfile >/dev/null
sudo tee /run/systemd/system/1ma-setup.service.d/test.conf >/dev/null <<'UNIT'
[Service]
ExecStart=
ExecStart=/opt/1ma-model/setup/caddy run --config /opt/Caddyfile
UNIT
