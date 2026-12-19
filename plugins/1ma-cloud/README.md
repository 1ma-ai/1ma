# 1ma Cloud

Install only on the owner's server. The [controller installer](../../cloud/controller/README.md) sets the URL and scoped token. Never enter hosting, DNS, backup or SSH credentials in this plugin.

| Command                                  | Agent tool      |
| ---------------------------------------- | --------------- |
| `1ma cloud list`                         | `cloud_list`    |
| `1ma cloud status lipa`                  | `cloud_status`  |
| `1ma cloud create lipa request-lipa 899` | `cloud_create`  |
| `1ma cloud delete lipa`                  | `cloud_delete`  |
| `1ma cloud restore lipa`                 | `cloud_restore` |

For a purchase, check status first. Ask the owner in 1ma before creating or deleting. Name the company, size and monthly price. Use the actual quoted euro cents including IPv4 and excluding VAT. The example price is illustrative. Generate one request ID (8–64 letters, digits, hyphens or underscores) per purchase and reuse it for retries. The create tool takes `{ "company":"lipa", "requestId":"request-lipa", "cents":899 }`. Other single-company tools take only company. Use an opaque ID of up to 32 lowercase letters, digits or hyphens starting with a letter.

Agents on this host may have the same OS identity as the plugin. The controller enforces the cap and restore window independently. The owner's question is a conversation step. Anyone with the scoped token can request those five operations.
