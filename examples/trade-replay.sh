#!/usr/bin/env bash
# trade-replay.sh: place one order, however many attempts it takes.
#
# An order is identified by its client request id. With the same id the API
# places it once, so the id is saved in a file before the first attempt and
# read back by every later one. (An idempotency key alone does not cover a
# trade: the API forgets a key when it answers with an error, and an error
# can follow a trade it has already recorded.)
#
# `kash with-retry` repeats the order within this run. If this script is
# stopped or gives up, run it again with the same order name: it is the same
# order. A new order needs a new name.
#
# Usage:
#   ./trade-replay.sh <order-name> <market-id> <outcome> <usdc-amount>
#
# Prerequisites:
#   - kash CLI on PATH (`npm install -g @kashdao/cli`)
#   - KASH_API_KEY set, or `kash auth set-key` already run
#   - uuidgen on PATH

set -euo pipefail

ORDER_NAME=${1:?order name required}
MARKET_ID=${2:?market id required}
OUTCOME=${3:?outcome index required}
AMOUNT=${4:?USDC amount required}

ORDER_FILE="$HOME/.kash-orders/$ORDER_NAME"
mkdir -p "$HOME/.kash-orders"
[ -s "$ORDER_FILE" ] || uuidgen >"$ORDER_FILE"
ORDER_ID=$(cat "$ORDER_FILE")
AGAIN="$0 $ORDER_NAME $MARKET_ID $OUTCOME $AMOUNT"
echo "Order id $ORDER_ID, saved in $ORDER_FILE. To repeat this same order: $AGAIN" >&2

kash with-retry --max-attempts 5 -- trade buy "$MARKET_ID" \
  --outcome "$OUTCOME" \
  --amount "$AMOUNT" \
  --client-request-id "$ORDER_ID" \
  --wait --json --quiet && rc=0 || rc=$?

case "$rc" in
  0) ;;
  3) echo "Not known whether the order was placed. Repeat it with: $AGAIN" >&2 ;;
  4) echo "The order was placed and is still running. Follow it: kash trade list" >&2 ;;
  *) echo "The order was not placed by this run. The error above says why." >&2 ;;
esac
exit "$rc"
