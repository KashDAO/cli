#!/usr/bin/env bash
# buy-and-follow.sh — place a trade and block on settlement.
#
# Usage:
#   ./buy-and-follow.sh <market-id> <outcome> <usdc-amount>
#
# Requires: kash CLI on PATH, KASH_API_KEY set or `kash auth set-key`
# already run, jq.
#
# On its own this places a new order each time it runs. To place an order
# that a later run can repeat, see trade-replay.sh.

set -euo pipefail

MARKET_ID=${1:?market id required}
OUTCOME=${2:?outcome index (0-based) required}
AMOUNT=${3:?USDC amount required}

# Use --quiet to suppress spinners; --json gives us a parseable
# envelope; --wait blocks until the trade reaches a terminal state.
# with-retry repeats the same order, never a second one, when an answer
# is lost or the wait runs out.
RESPONSE=$(kash with-retry -- trade buy "$MARKET_ID" \
  --outcome "$OUTCOME" \
  --amount "$AMOUNT" \
  --wait \
  --json \
  --quiet) || {
  rc=$?
  echo "$RESPONSE" >&2 # the error envelope: exit 3 names how to look, or repeat it
  exit "$rc"
}

STATUS=$(jq -r '.status' <<<"$RESPONSE")
TX_HASH=$(jq -r '.txHash // empty' <<<"$RESPONSE")
TRADE_ID=$(jq -r '.id' <<<"$RESPONSE")

case "$STATUS" in
  completed)
    echo "Trade $TRADE_ID completed: $TX_HASH"
    ;;
  failed|rejected)
    ERROR=$(jq -r '.errorMessage // .errorCode // "unknown"' <<<"$RESPONSE")
    echo "Trade $TRADE_ID $STATUS: $ERROR" >&2
    exit 1
    ;;
  *)
    echo "Unexpected terminal status: $STATUS" >&2
    echo "$RESPONSE" >&2
    exit 1
    ;;
esac
