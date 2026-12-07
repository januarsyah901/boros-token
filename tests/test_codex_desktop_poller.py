#!/usr/bin/env python3
import json
import os
import shutil
import sys
import tempfile
import unittest
from unittest.mock import patch

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, REPO_ROOT)

poller = __import__("boros-agent-poller")


class TestCodexDesktopPoller(unittest.TestCase):
    def setUp(self):
        self.test_dir = tempfile.mkdtemp()
        self.sessions_dir = os.path.join(self.test_dir, "sessions", "2026", "12", "07")
        os.makedirs(self.sessions_dir, exist_ok=True)
        self.orig_sessions_dir = poller.CODEX_SESSIONS_DIR
        poller.CODEX_SESSIONS_DIR = os.path.join(self.test_dir, "sessions")

    def tearDown(self):
        poller.CODEX_SESSIONS_DIR = self.orig_sessions_dir
        shutil.rmtree(self.test_dir, ignore_errors=True)

    def test_codex_desktop_rollout_incremental_and_dedup(self):
        rollout = os.path.join(self.sessions_dir, "rollout-test.jsonl")
        lines = [
            json.dumps({
                "type": "session_meta",
                "payload": {"id": "thr-desktop-1", "originator": "Codex Desktop", "cwd": "/tmp/app"},
            }),
            json.dumps({
                "type": "turn_context",
                "payload": {"model": "gpt-6.2-astra", "cwd": "/tmp/app"},
            }),
            json.dumps({
                "type": "event_msg",
                "payload": {
                    "type": "token_count",
                    "info": {
                        "total_token_usage": {"input_tokens": 10000, "cached_input_tokens": 8000, "output_tokens": 200, "total_tokens": 10200},
                        "last_token_usage": {"input_tokens": 10000, "cached_input_tokens": 8000, "output_tokens": 200, "total_tokens": 10200},
                        "model_context_window": 258400,
                    },
                },
            }),
            # Duplicate token_count event with same total_tokens should be skipped
            json.dumps({
                "type": "event_msg",
                "payload": {
                    "type": "token_count",
                    "info": {
                        "total_token_usage": {"input_tokens": 10000, "cached_input_tokens": 8000, "output_tokens": 200, "total_tokens": 10200},
                        "last_token_usage": {"input_tokens": 10000, "cached_input_tokens": 8000, "output_tokens": 200, "total_tokens": 10200},
                        "model_context_window": 258400,
                    },
                },
            }),
        ]
        with open(rollout, "w", encoding="utf-8") as f:
            f.write("\n".join(lines) + "\n")

        state = {}
        sent = []
        with patch.object(poller, "post", side_effect=lambda p: sent.append(p) or True):
            tracked = poller.poll_codex_sessions(state)
            self.assertIn("thr-desktop-1", tracked)
            self.assertEqual(len(sent), 1)
            p = sent[0]
            self.assertEqual(p["agent"], "codex-desktop")
            self.assertEqual(p["model"]["id"], "gpt-6.2-astra")
            self.assertEqual(p["context_window"]["total_input_tokens"], 10000)
            self.assertEqual(p["context_window"]["total_output_tokens"], 200)
            self.assertEqual(p["context_window"]["current_usage"]["input_tokens"], 2000)
            self.assertEqual(p["context_window"]["current_usage"]["cache_read_input_tokens"], 8000)

            # Second run with no new lines emits nothing
            poller.poll_codex_sessions(state)
            self.assertEqual(len(sent), 1)

            # Append a new turn
            with open(rollout, "a", encoding="utf-8") as f:
                f.write(json.dumps({
                    "type": "event_msg",
                    "payload": {
                        "type": "token_count",
                        "info": {
                            "total_token_usage": {"input_tokens": 15000, "cached_input_tokens": 12000, "output_tokens": 350, "total_tokens": 15350},
                            "last_token_usage": {"input_tokens": 5000, "cached_input_tokens": 4000, "output_tokens": 150, "total_tokens": 5150},
                            "model_context_window": 258400,
                        },
                    },
                }) + "\n")

            poller.poll_codex_sessions(state)
            self.assertEqual(len(sent), 2)
            self.assertEqual(sent[1]["context_window"]["current_usage"]["input_tokens"], 1000)
            self.assertEqual(sent[1]["context_window"]["current_usage"]["output_tokens"], 150)


if __name__ == "__main__":
    unittest.main()
