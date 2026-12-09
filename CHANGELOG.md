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
