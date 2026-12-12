# @repaint/plugins

The Plugin API's shared contracts: request and response shapes, error codes, limits, key parsing, and the RPC contracts the [API service](../../api/README.md) uses to reach the bot.

| File           | What's there                                              |
| -------------- | --------------------------------------------------------- |
| `Api.ts`       | API version, body limit, error codes and response bodies  |
| `Signals.ts`   | Signal and gap schemas, and the batch limit (50)          |
| `Outcomes.ts`  | Cases, notices, and the webhook signature headers         |
| `Keys.ts`      | Parsing and formatting `tk1.` plugin keys                 |
| `Contracts.ts` | `rpcRequestPlugin*` contracts between the API and the bot |

The RPC namespace is `<application id>-plugins`, separate from the dashboard's. That's what lets the API's Redis user be locked down to plugin calls only.

## Checks

```sh
bun run --cwd repaint/pkg/plugins typecheck
bun run --cwd repaint/pkg/plugins lint
```
