# 1ma на айфоне: Mac и Linux через Tailscale

30.11.2026. Владелец открывает с айфона треды обоих серверов 1ma (Mac и
Linux) и переключается между ними. Своего айфонного приложения у 1ma пока нет
(нужен аккаунт разработчика Apple, он будет после регистрации компании), а
облако bb в 1ma выключено (план этапа 2 ребрендинга). Поэтому так:

- **Приложение:** мобильное приложение bb из TestFlight. Оно ничего не
  запускает само: открывает интерфейс сервера, к которому подключено, и внутри
  будет 1ma. Сохраняет несколько серверов и переключается между ними (режим
  Direct: любой адрес `https://`, который видит телефон).
- **Сеть:** Tailscale, закрытая сеть только из устройств владельца. Каждый
  сервер 1ma получает в ней адрес `https://<машина>.<сеть>.ts.net` через
  Tailscale Serve. В интернет ничего не выставляется (Funnel не включается).
- **Изоляция:** правило доступа Tailscale пускает к обоим серверам только
  айфон (метка `tag:iphone`) и только на порт 443; Mac и Linux никуда не
  ходят. Правило хранится в аккаунте Tailscale, с Linux его не поменять.
  Funnel (выход в интернет) правило не разрешает никому.
- **Что Linux знает об устройствах владельца:** Tailscale на Linux стоит на
  хосте, а не в контейнере с агентами, в режиме userspace (без сетевого
  интерфейса, маршрутов и правил файрвола). Serve на Linux только снимает TLS
  и передаёт поток в 1ma как есть (`--tls-terminated-tcp`): без заголовков
  `Tailscale-User-*` и `X-Forwarded-For`, 1ma видит соединение с локального
  адреса. Айфон помечен меткой, поэтому в сети Tailscale он не связан с
  аккаунтом владельца: ни имени, ни логина. Mac нет в карте сети Linux
  (правило не связывает их). Агенты в контейнере не видят ни управления
  Tailscale, ни его состояния. Хост Linux (не контейнер) знает текущий
  внешний адрес айфона — так Tailscale строит прямое соединение.
- **Что не меняется:** выход в интернет у агентов на Linux, WireGuard `wg0` и
  SSH-туннель Mac → Linux были и остаются; новых путей к Mac и айфону
  Tailscale не добавляет.

Прямое подключение не спрашивает пароль, как браузер в своей сети: защищает
только Tailscale. Правило пускает к серверам только айфон с меткой; других
пользователей в сеть всё равно не приглашать.

Уведомления на телефон идут через службу Expo (заголовок треда и короткий
кусок текста); владелец с этим согласен (30.11.2026). При регистрации
уведомлений приложение сообщает серверу общее имя устройства («iPhone») и
токен Expo.

## Что делает владелец (по порядку)

### 1. Аккаунт Tailscale (компьютер, 5 минут)

1. Открыть https://login.tailscale.com и войти через Apple, Google, GitHub или
   Microsoft. Аккаунт на своём домене (например, 1ma.ai) Tailscale считает
   рабочим: 14 дней пробного Enterprise, потом выбрать тариф (**Choose a
   plan**). Бесплатный Personal по правилам Tailscale только для
   некоммерческого использования; для работы — Standard ($8 в месяц за
   пользователя, пользователь один). Без выбора тарифа уже подключённое
   работает, но новые устройства не добавляются.
2. Если Tailscale спросит про первое устройство, этот шаг можно пропустить
   или сразу поставить Tailscale на Mac (шаг 3).
3. В админке (https://login.tailscale.com/admin) раздел **DNS**:
   - **MagicDNS** включён (обычно включён сразу);
   - внизу **HTTPS Certificates** → **Enable HTTPS** → подтвердить. Имена
     машин попадут в публичный журнал сертификатов, поэтому машины
     называются нейтрально: `mac`, `linux` и `phone` (шаги 3–5).

### 2. Правило доступа (компьютер, 3 минуты)

Админка → **Access controls** → вкладка редактора файла (JSON). Стереть всё,
что там есть (правило по умолчанию пускает всех ко всем), вставить это и нажать
**Save**:

```json
{
  "tagOwners": {
    "tag:mac": ["autogroup:owner"],
    "tag:linux": ["autogroup:owner"],
    "tag:iphone": ["autogroup:owner"]
  },
  "grants": [
    {
      "src": ["tag:iphone"],
      "dst": ["tag:mac", "tag:linux"],
      "ip": ["tcp:443"]
    }
  ],
  "ssh": [],
  "tests": [
    {
      "src": "tag:linux",
      "deny": ["tag:mac:443", "tag:mac:22", "tag:mac:38886", "tag:iphone:443"]
    },
    { "src": "tag:mac", "deny": ["tag:linux:443"] },
    { "src": "tag:iphone", "accept": ["tag:mac:443", "tag:linux:443"] }
  ]
}
```

Что оно значит: айфон с меткой `tag:iphone` ходит к Mac и Linux только на
порт 443, то есть в 1ma. Больше никто ни к кому не ходит: Mac и Linux не
указаны в правиле как источник, поэтому не подключаются ни друг к другу, ни
к айфону, и Linux не видит Mac в своей карте сети. Mac переключается на
Linux, как и раньше, через SSH-туннель, не через Tailscale. Раздел `tests`
проверяется при сохранении: если правило пустит Linux к Mac или айфону,
Tailscale откажется его сохранить. Раздела
`nodeAttrs` нет, поэтому Funnel не включить ни на одной машине; не добавлять
его.

### 3. Tailscale на Mac (Mac, 5 минут)

1. Поставить Tailscale для macOS (https://tailscale.com/download/mac или App
   Store), открыть, разрешить конфигурацию VPN, войти тем же аккаунтом.
2. Админка → **Machines** → строка Mac → меню «⋯»:
   - **Edit machine name** → `mac` → Save;
   - **Edit ACL tags** → добавить `tag:mac` → Save (с меткой Mac ходит только
     туда, что разрешено метке);
   - **Disable key expiry** (иначе через полгода Mac выпадет из сети и
     попросит войти заново).
3. 1ma на Mac открыт на «This Mac» (не переключён на Linux).

### 4. Codex на Mac (2 задачи ниже)

Отдать Codex на Mac задачу «Mac», потом (после пунктов 1–2 шага 5: айфон в сети
и с меткой) задачу «Linux». В задаче «Linux» Codex сначала попросит проверить запасной вход на
сервер (веб-консоль хостинга), потом пришлёт ссылку входа Tailscale для
Linux-сервера: открыть её на компьютере и подтвердить (Connect). Ссылка живёт
несколько минут. Задача «Linux» ставит предохранитель: если настройку не
довести до конца, через 90 минут Tailscale на сервере сам выключится.

### 5. Айфон (10 минут)

1. Поставить **Tailscale** из App Store, войти тем же аккаунтом, разрешить
   VPN. В настройках приложения Tailscale можно включить **VPN On Demand**,
   чтобы сеть подключалась сама.
2. Админка → **Machines** → строка айфона → «⋯»: **Edit machine name** →
   `phone`; **Edit ACL tags** → `tag:iphone` → Save. Без метки правило не
   пустит айфон к серверам; с меткой айфон в сети не связан с аккаунтом
   владельца.
3. Открыть на айфоне https://testflight.apple.com/join/T9MayTMb → Install
   (приложение bb).
4. В приложении bb: добавить сервер → **Direct** → адрес Mac из отчёта Codex
   (`https://<mac>.<сеть>.ts.net`), имя «Mac». Ещё раз: адрес Linux из
   отчёта задачи «Linux» (Codex попросит об этом в её шаге 6d), имя «Linux». Режим bb connect не выбирать: облако bb в 1ma выключено.
5. Разрешить уведомления, когда приложение спросит.

### 6. Проверка (айфон)

- Открыть «Linux»: видны треды Linux, заголовок 1ma.
- Создать тестовый тред, написать короткое сообщение, ответ приходит.
- Прикрепить к сообщению фото или файл (скрепка в поле ввода): файл виден в
  треде.
- Переключиться на «Mac» в списке серверов приложения: видны треды Mac.
- Выключить на айфоне Tailscale: оба сервера недоступны. Включить обратно.

Ограничения:

- Треды Mac видны, пока Mac не спит и 1ma на нём открыт на «This Mac». Когда
  1ma на Mac переключён на Linux, сервер Mac не работает (так устроен bb).
- Снаружи у приложения название и значок bb; внутри 1ma.
- На телефоне нет «Open in…», выбора папки с телефона и встроенного браузера
  для агентов; вход в аккаунты провайдеров (Claude, Codex) делается на
  компьютере.

## Задача для Codex на Mac: «Mac»

```text
Задача: открыть 1ma на этом Mac для айфона владельца через Tailscale Serve. Владелец уже поставил Tailscale на Mac, вошёл и пометил Mac меткой tag:mac; правило доступа в Tailscale задано (айфон с меткой tag:iphone → Mac и Linux на 443, Mac и Linux никуда).

Правила:
- Ничего не удалять. Не трогать ~/.1ma кроме ключа BB_APP_URL в config.json (через команду ниже), не трогать SSH, туннель app.remote-claude.bb-tunnel, файрвол, другие VPN.
- Никогда не запускать `tailscale funnel` и не выставлять 1ma в интернет.
- Если что-то не совпадает с описанием, остановиться и прислать вывод владельцу.

TS = CLI Tailscale (обычно /Applications/Tailscale.app/Contents/MacOS/Tailscale).

Шаг 1. Проверить:
$TS status                                   → в первой строке этот Mac, в списке нет чужих устройств
$TS status --json | grep -A3 '"Self"' и найти "DNSName" → имя вида mac.<сеть>.ts.net (MAC_NAME, без точки в конце). Если имя не mac, остановиться: владелец переименовывает Mac в админке.
$TS status --json | grep -A20 '"Self"' | grep -A2 '"Tags"' → tag:mac
curl -s -m 3 http://127.0.0.1:38886/ | grep -o '<title>[^<]*' → <title>1ma

Шаг 2. Включить Serve:
$TS serve --bg --https=443 http://127.0.0.1:38886
$TS serve status                             → https://MAC_NAME (tailnet only) → proxy http://127.0.0.1:38886
Слов «Funnel on» в выводе быть не должно.

Шаг 3. Сказать 1ma на Mac его адрес (без этого 1ma отвечает на чужое имя хоста ошибкой). Найти bb-app.js в поставке 1ma (рядом с bb.js: /Applications/1ma.app/Contents/Resources/app.asar.unpacked/node_modules/bb-app/dist/bb-app.js) и выполнить его исполняемым файлом приложения в режиме node:
ELECTRON_RUN_AS_NODE=1 "/Applications/1ma.app/Contents/MacOS/1ma" "<путь к bb-app.js>" config set BB_APP_URL https://MAC_NAME
затем тем же способом `config list` → BB_APP_URL https://MAC_NAME. Команда применяет ключ к работающему серверу, перезапуск не нужен.

Шаг 4. Проверить:
curl -s -m 10 https://MAC_NAME/ | grep -o '<title>[^<]*'      → <title>1ma
curl -s -m 3 http://127.0.0.1:38886/ | grep -o '<title>[^<]*' → <title>1ma (локальный вход работает как раньше)
1ma на Mac открывается и работает как раньше.

Шаг 5. Отчёт владельцу: MAC_NAME (адрес https://MAC_NAME для айфона), вывод шагов 1–4.

Откат: $TS serve --https=443 off; config unset BB_APP_URL тем же способом, что в шаге 3.
```

## Задача для Codex на Mac: «Linux»

Выполнена 30.11.2026: айфон открывает 1ma на Linux напрямую, без Mac; снимки
сети до и после совпали. Задача написана под этот хост (контейнер, порты,
пользователи); для другого хоста сначала разведка только на чтение.

```text
Задача «Linux, настройка»: открыть 1ma на Linux-хосте для айфона владельца через Tailscale Serve. Требования владельца: агенты в контейнере не получают IP личных устройств, имя и логин владельца; WireGuard wg0 и SSH-туннель Mac → Linux работают как раньше; через Tailscale Linux не может подключаться к Mac и айфону; ничего не выставляется в интернет. Действующие wg0 и SSH-туннель остаются как есть по решению владельца: эта задача их не меняет и не пересматривает, изоляция здесь касается только того, что добавляет Tailscale.

Известно из твоей разведки: хост — SSH-узел туннеля; 1ma в rootless Podman-контейнере claude-workstation (e2fb6d1d036c, Privileged=false, slirp4netns), запускается пользовательской службой bb-linux.service пользователя claudedev через podman exec от dev; порт 1ma опубликован только на 127.0.0.1:38887 хоста (→ 38886 в контейнере); /run, /var/run, /var/lib хоста и сокеты рантаймов в контейнер не проброшены; на хосте есть wg0; tailscale нет. Сервер 1ma в контейнере работает с каталогом данных /home/dev/.1ma и портом 38886; файла /home/dev/.1ma/config.json нет, то есть BB_APP_URL сейчас не задан.
Правило доступа Tailscale (задано владельцем): к tag:linux и tag:mac ходит только tag:iphone на TCP 443; tag:linux и tag:mac никуда не ходят; айфон помечен tag:iphone.

Как устроено:
- tailscaled в режиме userspace-networking, заданном до установки пакета через systemd drop-in: нет интерфейса tailscale0, Tailscale не меняет маршруты, ip rule, файрвол и DNS; wg0 и SSH не затрагиваются.
- Serve в режиме --tls-terminated-tcp: Tailscale снимает TLS и передаёт поток в 127.0.0.1:38887 без разбора HTTP, без заголовков Tailscale-User-*, X-Forwarded-For и без PROXY protocol. 1ma видит соединение от локального адреса.
- Управление Tailscale (сокет, /var/lib/tailscale, вывод status) — только на хосте; в контейнер не пробрасывается.

Правила:
- Ничего не удалять, кроме отката ниже. Не трогать wg0, SSH, файрвол, другие VPN, проброс 127.0.0.1:38887, контейнер, bb-linux.service и команду запуска. Сервер 1ma не перезапускать.
- Никогда не запускать `tailscale funnel`; не включать --socks5-server / --outbound-http-proxy-listen; не ставить Tailscale в контейнер; ничего из Tailscale не класть в /home/dev или в каталоги, проброшенные в контейнер.
- Внутри контейнера не выполнять команд с IP-адресами Mac, айфона или их именами.
- Где работать: всё на хосте, кроме podman-команд, выполнять в root-оболочке (sudo -s, затем set -o pipefail и umask 077), чтобы cd, перенаправления в /root/ts-snap и статус цепочек с | работали. Исключение — шаг 2a и 2b: там файлы для APT и systemd создаются с правами 0644 (см. шаг). Podman-команды — от claudedev тем же способом, каким ты проверял bb-linux.service при разведке, не из root-оболочки.
- Сырые выводы (tailscale status, журналы, снимки сети) хранить только в /root/ts-snap (права 700) и в отчёт не копировать. В отчёт — только результаты проверок (совпало / не совпало, коды ответа), имя LINUX_NAME и найденные проблемы; без IP-адресов, имён и почты владельца, ссылок входа, ключей и токенов. Отчёт владелец передаст Claude на Linux.
- Если что-то не совпадает с описанием — остановиться, выполнить откат выполненных этапов (внизу) и прислать отчёт владельцу.

Шаг 0. Предусловия (только чтение).
a) Запасной вход на хост, не зависящий от SSH (веб-консоль или serial console облачного провайдера): открыть его и убедиться, что он пускает. Без проверенного запасного входа дальше не идти — остановиться и написать владельцу.
b) Порт 443 на хосте: ss -ltnp '( sport = :443 )' → пусто. Если что-то слушает 443 — остановиться.
c) Исходное состояние 1ma, на хосте:
   curl -s -o /dev/null -w '%{http_code}\n' -m 5 http://127.0.0.1:38887/                                     → 200
   curl -s -o /dev/null -w '%{http_code}\n' -m 5 -H 'Host: linux.example.invalid' http://127.0.0.1:38887/      → 403 (чужое имя хоста отклоняется)
   от claudedev: podman exec -u dev claude-workstation env -i HOME=/home/dev PATH=/home/dev/.local/opt/node24/bin:/usr/bin:/bin /home/dev/.local/opt/1ma-server/node_modules/.bin/bb-app config list → BB_APP_URL нет. Записать исходное значение (или «нет»).
d) Признаки работы, которые повторяются после каждого этапа (не для сравнения файлов):
   - новый SSH-вход с Mac по тому же адресу, что у туннеля: ssh <тот же Host> true → exit 0;
   - 1ma на Mac, переключённый на Linux через туннель, работает (потом Mac обратно на «This Mac»);
   - wg0: выбрать одну проверку обмена через туннель, которая проходит сейчас (например, ping или подключение к адресу пира внутри туннеля из wg show wg0 allowed-ips), выполнять её только на хосте и повторять ту же. Старый handshake у бездействующего пира — не признак поломки. Если исходно ни одна проверка не проходит, записать это и опираться на два признака выше.

Шаг 1. Снимок сети до изменений (только чтение), в root-оболочке:
install -d -m 700 /root/ts-snap /root/ts-snap/before; каждую команду писать в отдельный файл в /root/ts-snap/before. Для каждой утилиты (nft, iptables-save, ip6tables-save, iptables-legacy-save, ip6tables-legacy-save, wg) сначала command -v: если её нет — файл с текстом «нет» и список отсутствующих утилит (только для before) в /root/ts-snap/tools-before. Если существующая команда завершилась ошибкой (с pipefail — любая часть цепочки), записать «FAIL» и остановиться:
  ip -br addr; ip -d link show wg0; ip -4 rule; ip -6 rule; ip -4 route show table all;
  ip -6 route show table all | sed -E 's/ expires [0-9]+sec//';
  nft --stateless list ruleset;
  iptables-save, ip6tables-save, iptables-legacy-save, ip6tables-legacy-save — у каждого | sed -E 's/\[[0-9]+:[0-9]+\]//; /^#/d';
  cat /etc/resolv.conf; wg show wg0 listen-port; wg show wg0 allowed-ips.
Тот же набор команд дальше называется «снимок»; сравнение — diff -r с before, ожидается пусто. Единственное исключение во всех сравнениях: утилита, которой не было в before (/root/ts-snap/tools-before), появилась после установки (APT поставил её зависимостью). Её файл не сравнивается (сравнивать не с чем), в отчёт — «утилита X появилась, не сравнивалась». Это допустимо, потому что главная гарантия — режим userspace (проверка ps и отсутствие tailscale0 в шаге 2e): в нём tailscaled не трогает файрвол. Файлы утилит, которые были в before, сравниваются как обычно.

Шаг 2. Установить Tailscale так, чтобы демон ни разу не стартовал в обычном режиме:
a) Сначала проверить: файлов /usr/share/keyrings/tailscale-archive-keyring.gpg и /etc/apt/sources.list.d/tailscale.list нет, dpkg -l 'tailscale*' ничего не показывает как установленное. Если что-то есть — остановиться. Подключить официальный APT-репозиторий для ОС хоста по https://tailscale.com/download/linux (ключ в /usr/share/keyrings/tailscale-archive-keyring.gpg и список /etc/apt/sources.list.d/tailscale.list, как в официальной инструкции для этой версии Debian/Ubuntu); затем chmod 0644 на оба файла (под umask 077 они создадутся 0600, и APT их не прочитает); apt-get update → без ошибок по репозиторию Tailscale. Записать в отчёт имена созданных файлов.
b) Режим userspace до установки. Создать два файла:
   /etc/default/tailscaled-userspace, одна строка:
     FLAGS="--tun=userspace-networking"
   /etc/systemd/system/tailscaled.service.d/10-userspace.conf (каталог создать с правами 755):
     [Service]
     EnvironmentFile=/etc/default/tailscaled-userspace
   chmod 0644 на оба файла; systemctl daemon-reload. Drop-in читается после пакетного /etc/default/tailscaled, поэтому его FLAGS перекрывает пустой пакетный.
c) Предохранитель (через 90 минут сам выключит Tailscale, если его не снять):
   systemd-run --unit=ts-deadman --on-active=90m --timer-property=RemainAfterElapse=no /bin/systemctl disable --now tailscaled
   systemctl list-timers ts-deadman.timer --no-legend → одна строка с временем следующего срабатывания. Без неё не продолжать.
   Если предохранитель сработал до конца настройки: дождаться, пока systemctl is-active ts-deadman.service покажет inactive или failed; systemctl reset-failed ts-deadman.service ts-deadman.timer 2>/dev/null; взвести заново той же командой и проверить list-timers; только потом systemctl enable --now tailscaled.
d) Состояние пакетов до установки: dpkg-query -W -f='${db:Status-Status} ${Package}\n' | awk '$1!="not-installed"{print $2}' | sort > /root/ts-snap/dpkg-before (учитываются и частично установленные пакеты). apt-get install -s --no-install-recommends tailscale → в плане допустимы только строки Inst для пакетов, которых нет в dpkg-before, и строки Conf для них же; если есть Inst уже установленного пакета (обновление или переустановка, в строке видна старая версия в [ ]), Remv/Purg, tailscale-archive-keyring — остановиться и спросить владельца. Затем apt-get install --no-install-recommends tailscale (postinst включает и запускает службу уже с userspace). Сразу после (и при сбое установки тоже): то же dpkg-query в /root/ts-snap/dpkg-after; comm -13 /root/ts-snap/dpkg-before /root/ts-snap/dpkg-after > /root/ts-snap/new-packages — это и есть то, что поставила задача; в отчёт — только имена.
e) Проверить: systemctl is-active tailscaled → active; systemctl show tailscaled -p EnvironmentFiles → есть /etc/default/tailscaled-userspace; ps -o args= -C tailscaled → содержит --tun=userspace-networking; ip link show tailscale0 → «does not exist»; снимок в /root/ts-snap/after-install, diff -r с before → пусто; признаки шага 0d → все проходят. Если что-то не так — откат.

Шаг 3. Подключить хост:
tailscale up --hostname=linux --advertise-tags=tag:linux --accept-dns=false --accept-routes=false --ssh=false
Ссылку входа прислать владельцу отдельным сообщением (не в отчёт), ждать подтверждения. Потом tailscale status --json > /root/ts-snap/status.json и проверить по структуре:
  .Self.Tags == ["tag:linux"]; .Self.DNSName вида linux.<сеть>.ts.net. → LINUX_NAME (без точки в конце); .CertDomains содержит LINUX_NAME;
  .Peer: ровно один узел, его Tags == ["tag:iphone"], у него нет пользовательского профиля (UserID относится к tagged-devices); узла с tag:mac нет.
В отчёт: только «Self tag:linux — да/нет», «пиров: N, все tag:iphone — да/нет», «Mac в карте — нет/да», LINUX_NAME.

Шаг 4. Сертификат и Serve без HTTP-прокси:
tailscale cert --cert-file=/root/ts-snap/c.crt --key-file=/root/ts-snap/c.key LINUX_NAME → без ошибки (сертификат выпущен и сохранён в состоянии демона); затем rm -f /root/ts-snap/c.crt /root/ts-snap/c.key
tailscale serve --bg --tls-terminated-tcp=443 tcp://127.0.0.1:38887
tailscale serve status → TCP 443 с TLS-терминацией на tcp://127.0.0.1:38887; нет «Funnel on», нет http-прокси, нет PROXY protocol.

Шаг 5. Сказать 1ma его адрес (без перезапуска). От claudedev:
podman exec -u dev claude-workstation env -i HOME=/home/dev PATH=/home/dev/.local/opt/node24/bin:/usr/bin:/bin /home/dev/.local/opt/1ma-server/node_modules/.bin/bb-app config set BB_APP_URL https://LINUX_NAME
Проверить, что живой сервер принял ключ, на хосте:
  curl -s -o /dev/null -w '%{http_code}\n' -m 5 -H 'Host: LINUX_NAME' -H 'Origin: https://LINUX_NAME' http://127.0.0.1:38887/api/v1/system/config  → 200 (до шага 5 было бы 403)
  curl -s -o /dev/null -w '%{http_code}\n' -m 5 http://127.0.0.1:38887/  → 200

Шаг 6. Проверить:
a) снимок в /root/ts-snap/after, diff -r с before → пусто; любое отличие показать (без адресов, только какой файл и что за строка по смыслу).
b) признаки шага 0d → все проходят.
c) изоляция: принимается по правилу доступа (Tailscale проверил его тесты при сохранении) и по шагу 3 (в карте Linux только айфон, Mac нет). В контейнере от dev: ls -ld /run/tailscale /var/run/tailscale /var/lib/tailscale → «No such file or directory»; command -v tailscale → пусто.
d) Владелец на айфоне в приложении bb: добавить сервер → Direct → https://LINUX_NAME, имя «Linux»; открыть тестовый тред, отправить сообщение — ответ приходит по ходу (это проверяет и API, и WebSocket). Если нет — прислать владельцу, какой шаг не прошёл (журнал journalctl -u tailscaled -n 50 смотреть самому, в отчёт не копировать).
e) Всё прошло — снять предохранитель: systemctl stop ts-deadman.timer; systemctl list-timers ts-deadman.timer --no-legend → пусто.

Шаг 7. Отчёт владельцу по правилам выше: LINUX_NAME, результат каждого шага (да/нет, коды), запасной вход (шаг 0a), созданные файлы (шаг 2a).

Откат (только выполненные этапы, в обратном порядке):
- если делался шаг 5: тем же способом `config unset BB_APP_URL` (исходно ключа не было); curl из шага 0c с чужим Host → 403.
- если демон отвечает: tailscale serve reset; tailscale logout. Затем в любом случае: systemctl disable --now tailscaled; systemctl stop ts-deadman.timer 2>/dev/null; systemctl reset-failed ts-deadman.service ts-deadman.timer 2>/dev/null.
- полное удаление: apt-get purge -s ровно пакеты из /root/ts-snap/new-packages → в плане удаляются только они (Purg/Remv других пакетов нет; если есть — остановиться и написать владельцу); затем тот же apt-get purge без -s (не autoremove). Если new-packages не составлен (сбой до шага 2d) — пакеты не удалять. rm /etc/systemd/system/tailscaled.service.d/10-userspace.conf /etc/default/tailscaled-userspace; rmdir /etc/systemd/system/tailscaled.service.d (если пуст); systemctl daemon-reload; dpkg -S на файлы из шага 2a → не принадлежат ни одному пакету, тогда удалить их; apt-get update.
- снимок в /root/ts-snap/after-rollback, diff -r с before → пусто; признаки шага 0d → все проходят.
- владельцу: удалить машину linux в админке Tailscale (Machines → linux → Remove).
```

## Потом

- Своё приложение 1ma для айфона и 1ma Connect (вход по аккаунту откуда
  угодно, без Tailscale) — в плане «Облако 1ma»
  (`docs/plan/2026-11-16-rebrand-stage-2-and-1ma-cloud.md`), после аккаунта
  разработчика Apple.
- Выпуск с этапом 3 ребрендинга эту настройку не меняет.
