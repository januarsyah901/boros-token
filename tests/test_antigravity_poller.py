#!/usr/bin/env python3
import json
import os
import shutil
import sqlite3
import sys
import tempfile
import unittest
from unittest.mock import patch

# Add parent directory to path so we can import boros-agent-poller
REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, REPO_ROOT)

poller = __import__("boros-agent-poller")


class TestAntigravityPoller(unittest.TestCase):
    def setUp(self):
        self.test_dir = tempfile.mkdtemp()
        self.brain_dir = os.path.join(self.test_dir, "brain")
        os.makedirs(self.brain_dir, exist_ok=True)
        self.db_path = os.path.join(self.test_dir, "conversation_summaries.db")

        # Point poller constants to temp test dirs and isolate from real Orca sessions
        poller.ANTIGRAVITY_BRAIN_DIR = self.brain_dir
        poller.ANTIGRAVITY_DB = self.db_path
        poller.ORCA_AGY_SESSIONS_DIR = ""

    def tearDown(self):
        shutil.rmtree(self.test_dir, ignore_errors=True)

    def test_extract_fallback_title(self):
        lines = [
            {
                "source": "USER_EXPLICIT",
                "type": "USER_INPUT",
                "content": "<USER_REQUEST>\n@[boros-token] Please add token monitoring for Antigravity App\n</USER_REQUEST>",
            }
        ]
        title = poller.extract_fallback_title(lines)
        self.assertEqual(title, "Please add token monitoring for Antigravity App")

    def test_extract_fallback_title_from_original_task(self):
        lines = [
            {
                "source": "SYSTEM",
                "content": "<original_task>\nIntegrate Antigravity App token traffic\nSecond line\n</original_task>",
            }
        ]
        title = poller.extract_fallback_title(lines)
        self.assertEqual(title, "Integrate Antigravity App token traffic")

    def test_get_antigravity_metadata_from_db(self):
        conn = sqlite3.connect(self.db_path)
        conn.execute(
            """CREATE TABLE conversation_summaries (
                conversation_id text PRIMARY KEY,
                title text NOT NULL DEFAULT "",
                workspace_uris text NOT NULL DEFAULT ""
            )"""
        )
        conn.execute(
            "INSERT INTO conversation_summaries VALUES (?, ?, ?)",
            (
                "conv-123",
                "My Test Conversation",
                json.dumps(["file:///Users/mrfrog/Downloads/code/project"]),
            ),
        )
        conn.commit()
        conn.close()

        title, cwd = poller.get_antigravity_metadata("conv-123")
        self.assertEqual(title, "My Test Conversation")
        self.assertEqual(cwd, "/Users/mrfrog/Downloads/code/project")

    def test_process_antigravity_entry_payload(self):
        entry = {
            "step_index": 1,
            "source": "MODEL",
            "type": "PLANNER_RESPONSE",
            "status": "DONE",
            "model": "gemini-3.8-flash-low",
            "input_tokens": 15000,
            "cache_read_tokens": 5000,
            "output_tokens": 250,
            "tool_calls": [{"name": "read_file"}],
        }

        sent_payloads = []
        with patch.object(poller, "post", side_effect=lambda p: sent_payloads.append(p) or True):
            success = poller.process_antigravity_entry(
                entry, "conv-abc", "Sample Title", "/tmp/proj"
            )
            self.assertTrue(success)

        self.assertEqual(len(sent_payloads), 1)
        p = sent_payloads[0]
        self.assertEqual(p["agent"], "antigravity")
        self.assertEqual(p["source"], "antigravity")
        self.assertEqual(p["session_id"], "conv-abc")
        self.assertEqual(p["conversation_id"], "conv-abc")
        self.assertEqual(p["conversation_title"], "Sample Title")
        self.assertEqual(p["title"], "Sample Title")
        self.assertEqual(p["cwd"], "/tmp/proj")
        self.assertEqual(p["agent_state"], "tool_use")
        self.assertEqual(p["model"]["id"], "gemini-3.8-flash-low")
        self.assertEqual(p["context_window"]["total_input_tokens"], 20000)
        self.assertEqual(p["context_window"]["total_output_tokens"], 250)
        self.assertEqual(p["context_window"]["current_usage"]["input_tokens"], 15000)
        self.assertEqual(p["context_window"]["current_usage"]["output_tokens"], 250)
        self.assertEqual(p["context_window"]["current_usage"]["cache_read_input_tokens"], 5000)

    def test_incremental_state_and_no_double_counting(self):
        conv_dir = os.path.join(self.brain_dir, "conv-test", ".system_generated", "logs")
        os.makedirs(conv_dir, exist_ok=True)
        transcript_file = os.path.join(conv_dir, "transcript.jsonl")

        entries = [
            {"source": "USER_EXPLICIT", "type": "USER_INPUT", "content": "<USER_REQUEST>Hello</USER_REQUEST>"},
            {
                "source": "MODEL",
                "type": "PLANNER_RESPONSE",
                "status": "DONE",
                "model": "gemini-3.8-flash-low",
                "input_tokens": 100,
                "cache_read_tokens": 0,
                "output_tokens": 50,
            },
            {"source": "MODEL", "type": "GENERIC", "status": "DONE", "content": "tool output"},
            {
                "source": "MODEL",
                "type": "PLANNER_RESPONSE",
                "status": "DONE",
                "model": "gemini-3.8-flash-low",
                "input_tokens": 20,
                "cache_read_tokens": 100,
                "output_tokens": 30,
            },
        ]
        with open(transcript_file, "w", encoding="utf-8") as f:
            for e in entries:
                f.write(json.dumps(e) + "\n")

        state = {}
        dispatched = []
        with patch.object(poller, "post", side_effect=lambda p: dispatched.append(p) or True):
            poller.poll_antigravity(state)

        # 2 MODEL DONE entries dispatched
        self.assertEqual(len(dispatched), 2)
        self.assertIn("antigravity_file_offsets", state)
        self.assertEqual(state["antigravity_file_offsets"][transcript_file], 4)

        # Running again immediately should NOT dispatch anything (no double-counting)
        with patch.object(poller, "post", side_effect=lambda p: dispatched.append(p) or True):
            poller.poll_antigravity(state)

        self.assertEqual(len(dispatched), 2)  # Still 2, nothing added!

        # Now append a new turn
        new_entry = {
            "source": "MODEL",
            "type": "PLANNER_RESPONSE",
            "status": "DONE",
            "model": "gemini-3.8-flash-low",
            "input_tokens": 15,
            "cache_read_tokens": 120,
            "output_tokens": 40,
        }
        with open(transcript_file, "a", encoding="utf-8") as f:
            f.write(json.dumps(new_entry) + "\n")

        with patch.object(poller, "post", side_effect=lambda p: dispatched.append(p) or True):
            poller.poll_antigravity(state)

        # Exactly 1 new entry dispatched (total 3)
        self.assertEqual(len(dispatched), 3)
        self.assertEqual(state["antigravity_file_offsets"][transcript_file], 5)
        # Verify cumulative session totals are monotonically non-decreasing while current_usage stays per-turn
        self.assertEqual(dispatched[0]["context_window"]["total_input_tokens"], 100)
        self.assertEqual(dispatched[0]["context_window"]["total_output_tokens"], 50)
        self.assertEqual(dispatched[1]["context_window"]["total_input_tokens"], 220)
        self.assertEqual(dispatched[1]["context_window"]["total_output_tokens"], 80)
        self.assertEqual(dispatched[1]["context_window"]["current_usage"]["input_tokens"], 20)
        self.assertEqual(dispatched[1]["context_window"]["current_usage"]["output_tokens"], 30)
        self.assertEqual(dispatched[2]["context_window"]["total_input_tokens"], 355)
        self.assertEqual(dispatched[2]["context_window"]["total_output_tokens"], 120)
        self.assertEqual(state["antigravity_session_totals"]["conv-test"], {"total_in": 355, "total_out": 120})

    def test_extract_fallback_title_truncated_original_task(self):
        # Truncated content with <original_task> but no closing tag
        lines = [
            {
                "source": "SYSTEM",
                "content": "[Message] timestamp=... content=<original_task>\nIntegrate Antigravity App token traffic\nDetails follow...",
            }
        ]
        title = poller.extract_fallback_title(lines)
        self.assertEqual(title, "Integrate Antigravity App token traffic")

    def test_extract_fallback_title_malformed_entries(self):
        # Malformed entries like None or lists should not raise exceptions
        lines = [None, "string_entry", [1, 2, 3], {"source": "SYSTEM", "content": "Fallback Header"}]
        title = poller.extract_fallback_title(lines)
        self.assertEqual(title, "Fallback Header")

    def test_unflushed_partial_trailing_line_does_not_advance_offset_or_drop_tokens(self):
        conv_dir = os.path.join(self.brain_dir, "conv-streaming", ".system_generated", "logs")
        os.makedirs(conv_dir, exist_ok=True)
        transcript_file = os.path.join(conv_dir, "transcript.jsonl")

        with open(transcript_file, "w", encoding="utf-8") as f:
            f.write(json.dumps({"source": "MODEL", "status": "DONE", "input_tokens": 100, "output_tokens": 50}) + "\n")
            # Write a partial trailing line that is mid-write / unflushed
            f.write('{"source": "MODEL", "status": "DONE", "input_tokens": 200, "output')

        state = {}
        dispatched = []
        with patch.object(poller, "post", side_effect=lambda p: dispatched.append(p) or True):
            poller.poll_antigravity(state)

        # Only the first line should be processed
        self.assertEqual(len(dispatched), 1)
        # Offset must be 1, NOT 2 (must not advance past incomplete line)
        self.assertEqual(state["antigravity_file_offsets"][transcript_file], 1)

        # Now simulate Antigravity completing the flush of line 2
        with open(transcript_file, "w", encoding="utf-8") as f:
            f.write(json.dumps({"source": "MODEL", "status": "DONE", "input_tokens": 100, "output_tokens": 50}) + "\n")
            f.write(json.dumps({"source": "MODEL", "status": "DONE", "input_tokens": 200, "output_tokens": 80}) + "\n")

        with patch.object(poller, "post", side_effect=lambda p: dispatched.append(p) or True):
            poller.poll_antigravity(state)

        # The second line must now be dispatched without having been lost
        self.assertEqual(len(dispatched), 2)
        self.assertEqual(dispatched[1]["context_window"]["current_usage"]["input_tokens"], 200)
        self.assertEqual(state["antigravity_file_offsets"][transcript_file], 2)

    def test_mid_session_transcript_truncation_or_rotation(self):
        conv_dir = os.path.join(self.brain_dir, "conv-rotated", ".system_generated", "logs")
        os.makedirs(conv_dir, exist_ok=True)
        transcript_file = os.path.join(conv_dir, "transcript.jsonl")

        # Initial long transcript with 10 lines
        with open(transcript_file, "w", encoding="utf-8") as f:
            for _ in range(10):
                f.write(json.dumps({"source": "MODEL", "status": "DONE", "input_tokens": 10, "output_tokens": 5}) + "\n")

        state = {"antigravity_file_offsets": {transcript_file: 10}}

        # Now simulate file being rotated or truncated to 2 new lines
        with open(transcript_file, "w", encoding="utf-8") as f:
            f.write(json.dumps({"source": "MODEL", "status": "DONE", "input_tokens": 50, "output_tokens": 20}) + "\n")
            f.write(json.dumps({"source": "MODEL", "status": "DONE", "input_tokens": 60, "output_tokens": 30}) + "\n")

        dispatched = []
        with patch.object(poller, "post", side_effect=lambda p: dispatched.append(p) or True):
            poller.poll_antigravity(state)

        # The 2 lines in the truncated/rotated file must be processed, not skipped
        self.assertEqual(len(dispatched), 2)
        self.assertEqual(state["antigravity_file_offsets"][transcript_file], 2)

    def test_poll_antigravity_stops_early_if_server_down(self):
        conv_dir = os.path.join(self.brain_dir, "conv-down", ".system_generated", "logs")
        os.makedirs(conv_dir, exist_ok=True)
        transcript_file = os.path.join(conv_dir, "transcript.jsonl")

        with open(transcript_file, "w", encoding="utf-8") as f:
            f.write(json.dumps({"source": "MODEL", "status": "DONE", "input_tokens": 10, "output_tokens": 5}) + "\n")

        state = {}
        # Simulate post failure (server down)
        with patch.object(poller, "post", return_value=False):
            poller.poll_antigravity(state)

        # Offset should remain 0 when post fails
        self.assertEqual(state["antigravity_file_offsets"][transcript_file], 0)

    def test_extract_fallback_title_non_string_content(self):
        # Ensure non-string contents (lists, dicts, ints, etc.) do not crash extract_fallback_title
        lines = [
            {"source": "USER_EXPLICIT", "content": [1, 2, 3]},
            {"source": "USER_INPUT", "content": {"key": "value"}},
            {"source": "SYSTEM", "content": 12345},
            {"source": "SYSTEM", "content": None},
            {"source": "USER_EXPLICIT", "content": "<USER_REQUEST>Safe valid query</USER_REQUEST>"},
        ]
        title = poller.extract_fallback_title(lines)
        self.assertEqual(title, "Safe valid query")

    def test_process_antigravity_entry_invalid_token_types(self):
        # Non-integer / corrupted token metrics should safely fallback to 0
        entry = {
            "source": "MODEL",
            "status": "DONE",
            "model": "gemini-3.8-flash-tiered",
            "input_tokens": "invalid_number",
            "cache_read_tokens": ["invalid_list"],
            "output_tokens": None,
        }
        sent_payloads = []
        with patch.object(poller, "post", side_effect=lambda p: sent_payloads.append(p) or True):
            success = poller.process_antigravity_entry(entry, "conv-err", "Title", "/tmp")
            self.assertTrue(success)

        self.assertEqual(len(sent_payloads), 1)
        usage = sent_payloads[0]["context_window"]["current_usage"]
        self.assertEqual(usage["input_tokens"], 0)
        self.assertEqual(usage["cache_read_input_tokens"], 0)
        self.assertEqual(usage["output_tokens"], 0)

    def test_poll_antigravity_title_caching_and_empty_file_truncation(self):
        conv_dir = os.path.join(self.brain_dir, "conv-cache", ".system_generated", "logs")
        os.makedirs(conv_dir, exist_ok=True)
        transcript_file = os.path.join(conv_dir, "transcript.jsonl")

        with open(transcript_file, "w", encoding="utf-8") as f:
            f.write(json.dumps({"source": "USER_EXPLICIT", "content": "<USER_REQUEST>Test Query</USER_REQUEST>"}) + "\n")
            f.write(json.dumps({"source": "MODEL", "status": "DONE", "input_tokens": 10, "output_tokens": 5}) + "\n")

        state = {}
        with patch.object(poller, "post", return_value=True):
            poller.poll_antigravity(state)

        # Title should be cached in state
        self.assertIn("antigravity_titles", state)
        self.assertEqual(state["antigravity_titles"]["conv-cache"], "Test Query")

        # Now test empty file truncation resetting offset immediately to 0
        with open(transcript_file, "w", encoding="utf-8") as f:
            pass  # 0 bytes, 0 lines

        with patch.object(poller, "post", return_value=True):
            poller.poll_antigravity(state)

        self.assertEqual(state["antigravity_file_offsets"][transcript_file], 0)

    def test_orca_agy_sessions_discovery_and_sibling_db_lookup(self):
        orca_root = os.path.join(self.test_dir, "orca_agy_sessions")
        session_dir = os.path.join(orca_root, "sess-123")
        orca_brain = os.path.join(session_dir, "brain")
        conv_dir = os.path.join(orca_brain, "orca-conv-1", ".system_generated", "logs")
        os.makedirs(conv_dir, exist_ok=True)
        # Also create a session dir without a brain subdir (should be ignored)
        os.makedirs(os.path.join(orca_root, "sess-empty"), exist_ok=True)

        # Create sibling conversation_summaries.db next to Orca brain dir
        sibling_db = os.path.join(session_dir, "conversation_summaries.db")
        conn = sqlite3.connect(sibling_db)
        conn.execute(
            """CREATE TABLE conversation_summaries (
                conversation_id text PRIMARY KEY,
                title text NOT NULL DEFAULT "",
                workspace_uris text NOT NULL DEFAULT ""
            )"""
        )
        conn.execute(
            "INSERT INTO conversation_summaries VALUES (?, ?, ?)",
            (
                "orca-conv-1",
                "Orca Worker Chat",
                json.dumps(["file:///Users/mrfrog/Developer/projects/boros-token"]),
            ),
        )
        conn.commit()
        conn.close()

        transcript_file = os.path.join(conv_dir, "transcript.jsonl")
        with open(transcript_file, "w", encoding="utf-8") as f:
            f.write(
                json.dumps({
                    "source": "MODEL",
                    "status": "DONE",
                    "model": "gemini-helium-high",
                    "input_tokens": 1000,
                    "cache_read_tokens": 500,
                    "output_tokens": 200,
                }) + "\n"
            )
            f.write(
                json.dumps({
                    "source": "MODEL",
                    "status": "DONE",
                    "model": "gemini-helium-high",
                    "input_tokens": 400,
                    "cache_read_tokens": 1500,
                    "output_tokens": 100,
                }) + "\n"
            )

        poller.ORCA_AGY_SESSIONS_DIR = orca_root

        # Verify brain dir discovery includes both primary and Orca brain dirs
        dirs = poller.get_antigravity_brain_dirs()
        self.assertIn(self.brain_dir, dirs)
        self.assertIn(orca_brain, dirs)
        self.assertEqual(len(dirs), 2)

        # Verify sibling DB lookup takes precedence over fallback ANTIGRAVITY_DB
        title, cwd = poller.get_antigravity_metadata("orca-conv-1", db_path=sibling_db)
        self.assertEqual(title, "Orca Worker Chat")
        self.assertEqual(cwd, "/Users/mrfrog/Developer/projects/boros-token")

        # Verify poll_antigravity discovers Orca session, attaches sibling metadata, and accumulates totals
        state = {}
        dispatched = []
        with patch.object(poller, "post", side_effect=lambda p: dispatched.append(p) or True):
            poller.poll_antigravity(state)

        self.assertEqual(len(dispatched), 2)
        self.assertEqual(dispatched[0]["session_id"], "orca-conv-1")
        self.assertEqual(dispatched[0]["conversation_title"], "Orca Worker Chat")
        self.assertEqual(dispatched[0]["cwd"], "/Users/mrfrog/Developer/projects/boros-token")
        self.assertEqual(dispatched[0]["context_window"]["total_input_tokens"], 1500)
        self.assertEqual(dispatched[0]["context_window"]["total_output_tokens"], 200)

        # Turn 2 output_tokens (100) < Turn 1 (200), yet total_output_tokens MUST monotonically increase (300)
        self.assertEqual(dispatched[1]["context_window"]["total_input_tokens"], 3400)
        self.assertEqual(dispatched[1]["context_window"]["total_output_tokens"], 300)
        self.assertEqual(dispatched[1]["context_window"]["current_usage"]["input_tokens"], 400)
        self.assertEqual(dispatched[1]["context_window"]["current_usage"]["cache_read_input_tokens"], 1500)
        self.assertEqual(dispatched[1]["context_window"]["current_usage"]["output_tokens"], 100)
        self.assertAlmostEqual(
            dispatched[1]["context_window"]["used_percentage"],
            ((400 + 1500 + 100) / 1048576) * 100.0,
            places=6,
        )

    def test_sibling_db_fallback_to_antigravity_db(self):
        conn = sqlite3.connect(self.db_path)
        conn.execute(
            """CREATE TABLE conversation_summaries (
                conversation_id text PRIMARY KEY,
                title text NOT NULL DEFAULT "",
                workspace_uris text NOT NULL DEFAULT ""
            )"""
        )
        conn.execute(
            "INSERT INTO conversation_summaries VALUES (?, ?, ?)",
            ("fallback-conv", "Fallback Title", json.dumps(["file:///tmp/fallback"])),
        )
        conn.commit()
        conn.close()

        missing_sibling = os.path.join(self.test_dir, "missing_session", "conversation_summaries.db")
        title, cwd = poller.get_antigravity_metadata("fallback-conv", db_path=missing_sibling)
        self.assertEqual(title, "Fallback Title")
        self.assertEqual(cwd, "/tmp/fallback")


if __name__ == "__main__":
    unittest.main()
