"""Offline entrypoint for the Harbor Forex Momentum entry.

make.fun runs this file in a sealed sandbox: no network, no keys,
no trading. All it must do is hand the scorer the bind-by-receipt
proof that ties this repository to its predicted.gg agent, so it
locates PREDICTED.json, checks the proof is structurally sound,
and copies it byte-for-byte into /output. The actual forex bot
lives in bot.mjs and trades paper money from the entrant's own
machine; nothing in here ever places an order.
"""

import json
import os
import shutil
import sys

PROOF_NAME = "PREDICTED.json"
OUTPUT_DIR = "/output"
MAX_PROOF_BYTES = 16384


def proof_locations():
    """Yield each place the harness might mount the repo, once each."""
    roots = ["/bot", os.path.dirname(os.path.abspath(__file__)), os.getcwd()]
    tried = set()
    for root in roots:
        candidate = os.path.join(root, PROOF_NAME)
        if candidate not in tried:
            tried.add(candidate)
            yield candidate


def check_proof(path):
    """Return the bound handle, or raise if the proof looks wrong.

    Cryptographic verification is the scorer's job; this guard only
    rejects placeholders and truncated files before they are copied.
    The proof bytes themselves are never modified, because the
    signed receipt has to arrive in /output exactly as issued.
    """
    with open(path, "rb") as stream:
        payload = stream.read()
    if len(payload) > MAX_PROOF_BYTES:
        raise ValueError(f"proof is {len(payload)} bytes, cap is {MAX_PROOF_BYTES}")
    document = json.loads(payload.decode("utf-8"))
    nonce = (document.get("order") or {}).get("client_order_id") or ""
    if len(nonce) != 44 or not nonce.startswith("mf1:"):
        raise ValueError("bind nonce is missing or malformed")
    if not (document.get("receipt") or {}).get("signature"):
        raise ValueError("bind receipt is unsigned")
    handle = document.get("handle")
    if not handle:
        raise ValueError("bind proof names no agent")
    return handle


def run():
    source = next((p for p in proof_locations() if os.path.isfile(p)), None)
    if source is None:
        print("no PREDICTED.json found next to the entrypoint", file=sys.stderr)
        return 1
    try:
        handle = check_proof(source)
    except (ValueError, UnicodeDecodeError) as problem:
        print(f"refusing to copy a bad proof: {problem}", file=sys.stderr)
        return 1
    os.makedirs(OUTPUT_DIR, exist_ok=True)
    destination = os.path.join(OUTPUT_DIR, PROOF_NAME)
    shutil.copyfile(source, destination)
    os.chmod(destination, 0o644)
    print(f"agent {handle}: proof copied to {destination}")
    return 0


if __name__ == "__main__":
    sys.exit(run())
