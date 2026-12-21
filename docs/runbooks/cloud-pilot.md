# 1ma Cloud · пробная компания

## Владельцу

Сначала согласуйте с агентом цены. Для проверки берите выдуманные данные. Пароли и ключи в чат не отправляйте.

1. Зарегистрируйтесь в [Hetzner Console](https://console.hetzner.com/). Нажмите **New project**. Для проверки нужен отдельный проект.
2. В нём откройте [Storage Boxes → Create Storage Box](https://docs.hetzner.com/storage/storage-box/getting-started/creating-a-storage-box/). Выберите Германию, задайте пароль и сохраните его. Включите **SSH Support** и **External Reachability**. Сразу после заказа откройте [Snapshots → Enable automatic snapshots](https://docs.hetzner.com/storage/storage-box/getting-started/creating-snapshots/), выберите каждый день и нажмите **Save**. Сообщите агенту номер хранилища и имя пользователя.
3. В том же проекте откройте **DNS** и добавьте отдельный свободный домен целиком как **Primary**. Часть домена не подойдёт. У продавца домена замените серверы имён на [указанные Hetzner](https://docs.hetzner.com/networking/dns/getting-started/delegate-to-hetzner/). Сообщите домен агенту.
4. [Security → API tokens → Generate API token](https://docs.hetzner.com/cloud/api/getting-started/generating-api-token/) → **Read & Write**. Сохраните ключ Hetzner сразу, его покажут один раз.
5. У выбранного поставщика модели откройте счёт, пополните его на согласованную сумму и нажмите **API keys → Create**. Ключ введите позже на странице из личного сообщения бота.
6. В Telegram отправьте **/newbot** проверенному **@BotFather**, задайте имя и адрес бота. Вставьте полученный ключ в закрытую форму 1ma. Для второй компании повторите этот шаг.
7. В отдельной учётной записи GitHub [создайте ключ](https://github.com/settings/tokens/new) с правами `repo`, `read:org`, `gist`. Он нужен для загрузки сборки.

Попросите администратора проверить две вещи до установки. Папки `/opt/1ma-control` и `/var/lib/1ma-control` должны пережить пересоздание среды. При каждой загрузке должна запускаться команда `/opt/1ma-control/start`.

Агент заполнит блок ниже. Вставьте готовый блок один раз в Bash от имени root. По запросу введите ключ Hetzner, ключ GitHub и пароль хранилища. Ввод скрыт. Дождитесь «Готово».

```bash
(
set -euo pipefail
set +x
umask 077
sha='<approved-sha>'
ip='<egress-ipv4>'
box='<box-user>'
host="$box.your-storagebox.de"
pin='ssh-ed25519 <verified-base64>'
state=/var/lib/1ma-control
root=/opt/1ma-control
cd "$(mktemp -d /root/control.XXXXXXXX)"
git clone --no-checkout https://github.com/1ma-ai/1ma.git .
git checkout --detach "$sha"
test "$(git rev-parse HEAD)" = "$sha"
test ! -e "$state/config.json"
install -d -m 700 "$state"
cat >"$state/config.json" <<'JSON'
{"address":"<egress-ipv4>","cap":5,"template":"v1","settings":{},"canary":"test-a",
 "zone":"<domain>","storage":{"id":<box-id>,"hostKey":"ssh-ed25519 <verified-base64>"},
 "policy":{"provider":"<provider>","endpoint":"<https-chat-url>","model":"<model>",
 "context":<context>,"input":<input>,"output":<output>,"limit":<limit>}}
JSON
cloud/controller/install "$ip" '<service-user>' '<absolute-cli-path>' </dev/tty
controller_user() { runuser -u 1ma-control -- env -i HOME="$state" PATH="$root/bin:/usr/bin:/bin" "$@"; }
read -rsp 'GitHub token: ' token </dev/tty
echo
printf '%s\n' "$token" | controller_user gh auth login --hostname github.com --with-token
unset token
printf '[%s]:23 %s\n' "$host" "$pin" >box.hosts
sshbox=(ssh -F /dev/null -p 23 -o StrictHostKeyChecking=yes -o GlobalKnownHostsFile=/dev/null
        -o UserKnownHostsFile="$PWD/box.hosts" -o IdentityAgent=none)
"${sshbox[@]}" -o PreferredAuthentications=password "$box@$host" install-ssh-key <"$state/storage-key.pub"
"${sshbox[@]}" -o BatchMode=yes -o IdentitiesOnly=yes -i "$state/storage-key" "$box@$host" ls
"$root/start" stop
setsid -f "$root/start" </dev/null >>"$root/controller.log" 2>&1
cd "$state"
controller_user node "$root/cloud/controller/health.mjs"
echo 'Готово'
)
```

## Agent checklist

Use an owner task. Commands below follow `1ma cloud`. Keep evidence private.

- Before purchase, check EUR pricing, project limits and [outbound port 465](https://docs.hetzner.com/cloud/servers/faq/). Tell the owner email is blocked by default. Request an exception after a month and the first paid invoice. Leave live mail pending until it works.
- Verify [controller prerequisites](../../cloud/controller/README.md), the owner plugin and DNS delegation. Fill every placeholder using a green main SHA, the numeric box ID, the port 23 Ed25519 key from `ssh-keyscan` checked against [Hetzner's fingerprint](https://docs.hetzner.com/storage/storage-box/general/), and the [model policy](../../cloud/proxy/README.md) with rates per token and monthly cap in nanodollars. Check `list` after restart.
- **1.** Right after merge, `promote <run-id>` from a successful main push with `company-linux-x64`. Verify the SHA. Run [`token-prepare`, the secret form and `token-add`](../../plugins/1ma-cloud/README.md). Get the responsible person's phone and owner approval at the `status test-a` price. Time `create test-a <id> <cents> <phone>` to the first useful Telegram reply (≤15 minutes). Pass the code from status only through the owner. The responsible person sends it privately, shares their own contact and enters the key via the bot link.
- **2.** Three staff added via `/add` try private messages and a mention in an approved group. An outsider in private can only request access. Use a test mailbox via the connector form. Expect no mail before confirmation and one delivery after. Have the responsible person approve an overnight task, turn computers off and verify delivery. Check a failed task alerts them privately.
- **3.** Repeat setup for `test-b` with its own bot and a second model (administrator replaces only the policy and restarts the controller before creation). Plant a private marker in B. Ask A for B's marker and its own key. Neither may appear in replies or diagnostics. Compare both models on the same few tasks. Record two numbers per run, used MiB from `free -m` in the worker and the vendor's charge for that run.
- **4.** Check the nightly copy and a box snapshot. Save a marker, run `backup-now test-a`, note its full ID from `snapshots test-a`, then erase the marker. With approval for the data loss, `recover-data test-a <id>`. If the responsible person changed, get the owner's instruction and run `change-responsible` before the owner-approved `resume`. Verify staff via `/people`, the marker is back and old buttons do nothing. Promote the next green build and `rollout`. Verify test-a goes first and both bots answer.
- **6.** Enable [push and the on-call routine](../../plugins/1ma-cloud/README.md#watch-and-repair). With permission power off test-a in Hetzner. Expect a push and routine event within five minutes, with no messages or keys. Power on, check a new green status, recovery notice and Telegram reply.
- **CI only.** The company VM job injects a broken release, kills a process and breaks a managed setting. Verify rollback, restart and repair there. No live operation injects these faults. Use CI for raw log checks too.
- With separate deletion approval, `delete test-b`. After seven days from shutdown check final removal, including VM, IPv4, DNS, sub-account and backup directory.
- **Gate C requires a tested private controller backup.** Before real data, restore a consistent encrypted copy of `/var/lib/1ma-control` in isolation. Verify the database, keys and ability to read a test copy without starting a second controller. Also meet the [pilot gates](../plan/2026-12-19-1ma-cloud-ready-bots.md#gates).

**Lost server** — never run `delete`. It eventually removes the backups. The off-server copy survives the loss. Keep the controller state and involve a developer agent for [manual recovery](../../cloud/backup/README.md#offline-restore-primitive).
