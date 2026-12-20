export const strings = {
  url: "Controller URL",
  token: "Controller token",
  description:
    "Filled in by the controller install. Server purchases are capped by the controller; deleted servers can be restored for 7 days.",
  summary: "Manage company servers.",
  commands: {
    diagnostics:
      "Read unit states, restart counts and the last 1 to 50 error codes. Defaults to 10.",
    restart: "Stop the company service and start it again.",
    pause: "Pause new Telegram work and routines. Active turns finish.",
    resume: "Resume Telegram intake and routines.",
    restore_settings:
      "Restore the managed template, plugin settings and service files. Return changed components.",
    change_responsible:
      "Use only if the owner explicitly requested the change in this conversation and specified both the company and the new phone number. This revokes the current responsible person's approvals and issues a new pairing code for the specified number (international format starting with +). Give the pairing code only to the owner.",
    access: "Open a five-minute loopback forward. Company sign-in is required.",
    list: "List company servers.",
    status:
      "Check a company server or get a quote for a new one. Prices are monthly euro cents including IPv4, excluding VAT.",
    create:
      "First use cloud_status and ask the owner in 1ma to approve the purchase. Name the company, Hetzner CX33 size and monthly price including IPv4, excluding VAT. Only after approval, send that price in euro cents and a fresh request ID. Reuse the same ID on retries.",
    delete:
      "First ask the owner in 1ma to approve deletion. Name the company, server size and monthly price from cloud_status. The server powers off and billing continues until permanent removal after 7 days.",
    restore: "Power a deleted company server back on within 7 days.",
  },
  reasons: {
    unavailable: "unavailable",
    busy: "busy",
    inactive: "inactive",
    cap: "The controller's server limit has been reached. No server was purchased.",
    price_changed: "The price changed. Check the new monthly price and ask the owner again.",
    provider_refused:
      "The provider refused the purchase. No server was created. Use a new request ID after checking the price and asking the owner again.",
    request_conflict: "This request ID belongs to another order.",
    expired: "The 7-day restore window has closed.",
    no_release: "No verified server release is configured.",
  },
  unavailable: "Cloud request failed. Check the controller settings and company ID.",
  usage:
    "Usage: 1ma cloud list | status <company> | create <company> <request-id> <monthly-cents> | delete <company> | restore <company> | diagnostics <company> [lines] | restart <company> | pause <company> | resume <company> | restore-settings <company> | change-responsible <company> <phone> | access <company>",
};
