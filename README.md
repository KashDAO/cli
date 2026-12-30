# `@kashdao/cli`

Official command-line interface for the [Kash](https://kash.bot) prediction-market protocol.

[![npm version](https://img.shields.io/npm/v/@kashdao/cli.svg)](https://www.npmjs.com/package/@kashdao/cli)
[![types](https://img.shields.io/npm/types/@kashdao/cli.svg)](https://www.npmjs.com/package/@kashdao/cli)
[![license](https://img.shields.io/npm/l/@kashdao/cli.svg)](./LICENSE)
[![Node 22+](https://img.shields.io/node/v/@kashdao/cli.svg)](https://nodejs.org)

Wraps [`@kashdao/sdk`](https://www.npmjs.com/package/@kashdao/sdk): API-key
auth against the public REST API. **Non-custodial** — Kash is an interface to a
decentralized, permissionless protocol on Solana, users own their wallets and
assets, and Kash never holds custody of user funds. The API key is a scoped,
revocable permission you grant; Kash submits the transactions you request
through it, and you can revoke it at any time. See
[SECURITY.md § Non-custodial design](./SECURITY.md#non-custodial-design)
for the full statement.

```sh
npm install -g @kashdao/cli
kash auth set-key          # asks for the key and does not show it
kash markets list --status ACTIVE
kash trade buy <market-id> --outcome 0 --amount 10 --wait
```

- **Two audiences, equally first-class.** Humans get colored tables, spinners,
  and tab completion; AI agents get `--json --quiet`, structured errors with
  machine-readable recovery actions, and full command-tree introspection via
  `kash docs --json`.
- **Stable JSON contracts.** Every shape an agent or script consumes is
  pinned to a Zod schema and exposed via `kash schema --json`.
- **Multi-profile.** AWS-CLI-style profile system for juggling
  test/staging/prod keys.
- **Zero-runtime config.** Drop in a `kash_*` API key and go — no OAuth,
  no SSO, no browser flow.

---

## Contents

- [Install](#install) · [Quickstart](#quickstart) · [Authentication](#authentication) · [Agent accounts](#agent-accounts)
- [Commands](#commands) · [Multi-profile workflow](#multi-profile-workflow)
- [AI-agent / scripting mode](#ai-agent-scripting-mode) · [Webhook signing](#webhook-signing)
- [Configuration reference](#configuration-reference) · [Operational flags](#operational-flags)
- [Stability promise](#stability-promise) · [Troubleshooting](#troubleshooting)
- [Examples](#examples) · [Development](#development) · [License](#license)

---

> 🚀 **Live on mainnet.** The production API (`api.kash.bot`) is live.
> Create an API key under **Settings → API Keys** in the
> [Kash app](https://app.kash.bot): a `kash_live_*` key auto-routes to
> production (Solana mainnet), a `kash_test_*` key auto-routes to staging
> (`api-staging.kash.bot`, Solana devnet) for dry-runs.
>
> **Every Kash market trades on Solana.** `kash markets get` shows each
> market's chain (`solana:mainnet-beta` in production, `solana:devnet` on
> staging).

## Install

Pick whichever installer fits your environment:

```sh
# 1. One-line installer (POSIX shell — checks Node version,
#    picks pnpm/yarn/npm automatically, idempotent on re-run).
curl -fsSL https://raw.githubusercontent.com/KashDAO/cli/main/scripts/install.sh | sh

# 2. npm / pnpm / yarn directly:
npm install -g @kashdao/cli
pnpm add -g @kashdao/cli
yarn global add @kashdao/cli

# 3. Zero-install (one-shot via npx — useful for CI smoke checks):
npx -y @kashdao/cli@latest --version
npx -y @kashdao/cli@latest markets list --json
```

A `kashdao/tap` Homebrew tap is planned. Until it lands, use one of the installers above.

The package installs a `kash` binary.

**Requirements:** Node.js 22 or newer. Works on macOS, Linux, and Windows
(WSL recommended). Chmod-based permission tightening is best-effort and skipped
on Windows.

The one-line installer accepts `--version <semver>`, `--pm <pnpm|yarn|npm>`,
and `--dry-run` if you want to inspect the resolved command before running it.

## Quickstart

```sh
# 1. Configure an API key (create one under Settings → API Keys at https://app.kash.bot)
#    It asks for the key and does not show it.
kash auth set-key

# 2. Browse markets
kash markets list --status ACTIVE

# 3. Place a trade and wait for settlement
kash trade buy <market-id> --outcome 0 --amount 10 --wait

# 4. Inspect your portfolio
kash portfolio show
kash portfolio positions

# 5. Once a market resolves, redeem the winning outcome
kash redeem <market-id> --outcome 0
```

## Authentication

Create an API key under **Settings → API Keys** in the
[Kash app](https://app.kash.bot) — `kash_live_*` for Solana mainnet or
`kash_test_*` for Solana devnet — then store it locally with one of:

```sh
# Persisted in ~/.kash/config.json (mode 0600). Asks for the key.
kash auth set-key

# The same from a secret store, for a script.
op read "op://Private/kash/api-key" | kash auth set-key --from-stdin

# For one shell only, nothing written to disk
export KASH_API_KEY="$(op read 'op://Private/kash/api-key')"

# Per-invocation, no persistence
KASH_API_KEY="$(op read 'op://Private/kash/api-key')" kash markets list
```

Inspect the resolved auth state with `kash auth status` (offline; does not call
the API). When you need a fresh shell or to log out:

```sh
kash auth logout            # clears apiKey from the active profile
kash config reset --yes     # nuclear: deletes ~/.kash/config.json and every agent account file
```

Every authenticated `kash` command requires an API key. The CLI fails
fast with a clear `AUTH_REQUIRED` message if no key is configured
(`kash config show` to check). Per-key rate limits and audit
attribution apply on every request.

## Agent accounts

An agent with no browser can create its own Kash account and keys. The
account is owned by an **account secret** that `kash signup` generates
and keeps in the profile's account file,
`~/.kash/config.json.accounts/<profile>.json` (mode 0600). No command prints it, and no flag or environment variable
takes it: whoever holds the file controls the account, so back it up.
`kash config reset`, `kash config remove` and a `kash config import` that
would drop or change a stored secret refuse without `--yes`, in every
mode, because a lost secret cannot be recovered.

```sh
# Sign up in its own profile. Choose the API host: sign-up never
# defaults to production. --accept-terms is the Terms of Use version
# your operator accepts (https://kash.bot/terms-of-use).
kash --profile agent signup --base-url https://api-staging.kash.bot/v1 \
  --accept-terms 2025-06-01 --name "research agent"

# The account and its deposit address (fund it with USDC).
kash --profile agent account show

# Its keys and every change to them.
kash --profile agent keys list
kash --profile agent account events

# Another key for another program, saved in a private file the output names,
# or rotate the profile's.
kash --profile agent keys create --name "backtester" --scopes markets:read,markets:quote
kash --profile agent keys create --name "rotated" --store

# Revoke one key with the account secret, or the profile's own key.
kash --profile agent keys revoke <keyId>
kash --profile agent keys revoke --self

# Lost or leaked key: revoke every active key and store a new one.
kash --profile agent recover --name "recovered"

# A key that receives its webhooks (the signing secret is saved beside it).
kash --profile agent keys create --name "listener" \
  --webhook-url https://agent.example.com/kash-hooks

# Replace the account secret; the new one is stored in the profile.
kash --profile agent account rotate-secret
```

- `signup` stores the secret and its `Idempotency-Key` before the first
  request. If it is interrupted, re-run the same command: it resumes the
  same sign-up. It then waits while the account is created (usually
  within a minute; up to 2 minutes), and stores the first key in the
  profile. It prints the key's prefix, never the key.
- `signup` refuses a profile that already holds a key or an account, and
  runs with `KASH_API_KEY` set, whose key would shadow the stored one.
- A `422 TERMS_VERSION_MISMATCH` (`INVALID_INPUT`) names the current
  Terms version. Nothing is retried: accepting the Terms is your
  operator's decision. A resumed sign-up keeps its secret, because the
  earlier request may have created the account, and says which
  `--accept-terms` to re-run with.
- `keys create` never prints the key: whatever keeps the output, an AI
  agent's chat included, would hold it. It saves the key in a new file,
  mode 0600, and prints the file's path (`keyFile` with `--json`), the
  key's id, name, prefix and scopes. By default the file is
  `~/.kash/config.json.keys/<profile>-<name>.key`; `--out <path>` chooses
  another. An existing file is never overwritten. Use it as
  `kash --key-from file:<file> …`. `--show-key` prints the key
  instead, and `--store` makes it the profile's key. Revoking a key does
  not delete its file, and neither does `kash config reset` or
  `kash config remove`.
- `--show-key` and `--show-secret` need `--json` when `--quiet` is set:
  `--quiet` alone would hide a value that cannot be shown again. The path of
  a saved file is printed whatever `--quiet`, `--fields` or `--filter` say.
- The file is created before the key is asked for, because the API returns
  a key only once. If saving still fails, the error names the key's id:
  revoke it with `kash keys revoke <keyId>` and run the command again.
- `keys create` and `recover` store their `Idempotency-Key` before
  sending, so an interrupted run resumes when re-run. The API keeps that
  request record, not the key, for 24 hours, so a key issue left pending
  for more than 23 hours is refused: check `kash keys list`, revoke any
  key nobody holds with `kash keys revoke`, or run `kash recover`.
- `keys create`, `keys revoke <keyId>` and `recover` act with the account
  secret and need a profile made by `kash signup`. Keys for a person's
  account are made in the [Kash app](https://app.kash.bot).
- `recover` asks for confirmation; without a terminal, or with `--json` or
  `--quiet`, pass `--yes`.
- An account holds at most 5 active keys (`CONFLICT` beyond that).
- `--scopes` takes up to nine scopes with `@kashdao/sdk` 0.7.0.
  `withdrawals:write` (move the account's USDC out) is issued only when
  named: keep a key that holds it as close as the account secret. A key
  made here has no IP allowlist.
- `--webhook-url` on `keys create` and `recover` delivers the key's
  webhooks (withdrawals, security events) to that HTTPS URL. The
  signing secret is saved in a private file too, which the output names
  (`webhookSecretFile` with `--json`) and
  `kash webhooks verify --secret-file` reads. `--show-secret` prints it
  instead, and so does `--show-key` on `keys create`.
- `account rotate-secret` generates the new secret, stores it in the
  account file before sending, and makes it the profile's secret once the
  API confirms and the new secret has opened the account. In any doubt it
  keeps both secrets and says so. If it is interrupted, re-run it: it
  finishes the same rotation. Until then the other account commands refuse
  to run. Back up
  the account file again afterwards; API keys keep working.

### Withdrawals and deposits

Withdrawing needs a key issued with an agent account's secret and the
`withdrawals:write` scope; a key made in the Kash app cannot hold it. The
other commands take any user key with `portfolio:read`.

```sh
# Fund the account: send USDC on Solana to its deposit address, then wait.
kash account show
kash deposits --wait --min-amount 25
kash balance

# Withdraw. Quotes, asks, sends and waits.
kash withdraw 10 --to <solana address>
kash withdraw 10 --to <0x address> --network base --yes --json --quiet

kash withdrawals
kash withdrawals get <withdrawalId>
```

- Amounts are decimal USDC with up to 6 fractional digits, converted to
  atomic units exactly. The network fee, and through the bridge its cost,
  come out of the amount; the quote shows the least that arrives.
- `withdraw` stops before sending when the quote names a refusal (balance,
  daily limit, network). Without a terminal, or with `--json` or `--quiet`,
  it needs `--yes`.
- Do not revoke the key that made a withdrawal until the withdrawal is
  `completed`, `failed` or `cancelled`: one not yet sent when its key is
  revoked is not sent and ends `failed`.
- With `--idempotency-key` the run repeats an earlier withdrawal, or makes a
  new one if that key has made none. The quote is then for information only: it
  is what applies to a new withdrawal, a repeat keeps the first one's figures,
  and nothing about it stops the send. If it cannot be read within 5 seconds
  the command says so before it asks. With `--json`, `quote` is then `null` and
  `quoteUnavailable` holds the reason (`TIMEOUT`, for example).
- `withdraw` prints its `Idempotency-Key` before it sends. When the answer
  is lost it exits 3 (`OUTCOME_UNKNOWN`): the USDC may have left. Look with
  `kash withdrawals`, or run the command it prints, which repeats the same
  withdrawal with the same key and never makes a second. See
  [Repeating a request safely](#repeating-a-request-safely).
- Kash reads the account's Solana history for deposits at most every 30
  seconds, when the account asks, so a deposit appears about 45 seconds
  after the transfer is finalised. `deposits --wait` asks no faster.

---

## Commands

| Group           | Subcommands                                                             |
| --------------- | ----------------------------------------------------------------------- |
| `auth`          | `set-key`, `status`, `logout`                                           |
| `signup`        | create an agent account and store its secret and first key              |
| `account`       | `show`, `events`, `usage`, `rotate-secret`                              |
| `keys`          | `list`, `create`, `revoke`: the account's API keys                      |
| `recover`       | revoke every active key of an agent account and store a new one         |
| `markets`       | `list`, `get`, `predictions`                                            |
| `quote`         | `buy`, `sell` — AMM price quotes (`markets:quote` scope)                |
| `trade`         | `buy`, `sell`, `status`, `list`, `confirm`                              |
| `redeem`        | `<marketId> --outcome <i>` — redeem a settled position                  |
| `portfolio`     | `show`, `positions`                                                     |
| `balance`       | the account's USDC: on chain, held by withdrawals, available            |
| `withdraw`      | `<amount> --to <address>` — withdraw USDC (`withdrawals:write`)         |
| `withdrawals`   | `list`, `get` — the account's withdrawals                               |
| `deposits`      | list direct USDC deposits, or `--wait` for one                          |
| `conversations` | `start`, `send`, `show`, `messages`, `list` — draft a market (preview)  |
| `requests`      | `list`, `show`, `quote`, `submit`, `withdraw`, `watch` (preview)        |
| `webhooks`      | `list`, `rotate-secret`, `redeliver`, `verify`, `replay`                |
| `config`        | `show`, `set`, `profiles`, `use`, `remove`, `reset`, `export`, `import` |
| `health`        | (top-level; honors `--timeout-ms`, exits 1 when down)                   |
| `version`       | (top-level; also accepts `--json`)                                      |
| `explain`       | `[codes...]` — error code lookup (multi-code allowed)                   |
| `schema`        | `[name]` — JSON Schema for SDK + CLI envelopes                          |
| `setup`         | first-run interactive wizard (auth + verify + completion)               |
| `trace`         | `<correlationId>` — curated event timeline for a trade                  |
| `with-retry`    | `-- <command> [args...]` — repeat one request until it is answered      |
| `docs`          | full command tree (use `--json` for the agent surface)                  |
| `completion`    | `install`, `uninstall`                                                  |

Run `kash <command> --help` for full option reference. Every command's `--help`
includes worked examples for both human and `--json --quiet` invocations.

Disputes, revenue share, competitions and the trade-history export have no
command: use the [HTTP API](https://docs.kash.bot/developer-docs/rest-api/overview).

## Multi-profile workflow

The CLI supports AWS-CLI-style profiles for juggling multiple keys:

```sh
# Issue keys against multiple environments
kash --profile prod    auth set-key
kash --profile staging auth set-key
kash --profile ci      auth set-key --from-stdin < "$KEY_FILE"

# Switch the active profile (writes currentProfile to ~/.kash/config.json)
kash config use staging

# List configured profiles
kash config profiles
# {
#   "current": "staging",
#   "source": "file",
#   "profiles": ["ci", "prod", "staging"]
# }

# Override the active profile per-invocation
kash --profile prod markets list

# Override via environment for a sub-shell
KASH_PROFILE=ci kash trade list

# Remove a profile (refuses the one last chosen and the one KASH_PROFILE selects)
kash config remove staging
```

The on-disk file at `~/.kash/config.json` looks like (agent account
state is kept apart, in `~/.kash/config.json.accounts/<profile>.json`):

```json
{
  "version": 1,
  "currentProfile": "staging",
  "profiles": {
    "prod": { "apiKey": "kash_live_…" },
    "staging": { "apiKey": "kash_test_…", "baseUrl": "https://api-staging.kash.bot/v1" },
    "ci": { "apiKey": "kash_live_…" }
  }
}
```

Resolution order: explicit `--profile <name>` flag → `KASH_PROFILE` env →
`currentProfile` in the file → `default`.

Agent account files sit in a directory beside the config file, named
after it (`~/.kash/config.json.accounts/`; for `--config ./ci.json`,
`./ci.json.accounts/`), at mode 0600 in a 0700 directory. The CLI reads,
writes and deletes only the `<profile>.json` files there (and their lock
and temporary files): anything else in that directory is left alone, by
`kash config reset` too. Every write goes to a temporary file that is
renamed over the target. A symlinked `~/.kash/config.json` or account
file is written through: the file the link names is replaced and the
link stays, and a link to a file that does not exist is refused.

---

## AI-agent / scripting mode

Every command supports `--json` and `--quiet` for machine consumption:

```sh
# JSON mode, suppress spinners/info — ideal for AI agents and CI.
kash markets list --status ACTIVE --json --quiet | jq '.data[0].id'

# Place a trade, block on settlement, parse the resulting tx hash.
kash trade buy <id> --outcome 0 --amount 5 --wait --json --quiet | jq -r .txHash

# Stream paginated reads as NDJSON (one record per line).
kash markets list --ndjson | while read -r line; do echo "$line" | jq -r .id; done
```

### Agent discovery surface

Three commands expose the CLI's shape in machine-readable form so an
AI agent can plan calls without scraping help text:

| Command                        | What it returns                                                                                                                                  |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `kash docs --json`             | Full command tree (every command, argument, option, alias, default value).                                                                       |
| `kash schema [<name>] --json`  | JSON Schema for SDK request/response shapes + CLI-owned envelopes (`CreateTradeBody`, `TradeResource`, `MarketResource`, `CliErrorEnvelope`, …). |
| `kash explain [<code>] --json` | Error catalog with `recoverable`, `retryAfterMs`, `docsUrl`, and structured recovery `actions[]`.                                                |

For first-time agent setup, dump everything into one document:

```sh
kash version --json   > kash-surface.json   # cli/sdk/node/platform versions
kash docs    --json  >> kash-surface.json   # full command tree
kash schema  --json  >> kash-surface.json   # every JSON Schema
kash explain --json  >> kash-surface.json   # every error code + recovery actions
```

See [`examples/agent-discovery.py`](./examples/agent-discovery.py) for a runnable
recipe that loads this into an agent's startup context.

### Error envelope contract

Every command emits this shape on `--json` failures. The shape is
SemVer-stable; pin to it.

```json
{
  "ok": false,
  "error": {
    "code": "RATE_LIMITED",
    "message": "Rate limit exceeded",
    "recoverable": true,
    "retryAfterMs": 30000,
    "docsUrl": "https://docs.kash.bot/developer-docs/rest-api/rate-limits",
    "requestId": "req_abc",
    "apiCode": "RATE_LIMIT_EXCEEDED",
    "suggestion": "Retry in 30s. Limits by tier: https://docs.kash.bot/developer-docs/rest-api/rate-limits",
    "actions": [
      {
        "type": "wait_and_retry",
        "delayMs": 30000,
        "description": "Wait 30s then re-run the same command."
      },
      {
        "type": "open_url",
        "url": "https://docs.kash.bot/developer-docs/rest-api/rate-limits",
        "description": "Read the rate limits by tier."
      }
    ]
  }
}
```

**Required:** `code`, `message`, `recoverable`, `actions`. **Optional:**
`retryAfterMs`, `docsUrl`, `requestId`, `suggestion`, `apiCode`,
`idempotencyKey`, `clientRequestId`. The last two name the request that
failed, on every command that moves money. Action
variants: `run_command`, `set_env`, `wait_and_retry`, `open_url`,
`check_input`.

`code` is the CLI's catalog code (`kash explain <code>`). `apiCode` is the
API's own problem code, present when the failure is an API answer and absent
for one the API never answered (network, timeout, invalid CLI input). Several
API codes share one `code`: `WITHDRAWALS_HELD`, `DAILY_LIMIT_EXCEEDED` and
`INSUFFICIENT_BALANCE` are all `CONFLICT`, so branch on `apiCode` to tell them
apart. `kash explain <apiCode>` prints the API's page for it, when this version
has one.

A `403` is `INSUFFICIENT_SCOPE` only when the key lacks a scope. Any other
refusal (the caller's location, the key's IP allowlist, a suspended account,
a feature not yet open to the account) is `FORBIDDEN`, with the reason in
`apiCode` and, when this version has a page for that code, an action that runs
`kash explain <apiCode>`; another key will not fix it.

Fetch the formal Zod-derived JSON Schema with:

```sh
kash schema CliErrorEnvelope --json
```

### Exit codes

- `0` — success
- `1` — generic error (validation, server, network, etc.)
- `2` — auth failure (missing or invalid API key, missing scope, or another
  `403` refusal: `FORBIDDEN`)
- `3` — `OUTCOME_UNKNOWN`: a request that moves money was sent and whether it
  was carried out is not known. Never send a new one.
- `4` — `ACCEPTED_NOT_FINISHED`: the withdrawal or trade exists, and the
  command stopped waiting for it to finish. Never send it again.

### Repeating a request safely

An answer can be lost after the API has acted: a dropped connection, a reply
cut short, a server error, Ctrl-C. Every command that moves money or submits
something (`trade buy`, `trade sell`, `trade confirm`, `withdraw`, `redeem`,
`requests submit`, `requests withdraw`) treats that as unknown, never as "not
sent":

- It prints the request's id and the command that repeats it **before** it
  sends. With `--json` that is one line on stderr: `{ "event": "sending",
"idempotencyKey", "clientRequestId", "replay" }`. `--quiet` does not hide it.
- When the answer is lost it exits 3 with `OUTCOME_UNKNOWN`, the id in
  `idempotencyKey` (and `clientRequestId` for a trade), a read-only check in
  `actions[0]` and the command that repeats the same request in `actions[1]`.
- A refusal (`403`, `429`) that follows an unclear attempt settles nothing
  about that attempt, so the outcome stays unknown.

**A trade is identified by its client request id.** With the same id an order
is placed once, however often and however much later it is sent. An
idempotency key alone does not guarantee that: the API forgets a key when it
answers with an error, and an error can follow a trade it has already
recorded. The CLI always sends a client request id with a trade. To choose it
yourself, so that your own program can repeat the order after a crash:

```sh
ORDER_FILE="$HOME/.kash-orders/order-1"   # a new name for each new order
mkdir -p "$HOME/.kash-orders"; [ -s "$ORDER_FILE" ] || uuidgen > "$ORDER_FILE"
kash with-retry -- trade buy <id> --outcome 0 --amount 10 \
  --client-request-id "$(cat "$ORDER_FILE")" --wait --json --quiet
```

The id is saved before the first attempt and read back by every later run, so
running the block again repeats the same order. An id made afresh each time
(`--client-request-id "$(uuidgen)"`) would place another.

For a withdrawal the `Idempotency-Key` is enough: the same command with
`--idempotency-key <key>` repeats the withdrawal that key made. Save that key
in a file in the same way. A winning outcome is
redeemed once per market, whatever key is sent.

`--auto-idempotency-key` is accepted for older scripts and does nothing more:
a key is always generated.

### Retry-loop wrapper

`kash with-retry [opts] -- <command> [args...]` re-runs any kash
command when the structured error envelope reports a failure that may
pass. The retry policy reads `code` (`RATE_LIMITED`, `NETWORK`,
`TIMEOUT`, `MAINTENANCE`, `SERVER_ERROR` are retryable;
`INVALID_INPUT`, `AUTH_REQUIRED`, `NOT_FOUND` etc. fail fast) and
honours the `retryAfterMs` field when present, falling back to
exponential backoff otherwise.

```sh
# Retry up to 5 times, with the wait dictated by the server.
kash with-retry --max-attempts 5 -- markets list --status ACTIVE --json --quiet

# One order, however many attempts it takes and however often this is run.
ORDER_FILE="$HOME/.kash-orders/order-1"   # a new name for each new order
mkdir -p "$HOME/.kash-orders"; [ -s "$ORDER_FILE" ] || uuidgen > "$ORDER_FILE"
kash with-retry -- trade buy <id> --outcome 0 --amount 10 \
  --client-request-id "$(cat "$ORDER_FILE")" --wait --json --quiet
```

**One run is one request.** Every attempt sends the same idempotency key and,
for a trade, the same client request id, however you wrote the inner command.
A run therefore places one trade, or makes one withdrawal, at most. It retries
exits 3 and 4 with that same request, so when the wait of an accepted trade
runs out the next attempt follows the same trade. Starting `with-retry` again
is a new request, unless you pass the id or key the first run printed. One
`with-retry` inside another is refused.

The wrapped command MUST come after `--`. Without `--json`, the
wrapper falls back to a fixed exponential schedule (1s, 2s, 4s, …
capped at `--max-delay-ms`).

### Tracing a trade end-to-end

`kash trace <correlationId>` returns the curated event timeline for a
single trade — every event the pipeline emits as the trade moves through
intent parsing → funding → bridge → execution → webhook delivery.

```sh
# Get the correlation id from any trade response and trace it.
CID=$(kash trade buy <market-id> --outcome 0 --amount 10 --json --quiet | jq -r .correlationId)
kash trace "$CID"
```

The server returns a sanitized timeline — raw event payloads are never
exposed; only an allowlisted subset of fields (`txHash`, `tokensOut`,
`errorCode`, etc.) appears. JSON output is pinned to `GetTraceResponse`
(fetch the schema with `kash schema TraceResource --json`).

### Dry-run preview

Pass `--dry-run` to `kash trade buy/sell` to preview the request without
sending it. The CLI validates inputs and emits the would-be body, with the
idempotency key and client request id if you named one (the real run makes its
own otherwise) — no API call, no auth required. Useful for
agents planning trades and humans sanity-checking before committing.

```sh
$ kash trade buy <id> --outcome 0 --amount 10 --dry-run --json
{
  "wouldSend": {
    "marketId": "9f0b…",
    "outcomeIndex": 0,
    "amount": "10",
    "side": "buy"
  },
  "idempotencyKey": null,
  "endpoint": { "method": "POST", "path": "/v1/trades" }
}
```

The envelope is pinned to `TradeDryRunEnvelope` — fetch the full Zod
schema with `kash schema TradeDryRunEnvelope --json`.

### Drafting and submitting a market (preview)

Market creation through the API is in preview: until it launches, these
commands answer `MAINTENANCE` (`503 ROUTE_DISABLED`). They need a key with
the `markets:write` scope. A partner key names the user with `--account`.

```sh
# Draft the market in a conversation with Kash.
CONV=$(kash conversations start --json --quiet | jq -r .id)
kash conversations send "$CONV" "Will Calgary get 10 cm of snow on 1 December 2026?" --wait

# Once the reply holds a draft, the conversation names its market request.
REQ=$(kash conversations show "$CONV" --json --quiet | jq -r .marketRequestId)

# See the price: seed, Kash's cover, what you pay, the launch, every blocker.
kash requests quote "$REQ"

# Submit: shows the quote, asks you to confirm, and sends the quoted price
# back, so the API refuses the submit rather than charge more than you saw.
kash requests submit "$REQ"

# Follow it through review until it is live (or needs you).
kash requests watch "$REQ"
```

`kash requests submit` refuses with `SUBMIT_BLOCKED` (exit 1), naming every
blocker, when the quote says the request cannot be submitted. Without a
terminal, or with `--json`/`--quiet`, it needs `--yes` (an agent reads
`kash requests quote` first). `--launch auto|kash_and_x|kash_only` picks the
launch; `auto` keeps a launch already chosen, else announces from the
user's X account when one is connected and launches on Kash only when none
is. You pay only once review approves the request. Amounts in `--json` are
atomic USDC (6 decimals) as digit strings, and a status the CLI does not
know yet is passed through as the API sent it.

---

## Webhook signing

Kash webhooks are signed with HMAC-SHA256 in a Stripe-compatible format
(`X-Kash-Signature: t=<unix-ms>,v1=<hex>`). The SDK's `verifySignature`
helper handles parsing, replay-window enforcement, and constant-time
comparison.

```ts
import { KashClient } from '@kashdao/sdk';
const kash = new KashClient({}); // no apiKey needed for verifySignature

// In your HTTP handler — use the *raw* request body, not a re-serialised JSON.
const result = await kash.webhooks.verifySignature(rawBody, signatureHeader, secret);
if (!result.valid) {
  // Not 400: that tells Kash to stop sending the event.
  return res.status(401).send(result.reason);
}
```

Rotate the signing secret with `kash webhooks rotate-secret`. It saves the
new one in a new private file (mode 0600) and prints the path; `--out <path>`
chooses the file and `--show-secret` prints the secret instead. For 7 days
each delivery carries a signature made with each secret, so the old one
keeps verifying. See
[`examples/webhook-receiver.ts`](./examples/webhook-receiver.ts) for a
production-shaped Fastify receiver.

---

## Configuration reference

### Per-profile fields (in `~/.kash/config.json`)

| Field        | Type      | Default                   | Notes                                           |
| ------------ | --------- | ------------------------- | ----------------------------------------------- |
| `apiKey`     | `string?` | unset                     | Must start with `kash_`. Stored at mode `0600`. |
| `baseUrl`    | `string?` | `https://api.kash.bot/v1` | Validated as a URL. See the note below.         |
| `apiVersion` | `string?` | `2026-08-19`              | Public-API version pin (`YYYY-MM-DD`).          |

A live key is never sent to the staging API, nor a test key to production:
the command stops with `CONFIGURATION` and says which setting to change. Any
other address, a mirror or a local mock, takes either key.

### Environment variables (override file)

| Variable           | Field               | Notes                                                     |
| ------------------ | ------------------- | --------------------------------------------------------- |
| `KASH_API_KEY`     | `apiKey`            | Highest precedence for the auth key.                      |
| `KASH_BASE_URL`    | `baseUrl`           |                                                           |
| `KASH_API_VERSION` | `apiVersion`        | `YYYY-MM-DD`. `--api-version` overrides it.               |
| `KASH_DEBUG`       | (mirrors `--debug`) | Set to `1`/`true`/`yes`/`on` to enable lifecycle traces.  |
| `KASH_PROFILE`     | (active profile)    | Equivalent to `--profile <name>` for the next invocation. |
| `KASH_CONFIG`      | (config path)       | Equivalent to `--config <path>`.                          |
| `NO_COLOR`         | (color output)      | Set to anything truthy to disable ANSI escapes.           |

### API versions

`apiVersion` defaults to `2026-08-19`, the version that serves Solana markets.
Pinning `2026-04-29` hides Solana markets from `kash markets list` and makes
`kash markets get` refuse them, so it cannot see any market open today.

```sh
kash config set apiVersion 2026-08-19
```

Each market names its chain in `chainRef` (`solana:mainnet-beta` in
production, `solana:devnet` on staging); `kash markets get` prints it.

**Upgrading from 0.2.x or earlier:** profile fields this version no longer
has are dropped when the file is read and removed from it on the next write:
the chain setting (`defaultChain`, or `defaultChainId` from 0.1.x) and the
direct-mode fields (`rpcUrl`, `smartAccount`, `bundlerUrl`,
`bundlerProvider`, `signerKeyRef`, `customChain`). Their environment variables
are no longer read. `kash config import` migrates old bundles the same way.
The `protocol` and `eoa` command groups are gone; trade, quote and redeem
through the API-backed commands.

### Resolution order

For each field, highest precedence first:

1. Environment variable.
2. Active profile in `~/.kash/config.json`.
3. Built-in default.

`--key-from <source>` names the only source of the API key for one command,
whatever else is set. The command stops, and sends nothing, when that source
holds no key.

- `profile`: the key stored in the profile, at the profile's own address.
  `KASH_BASE_URL` is ignored, so it cannot send the key to another host.
  `--base-url` still applies.
- `env`: the key in `KASH_API_KEY`.
- `file:<path>`: the key in a file, as `kash keys create` saves it. Write the
  path in full, because a shell does not expand `~` after `file:`.

The commands the CLI prints for you to run carry it, so they act on the same
key as the run that printed them. When `profile` made a run ignore
`KASH_BASE_URL`, they name the address it used as `--base-url` instead.

It takes no key as its value. `kash setup` and `kash auth set-key`, which
store a key, and `kash with-retry`, whose command takes the flag itself,
refuse it.

For the active profile name itself:

1. Explicit `--profile <name>` flag.
2. `KASH_PROFILE` environment variable.
3. `currentProfile` field in the config file.
4. `default`.

For the config file path itself:

1. Explicit `--config <path>` flag.
2. `KASH_CONFIG` environment variable.
3. `~/.kash/config.json`.

### Operational flags

| Flag                  | Purpose                                                                                                                                                                                                 |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--profile <name>`    | Pick a stored credential profile.                                                                                                                                                                       |
| `--config <path>`     | Override `~/.kash/config.json` location.                                                                                                                                                                |
| `--key-from <source>` | Send only the key of this source: `profile`, `env` or `file:<path>`. See [Resolution order](#resolution-order).                                                                                         |
| `--debug`             | Stream SDK request/response/retry/error traces to stderr. With `--json` becomes NDJSON.                                                                                                                 |
| `--base-url <url>`    | Override API base URL (staging tests, CI matrix builds).                                                                                                                                                |
| `--max-retries <n>`   | Override SDK retry budget (0-10).                                                                                                                                                                       |
| `--timeout-ms <n>`    | Override SDK request timeout.                                                                                                                                                                           |
| `--json`              | Emit machine-readable JSON instead of human-formatted output.                                                                                                                                           |
| `--fields <list>`     | Project comma-separated dot-paths on `--json`/`--ndjson` output (e.g. `id,outcomes.label`). See [Field projection](#field-projection).                                                                  |
| `--filter <expr>`     | Boolean predicate on `--json`/`--ndjson` entries (e.g. `'status==ACTIVE && outcomeCount>2'`). See [Filter DSL](#filter-dsl).                                                                            |
| `--quiet`             | Suppress spinners, progress, and informational logs.                                                                                                                                                    |
| `--account <id>`      | Partner keys: the partner account (UUID) to act for, sent as `Kash-Account`. Taken by `trade`, `portfolio`, `balance`, `redeem`, `trace`, `conversations` and `requests`; any other command refuses it. |
| `--no-color`          | Disable ANSI escapes (also honors `NO_COLOR`).                                                                                                                                                          |

### Field projection

Pass `--fields <list>` alongside `--json` or `--ndjson` to narrow output to
the dot-paths you care about. Reduces tokens for AI agents and noise for
shell pipelines, without spinning up `jq`.

```sh
# Top-level fields:
kash markets list --json --fields id,title,status

# Nested paths and array splay (entries inside arrays project per-element):
kash markets get <id> --json --fields title,outcomes.label,outcomes.tokenAddress

# Paginated envelopes preserve `pagination`/`meta` unchanged; only the
# `data` array entries are projected.
kash trade list --json --fields id,status,txHash --quiet | jq -c
```

### Filter DSL

Pass `--filter <expr>` alongside `--json` or `--ndjson` to keep only
entries matching a boolean predicate. Tiny DSL — `==`, `!=`, `<`,
`<=`, `>`, `>=`, `&&`, `||`, dotted field paths, numbers, booleans,
`null`, bare-word string values. Composes with `--fields`: filter
runs first, then projection narrows the survivors.

```sh
# Equality + comparison + boolean composition.
kash markets list --json --filter 'status==ACTIVE && outcomeCount>2'

# Filter on a dotted path.
kash trade list --json --filter 'webhookDelivery.status==delivered'

# Compose with --fields. The filter sees the FULL record; projection
# runs on what survives.
kash markets list --json --filter 'status==ACTIVE' --fields id

# NDJSON streams skip non-matching records entirely.
kash trade list --ndjson --filter 'side==buy && status==completed' | wc -l
```

Type-coerced equality means `outcomeCount==2` matches both `2` and
`"2"`. Ordered comparisons (`<`, `>`, `<=`, `>=`) require both sides
to be finite numbers; otherwise the entry fails the predicate. The
DSL is intentionally narrow — for richer queries, pipe `--json` through
`jq`.

Path syntax: comma-separated, dot-segmented. Segments must match
`[A-Za-z_][A-Za-z0-9_]*`. Missing paths drop silently (jq semantics).
The flag is a no-op for human output and for non-JSON commands.

### `--debug` trace shape

With `--debug --json`, each SDK lifecycle event is emitted to **stderr** as a
single line of NDJSON. Pipe stderr separately if your tooling expects clean
NDJSON on a single stream.

```jsonc
// onRequest
{ "event": "request", "method": "GET", "url": "/v1/markets", "attempt": 1, "idempotencyKey": null }
// onResponse
{ "event": "response", "method": "GET", "url": "/v1/markets", "attempt": 1, "status": 200, "durationMs": 142, "requestId": "req_abc" }
// onRetry
{ "event": "retry", "method": "POST", "url": "/v1/trades", "attempt": 2, "reason": "rate_limit", "delayMs": 1000 }
// onError
{ "event": "error", "method": "POST", "url": "/v1/trades", "attempt": 3, "status": 429, "code": "RATE_LIMIT_EXCEEDED", "durationMs": 87 }
```

`reason` is one of `rate_limit`, `server_error`, `network`, `timeout`. Without
`--json`, the same events are rendered as compact human-readable lines on
stderr.

---

## Stability promise

`@kashdao/cli` is currently `0.x` — under [Semantic Versioning](https://semver.org/)'s
own rules, `0.x` minor bumps may technically break anything. **We commit to
treating the contracts below as if SemVer-stable even before 1.0.** Additions
are minor bumps, behaviour changes or removals are major bumps. The 1.0
release will lock this in formally and remove the asterisk; until then, every
0.x release that ships will be reviewed against this list.

### Stable contracts

- **`--json` output shapes** for every command (validated by Zod schemas
  available via `kash schema --json`).
- **The CLI error envelope** (`kash schema CliErrorEnvelope --json`).
- **The version manifest shape** (`kash version --json`).
- **The `--debug` NDJSON trace shape** (documented above).
- **Exit codes** (`0` ok, `1` generic error, `2` auth failure, `3` outcome
  unknown, `4` accepted, not finished).
- **Error `code` strings** in the catalog (`kash explain --json`). New codes
  appear in minor versions; existing codes never change meaning.
- **The `~/.kash/config.json` v1 file format**. Migrations to v2 will be
  automatic and forward-compatible.

### Not stable

- Human-mode (non-`--json`) output formatting (tables, prose, color choices).
  Scripts that rely on it should switch to `--json --quiet`.
- Internal module structure (`packages/cli/src/`); only the binary surface
  is the public API.
- Help text wording.

### Deprecation policy

Behaviour changes that don't break the stable contracts are minor bumps
without warning. Anything that does will:

1. Be announced in the `CHANGELOG.md` of the deprecating release.
2. Continue to work for at least one minor version.
3. Emit a stderr warning when used (humans only; agents using `--json` see
   no functional change until the major bump).

**The one exception is security.** When keeping the old behaviour would go on
exposing a key, a secret or funds, it changes in the next minor version
without that notice. The `CHANGELOG.md` entry says so and names the way to get
the old output, if there is one. 0.6.0 did this when it stopped printing new
keys and signing secrets.

---

## Troubleshooting

### `[AUTH_REQUIRED] No API key configured.`

You haven't set an API key. Run `kash auth set-key`, which asks for it
(create a key under Settings → API Keys at https://app.kash.bot) or set
`KASH_API_KEY` in your environment. Every authenticated command needs
a key — only `kash --version`, `kash --help`, and `kash explain <code>`
work fully offline.

### `[INVALID_INPUT] --max-retries must be …`

CLI flag values are validated up front. The error envelope's `actions[0]`
of type `check_input` names the bad field. Look up the constraints in
the [Operational flags](#operational-flags) table or run
`kash <command> --help`.

### `[RATE_LIMITED]` with `retryAfterMs`

You're over your tier's rate limit. The error envelope tells you exactly
how long to wait. Either honor it programmatically (see
[`examples/trade-replay.sh`](./examples/trade-replay.sh)) or read the
[limits by tier](https://docs.kash.bot/developer-docs/rest-api/rate-limits).

### `[CONFLICT]` on `kash trade buy/sell`

An `Idempotency-Key` used for a different order, the trade is awaiting
high-value confirmation, or the market closed between fetch and order. Inspect
with `kash trade list` before retrying.

### `[NETWORK]` or `[TIMEOUT]`

Network path issues. The CLI already retries automatically; this means
retries were exhausted. Check connectivity to `api.kash.bot`. Retry with
`--timeout-ms 60000 --max-retries 5` if your environment has latency
spikes. A command that moves money answers these codes only when nothing was
sent; otherwise it answers `OUTCOME_UNKNOWN`.

### `[OUTCOME_UNKNOWN]` (exit 3)

The request may have moved money. Do not run the command afresh. Run the check
the error names, or the command it prints, which repeats the same request. See
[Repeating a request safely](#repeating-a-request-safely).

### `[CONFIGURATION] Config file at … is invalid`

The on-disk `~/.kash/config.json`, or an agent account file under
`~/.kash/config.json.accounts/`, is malformed. The error message names the file and
the field. Back the file up first: an agent account's secret cannot be
recovered. Then fix it by hand (it is JSON) or move it aside.

### Diagnosing any other failure

Run with `--debug` to see SDK request/response/retry traces. With
`--debug --json` you get NDJSON on stderr — pipe it through `jq` to inspect
the request flow:

```sh
kash trade buy … --debug --json --quiet 2> >(jq .)
```

Capture `kash version --json` for issue triage:

```sh
kash version --json
# {
#   "cli": "0.1.0",
#   "sdk": "0.1.0",
#   "node": "v22.4.1",
#   "platform": "darwin",
#   "release": "23.6.0",
#   "arch": "arm64"
# }
```

Run `kash explain <code>` for any error code to get the catalog entry
including recommended recovery actions. File a bug at
https://github.com/KashDAO/cli/issues with the version manifest, the
`requestId` from the failing envelope, and the failing command.

---

## Examples

Worked recipes for both human scripts and AI agents in
[`examples/`](./examples/):

| File                  | Audience              | Demonstrates                                                                                      |
| --------------------- | --------------------- | ------------------------------------------------------------------------------------------------- |
| `buy-and-follow.sh`   | Bash scripts, CI      | Place a trade, block on settlement with `--wait`, parse the tx hash from `--json --quiet` output. |
| `trade-replay.sh`     | Reliability engineers | One order id, kept across attempts and runs, so a repeated order is placed once.                  |
| `portfolio-export.sh` | Data ops, accountants | Stream all positions and trades as NDJSON; pipe through `jq` for filtering.                       |
| `webhook-receiver.ts` | Backend engineers     | Production-shaped Fastify receiver verifying `X-Kash-Signature` with `verifySignature`.           |
| `ai-agent.py`         | LLM/agent engineers   | Python loop calling `kash --json --quiet`, recovering from errors via `kash explain`.             |
| `agent-discovery.py`  | LLM/agent engineers   | Use `kash docs --json` and `kash schema` to teach an agent the CLI surface at startup.            |

---

## Development

```sh
pnpm --filter @kashdao/cli build
pnpm --filter @kashdao/cli test:unit
pnpm --filter @kashdao/cli typecheck
pnpm --filter @kashdao/cli lint
```

Run the bundled binary against a local API:

```sh
KASH_BASE_URL=http://localhost:3001/v1 \
KASH_API_KEY=kash_test_… \
node packages/cli/dist/index.js markets list
```

The CLI ships as a single ESM bundle (~85 KB) with an executable
shebang. Dependencies pinned in `package.json`: `commander`, `chalk`,
`cli-table3`, `omelette`, `ora`, `zod`, `zod-to-json-schema`, plus
`@kashdao/sdk` (workspace).

## Reporting issues / security

- General bugs: https://github.com/KashDAO/cli/issues
- Security disclosures: see [`SECURITY.md`](./SECURITY.md). Email
  `security@kash.bot`; do not file a public issue.

## License

MIT — see [`LICENSE`](./LICENSE).
