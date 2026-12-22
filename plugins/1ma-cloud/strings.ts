export const usage = {
  list: "",
  update: " <company>",
  rollback: " <company>",
  rollout: "",
  promote: " <run-id>",
  connector_prepare: "",
  connector_add: " <company> <email|webhook> <ticket>",
  token_prepare: "",
  token_add: " <ticket>",
  key_link: " <company>",
  status: " <company>",
  create: " <company> <request-id> <monthly-cents> <phone> [time-zone]",
  delete: " <company>",
  restore: " <company>",
  backup_now: " <company>",
  snapshots: " <company>",
  recover_data: " <company> [snapshot-id|latest]",
  diagnostics: " <company> [lines]",
  restart: " <company>",
  pause: " <company>",
  resume: " <company>",
  restore_settings: " <company>",
  change_responsible: " <company> <phone>",
  access: " <company>",
};
const afterRecovery =
  "If the responsible person changed since the copy, run cloud_change_responsible while paused. Get the owner's approval and run cloud_resume. Then have the current responsible person check /people and group membership.";
const retryPurchase =
  "CX33 may be sold out. Tell the owner once and retry every few minutes with a fresh request ID at the approved price. Ask again if the price changes.";

export const strings = {
  address: "On-call routine event address",
  ownerOnly:
    "Only an owner task can perform this operation. Bot tasks can monitor and repair servers.",
  lookupFailed: "Cloud access refused because the task’s bot membership could not be verified.",
  deliveryFailed: "Cloud alert delivery failed.",
  url: "Controller URL",
  token: "Controller token",
  description:
    "Filled in by the controller install. Server purchases are capped by the controller; deleted servers can be restored for 7 days.",
  summary: "Manage company servers.",
  commands: {
    promote:
      "Verify a successful main CI push by its numeric run ID. Select that build for future installations and updates. This does not start a rollout.",
    connector_prepare:
      "Ask the owner first. Use the returned file with 1ma secret request SMTP_HOST SMTP_FROM SMTP_USER SMTP_PASSWORD --write-env <file> for email or 1ma secret request WEBHOOK_URL WEBHOOK_TOKEN --write-env <file> for a webhook. Never read the file or ask for credentials in chat.",
    connector_add:
      "Configure the named company’s email or webhook connection with the single-use ticket from cloud_connector_prepare. This replaces any previous connection of that kind.",
    diagnostics:
      "Read unit states, restart counts and the last 1 to 50 error codes. Defaults to 10.",
    update:
      "Apply the owner-promoted release to this company. A failed readiness check restores the previous release and data.",
    rollback: `First ask the owner in 1ma to approve discarding all changes since the named company's last update. Restore the previous release and matched snapshot. ${afterRecovery}`,
    rollout:
      "Apply the owner-promoted release to active companies. Start with the configured test company and stop at the first failure.",
    restart: "Stop the company service and start it again.",
    pause: "Pause new Telegram work and routines. Active turns finish.",
    resume: "Resume Telegram intake and routines.",
    restore_settings:
      "Restore the managed template, plugin settings and service files. Return changed components.",
    change_responsible:
      "Use only if the owner explicitly requested the change in this conversation and specified both the company and the new phone number. This revokes the current responsible person's approvals and issues a new pairing code for the specified number (international format starting with +). Give the pairing code only to the owner.",
    access: "Access cannot be used yet. No operation issues the required company sign-in.",
    list: "List company servers and the number of free bot tokens.",
    token_prepare:
      "Ask the owner first. For a fresh BotFather bot run `1ma secret request TELEGRAM_BOT_TOKEN --write-env <file>` with the returned file. Never read the file or ask for the token in chat. Call cloud_token_add with the ticket.",
    token_add: "Register the bot using only the single-use ticket from cloud_token_prepare.",
    key_link:
      "Send a new model key link to the enrolled responsible person after the previous link expires.",
    status:
      "Check a company server or get a quote for a new one. Give the pairing code only to the owner. Prices are monthly euro cents including IPv4, excluding VAT.",
    create: `First use cloud_status and ask the owner in 1ma to approve the purchase. Name the company, Hetzner CX33 size and monthly price including IPv4, excluding VAT. Only after approval, send that price in euro cents and a fresh request ID. Supply the international phone number (starting with +) the owner gave for the responsible person. Give the IANA time zone of the company’s country in timezone (defaults to Europe/Berlin). Reuse that ID if the outcome is uncertain. Only on provider_refused, follow these steps. ${retryPurchase}`,
    delete:
      "First ask the owner in 1ma to approve deletion. Name the company, server size and monthly price from cloud_status. The server powers off and billing continues until permanent removal after 7 days.",
    restore: "Power a deleted company server back on within 7 days.",
    backup_now: "Run the nightly encrypted company backup now.",
    snapshots: "List company backup IDs and Unix times, newest first.",
    recover_data: `First ask the owner in 1ma to approve replacing the named company's current data. State the backup time and that later data will be lost. Prefer a full ID from cloud_snapshots. Defaults to latest. ${afterRecovery}`,
  },
  reasons: {
    recovery_failed: "recovery_failed",
    unavailable: "unavailable",
    no_token: "Add a fresh Telegram bot before purchasing a server.",
    not_enrolled: "The responsible person has not enrolled yet.",
    link_active: "Wait until the current link window expires.",
    busy: "busy",
    inactive: "inactive",
    cap: "The controller's server limit has been reached. No server was purchased.",
    price_changed: "The price changed. Check the new monthly price and ask the owner again.",
    provider_refused: `The provider refused the purchase. ${retryPurchase}`,
    request_conflict: "This request ID belongs to another order.",
    expired: "The 7-day restore window has closed.",
    no_release: "No verified server release is configured.",
  },
  unavailable: "Cloud request failed. Check the controller settings and company ID.",
  usage:
    "Usage: 1ma cloud " +
    Object.entries(usage)
      .map(([name, args]) => name.replaceAll("_", "-") + args)
      .join(" | "),
};

const title = (company: string) => "1ma Cloud: " + company;
const deadline = (since: number) =>
  new Date((since + 604800) * 1000).toISOString().slice(0, 19).replace("T", " ") + " UTC";
export const notices = {
  en: {
    title,
    event(code: string, since: number) {
      switch (code) {
        case "server.deleting":
          return "Server deletion requested. It can be restored until " + deadline(since) + ".";
        case "server.removing":
          return "Permanent removal of the server and backups has started.";
        case "provision.failed":
          return "Server setup failed. Check the company status. Billing may continue.";
        case "provision.unconfirmed":
          return "The purchase is still unconfirmed after 15 minutes. Check the hosting account before retrying.";
        case "setup.unavailable":
          return "The setup link failed three times. Check the server and request a new link.";
        default:
          return undefined;
      }
    },
    open: (checks: string, routine: boolean) =>
      "Server needs attention: " + checks + "." + (routine ? " The on-call agent is on it." : ""),
    closed: "Fixed: all checks are green again.",
    down: { title: "1ma Cloud", body: "Company server control is unavailable." },
  },
  ru: {
    title,
    event(code: string, since: number) {
      switch (code) {
        case "server.deleting":
          return "Запрошено удаление сервера. Его можно восстановить до " + deadline(since) + ".";
        case "server.removing":
          return "Началось окончательное удаление сервера и резервных копий.";
        case "provision.failed":
          return "Не удалось настроить сервер. Проверьте состояние компании. Плата за сервер может начисляться дальше.";
        case "provision.unconfirmed":
          return "Покупка сервера не подтверждена за 15 минут. Перед повторной попыткой проверьте её у хостера.";
        case "setup.unavailable":
          return "Трижды не удалось выдать ссылку для ввода ключа. Проверьте сервер и запросите новую ссылку.";
        default:
          return undefined;
      }
    },
    open: (checks: string, routine: boolean) =>
      "Сервер требует внимания: " +
      checks +
      "." +
      (routine ? " Дежурный агент уже разбирается." : ""),
    closed: "Починено: все проверки снова в норме.",
    down: { title: "1ma Cloud", body: "Управление серверами компаний недоступно." },
  },
};
