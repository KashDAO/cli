#!/usr/bin/env python3
"""
AI agent recipe: call the Kash CLI in --json --quiet mode, parse
structured errors, and recover via `kash explain`.

The agent loop here is intentionally minimal — it's a template, not
a production trader. The patterns it demonstrates:

  1. Always pass --json --quiet so output is deterministic and the
     stdout buffer never mixes with progress noise.
  2. Branch on `code` from the error envelope, not on prose.
  3. Repeat a READ when its error carries a `wait_and_retry` action.
  4. Never repeat an ORDER by running it afresh. Give it one client
     request id, saved before the first attempt, and let
     `kash with-retry` repeat it: the same id is placed once. Exit 3
     means it is not known whether it was placed; exit 4 means it was
     placed and is still running. Neither may be sent with a new id.
  5. Capture `requestId` for support / debugging.

Prerequisites:
  - kash CLI on PATH (`npm install -g @kashdao/cli`)
  - KASH_API_KEY set, or `kash auth set-key` already run
  - Python 3.10+ (uses dataclasses + the `|` union syntax)

Run:
  KASH_API_KEY=kash_… python3 ai-agent.py
"""
from __future__ import annotations

import json
import subprocess
import sys
import time
import uuid
from dataclasses import dataclass
from pathlib import Path


@dataclass
class CliResult:
    ok: bool
    data: dict | None
    error: dict | None
    exit_code: int


# Exit statuses of a command that moves money.
OUTCOME_UNKNOWN = 3
ACCEPTED_NOT_FINISHED = 4


class OrderUnsettled(RuntimeError):
    """An order that was, or may have been, placed. Repeat it only with `order_id`."""

    def __init__(self, order_id: str, error: dict | None) -> None:
        super().__init__(f"Order {order_id} is not settled: {error}")
        self.order_id = order_id


def run_kash(*args: str, timeout: float | None = 60) -> CliResult:
    """Invoke `kash <args> --json --quiet`. Returns a structured result.

    stderr passes through: it is where kash prints an order's id before
    it sends the order.
    """
    proc = subprocess.run(
        ["kash", *args, "--json", "--quiet"],
        stdout=subprocess.PIPE,
        text=True,
        timeout=timeout,
        check=False,
    )
    # A `--wait` that ends early prints two records; the last one decides.
    decoder, text = json.JSONDecoder(), proc.stdout.strip()
    payload: dict | None = None
    while text:
        try:
            payload, end = decoder.raw_decode(text)
        except json.JSONDecodeError:
            break
        text = text[end:].lstrip()

    if proc.returncode == 0:
        return CliResult(ok=True, data=payload, error=None, exit_code=0)

    # Error envelope: { ok: false, error: { code, message, recoverable, … } }
    error = (payload or {}).get("error") if isinstance(payload, dict) else None
    return CliResult(ok=False, data=None, error=error, exit_code=proc.returncode)


def read(*args: str, max_attempts: int = 5) -> dict:
    """Run a command that changes nothing, waiting and repeating when told to."""
    for attempt in range(1, max_attempts + 1):
        result = run_kash(*args)
        if result.ok:
            return result.data or {}

        # 2 = auth failure. The agent can't recover from this on its own —
        # the human / orchestrator has to fix the key.
        if result.exit_code == 2:
            raise RuntimeError(f"Auth required: {result.error}")

        # Anything but "wait and retry" needs a change, not another attempt.
        actions = (result.error or {}).get("actions", [])
        if not any(action["type"] == "wait_and_retry" for action in actions):
            raise RuntimeError(f"Non-recoverable error: {result.error}")

        # Honor server-side retry hint when present.
        retry_after_ms = (result.error or {}).get("retryAfterMs")
        delay_s = (retry_after_ms / 1000) if retry_after_ms else (attempt * 2)
        code = (result.error or {}).get("code", "UNEXPECTED")
        print(
            f"[agent] attempt {attempt} failed [{code}]; sleeping {delay_s:.1f}s",
            file=sys.stderr,
        )
        time.sleep(delay_s)

    raise RuntimeError(f"Exhausted {max_attempts} attempts.")


def buy(market_id: str, outcome: int, amount: str, order_id: str) -> dict:
    """Place one order, or repeat it: the same `order_id` is placed once."""
    # No timeout: killing kash would lose the answer, not cancel the order.
    result = run_kash(
        "with-retry", "--",
        "trade", "buy", market_id,
        "--outcome", str(outcome),
        "--amount", amount,
        "--client-request-id", order_id,
        "--wait",
        timeout=None,
    )
    if result.ok:
        return result.data or {}
    if result.exit_code in (OUTCOME_UNKNOWN, ACCEPTED_NOT_FINISHED):
        raise OrderUnsettled(order_id, result.error)
    raise RuntimeError(f"Order not placed: {result.error}")


def open_order(name: str) -> dict:
    """The order called `name`: the saved one, or a new one saved now.

    What is saved is the whole order, not only its id: a program started
    again after a crash must repeat this order, whatever it would pick today.
    """
    path = Path.home() / ".kash-orders" / f"{name}.json"
    if path.exists():
        return json.loads(path.read_text())
    markets = read("markets", "list", "--status", "ACTIVE", "--limit", "5")
    if not markets["data"]:
        raise RuntimeError("no active markets")
    target = markets["data"][0]
    print(f"[agent] picked market {target['id'][:8]}: {target['title']}")
    order = {"id": str(uuid.uuid4()), "market": target["id"], "outcome": 0, "amount": "1"}
    path.parent.mkdir(parents=True, exist_ok=True)
    draft = path.with_suffix(".tmp")
    draft.write_text(json.dumps(order))
    draft.replace(path)
    return order


def explain_code(code: str) -> dict:
    """Look up an error code's catalog entry. Useful for telemetry."""
    return run_kash("explain", code).data or {}


def main() -> None:
    # Run this again and it repeats the same order, which is placed once.
    # A new order needs a new name.
    order = open_order("agent-1")
    print(f"[agent] order {order['id']}", file=sys.stderr)
    trade = buy(order["market"], order["outcome"], order["amount"], order_id=order["id"])
    print(f"[agent] trade {trade['id'][:8]} → status={trade['status']}")
    if trade.get("txHash"):
        print(f"[agent] tx={trade['txHash']}")


if __name__ == "__main__":
    main()
