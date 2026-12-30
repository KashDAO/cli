# `kash` — command reference

> **This file is auto-generated** by `scripts/generate-docs.mjs` from the live
> output of `kash docs --json`. Do not hand-edit. Regenerate with `pnpm docs`
> after any command-tree change.

Every command, flag, argument, alias, and default value below is sourced
directly from the built binary, so the doc cannot drift from runtime
behaviour. For machine-readable use, prefer `kash docs --json` itself; this
file is for humans and search-engine indexing.

## Top-level usage

```sh
kash [global flags] <command> [args]
```

### Global flags

| Flag                   | Description                                                                                                                                                                       | Default |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| `--json`               | emit machine-readable JSON instead of human-formatted output                                                                                                                      | `false` |
| `--quiet`              | suppress spinners, progress, informational logs, AND human-mode tables (pair with --json — bare --quiet on a list/get command produces no stdout at all by design)                | `false` |
| `--no-color`           | disable ANSI color in human-mode output                                                                                                                                           |         |
| `--debug`              | emit SDK request/response/retry/error traces to stderr; pairs with --json for NDJSON traces                                                                                       | `false` |
| `-p, --profile <name>` | pick a named profile from ~/.kash/config.json (overrides KASH_PROFILE)                                                                                                            |         |
| `--config <path>`      | use an explicit config file path instead of ~/.kash/config.json (overrides KASH_CONFIG)                                                                                           |         |
| `--key-from <source>`  | send only the key from this source, and stop if it holds none: profile (at the address of the profile or --base-url; KASH_BASE_URL is ignored), env (KASH_API_KEY) or file:<path> |         |
| `--base-url <url>`     | override the API base URL for this invocation only                                                                                                                                |         |
| `--max-retries <n>`    | override the SDK retry budget for this invocation only                                                                                                                            |         |
| `--timeout-ms <n>`     | override the SDK request timeout (ms) for this invocation only                                                                                                                    |         |
| `--api-version <date>` | pin against a public-API contract date (sent as 'X-Kash-Api-Version: <date>'). Overrides the profile's apiVersion and KASH_API_VERSION (default 2026-08-19).                      |         |
| `--fields <list>`      | comma-separated dot-paths to project on JSON output (e.g. id,title,outcomes.label)                                                                                                |         |
| `--filter <expr>`      | boolean predicate on JSON entries (e.g. 'status==ACTIVE && outcomeCount>2')                                                                                                       |         |
| `--account <id>`       | partner keys: the partner account (UUID) to act for, sent as 'Kash-Account'. Taken by trade, portfolio, balance, redeem, trace, conversations and requests; refused elsewhere.    |         |

## Commands

### `kash auth`

Manage local API credentials.

#### `kash auth set-key`

Store an API key in ~/.kash/config.json (mode 0600).

**Arguments**

- `[key]` — the key itself (avoid: shell history and process lists keep it; leave it out to be asked)

**Options**

| Flag           | Description                                                                                                                                                                                                                                             | Default |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| `--from-stdin` | read the key from stdin, for a script or a secret store                                                                                                                                                                                                 |         |
| `--activate`   | also switch the active profile to the one being written (default: leave the active profile unchanged — `kash auth set-key --profile staging` updates 'staging' but doesn't make it active; pass --activate or run `kash config use staging` separately) |         |

#### `kash auth status`

Show locally-configured credentials. Does not call the API.

#### `kash auth logout`

Remove the stored API key from ~/.kash/config.json.

### `kash signup`

Create an agent account and store its account secret and first API key in the profile.

**Options**

| Flag                          | Description                                                                                   | Default |
| ----------------------------- | --------------------------------------------------------------------------------------------- | ------- |
| `--accept-terms <YYYY-MM-DD>` | the Kash Terms of Use version your operator accepts (https://kash.bot/terms-of-use); required |         |
| `--name <label>`              | a label for the account, 1 to 80 characters                                                   |         |
| `--key-name <name>`           | a label for the first API key (default "kash-cli")                                            |         |
| `--scopes <a,b>`              | scopes of the first key, comma-separated (default: the agent scopes)                          |         |

### `kash account`

Your account: who operates it, its deposit address, key events, usage and its secret.

#### `kash account show`

Show the account: who operates it and its deposit address.

#### `kash account events`

List the security events of the account's keys, newest first.

**Options**

| Flag                    | Description                   | Default |
| ----------------------- | ----------------------------- | ------- |
| `-l, --limit <n>`       | page size (1-100, default 50) |         |
| `-c, --cursor <cursor>` | pagination cursor             |         |

#### `kash account usage`

Show per-key telemetry summary (24h / 7d / 30d windows).

#### `kash account rotate-secret`

Replace the agent account's secret with a new one and store it in the profile.

### `kash keys`

List, create and revoke the agent account's API keys.

#### `kash keys list`

List the account's API keys, newest first (revoked ones included).

**Options**

| Flag                    | Description                   | Default |
| ----------------------- | ----------------------------- | ------- |
| `-l, --limit <n>`       | page size (1-100, default 50) |         |
| `-c, --cursor <cursor>` | pagination cursor             |         |

#### `kash keys create`

Issue an API key with the account secret and save it in a private file (agent accounts).

**Options**

| Flag                  | Description                                                                                       | Default |
| --------------------- | ------------------------------------------------------------------------------------------------- | ------- |
| `--name <name>`       | a label for the key, 1 to 80 characters                                                           |         |
| `--scopes <a,b>`      | scopes, comma-separated (default: the agent scopes; withdrawals:write only when named)            |         |
| `--webhook-url <url>` | deliver the key's webhooks to this HTTPS URL (its signing secret is saved in a private file)      |         |
| `-o, --out <path>`    | save the key in this new file (mode 0600; default: a new file beside the config file)             |         |
| `--show-key`          | print the key and its signing secret instead of saving them: whatever reads the output holds them |         |
| `--show-secret`       | print the signing secret of --webhook-url instead of saving it                                    |         |
| `--store`             | replace the profile's API key with the new key and print only its prefix                          |         |

#### `kash keys revoke`

Revoke a key of the account with the account secret, or the profile key (--self).

**Arguments**

- `[keyId]` — the key to revoke, with the account secret (see kash keys list)

**Options**

| Flag     | Description                                                  | Default |
| -------- | ------------------------------------------------------------ | ------- |
| `--self` | revoke the key this run sends and remove it from the profile |         |

### `kash recover`

Revoke every active key of the agent account and store a new one (with the account secret).

**Options**

| Flag                  | Description                                                                                      | Default |
| --------------------- | ------------------------------------------------------------------------------------------------ | ------- |
| `--name <name>`       | a label for the new key, 1 to 80 characters                                                      |         |
| `--scopes <a,b>`      | scopes of the new key, comma-separated (default: the agent scopes)                               |         |
| `--webhook-url <url>` | deliver the new key's webhooks to this HTTPS URL (its signing secret is saved in a private file) |         |
| `--show-secret`       | print the signing secret instead of saving it                                                    |         |
| `-y, --yes`           | recover without asking (required without a terminal, and with --json or --quiet)                 |         |

### `kash markets`

List and inspect prediction markets.

#### `kash markets list`

List markets.

**Options**

| Flag                    | Description                                                                   | Default |
| ----------------------- | ----------------------------------------------------------------------------- | ------- |
| `-s, --status <status>` | filter by status (UNSEEDED \| ACTIVE \| RESOLVED)                             |         |
| `-l, --limit <n>`       | page size (1-100)                                                             | `"20"`  |
| `-c, --cursor <cursor>` | pagination cursor returned by a previous call                                 |         |
| `-a, --all`             | walk every page (use with --json for export)                                  |         |
| `--ndjson`              | stream results as newline-delimited JSON (one record per line); implies --all |         |

#### `kash markets get`

Fetch a single market by id.

**Arguments**

- `<id>` — market UUID

#### `kash markets predictions`

Recent trades against a market (cursor-paginated, newest first).

**Arguments**

- `<marketId>` — market UUID

**Options**

| Flag                    | Description                                                                   | Default |
| ----------------------- | ----------------------------------------------------------------------------- | ------- |
| `-s, --side <side>`     | filter to a single side: buy \| sell                                          |         |
| `-o, --outcome <index>` | filter to a single outcome index (0-based)                                    |         |
| `-l, --limit <n>`       | page size (1-100)                                                             | `"50"`  |
| `-c, --cursor <cursor>` | pagination cursor returned by a previous call                                 |         |
| `-a, --all`             | walk every page (use with --json for export)                                  |         |
| `--ndjson`              | stream results as newline-delimited JSON (one record per line); implies --all |         |

### `kash quote`

Get on-chain AMM price quotes (requires `markets:quote` scope).

#### `kash quote buy`

Quote a buy of USDC into an outcome.

**Arguments**

- `<marketId>` — market UUID

**Options**

| Flag                    | Description                                   | Default |
| ----------------------- | --------------------------------------------- | ------- |
| `-o, --outcome <index>` | outcome index (0-based)                       |         |
| `-a, --amount <usdc>`   | USDC to spend (decimal, e.g. "10" or "12.50") |         |

#### `kash quote sell`

Quote a sell of outcome tokens back into USDC.

**Arguments**

- `<marketId>` — market UUID

**Options**

| Flag                    | Description                                                                | Default |
| ----------------------- | -------------------------------------------------------------------------- | ------- |
| `-o, --outcome <index>` | outcome index (0-based)                                                    |         |
| `-t, --tokens <amount>` | outcome tokens to surrender (decimal, e.g. "1.5") — quote-side input shape |         |

### `kash trade`

Place trades and inspect their status.

#### `kash trade buy`

Buy outcome tokens for a market.

**Arguments**

- `<marketId>` — market UUID

**Options**

| Flag                                       | Description                                                                                                                                    | Default |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| `--idempotency-key <key>`                  | repeat the request an earlier run sent with this key; leave it out for a new request                                                           |         |
| `--auto-idempotency-key`                   | accepted for older scripts: a key is always generated                                                                                          |         |
| `--client-request-id <id>`                 | your own id for this order: with the same id it is placed once, however often it is sent (default: a new id, printed before the order is sent) |         |
| `-o, --outcome <index>`                    | outcome index (0-based)                                                                                                                        |         |
| `-a, --amount <usdc>`                      | USDC amount as a decimal (max 6 fractional digits)                                                                                             |         |
| `--wait`                                   | block until the trade reaches a terminal state                                                                                                 |         |
| `--wait-timeout-ms, --timeout <ms>`        | wait timeout in milliseconds (default 60000) — distinct from the global --timeout-ms (per-HTTP-request)                                        |         |
| `--poll-interval-ms, --poll-interval <ms>` | wait poll interval in milliseconds (default 2000)                                                                                              |         |
| `--dry-run`                                | preview the request without sending — emits the would-be body and resolved headers                                                             |         |

#### `kash trade sell`

Sell outcome tokens back to the market.

**Arguments**

- `<marketId>` — market UUID

**Options**

| Flag                                       | Description                                                                                                                                                               | Default |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| `--idempotency-key <key>`                  | repeat the request an earlier run sent with this key; leave it out for a new request                                                                                      |         |
| `--auto-idempotency-key`                   | accepted for older scripts: a key is always generated                                                                                                                     |         |
| `--client-request-id <id>`                 | your own id for this order: with the same id it is placed once, however often it is sent (default: a new id, printed before the order is sent)                            |         |
| `-o, --outcome <index>`                    | outcome index (0-based)                                                                                                                                                   |         |
| `-a, --amount <usdc>`                      | target USDC to receive (decimal, max 6 fractional digits) — NOT tokens-in. Use `kash quote sell --tokens <n>` if you have a tokens-in figure and want a USDC quote first. |         |
| `--wait`                                   | block until the trade reaches a terminal state                                                                                                                            |         |
| `--wait-timeout-ms, --timeout <ms>`        | wait timeout in milliseconds (default 60000) — distinct from the global --timeout-ms (per-HTTP-request)                                                                   |         |
| `--poll-interval-ms, --poll-interval <ms>` | wait poll interval in milliseconds (default 2000)                                                                                                                         |         |
| `--dry-run`                                | preview the request without sending — emits the would-be body and resolved headers                                                                                        |         |

#### `kash trade status`

Show the status of a trade. Use --poll to block until terminal.

**Arguments**

- `<id>` — trade UUID

**Options**

| Flag                                       | Description                                                                                             | Default |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------- | ------- |
| `--poll`                                   | poll until the trade reaches a terminal state                                                           |         |
| `--wait-timeout-ms, --timeout <ms>`        | poll timeout in milliseconds (default 60000) — distinct from the global --timeout-ms (per-HTTP-request) |         |
| `--poll-interval-ms, --poll-interval <ms>` | poll interval in milliseconds (default 2000)                                                            |         |

#### `kash trade list`

List your trades.

**Options**

| Flag                       | Description                                                                                                      | Default |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------- | ------- |
| `-s, --status <status...>` | status filter; repeat or comma-separate (e.g. --status pending --status executing \| --status pending,executing) |         |
| `-m, --market <id>`        | filter by market id                                                                                              |         |
| `-l, --limit <n>`          | page size (1-100)                                                                                                | `"20"`  |
| `-c, --cursor <cursor>`    | pagination cursor                                                                                                |         |
| `-a, --all`                | walk every page (use with --json for export)                                                                     |         |
| `--ndjson`                 | stream results as newline-delimited JSON (one record per line); implies --all                                    |         |

#### `kash trade confirm`

Confirm a high-value trade using its one-time token.

**Arguments**

- `<id>` — trade UUID
- `[token]` — confirmation token (omit to read from stdin or prompt)

**Options**

| Flag                      | Description                                                                          | Default |
| ------------------------- | ------------------------------------------------------------------------------------ | ------- |
| `--idempotency-key <key>` | repeat the request an earlier run sent with this key; leave it out for a new request |         |
| `--auto-idempotency-key`  | accepted for older scripts: a key is always generated                                |         |
| `--token-stdin`           | read the confirmation token from stdin                                               |         |

### `kash redeem`

Redeem a settled position: a resolved market's winning outcome, or a cancelled market's refund.

**Arguments**

- `<marketId>` — market UUID

**Options**

| Flag                      | Description                                                                          | Default |
| ------------------------- | ------------------------------------------------------------------------------------ | ------- |
| `--idempotency-key <key>` | repeat the request an earlier run sent with this key; leave it out for a new request |         |
| `--auto-idempotency-key`  | accepted for older scripts: a key is always generated                                |         |
| `-o, --outcome <index>`   | outcome index to redeem (0-based)                                                    |         |
| `--dry-run`               | preview the request without sending — emits the would-be body and resolved headers   |         |

### `kash portfolio`

View your portfolio.

#### `kash portfolio show`

Show the aggregate portfolio summary.

#### `kash portfolio positions`

List active positions.

**Options**

| Flag                | Description         | Default |
| ------------------- | ------------------- | ------- |
| `-m, --market <id>` | filter by market id |         |

### `kash balance`

Show the account's USDC: on chain, held by pending withdrawals, and available.

### `kash withdraw`

Withdraw the account's USDC to an address (an agent account's key with withdrawals:write).

**Arguments**

- `<amount>` — USDC to withdraw, as a decimal (e.g. 25 or 12.5): what leaves the balance

**Options**

| Flag                      | Description                                                                          | Default    |
| ------------------------- | ------------------------------------------------------------------------------------ | ---------- |
| `--idempotency-key <key>` | repeat the request an earlier run sent with this key; leave it out for a new request |            |
| `--auto-idempotency-key`  | accepted for older scripts: a key is always generated                                |            |
| `--to <address>`          | the destination address                                                              |            |
| `--network <network>`     | the destination network: solana, or one reached through the bridge                   | `"solana"` |
| `-y, --yes`               | withdraw without asking (required without a terminal, and with --json or --quiet)    |            |
| `--no-wait`               | return once the withdrawal is accepted, without waiting for it to finish             |            |
| `--timeout <seconds>`     | how long to wait for the withdrawal to finish (default 600)                          |            |

### `kash withdrawals`

List and read the account's withdrawals.

#### `kash withdrawals list`

List the account's withdrawals, newest first.

**Options**

| Flag                    | Description                                                                               | Default |
| ----------------------- | ----------------------------------------------------------------------------------------- | ------- |
| `-l, --limit <n>`       | page size (1-100, default 20)                                                             |         |
| `-c, --cursor <cursor>` | pagination cursor                                                                         |         |
| `-s, --status <status>` | only this status: pending, processing, confirming, bridging, completed, failed, cancelled |         |

#### `kash withdrawals get`

Show one withdrawal of the account.

**Arguments**

- `<withdrawalId>` — the withdrawal id (kash withdrawals list)

### `kash deposits`

List the account's direct USDC deposits on Solana, or wait for one.

**Options**

| Flag                    | Description                                                                 | Default |
| ----------------------- | --------------------------------------------------------------------------- | ------- |
| `-w, --wait`            | wait until deposits of at least --min-amount have arrived                   |         |
| `--min-amount <usdc>`   | with --wait: the USDC to wait for, as a decimal (default: any)              |         |
| `--since <iso>`         | only deposits recorded at or after this instant (with --wait, default: now) |         |
| `--timeout <seconds>`   | with --wait: how long to wait (default 900)                                 |         |
| `-l, --limit <n>`       | page size (1-50, default 20)                                                |         |
| `-c, --cursor <cursor>` | pagination cursor                                                           |         |

### `kash conversations`

Draft a market in a conversation with Kash (preview; markets:write scope).

#### `kash conversations start`

Start a conversation to draft a market.

**Options**

| Flag                      | Description                                                                          | Default |
| ------------------------- | ------------------------------------------------------------------------------------ | ------- |
| `--idempotency-key <key>` | repeat the request an earlier run sent with this key; leave it out for a new request |         |
| `--auto-idempotency-key`  | accepted for older scripts: a key is always generated                                |         |

#### `kash conversations send`

Send a message to a conversation; --wait prints the reply.

**Arguments**

- `<conversationId>` — conversation UUID
- `<message>` — what you want to say, up to 2,000 characters (quote it)

**Options**

| Flag                      | Description                                                                                 | Default |
| ------------------------- | ------------------------------------------------------------------------------------------- | ------- |
| `--idempotency-key <key>` | repeat the request an earlier run sent with this key; leave it out for a new request        |         |
| `--auto-idempotency-key`  | accepted for older scripts: a key is always generated                                       |         |
| `--wait`                  | wait for the reply and print it                                                             |         |
| `--create-market`         | ask Kash to turn the conversation into a market now                                         |         |
| `--timezone <iana>`       | your IANA time zone (e.g. America/Edmonton), to read dates like "next Friday" (default UTC) |         |
| `--timeout <s>`           | with --wait: give up after this many seconds (default 180)                                  |         |
| `--poll-interval <s>`     | with --wait: seconds between reads (default 3)                                              |         |

#### `kash conversations show`

Show a conversation: reply status, latest message, drafted market request.

**Arguments**

- `<conversationId>` — conversation UUID

#### `kash conversations messages`

Read a conversation transcript; --after reads only what is new.

**Arguments**

- `<conversationId>` — conversation UUID

**Options**

| Flag                 | Description                                               | Default |
| -------------------- | --------------------------------------------------------- | ------- |
| `--after <position>` | the `after` of a previous read: read only what follows it |         |
| `-l, --limit <n>`    | turns per page (1-100)                                    | `"50"`  |
| `-a, --all`          | read every page to the end of the transcript              |         |

#### `kash conversations list`

List your market conversations, newest first.

**Options**

| Flag                    | Description                                                                   | Default |
| ----------------------- | ----------------------------------------------------------------------------- | ------- |
| `-l, --limit <n>`       | page size (1-100)                                                             | `"20"`  |
| `-c, --cursor <cursor>` | pagination cursor                                                             |         |
| `-a, --all`             | walk every page (use with --json for export)                                  |         |
| `--ndjson`              | stream results as newline-delimited JSON (one record per line); implies --all |         |

### `kash requests`

Quote, submit and follow market requests (preview; markets:write scope).

#### `kash requests list`

List your market requests, newest first.

**Options**

| Flag                    | Description                                                                   | Default |
| ----------------------- | ----------------------------------------------------------------------------- | ------- |
| `--conversation <id>`   | only the requests this conversation drafted                                   |         |
| `-l, --limit <n>`       | page size (1-100)                                                             | `"20"`  |
| `-c, --cursor <cursor>` | pagination cursor                                                             |         |
| `-a, --all`             | walk every page (use with --json for export)                                  |         |
| `--ndjson`              | stream results as newline-delimited JSON (one record per line); implies --all |         |

#### `kash requests show`

Show a market request: status, fee, review feedback and market.

**Arguments**

- `<requestId>` — market request UUID

#### `kash requests quote`

Show what submitting a market request costs now, and what blocks it.

**Arguments**

- `<requestId>` — market request UUID

#### `kash requests submit`

Quote a market request, confirm the price, and submit it for review.

**Arguments**

- `<requestId>` — market request UUID

**Options**

| Flag                      | Description                                                                                                                                                                      | Default |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| `--idempotency-key <key>` | repeat the request an earlier run sent with this key; leave it out for a new request                                                                                             |         |
| `--auto-idempotency-key`  | accepted for older scripts: a key is always generated                                                                                                                            |         |
| `--launch <mode>`         | how the market launches: auto \| kash_and_x \| kash_only (default auto: keeps a launch already chosen, else announces from your X account when one is connected, else Kash only) |         |
| `-y, --yes`               | submit at the quoted price without asking (required without a terminal, and with --json or --quiet)                                                                              |         |

#### `kash requests withdraw`

Withdraw a market request that is not yet approved.

**Arguments**

- `<requestId>` — market request UUID

**Options**

| Flag                      | Description                                                                          | Default |
| ------------------------- | ------------------------------------------------------------------------------------ | ------- |
| `--idempotency-key <key>` | repeat the request an earlier run sent with this key; leave it out for a new request |         |
| `--auto-idempotency-key`  | accepted for older scripts: a key is always generated                                |         |

#### `kash requests watch`

Wait until a market request reaches a status (default: live or one that needs you).

**Arguments**

- `<requestId>` — market request UUID

**Options**

| Flag                  | Description                                                                                                                         | Default |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ------- |
| `--until <statuses>`  | comma-separated statuses to stop on (draft, submitted, changes_requested, approved, dispatching, live, failed, rejected, withdrawn) |         |
| `--timeout <s>`       | give up after this many seconds (default 600)                                                                                       |         |
| `--poll-interval <s>` | seconds between reads (default 10, minimum 1)                                                                                       |         |

### `kash webhooks`

Manage webhook delivery, signing secrets, and signature verification.

#### `kash webhooks list`

List recent webhook delivery events for the calling key.

**Options**

| Flag                    | Description                                                                                             | Default |
| ----------------------- | ------------------------------------------------------------------------------------------------------- | ------- |
| `-l, --limit <n>`       | page size (1-100)                                                                                       | `"20"`  |
| `-c, --cursor <cursor>` | opaque cursor from a previous response                                                                  |         |
| `-a, --all`             | walk every page (subject to --limit per page)                                                           | `false` |
| `--ndjson`              | stream results as newline-delimited JSON (one record per line); implies --all                           |         |
| `--status <status...>`  | filter by derived status (one of: none, pending, delivered, retrying, failed); repeat or comma-separate |         |

#### `kash webhooks rotate-secret`

Rotate the webhook signing secret for the current API key.

**Options**

| Flag               | Description                                                                              | Default |
| ------------------ | ---------------------------------------------------------------------------------------- | ------- |
| `-y, --yes`        | skip the interactive confirmation (required for --json --quiet)                          |         |
| `-o, --out <path>` | save the secret in this new file (mode 0600; default: a new file beside the config file) |         |
| `--show-secret`    | print the secret instead of saving it                                                    |         |

#### `kash webhooks redeliver`

Re-queue a webhook event for delivery.

**Arguments**

- `<eventId>` — webhook event UUID

#### `kash webhooks verify`

Verify a captured X-Kash-Signature against the raw body and secret.

**Options**

| Flag                       | Description                                                          | Default |
| -------------------------- | -------------------------------------------------------------------- | ------- |
| `-s, --signature <header>` | the X-Kash-Signature header value (e.g. "t=…,v1=…")                  |         |
| `--body <string>`          | raw request body as a string (use --body-file for binary-safe input) |         |
| `--body-file <path>`       | path to a file containing the raw request body                       |         |
| `--secret <value>`         | webhook signing secret (overrides KASH_WEBHOOK_SECRET)               |         |
| `--secret-file <path>`     | read secret from a file (preferred over --secret on shared shells)   |         |
| `--tolerance-ms <n>`       | replay-window tolerance in milliseconds (default 300000 = 5 minutes) |         |

#### `kash webhooks replay`

Re-sign a captured webhook payload and POST it to a target URL.

**Arguments**

- `[body]` — path to a JSON body file (omit or pass "-" for stdin)

**Options**

| Flag                         | Description                                                                                                    | Default |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------- | ------- |
| `-t, --target <url>`         | destination URL (e.g. ngrok tunnel or localhost endpoint)                                                      |         |
| `-s, --secret <secret>`      | webhook signing secret (overrides KASH_WEBHOOK_SECRET)                                                         |         |
| `--secret-file <path>`       | read the signing secret from a file (preferred — keeps the value out of argv and env)                          |         |
| `--secret-env <name>`        | read the signing secret from this environment variable (default: KASH_WEBHOOK_SECRET)                          |         |
| `--timestamp-ms <ms>`        | unix-ms timestamp for the signature header (default: current time)                                             |         |
| `--signature-header <name>`  | override the signature header name (default: X-Kash-Signature)                                                 |         |
| `--timeout-ms <ms>`          | fetch timeout (default 10000)                                                                                  |         |
| `--dry-run`                  | compute the signature header and inspect the would-be POST without sending it                                  |         |
| `--refuse-private-addresses` | hard-fail (instead of warning) when --target is a loopback / private / link-local address — recommended for CI |         |

### `kash config`

Inspect and edit ~/.kash/config.json (multi-profile).

#### `kash config show`

Print the resolved CLI configuration.

#### `kash config set`

Set a single config field.

**Arguments**

- `<key>` — config key: apiKey, baseUrl, apiVersion
- `<value>` — value to set

#### `kash config profiles`

List configured profiles in the config file.

#### `kash config use`

Switch the active profile (writes currentProfile to the config file).

**Arguments**

- `<profile>` — profile name

**Options**

| Flag          | Description                                                                                                                      | Default |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------- | ------- |
| `--allow-new` | permit switching to a profile that does not yet exist (you must populate it via `kash auth set-key --profile <name>` afterwards) |         |

#### `kash config remove`

Delete a named profile from the config file.

**Arguments**

- `<profile>` — profile name to remove

**Options**

| Flag        | Description                                                 | Default |
| ----------- | ----------------------------------------------------------- | ------- |
| `-y, --yes` | delete the profile even if it holds an agent account secret |         |

#### `kash config reset`

Delete ~/.kash/config.json and the agent accounts beside it.

**Options**

| Flag        | Description                                                        | Default |
| ----------- | ------------------------------------------------------------------ | ------- |
| `-y, --yes` | skip the confirmation (required to delete an agent account secret) |         |

#### `kash config export`

Dump the entire multi-profile config (secrets redacted by default).

**Options**

| Flag                | Description                                                              | Default |
| ------------------- | ------------------------------------------------------------------------ | ------- |
| `-o, --out <path>`  | write to a file instead of stdout (mode 0600)                            |         |
| `--include-secrets` | include raw API keys and account secrets in the export (round-trippable) |         |

#### `kash config import`

Merge a `kash config export` bundle into the local config (mode 0600).

**Arguments**

- `[file]` — path to a JSON bundle (omit to read from stdin)

**Options**

| Flag             | Description                                                       | Default |
| ---------------- | ----------------------------------------------------------------- | ------- |
| `--no-overwrite` | skip profiles whose name already exists locally                   |         |
| `--dry-run`      | preview the merge without writing to disk                         |         |
| `-y, --yes`      | overwrite a profile even if that deletes its agent account secret |         |

### `kash health`

Check connectivity to the Kash API. Exits 1 when not ok. Honors --timeout-ms (default 5000).

### `kash version`

Show CLI version and runtime environment.

**Options**

| Flag      | Description                                                 | Default |
| --------- | ----------------------------------------------------------- | ------- |
| `--check` | probe npm for a newer @kashdao/cli release (cached for 24h) |         |

### `kash explain`

Look up one or more error codes and their recommended recovery steps.

**Arguments**

- `[codes] …` — error codes to explain (omit to list every known code)

### `kash schema`

Emit JSON Schema for the SDK request/response shapes.

**Arguments**

- `[name]` — optional schema name; omit to list every available schema (one of: CliConfigEnvelope, CliErrorAction, CliErrorEnvelope, ConfirmTradeBody, ConfirmTradeResponse, CreateTradeAcceptedResponse, CreateTradeBody, GetMarketResponse, GetTraceResponse, GetTradeResponse, HealthResult, ListMarketsResponse, ListTradesResponse, ListWebhookEventsResponse, MarketResource, Pagination, PortfolioSummary, PositionResource, PositionsResponse, ProblemDetails, QuoteBuyDetail, QuoteMarketSummary, QuoteResponse, QuoteSellDetail, RedeliverWebhookEvent, RedeliverWebhookResponse, RotateWebhookSecretResponse, TraceEvent, TraceEventData, TraceResource, TradeDryRunEnvelope, TradeResource, VersionManifest, WebhookEventResource)

**Options**

| Flag     | Description                                                                                                   | Default |
| -------- | ------------------------------------------------------------------------------------------------------------- | ------- |
| `--list` | emit only the schema names (cheap probe: skips the JSON Schema conversion that the full --json catalog needs) |         |

### `kash setup`

Interactive first-run wizard: configure an API key, verify, install completion.

**Options**

| Flag              | Description                                                                       | Default |
| ----------------- | --------------------------------------------------------------------------------- | ------- |
| `-y, --yes`       | accept all defaults and skip optional prompts (non-interactive)                   |         |
| `--api-key <key>` | the key itself (avoid: shell history and process lists keep it; use KASH_API_KEY) |         |

### `kash trace`

Fetch the curated event timeline for a trade's correlation id.

**Arguments**

- `<correlationId>` — correlation UUID — see `kash trade status <id> --json | jq -r .correlationId`

### `kash with-retry`

Re-run a kash command on recoverable failures (rate limits, transient errors).

**Arguments**

- `<command> …` — kash command + args; pass after `--` to disambiguate

**Options**

| Flag                     | Description                                                                                                                                                            | Default   |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- |
| `--max-attempts <n>`     | maximum total attempts including the first (default 5)                                                                                                                 | `"5"`     |
| `--initial-delay-ms <n>` | starting backoff when the envelope has no retryAfterMs (default 1000)                                                                                                  | `"1000"`  |
| `--max-delay-ms <n>`     | cap on the per-attempt wait (default 30000)                                                                                                                            | `"30000"` |
| `--retry-without-json`   | retry even when the inner command did not emit --json (no envelope to discriminate terminal from transient — opt in if you trust the inner command failed transiently) |           |

### `kash docs`

Emit the full command tree as JSON (or summary in human mode).

### `kash completion`

Shell tab-completion utilities.

#### `kash completion install`

Install bash/zsh/fish completion to your shell config.

#### `kash completion uninstall`

Remove kash completions from your shell config.
