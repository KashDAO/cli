# Changelog

All notable changes to `@kashdao/cli` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

While the package is `0.x`, minor versions may include breaking changes —
breaking changes are explicitly called out in the entry. See the
**Stability promise** section of `README.md` for what is and is not part
of the SemVer-stable contract.

The runtime contract surface (error envelope, version manifest, config
envelope, command tree) is also pinned by `tests/unit/contracts.test.ts`
— any drift there forces a deliberate update to both the schema and
the test, which surfaces in this changelog.

## [Unreleased]

## [0.6.0] - 2026-12-30

### Added

- `--key-from profile|env|file:<path>` names the only source of the API key
  for one command. It stops before it sends anything when that source holds
  no key, and it takes no key as its value. `profile` also uses the
  profile's own address, whatever `KASH_BASE_URL` says. Without the flag
  nothing changes: `KASH_API_KEY` still overrides the profile, even with
  `--profile`. `sources.apiKey` in `kash config show` and `kash auth status`
  can now be `key-file`.

### Changed

- **Breaking, a deliberate security exception: a new API key or webhook
  signing secret is no longer printed.** Whatever keeps the output, an AI
  agent's chat included, would hold it. Each is now saved in a new private
  file (mode 0600, never overwriting one) and the output names the file.
  This changes `--json` output without the one minor version of notice the
  README promises, because printing secrets for one more version would leak
  more of them.

  | Command                                  | `--json` before | `--json` now        | The old output  |
  | ---------------------------------------- | --------------- | ------------------- | --------------- |
  | `kash keys create`                       | `key`           | `keyFile`           | `--show-key`    |
  | `kash keys create --webhook-url`         | `webhookSecret` | `webhookSecretFile` | `--show-key`    |
  | `kash keys create --store --webhook-url` | `webhookSecret` | `webhookSecretFile` | `--show-secret` |
  | `kash recover --webhook-url`             | `webhookSecret` | `webhookSecretFile` | `--show-secret` |
  | `kash webhooks rotate-secret`            | `secret`        | `webhookSecretFile` | `--show-secret` |

  To use the new key, name its file: `kash --key-from file:<path> …`.

  **If a script of yours reads `.key`, `.secret` or `.webhookSecret` from
  the output, change it when you upgrade.** The command still succeeds, and
  that field is missing, so `jq -r .key` gives `null`. The value is not lost:
  it is in the file the output names. A script that saved the output in
  `payout-key.json`, as the documentation for 0.5.0 showed, can read a file
  from either version:

  ```bash
  PAYOUT_KEY="$(jq -r '.key // empty' payout-key.json)"
  [ -n "$PAYOUT_KEY" ] || PAYOUT_KEY="$(cat "$(jq -r '.keyFile // empty' payout-key.json)")"
  KASH_API_KEY="${PAYOUT_KEY:?no payout key}" kash withdraw 5 --to <address>
  ```

  Or add `--show-key` or `--show-secret` for the old output.

  `keys create` and `webhooks rotate-secret` take `--out <path>` to choose
  the file. `keys create --store` still puts the key in the profile. The
  file is created before the request is sent, so a folder that cannot be
  written is refused while nothing has changed. If the value still cannot
  be saved, the error says what was made and what to do.

  These three commands print the path of each file whatever `--quiet`,
  `--fields` or `--filter` say, and refuse `--show-key` and `--show-secret`
  under `--quiet` without `--json`, which would print nothing. If the output
  is closed before it is read, stderr says where each value is.

- **`kash setup --yes` replaces no key you did not name.** It wrote the
  profile `default` unless `--profile` named another. With neither
  `--profile` nor `KASH_PROFILE` it now writes the profile last chosen
  (`default` when none was), and stops, changing nothing, when that profile
  holds another key or an agent account. A script that replaces a key this
  way must name the profile: `kash --profile default setup --yes`.

- **A key is never sent to the other environment.** A command that would send
  a live key to `api-staging.kash.bot`, or a test key to `api.kash.bot`, stops
  with `CONFIGURATION` before it sends anything, and `kash setup` stops before
  it stores the key. The API refused such a key, after receiving it. `kash
health` and `kash webhooks verify` need no key and go on without it. Other
  addresses are not affected.

- **A command the CLI prints for you to run now names everything it needs to
  act on the same key.** It carries `--profile`, `--config` and `--base-url`
  when a flag or `KASH_CONFIG` or `KASH_BASE_URL` chose them, `--account`,
  and `--key-from` for the source of the key. When `--key-from profile` made
  the run ignore `KASH_BASE_URL`, `--base-url` names the address it used.
  It starts with `kash` and needs no shell. This covers `command` in the
  `actions` of an error too. When the key came from `KASH_API_KEY`, set
  that same key again to run it: the command stops if the variable is empty,
  and it never contains the key.
- **`.` and `..` are not profile names any more**, and neither is an API key
  or an account secret given to `--profile`, `KASH_PROFILE` or `kash config
use`. `--name` and `--key-name` refuse one too. A name of exactly 43
  letters, digits, `-` and `_` has the shape of an account secret, so no
  profile can be made with one, and every command refuses one that no
  profile has. A profile that already has such a name keeps working. A config file
  that has a profile called `.` or `..` must have it renamed by hand.

- The advice for `LOCATION_REFUSED` and `SIGNUP_LOCATION_REFUSED`, and the
  pages `kash explain` prints for them, say what a refusal means and what it
  does not: retrying from the same location does not help, and a request
  that is not refused does not mean that the person or company may use Kash.
  Only the Terms of Use say that.

### Fixed

- **Advice about a lost key or signing secret could act on another key.** With
  `--profile agent`, the command printed after a lost secret left the profile
  out, so following it rotated the secret of the default profile, and the
  printed `kash keys revoke` left the unread key active. With `KASH_API_KEY`
  exported, it rotated that key's secret instead.
- `kash webhooks rotate-secret` whose answer cannot be read says to rotate
  again. It named `--idempotency-key`, which the command does not take.
- `kash config set` with a value that is not valid answers `INVALID_INPUT`
  and says what the value must be. It printed the validator's raw JSON.
- **`kash auth set-key`, `kash auth logout` and `kash config set` ignored
  `KASH_PROFILE` and changed the profile last chosen with
  `kash config use`.** With `KASH_PROFILE=beta` and `alpha` chosen,
  `set-key` replaced alpha's key, and `logout` removed alpha's key and
  said it had removed beta's. If you ran one of them with `KASH_PROFILE`
  set, check both profiles with `kash config show --profile <name>`. A key
  that `logout` or `set-key` took out of the file is still active: revoke
  it if you no longer hold it.
- Every command now picks its profile in one place, in the documented
  order: `--profile`, `KASH_PROFILE`, the profile last chosen, `default`.
  `kash config profiles` marked the profile last chosen; it now follows the
  same order, and `--json` says what chose it (`source`).
- **A mistyped command no longer repeats a key.** `kash config set <key>
apiKey`, an unknown option such as `--key=<key>` and other refused input
  printed the key in the error. Errors now hide API keys, webhook signing
  secrets and, where they repeat what was typed, account secrets.
- `kash config remove` deleted the profile that `KASH_PROFILE` selects. It
  now refuses, as it does for the profile last chosen.
- `kash config remove` with a name no profile has said that it removed the
  profile, and exited 0. It now answers `INVALID_INPUT` (exit 1), with the
  profiles there are.
- `kash config use` with a name that no profile may have suggested
  `--allow-new`, which refuses it too. It now answers `CONFIGURATION` and
  says what is wrong with the name.
- An error with an API code this version has no page for sent you to a
  `kash explain` that failed and to a docs page that may not exist. It no
  longer names either.
- `kash config reset` says when it leaves saved keys and signing secrets in
  `config.json.keys/` (`keptSecretFiles` with `--json`).
- With `--json`, an error whose output nobody reads is printed on stderr.
- `kash auth logout --json` answered `cleared: false` when it removed a
  stored key while `KASH_API_KEY` was set.
- `kash config set apiKey <key> --json` answered with the whole key. It now
  shows the key as `kash config show` does.
- `kash withdraw` with `--idempotency-key` said "Fees at most 0.000000 USDC"
  when Kash gave no figure for the fee, for example for an amount below the
  minimum. It now says the fee, and what arrives, are not known.

## [0.5.0] - 2026-12-22

Requires `@kashdao/sdk` 0.7.0.

### Fixed

- **`kash with-retry` can place the same trade, or make the same withdrawal,
  more than once in 0.4.0 and earlier.** It ran the command afresh on each
  attempt, so each had a new key; `--auto-idempotency-key`, and
  `--idempotency-key` on its own, did not prevent it for a trade. Now one run
  is one request: every attempt sends the same `Idempotency-Key` and, for a
  trade, the same client request id, however the command is written. An
  accepted trade whose `--wait` ran out is followed, not placed again. Two
  runs are still two orders. One `with-retry` inside another is refused.
- **A request that may have been carried out is never reported as one that was
  not.** When the answer is lost, cut short or a server error, `withdraw`,
  `redeem`, `trade buy`, `trade sell`, `trade confirm`, `requests submit` and
  `requests withdraw` answer `OUTCOME_UNKNOWN`, also when a later attempt is
  refused. The error names the id, a read-only check and the exact command
  that repeats the same request.
- **BREAKING: a command whose output is closed early (`| head`) ends with 0
  only when it changes nothing.** Any other ends with `1`, and with `3` once a
  request that moves money may have been sent. A money request is not sent at
  all when its id cannot be shown. `kash keys create` names the key that
  nobody read.
- `kash with-retry` shows what it is about to send before its first attempt,
  and an attempt whose `with-retry` has gone sends nothing.
- A malformed `--client-request-id` is refused before anything is sent, and a
  used one is answered with what to do about it.
- Links in errors and help point at pages that exist.

### Added

- **Agent accounts.** An agent with no browser creates a Kash account and
  manages its keys with an account secret, which the CLI generates and
  keeps in the profile's account file (mode 0600, below). No command prints any part of
  it, and no flag, argument or environment variable takes it.
  - `kash signup --accept-terms <YYYY-MM-DD> [--name <label>]
[--key-name <name>] [--scopes <a,b>]` creates the account and stores
    its first API key in the profile. It refuses to run unless the API
    host was chosen (`--base-url` or `KASH_BASE_URL`), refuses a profile
    that already holds a key or an account and a run with `KASH_API_KEY`
    set, and stores the secret and its `Idempotency-Key` before the first
    request, so an interrupted sign-up resumes when the same command is
    run again. It waits while the account is created and prints the key's
    prefix, never the key. A `422 TERMS_VERSION_MISMATCH` names the
    current Terms version and is never retried. A first run that sent
    nothing else forgets its secret; a resumed run keeps the secret and
    its pending sign-up, because the earlier request may have created the
    account, and says which `--accept-terms` to re-run with. `--json`
    prints `{ signupId, status, profile, configFile, accountFile,
key: { id, prefix, scopes }, secretStored }`.
  - `kash keys list [--limit <n>] [--cursor <c>]` lists the account's keys
    with the profile's API key.
  - `kash keys create --name <name> [--scopes <a,b>] [--store]` issues a
    key with the account secret and prints it once (`--json`: `key`); with
    `--store` it replaces the profile's key and prints only its prefix.
  - `kash keys revoke <keyId>` revokes a key with the account secret;
    `kash keys revoke --self` revokes the key the run sends and removes it
    from the profile.
  - `kash recover --name <name> [--scopes <a,b>] [--yes]` revokes every
    active key of the account and stores a new one, printing how many it
    revoked. It asks for confirmation; without a terminal, or with
    `--json` or `--quiet`, it needs `--yes`.
  - A replayed key issue or recovery (the API answering a retry from an
    earlier request whose key is lost) is never reported as a key: the
    CLI revokes that key and asks once more with a new `Idempotency-Key`,
    and a second replay is `CONFLICT`. Of two runs that overlap on one
    profile, one gets a key and the other is refused with `CONFLICT`; the
    key a run reported is never revoked by the other.
  - Every key issue and recovery stores its `Idempotency-Key` in the
    profile (`keyRequestPending`) before it is sent and clears it with the
    key's store. A run that crashed after the API issued a key, but before
    the CLI stored it, repeats the same request when re-run: the API's
    replay names the lost key, which is revoked. A re-run with another
    name or other scopes is refused (`INVALID_INPUT`), naming the pending
    request. A refusal of a first attempt that proves nothing was issued
    (400, 403, 404, 422, or `409 ACTIVE_KEY_LIMIT_REACHED`) clears the
    pending request; one that follows a lost answer does not. The API
    keeps the request record, not the key, for 24 hours: past that a
    replay is impossible, so the CLI stores each pending request's
    `createdAt` and refuses to resume a key issue older than 23 hours
    (`CONFLICT`), since a key may have been issued that nobody holds; it
    points at `kash keys list`, `kash keys revoke` and `kash recover`. A
    stale recovery starts afresh, because a new recovery revokes every
    key anyway.
- **`kash account show`** (who operates the account, its deposit address
  and USDC token account) and **`kash account events [--limit <n>]
[--cursor <c>]`** (every change to the account's keys). Both use the API
  key.
- Account-secret errors carry advice for the account: `ACTIVE_KEY_LIMIT_REACHED`
  points at `kash keys revoke` and `kash recover`, and an account that
  could not be created names Kash support and its sign-up id. No new error
  code: they answer `CONFIGURATION`, `INVALID_INPUT`, `CONFLICT` and the
  existing codes.
- **Withdrawals.** `kash withdraw <amount> --to <address> [--network
<network>] [--yes] [--no-wait] [--timeout <s>] [--idempotency-key <key>]`
  withdraws the account's USDC with a user key holding
  `withdrawals:write`. The amount is decimal USDC, converted to atomic
  units exactly. It quotes first and stops when the quote names a
  refusal; it asks on a terminal and needs `--yes` without one or with
  `--json` / `--quiet`; it prints its `Idempotency-Key` before it sends, so a
  re-run with `--idempotency-key` repeats rather than doubles; then it waits
  for the withdrawal to finish. Only a key issued with an agent account's
  secret can hold `withdrawals:write`, not one made in the Kash app. With
  `--idempotency-key` the quote is for information only: it never stops the
  send, waits at most 5 seconds, and `--json` answers `quote: null` with a
  `quoteUnavailable` reason when there is none. A
  withdrawal that ended without delivering names its `errorCode` (and says when the
  bridge refunded the USDC); a bridged one shows the transaction that
  delivered it and the least its quote guaranteed.
  `kash withdrawals [list|get <id>]` reads the account's withdrawals,
  whichever channel asked for them.
- **Deposits.** `kash deposits [--since <iso>] [--limit <n>] [--cursor
<c>]` lists the account's direct USDC deposits on Solana; `--wait
[--min-amount <usdc>] [--timeout <s>]` waits, reading the balance no
  faster than every 30 seconds, until deposits since the command started
  add up to the amount.
- **`kash account rotate-secret`** replaces the agent account's secret
  with one it generates. The new secret is stored in the account file
  (`secretRotationPending`, with its `Idempotency-Key`) before it is sent
  and becomes the profile's secret once the API confirms and the new secret
  has opened the account, each write a compare-and-swap. Neither secret is
  deleted in doubt: the new one is dropped only when the API refused the
  first attempt of a rotation the same run started. An interrupted run is
  finished by running it again; past the API's 24-hour record it asks the
  API which secret opens the account. Until it finishes, the other account-secret commands refuse.
  No secret is printed.
- **`--webhook-url <url>`** on `kash keys create` and `kash recover`: the
  key's webhooks are delivered there, and the signing secret is printed
  once (`webhookSecret` in `--json`). A pending key request records it,
  and a resume must name the same URL.
- `--scopes` takes up to one of each scope a user key may hold (now 9,
  from `ACCOUNT_KEY_SCOPES`), `withdrawals:write` included.
- **`kash balance`** reads the account's USDC on Solana (`GET
/v1/balance`, `portfolio:read`): on chain, held by withdrawals not yet
  final, and available to trade or withdraw, each exact to 6 decimals,
  with when it was read and when Kash last checked for deposits. It takes
  `--account`, so a partner key reads an account it names. `--json` prints
  the API's `BalanceResource`. A balance the API cannot read fails; it is
  never shown as zero.
- **`apiCode` on the error envelope.** When a failure is an API answer,
  the envelope carries the API's own problem code beside the CLI's
  `code`, so an agent can tell `WITHDRAWALS_HELD` from
  `DAILY_LIMIT_EXCEEDED` or `INSUFFICIENT_BALANCE` (all `CONFLICT`). It
  is kept by the errors that re-map an API answer (a withdrawal whose
  create or wait failed, the account-secret advice), and a withdrawal
  refused by its quote carries the quote's refusal code. It is absent
  for a failure the API never answered. Additive: the field is optional
  in `CliErrorEnvelope`.
- **`FORBIDDEN`**, a new catalog code: a `403` for any reason but a
  missing scope. It exits 2, is not recoverable, names the API's reason
  in `apiCode`, and carries advice for that reason and a `kash explain
<apiCode>` action.

### Changed

- **BREAKING: two new exit codes.** `3` is `OUTCOME_UNKNOWN`: a request that
  moves money was sent, and whether it was carried out is not known. `4` is
  `ACCEPTED_NOT_FINISHED`: it was accepted, and the wait for it ended first.
  Both used to exit `1`. Neither may be sent again as a new request.
- Every command that moves money, submits a request or sends a message makes
  an `Idempotency-Key` when you give none. Commands that move money print it,
  and the command that repeats the request, on stderr before they send, with
  `--quiet` too; with `--json` it is one JSON line,
  `{ "event": "sending", ... }`. `--auto-idempotency-key` is accepted for
  older scripts and changes nothing.
- A trade always carries a client request id: yours (`--client-request-id`),
  or the key. `trade confirm` takes `--idempotency-key`.
- The error envelope gains the optional `idempotencyKey` and
  `clientRequestId`. `--fields` and `--filter` no longer apply to an error, so
  they cannot drop its code or its ids.
- `kash auth set-key` warns when the key is on the command line, where shell
  history and process lists keep it. Leave it out to be asked, or use
  `--from-stdin`.
- **BREAKING: a `403` is `INSUFFICIENT_SCOPE` only when the key lacks a
  scope** (a `0.x` minor; it narrows what an existing code means, which the
  stability promise otherwise rules out, so it is called out here). Every `403` used to be `INSUFFICIENT_SCOPE` with the advice to issue a
  key with more scopes, which is wrong for a refusal another key cannot
  fix. `LOCATION_REFUSED`, `SIGNUP_LOCATION_REFUSED`, `IP_NOT_ALLOWED`,
  `EDGE_AUTHENTICATION_REQUIRED`, `ACCOUNT_API_SUSPENDED`,
  `WITHDRAWAL_EARLY_ACCESS_REQUIRED`, `PARTNER_KEY_REQUIRES_IP_ALLOWLIST`
  and any other `403` code are now `FORBIDDEN`, with advice for their
  own cause: for `LOCATION_REFUSED`, that Kash is not available in
  countries and regions under comprehensive sanctions and that retrying
  from the same location will not help. An agent that matched
  `INSUFFICIENT_SCOPE` for every `403` should also match `FORBIDDEN`.
  `kash with-retry` treats `FORBIDDEN` as final.

- **`kash config show --json` and `kash auth status --json` gain
  `agentAccount`**: `{ signupId, secretStored, signupPending }`, the
  profile's sign-up id (or `null`) and whether a secret is stored, never
  any character of it. The human output gains the same two lines.
- **`sources.baseUrl` in `kash config show --json` may be `inferred`**: the
  base URL was routed by the API key's prefix (`kash_test_` to staging).
  The CLI already reported it; the published `CliConfigEnvelope` schema
  now lists it.
- Config writes are atomic: a temporary file at mode 0600, flushed and
  renamed over the config file, under a lock file, so a failed write
  leaves the previous file intact and two `kash` processes writing at once
  both persist. A symlinked config or account file is written through to
  the file it names, which the rename replaces, so the link stays a link
  as 0.4.x's in-place write left it; a link to a file that does not exist
  is refused with `CONFIGURATION`. The lock is taken on the file's real
  path, so two links to one file share it. A command that read an agent
  account and then writes it (`signup`, `keys create`, `recover`,
  `config import`, `config reset`, `config remove`) writes only if the
  account is still what it read, at the same write count (a counter in
  the account file that every write moves, so a change undone meanwhile
  is seen too); otherwise it fails with `CONFLICT` and writes nothing, so
  two `kash` processes never overwrite each other's secret or pending
  request. One exception goes on: a resumed `kash signup` that finds
  another run of the same sign-up already stored the same sign-up id
  with the same secret continues from there. A `keys create`, `recover`
  or `signup` whose account another process changed before it could
  store its new key fails with `CONFLICT`, does not store or show that
  key (the other process may have revoked it), and says to check
  `kash keys list`. `kash config export` replaces `accountSecret` with
  `<redacted>` unless `--include-secrets`, and `kash config import`
  refuses a redacted secret.
- `kash account` is now described as the account's group (`show`,
  `events`, `usage`).
- **Agent account state lives in its own file per profile**, beside the
  config file (the file a symlinked config path names, so two links to
  one config share its accounts), in a directory named after it:
  `~/.kash/config.json.accounts/<profile>.json` (for `--config
  <dir>/<name>`, `<dir>/<name>.accounts/<profile>.json`), at mode 0600 in
  a 0700 directory, written atomically under the same lock. Only
  `<profile>.json` files with a valid profile name are read or written
  there; `kash config reset` and `kash config remove` delete those files
  only and never another file in the directory. The profile file
  keeps only `apiKey`, `baseUrl` and `apiVersion`, so CLI 0.4.x still
  reads it once an agent account exists. `config show --json` and
  `auth status --json` report the file as `agentAccount.file`.
- **Commands that would delete or replace a stored account secret refuse
  without `--yes`**, in every mode: `kash config reset`, `kash config
remove <profile>` and `kash config import` (when the import drops or
  changes a stored secret). Without a terminal, or with `--json` or
  `--quiet`, they answer `INVALID_INPUT` and change nothing; in a terminal
  they ask, naming the secret and that losing it loses control of the
  account. `config reset --json` gains `deletedAccounts`.
- An unreadable config or account file is no longer answered with advice
  to run `kash config reset`: the advice is to back the file up first,
  because an account secret cannot be recovered, then fix or move it.
- **`kash config import` redacts what it prints.** Its `--json` and
  `--dry-run` output showed the merged file with every API key and
  account secret in full; it now shows them as `kash config export` does.
- `kash explain` pages for the codes a withdrawal can meet
  (`DAILY_LIMIT_EXCEEDED`, `INSUFFICIENT_BALANCE`,
  `WITHDRAWAL_BELOW_MINIMUM`, `WITHDRAWAL_NETWORK_DISABLED`,
  `DESTINATION_NOT_SUPPORTED`, `RECIPIENT_NOT_ALLOWED`) now cover user
  keys as well as partner keys, and the daily limit page points at
  `dailyRemainingAtomic` instead of stating a figure.
- `kash withdraw` reports a refusal the same way whether its quote names
  it or the API answers it: the same code, exit status and advice, with
  the API's code in `apiCode`. A withdrawal not yet open to the account
  (`WITHDRAWAL_EARLY_ACCESS_REQUIRED`) is `FORBIDDEN`, exit 2; an address,
  amount or network it cannot use is `INVALID_INPUT`; the balance and the
  daily limit are `CONFLICT`, the limit with `retryAfterMs` when the API
  sends it.
- The `kash explain SPENDING_LIMIT_EXCEEDED` page says how a key's daily
  limit counts: every trade asked for since 00:00 UTC, sells included,
  not a rolling 24 hours.

## [0.4.0] — 2026-12-08

### Added

- **Market creation (preview).** `kash conversations start|send|show|messages|list`
  drafts a market with Kash (`send --wait` prints the reply), and
  `kash requests list|show|quote|submit|withdraw|watch` quotes, submits and
  follows the market request it drafted. `requests submit` reads the quote,
  shows the seed, Kash's cover, what you pay, affordability, the launch and
  every blocker, asks for confirmation unless `--yes`, and sends the quoted
  cover and price back so the API refuses a submit at a higher price. It
  refuses without a terminal and without `--yes`, and refuses a quote that
  is not submittable with `SUBMIT_BLOCKED` (a new error code), or with
  `INCOMPLETE_RESPONSE` (also new) when the quote names no blocker. Both groups
  need the `markets:write` scope and answer `MAINTENANCE` until the API
  launches.
- **Global `--account <id>`** for partner keys: the partner account to act
  for, sent as `Kash-Account` on every request of `trade`, `portfolio`,
  `redeem`, `trace`, `conversations` and `requests`. It must be a UUID, and
  every other command refuses it rather than ignoring it.

### Changed

- **Depends on `@kashdao/sdk` `^0.6.0`** (was `^0.3.2`), whose
  `marketRequests` client the `requests` commands use.
- **Depends on zod 4** (`zod ^4.6.6`, was `^3.25.76`), as `@kashdao/sdk`
  0.4.0 does, for GHSA-mrhx-c7xc-m3w5 (high: memory exhaustion validating
  oversized constrained collections in every zod below 4.6.6). The CLI
  builds `kash schema` from the SDK's schemas and its own, so both use the
  same zod.
- `kash schema` converts with zod 4's `z.toJSONSchema` instead of the
  `zod-to-json-schema` package (dropped). It still emits the same 34
  schema names as unwrapped draft-07 JSON Schema, but the structure
  changed against 0.3.2. An agent that diffs it structurally will see:
  - discriminated unions are `oneOf` (were `anyOf`);
  - repeated sub-schemas are inlined (the `#/properties/...` `$ref`s are
    gone);
  - integers carry `minimum`/`maximum` of plus or minus 2^53-1;
  - date-times and ids carry a `pattern` beside their `format`;
  - `_meta` has `additionalProperties: {}` (was `true`), and the dual-key
    `data` objects gained `additionalProperties: false`;
  - an open status is `{ type: "string", minLength: 1 }` rather than an
    `enum`, because the SDK accepts statuses it does not know yet.

  Validate against the schema rather than comparing it byte for byte.

- `kash webhooks list` shows a delivery status the SDK does not know as
  sent (`? <status>`); `kash markets list --status` still accepts only the
  statuses it documents.

## [0.3.2] — 2026-10-20

### Changed

- Documentation and comment wording. No API or behaviour changes.
- Requires `@kashdao/sdk` 0.3.2.

## [0.3.1] — 2026-10-20

### Changed

- Documentation and wording updates in the README, SECURITY.md, the ClawHub
  skill and CLI messages. No command or flag changes.
- `kash explain` covers only the API error codes of generally available
  endpoints.
- Requires `@kashdao/sdk` 0.3.1.

## [0.3.0] — 2026-10-20

Every Kash market trades on Solana, and Base (EVM) is no longer supported. This
release removes the EVM-only direct mode and the chain setting that only it
used. **Breaking** (a `0.x` minor).

Built against `@kashdao/sdk` 0.3.0, which must be on npm first (the tarball
pins `^0.3.0`; a `^0.2.1` range cannot reach it on a 0.x line). The CLI no
longer depends on `@kashdao/protocol-sdk` or `viem`.

### Removed

- **BREAKING: `kash protocol …` and `kash eoa …`.** Both drove the EVM
  contracts on Base (ERC-4337 smart accounts and vanilla EOAs) and had no
  Solana counterpart. Trade, quote and redeem with the API-backed
  `kash trade`, `kash quote` and `kash redeem`. Their shell completions, the
  `protocol-trade`, `eoa-trade`, `protocol-userop` and `protocol-watch`
  capabilities in `kash version --json`, the `ProtocolBalanceEnvelope`,
  `ProtocolMarketEnvelope` and `ProtocolQuoteEnvelope` schemas in
  `kash schema`, and the direct-mode error codes (`DIRECT_CONFIG_MISSING`,
  `SIGNER_FAILED`, `RPC_FAILED`, `BUNDLER_REJECTED`, `TRANSACTION_REVERTED`,
  `CHAIN_ERROR`) in `kash explain` are gone with them.
- **BREAKING: the `defaultChain` profile field and the `KASH_CHAIN`
  environment variable.** They were display-only once the direct-mode
  commands were removed. `kash config set defaultChain` is refused as an
  unknown key; a config file that still carries `defaultChain` (or the 0.1.x
  `defaultChainId`) is read with it dropped, and it is removed from the file on
  the next write. `KASH_CHAIN` and `KASH_CHAIN_ID` are no longer read, and
  setting `KASH_CHAIN_ID` no longer stops the CLI from running.
- **BREAKING: `kash config show --json` and `kash auth status --json` change
  shape.** They no longer emit `defaultChain`, `sources.defaultChain`, or the
  direct-mode fields listed below with their `sources` entries.
  `CliConfigEnvelopeSchema` (`kash schema CliConfigEnvelope`) is updated to
  match. The human output drops its chain line.
- **BREAKING: the direct-mode profile fields** `rpcUrl`, `smartAccount`,
  `bundlerUrl`, `bundlerProvider`, `signerKeyRef` and `customChain` (and the
  `customChain.*` keys of `kash config set`), and the `KASH_RPC_URL`,
  `KASH_SMART_ACCOUNT`, `KASH_BUNDLER_URL`, `KASH_BUNDLER_PROVIDER` and
  `KASH_SIGNER_KEY_REF` environment variables. A config file that still
  carries the fields is read with them dropped, and they are removed from it
  on the next write.

### Fixed

- The root help's "Common workflows" advertised `kash su <name>`, which never
  existed. It now names `kash config use <name>`.
- The missing-API-key recovery action, `kash setup` and `kash auth set-key`
  said `Live` keys were for "Base mainnet" and `Test` keys for "Base Sepolia".
  A key selects the API environment, not a chain: `kash_live_*` routes to
  production, `kash_test_*` to staging.

### Added

- **Markets say whether they trade.** `kash markets get|list --json` (and
  `--ndjson`) carry the API's new `tradeable` and `notTradeableReason` fields
  on every market; the SDK previously dropped them. `kash markets get` prints a
  `Tradeable` line (`yes`, or `no (cancelled)` / `resolved` / `inactive` /
  `frozen`), omitted when the API predates the field. `status` stays `ACTIVE`
  for a cancelled or frozen market, so this is the field to script against.

## [0.2.1] — 2026-10-02

**0.2.0 was tagged but never published to npm.** 0.2.1 is its first published
form: every change listed under 0.2.0 below — including its breaking changes
and the downgrade note — ships here. It depends on `@kashdao/sdk` 0.2.1 and
`@kashdao/protocol-sdk` 0.3.2, the first published forms of the SDK releases
0.2.0 was built against.

### Fixed

- **The SDK dependencies are caret ranges in the published package.** 0.1.1
  declared `@kashdao/sdk` and `@kashdao/protocol-sdk` as exact versions
  (`0.1.1`), so an install never picked up an SDK patch (`@kashdao/sdk` 0.1.3
  included) without a new CLI release — while the public mirror's
  `package.json` declares caret ranges. 0.2.1 declares `^0.2.1` and `^0.3.2`
  on npm too, and the publish script now
  packs the tarball once, refuses it unless both ranges are carets on the
  current SDK versions, and uploads that same tarball.
- The `KASH_CHAIN_ID` refusal names 0.2.1, the first published release that
  replaced it with `KASH_CHAIN`.

## [0.2.0] — 2026-10-01

Solana is Kash's canonical chain from 2026-10-01. This release makes the CLI
see it by default. **Breaking** (a `0.x` minor): the config and JSON envelope
change shape, with an automatic migration for existing config files.

**Where Solana visibility comes from:** the API-version pin, not the chain
setting. The API-backed commands (`kash markets`, `kash quote`, `kash trade`,
`kash redeem`, `kash portfolio`) see every market the pinned API version
serves, Solana and Base alike, whatever `defaultChain` says. `defaultChain` is
**display-only in API mode**; it only selects a chain for `kash protocol` and
`kash eoa`.

**Downgrade note:** a config file rewritten by 0.2.0 (any `kash config set`,
`kash auth set-key` or `kash config import`) stores `defaultChain` and may
store `apiVersion`, and 0.1.x's strict config schema rejects both. To go back
to 0.1.x, remove those keys from `~/.kash/config.json` (and set
`defaultChainId` if you need it), or run `kash config reset`.

### Changed

- **BREAKING: depends on `@kashdao/sdk` 0.2.0**, which pins API version
  `2026-08-19`, and the CLI now always sends the resolved API version. That pin
  is what makes `kash markets list` include Solana markets and `kash markets
get` / `kash quote` serve them instead of failing with `CHAIN_NOT_SUPPORTED`.
  Pinning `2026-04-29` (`--api-version`, `KASH_API_VERSION` or the profile's
  `apiVersion`) hides them again regardless of `defaultChain`.
- **BREAKING: `defaultChainId` (number) is replaced by `defaultChain`, a chain
  reference** — `solana:mainnet-beta` (the new default), `solana:devnet`,
  `evm:8453` — the spelling the API returns in `chainRef`. `kash config set
defaultChain` also accepts a bare numeric EVM chain id (stored as `evm:<n>`)
  and the CAIP-2 `eip155:<n>` spelling, normalised to `evm:`. Existing
  `~/.kash/config.json` files migrate transparently on read (`8453` →
  `evm:8453`) and are rewritten in the new shape on the next write;
  `kash config import` migrates 0.1.x bundles the same way. In API mode the
  value is display-only (shown by `kash config show` / `kash auth status`); it
  selects the chain only for `kash protocol` and `kash eoa`. See the downgrade
  note above before going back to 0.1.x.
- **BREAKING: `KASH_CHAIN_ID` is replaced by `KASH_CHAIN`** (chain reference or
  numeric EVM id). The CLI refuses to run while `KASH_CHAIN_ID` is set, naming
  the replacement, rather than silently moving a CI job onto the Solana default.
- **BREAKING: `kash config show --json` and `kash auth status --json`** emit
  `defaultChain` and `apiVersion` in place of `defaultChainId`, and
  `sources.defaultChain` / `sources.apiVersion` in place of
  `sources.defaultChainId`. `CliConfigEnvelopeSchema` is updated to match.
- `kash markets get` prints the market's chain reference. 0.1.x printed
  `String(market.chainId)`, which read `undefined` for every Solana market.
  `kash markets list` gains a **Chain** column.
- `kash portfolio show` labels the address **Wallet**: it is a base58 Solana
  wallet for a user whose funds live on Solana.
- `--outcome` accepts indexes `0`-`99` on every command. Markets carry 2-100
  outcomes; the old `0`-`7` ceiling refused every outcome past the eighth.
- `kash protocol …` and `kash eoa …` are labelled **EVM/Base only** in their
  help. They are unchanged in behaviour: they run on `defaultChain` when it is
  an `evm:` chain and on Base mainnet otherwise, which is what 0.1.x's
  `defaultChainId: 8453` default did. A `customChain` profile must name an
  `evm:` chain.

### Added

- **`kash redeem <marketId> --outcome <i>`** — redeem a settled position
  (`POST /v1/redemptions`), on Solana or Base. Requires the `trades:write`
  scope. Mirrors `kash trade buy|sell`: `--idempotency-key <key>`,
  `--auto-idempotency-key` (generates a UUID v4), and `--dry-run` (prints the
  would-be body, endpoint and key without sending or needing an API key). The
  idempotency key used is printed, and included in `--json` output, so a retry
  can reuse it; with neither flag the SDK keys the request itself.
  `POSITION_NOT_CLAIMABLE` covers both an unredeemable position and a previous
  redemption that failed and must be cleared by support; the message says
  which.
- **Per-profile `apiVersion`** (`kash config set apiVersion 2026-08-19`) and
  the `KASH_API_VERSION` env var. Precedence: `--api-version` flag, then the
  env var, then the profile, then the SDK's pinned default (`2026-08-19`). The
  resolved version is now always sent; 0.1.x sent none unless the flag was set.

## [0.1.1] — 2026-06-18

### Changed

- **Mainnet GA.** The production API (`api.kash.bot`) is live and API
  keys are issued self-service under **Settings → API Keys** in the Kash
  app. Onboarding text, `kash setup`, error suggestions
  (`AUTH_REQUIRED`, `INSUFFICIENT_SCOPE`), `kash health`, and the README
  no longer reference the staging-only release or email-based key
  requests. No behaviour change: a `kash_live_*` key already auto-routes
  to production and `kash_test_*` to staging.

## [0.1.0] — 2026-05-20

Initial public release.

### Added

- **`kash setup`** — interactive first-run wizard (masked API key
  prompt, profile selection, shell-completion install, health probe,
  scope canary). Non-interactive via `--yes --api-key <key>`. Re-runnable
  on existing configs (updates, not duplicates).
- **Multi-profile support** — `~/.kash/config.json` holds named profiles
  (`default`, `live`, `test`, etc.). Switch via `--profile <name>`,
  `KASH_PROFILE=<name>`, or `kash config use <name>`. Per-profile
  `apiKey`, `baseUrl`, `defaultChainId`, plus protocol-mode fields
  (`rpcUrl`, `smartAccount`, `bundlerUrl`, `bundlerProvider`,
  `signerKeyRef`, `customChain`).
- **Auto-routing** — a `kash_test_*` API key auto-routes to staging
  (`api-staging.kash.bot`); a `kash_live_*` key routes to production
  (`api.kash.bot`). Mirrors `@kashdao/sdk`'s `inferBaseUrlFromApiKey()`.
  Explicit `--base-url` or `KASH_BASE_URL` always wins.
- **Two orchestration modes — both non-custodial.** Users own their
  wallets and assets, and Kash never holds custody of user funds. See
  SECURITY.md § Non-custodial design for the full statement.
  - **Kash-orchestrated (default)** — uses the Kash public REST API
    (`kash markets`, `kash quote`, `kash trade`, `kash portfolio`,
    `kash webhooks`, `kash auth`, `kash trace`, `kash account`). The
    API key is a scoped, revocable permission the user grants for
    their own wallet.
  - **Self-orchestrated (`kash protocol ...`)** — wraps
    `@kashdao/protocol-sdk` (signer + RPC + bundler all consumer-side).
    Zero Kash backend dependency. Lazy-loaded — adds no cold-start
    cost for users who stay on the Kash-orchestrated path.
- **JSON-everywhere** — every command accepts `--json` for a stable
  machine-readable envelope (single object on stdout, errors on stderr).
  `kash docs --json` returns the full command tree for tooling.
- **Idempotency** — `--auto-idempotency-key` on trade commands, or pass
  `--idempotency-key <uuid>` manually. Replays return the cached
  response.
- **Webhook ops** — `kash webhooks list`, `redeliver <eventId>`,
  `rotate-secret`, `replay <file>` (offline signature preview).
- **Trade lifecycle** — `kash trade buy/sell`, `--dry-run` preview,
  `--wait` polling until terminal, `kash trade status <id>`,
  `kash trade confirm <id> --token <token>` for high-value flows,
  `kash trade list --filter`.
- **High-value confirmation flow** — gracefully handles
  `pending_confirmation` responses with a `--token` prompt or
  `--auto-confirm` for trusted contexts.
- **`kash trace <correlationId>`** — end-to-end request-id trace from a
  trade or webhook delivery, walks the event chain across services.
- **Typed errors + recovery hints** — every error includes a code, a
  recovery suggestion (e.g., DNS errors against `api.kash.bot` suggest
  using a test key), and a `kash explain <CODE>` reference.
- **Shell completion** — bash, zsh, fish via the `omelette` integration.
  Installed during `kash setup` (skippable with `--yes`).
- **Cross-platform install** — npm (`npm i -g @kashdao/cli`), pnpm,
  or yarn. A Homebrew tap (`kashdao/tap`) is planned for the
  production launch.
