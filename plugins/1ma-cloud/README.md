# 1ma Cloud

Install only on the owner's server. The [controller installer](../../cloud/controller/README.md) sets the URL and scoped token. Never enter hosting, DNS, backup or SSH credentials in this plugin.

| Command                                          | Agent tool                 |
| ------------------------------------------------ | -------------------------- |
| `1ma cloud token-prepare`                        | `cloud_token_prepare`      |
| `1ma cloud token-add <ticket>`                   | `cloud_token_add`          |
| `1ma cloud key-link lipa`                        | `cloud_key_link`           |
| `1ma cloud list`                                 | `cloud_list`               |
| `1ma cloud status lipa`                          | `cloud_status`             |
| `1ma cloud create lipa request-lipa 899 <phone>` | `cloud_create`             |
| `1ma cloud delete lipa`                          | `cloud_delete`             |
| `1ma cloud restore lipa`                         | `cloud_restore`            |
| `1ma cloud diagnostics lipa [lines]`             | `cloud_diagnostics`        |
| `1ma cloud restart lipa`                         | `cloud_restart`            |
| `1ma cloud pause lipa`                           | `cloud_pause`              |
| `1ma cloud resume lipa`                          | `cloud_resume`             |
| `1ma cloud restore-settings lipa`                | `cloud_restore_settings`   |
| `1ma cloud change-responsible lipa <phone>`      | `cloud_change_responsible` |
| `1ma cloud access lipa`                          | `cloud_access`             |

Ask the owner first. For each unused BotFather bot, run token-prepare and open the 1ma secret form with `1ma secret request TELEGRAM_BOT_TOKEN --write-env <file>` using the returned file. Never request a token in chat, read the form file or pass the token as an argument. Submit just the ticket to token-add. List and status report how many tokens remain free.

For a purchase, check status first. Ask the owner in 1ma before creating or deleting. Name the company, size and monthly price. Use the actual quoted euro cents including IPv4 and excluding VAT. The example price is illustrative. Generate one request ID (8–64 letters, digits, hyphens or underscores) per purchase and reuse it for retries. The create tool takes `{ "company":"lipa", "requestId":"request-lipa", "cents":899, "phone":"<phone>" }`. Diagnostics accepts an optional lines count from 1 through 50, default 10. Creation and change of responsible person require a phone number in international format with a leading plus. Other single-company tools take only company. Use an opaque ID of up to 32 lowercase letters, digits or hyphens starting with a letter.

Agents on this host may have the same OS identity as the plugin. The controller enforces the cap and restore window independently. The owner's question is a conversation step. Anyone with the scoped token can request these operations.

Use `cloud_change_responsible` or `1ma cloud change-responsible` only if the owner explicitly requested the change in this conversation and specified both the company and the new phone number. The change revokes the current responsible person's approvals and issues a fresh pairing code bound to the new number. Give the pairing code only to the owner. Keep the number private. Command arguments may appear in shell history.

After creation, check status for the bot username and current pairing code. Give the code only to the owner to pass to the responsible person. They send the code privately to the bot and share their own Telegram contact. The bot sends them a private model setup link. If it expires, key-link requests another one. The model key belongs only on that page.

Status includes the running release and a bounded health record for active VMs. Diagnostics reports restart counts, states and error priorities without journal text. Restore-settings returns only changed components. Pause and resume control new work and preserve active turns. Access returns a local port and expiry in Unix milliseconds. Use the company sign-in on that connection.
