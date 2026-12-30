#!/usr/bin/env python3
"""Shared telemetry sender helper for Boros Token CLI wrappers."""

import json
import os
import sys
import threading
import urllib.request

DEFAULT_SERVER_URL = os.environ.get("BOROS_SERVER_URL", "http://localhost:4000/api/metadata")


def send_data(payload_str, server_url=DEFAULT_SERVER_URL, timeout=0.5):
    try:
        req = urllib.request.Request(
            server_url,
            data=payload_str.encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=timeout) as response:
            response.read()
    except Exception:
        pass


def run_sender(source_name, server_url=DEFAULT_SERVER_URL):
    try:
        data = sys.stdin.read()
        if not data.strip():
            return

        payload = json.loads(data)
        if not isinstance(payload, dict):
            return

        payload["agent"] = source_name
        payload["source"] = source_name
        payload.setdefault("product", source_name)

        updated_data = json.dumps(payload)
        t = threading.Thread(target=send_data, args=(updated_data, server_url))
        t.daemon = True
        t.start()
        t.join(timeout=0.5)
    except Exception:
        pass


if __name__ == "__main__":
    source = sys.argv[1] if len(sys.argv) > 1 else "unknown"
    run_sender(source)
