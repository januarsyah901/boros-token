#!/usr/bin/env python3
import json
import os
import re
import sqlite3
import sys
import time
import urllib.request

ROOT = os.path.dirname(os.path.abspath(__file__))
STATE_FILE = os.path.join(ROOT, ".boros_poller_state.json")
SERVER_URL = "http://localhost:4000/api/metadata"
CODEX_DB = os.path.expanduser("~/.codex/logs_2.sqlite")
CODEX_STATE_DB = os.path.expanduser("~/.codex/state_5.sqlite")
CODEX_SESSIONS_DIR = os.path.expanduser("~/.codex/sessions")
OPENCODE_DB = os.path.expanduser("~/.local/share/opencode/opencode.db")
GROK_LOG = os.path.expanduser("~/.grok/logs/unified.jsonl")
ANTIGRAVITY_BRAIN_DIR = os.path.expanduser("~/.gemini/antigravity/brain")
ANTIGRAVITY_DB = os.path.expanduser("~/.gemini/antigravity/conversation_summaries.db")


def _default_orca_agy_sessions_dir():
    mac_dir = os.path.expanduser("~/Library/Application Support/orca/agy-sessions")
    if sys.platform == "darwin" or os.path.isdir(mac_dir):
        return mac_dir
    xdg = os.environ.get("XDG_CONFIG_HOME")
    if xdg:
        return os.path.join(xdg, "orca", "agy-sessions")
    return os.path.expanduser("~/.config/orca/agy-sessions")


ORCA_AGY_SESSIONS_DIR = _default_orca_agy_sessions_dir()


def load_state():
    try:
        with open(STATE_FILE, "r", encoding="utf-8") as handle:
            return json.load(handle)
    except Exception:
        return {}


def save_state(state):
    tmp_path = STATE_FILE + ".tmp"
    with open(tmp_path, "w", encoding="utf-8") as handle:
        json.dump(state, handle, indent=2, sort_keys=True)
    os.replace(tmp_path, STATE_FILE)


def post(payload):
    try:
        req = urllib.request.Request(
            SERVER_URL,
            data=json.dumps(payload).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=0.5) as response:
            response.read()
        return True
    except Exception:
        return False


def parse_kv(body, key):
    match = re.search(rf'{re.escape(key)}=("[^"]*"|[^ ]+)', body or "")
    if not match:
        return None
    value = match.group(1)
    return value[1:-1] if value.startswith('"') and value.endswith('"') else value


def parse_int(body, key):
    value = parse_kv(body, key)
    try:
        return int(value) if value is not None else 0
    except ValueError:
        return 0


def emit_codex_token_count(info, meta, fallback_id):
    total = info.get("total_token_usage") or {}
    last = info.get("last_token_usage") or {}
    total_in = int(total.get("input_tokens") or 0)
    total_out = int(total.get("output_tokens") or 0)
    total_tokens = int(total.get("total_tokens") or (total_in + total_out))
    if total_tokens <= int(meta.get("last_total_tokens") or 0):
        return True

    last_in = int(last.get("input_tokens") or 0)
    last_out = int(last.get("output_tokens") or 0)
    last_cache = int(last.get("cached_input_tokens") or 0)
    non_cached_last_in = max(0, last_in - last_cache)
    if non_cached_last_in == 0 and last_out == 0 and last_cache == 0:
        return True

    originator = meta.get("originator") or ""
    agent = "codex-desktop" if "desktop" in originator.lower() else "codex"
    session_id = meta.get("session_id") or fallback_id
    model = meta.get("model") or "codex"
    ctx_window = int(info.get("model_context_window") or max(total_in + total_out, 200000))

    sent = post({
        "agent": agent,
        "source": agent,
        "product": agent,
        "session_id": session_id,
        "conversation_id": session_id,
        "cwd": meta.get("cwd") or os.getcwd(),
        "model": {"id": model, "display_name": model},
        "agent_state": "idle",
        "context_window": {
            "total_input_tokens": total_in,
            "total_output_tokens": total_out,
            "context_window_size": ctx_window,
            "used_percentage": min(100.0, ((last_in + last_out) / max(ctx_window, 1)) * 100.0),
            "current_usage": {
                "input_tokens": non_cached_last_in,
                "output_tokens": last_out,
                "cache_read_input_tokens": last_cache,
            },
        },
    })
    if sent:
        meta["last_total_tokens"] = total_tokens
    return sent


def poll_codex_sessions(state):
    tracked = set()
    if not os.path.exists(CODEX_SESSIONS_DIR):
        return tracked

    offsets = state.setdefault("codex_session_offsets", {})
    metas = state.setdefault("codex_session_meta", {})

    for root_dir, _, filenames in os.walk(CODEX_SESSIONS_DIR):
        for fname in sorted(filenames):
            if not fname.endswith(".jsonl"):
                continue
            fpath = os.path.join(root_dir, fname)
            meta = metas.setdefault(fpath, {})
            if meta.get("session_id"):
                tracked.add(meta["session_id"])

            try:
                with open(fpath, "r", encoding="utf-8") as handle:
                    lines = [line.strip() for line in handle if line.strip()]
            except Exception:
                continue

            last_read = int(offsets.get(fpath, 0))
            if last_read > len(lines):
                last_read = 0
                meta["last_total_tokens"] = 0
            if last_read >= len(lines):
                continue

            fallback_id = os.path.splitext(fname)[0]
            last_processed = last_read
            for i in range(last_read, len(lines)):
                try:
                    obj = json.loads(lines[i])
                except Exception:
                    if i == len(lines) - 1:
                        break
                    last_processed = i + 1
                    continue

                t = obj.get("type")
                pl = obj.get("payload") or {}
                if t == "session_meta":
                    if pl.get("id"):
                        meta["session_id"] = pl["id"]
                    if pl.get("originator"):
                        meta["originator"] = pl["originator"]
                    if pl.get("cwd"):
                        meta["cwd"] = pl["cwd"]
                elif t == "turn_context":
                    if pl.get("model"):
                        meta["model"] = pl["model"]
                    if pl.get("cwd"):
                        meta["cwd"] = pl["cwd"]
                elif t == "event_msg" and pl.get("type") == "token_count" and pl.get("info"):
                    if not emit_codex_token_count(pl["info"], meta, fallback_id):
                        offsets[fpath] = last_processed
                        return tracked
                last_processed = i + 1

            offsets[fpath] = last_processed
            if meta.get("session_id"):
                tracked.add(meta["session_id"])

    return tracked


def poll_codex(state):
    # 0. Poll rollout JSONL sessions (Codex Desktop & CLI exact token breakdown)
    tracked_threads = poll_codex_sessions(state)

    # 1. Poll from state_5.sqlite as fallback
    if os.path.exists(CODEX_STATE_DB):
        if "codex_thread_tokens" not in state:
            state["codex_thread_tokens"] = {}

        try:
            conn = sqlite3.connect(f"file:{CODEX_STATE_DB}?mode=ro", uri=True)
            rows = conn.execute("select id, model, tokens_used, cwd, originator from threads where tokens_used > 0").fetchall()
            conn.close()
        except Exception:
            rows = []

        for thread_id, model, tokens_used, cwd, originator in rows:
            if thread_id in tracked_threads:
                continue
            tokens_used = int(tokens_used or 0)
            prev_tokens = state["codex_thread_tokens"].get(thread_id)

            if prev_tokens is None:
                state["codex_thread_tokens"][thread_id] = tokens_used
                continue

            if tokens_used > prev_tokens:
                diff = tokens_used - prev_tokens
                state["codex_thread_tokens"][thread_id] = tokens_used
                agent = "codex-desktop" if "desktop" in (originator or "").lower() else "codex"

                post({
                    "agent": agent,
                    "source": agent,
                    "product": agent,
                    "session_id": thread_id,
                    "conversation_id": thread_id,
                    "cwd": cwd or os.getcwd(),
                    "model": {"id": model or "codex", "display_name": model or "codex"},
                    "agent_state": "idle",
                    "context_window": {
                        "total_input_tokens": tokens_used,
                        "total_output_tokens": 0,
                        "context_window_size": max(tokens_used, 200000),
                        "used_percentage": min(100, (tokens_used / max(tokens_used, 200000)) * 100),
                        "current_usage": {
                            "input_tokens": diff,
                            "output_tokens": 0,
                            "cache_read_input_tokens": 0
                        }
                    }
                })

    # 2. Poll from logs_2.sqlite (backward compatibility)
    if os.path.exists(CODEX_DB):
        last_id = int(state.get("codex_last_log_id") or 0)
        query = """
            select id, ts, feedback_log_body
            from logs
            where id > ?
              and target = 'codex_otel.trace_safe'
              and feedback_log_body like '%event.name="codex.sse_event"%'
              and feedback_log_body like '%event.kind=response.completed%'
              and feedback_log_body like '%input_token_count=%'
            order by id asc
            limit 20
        """
        first_run_query = """
            select id, ts, feedback_log_body
            from logs
            where target = 'codex_otel.trace_safe'
              and feedback_log_body like '%event.name="codex.sse_event"%'
              and feedback_log_body like '%event.kind=response.completed%'
              and feedback_log_body like '%input_token_count=%'
            order by id desc
            limit 1
        """

        try:
            conn = sqlite3.connect(f"file:{CODEX_DB}?mode=ro", uri=True)
            rows = conn.execute(first_run_query if last_id == 0 else query, () if last_id == 0 else (last_id,)).fetchall()
            conn.close()
        except Exception:
            return

        rows = list(reversed(rows)) if last_id == 0 else rows

        for row_id, ts, body in rows:
            conversation_id = parse_kv(body, "conversation.id") or f"codex-{row_id}"
            model = parse_kv(body, "model") or parse_kv(body, "slug") or "codex"
            input_tokens = parse_int(body, "input_token_count")
            output_tokens = parse_int(body, "output_token_count")
            cache_read = parse_int(body, "cached_token_count")
            context_size = max(input_tokens + output_tokens + cache_read, 1)

            sent = post({
                "agent": "codex",
                "source": "codex",
                "product": "codex",
                "session_id": conversation_id,
                "conversation_id": conversation_id,
                "cwd": parse_kv(body, "cwd") or os.getcwd(),
                "model": {"id": model, "display_name": model},
                "agent_state": "idle",
                "context_window": {
                    "total_input_tokens": input_tokens + cache_read,
                    "total_output_tokens": output_tokens,
                    "context_window_size": context_size,
                    "used_percentage": min(100, ((input_tokens + output_tokens) / context_size) * 100),
                    "current_usage": {
                        "input_tokens": input_tokens,
                        "output_tokens": output_tokens,
                        "cache_read_input_tokens": cache_read,
                    },
                },
            })
            if sent:
                state["codex_last_log_id"] = row_id


def poll_opencode(state):
    if not os.path.exists(OPENCODE_DB):
        return

    last_time = int(state.get("opencode_last_time") or 0)
    query = """
        select m.id, m.session_id, m.time_created, m.data, s.directory
        from message m
        left join session s on s.id = m.session_id
        where m.time_created > ?
          and json_extract(m.data, '$.role') = 'assistant'
          and json_extract(m.data, '$.tokens.input') is not null
          and (json_extract(m.data, '$.tokens.input') > 0 or json_extract(m.data, '$.tokens.output') > 0)
        order by m.time_created asc
        limit 20
    """
    first_run_query = """
        select m.id, m.session_id, m.time_created, m.data, s.directory
        from message m
        left join session s on s.id = m.session_id
        where json_extract(m.data, '$.role') = 'assistant'
          and json_extract(m.data, '$.tokens.input') is not null
          and (json_extract(m.data, '$.tokens.input') > 0 or json_extract(m.data, '$.tokens.output') > 0)
        order by m.time_created desc
        limit 1
    """

    try:
        conn = sqlite3.connect(f"file:{OPENCODE_DB}?mode=ro", uri=True)
        rows = conn.execute(first_run_query if last_time == 0 else query, () if last_time == 0 else (last_time,)).fetchall()
        conn.close()
    except Exception:
        return

    rows = list(reversed(rows)) if last_time == 0 else rows

    for message_id, session_id, created, raw_data, directory in rows:
        try:
            data = json.loads(raw_data)
        except Exception:
            continue

        tokens = data.get("tokens") or {}
        cache = tokens.get("cache") or {}
        input_tokens = int(tokens.get("input") or 0)
        output_tokens = int(tokens.get("output") or 0)
        cache_read = int(cache.get("read") or 0)
        total_tokens = int(tokens.get("total") or (input_tokens + output_tokens + cache_read) or 1)
        model = data.get("modelID") or (data.get("model") or {}).get("modelID") or "opencode"

        sent = post({
            "agent": "opencode",
            "source": "opencode",
            "product": "opencode",
            "session_id": session_id,
            "conversation_id": session_id,
            "cwd": directory or (data.get("path") or {}).get("cwd") or os.getcwd(),
            "model": {"id": model, "display_name": model},
            "agent_state": "idle",
            "context_window": {
                "total_input_tokens": input_tokens + cache_read,
                "total_output_tokens": output_tokens,
                "context_window_size": max(total_tokens, 1),
                "used_percentage": min(100, ((input_tokens + output_tokens) / max(total_tokens, 1)) * 100),
                "current_usage": {
                    "input_tokens": input_tokens,
                    "output_tokens": output_tokens,
                    "cache_read_input_tokens": cache_read,
                },
            },
        })
        if sent:
            state["opencode_last_time"] = max(int(created), int(state.get("opencode_last_time") or 0))


def poll_claude(state):
    claude_dir = os.path.expanduser("~/.claude/projects")
    if not os.path.exists(claude_dir):
        return

    offsets = state.setdefault("claude_file_offsets", {})
    signatures = state.setdefault("claude_file_sigs", {})

    for root, dirs, files in os.walk(claude_dir):
        for file in files:
            if file.endswith(".jsonl"):
                file_path = os.path.join(root, file)
                try:
                    st = os.stat(file_path)
                    sig = [st.st_mtime_ns, st.st_size]
                    if signatures.get(file_path) == sig:
                        continue

                    with open(file_path, "r", encoding="utf-8") as f:
                        lines = [line.strip() for line in f if line.strip()]

                    last_read = int(offsets.get(file_path, 0))
                    if last_read > len(lines):
                        last_read = 0

                    if last_read == 0:
                        for line in reversed(lines):
                            try:
                                parsed = json.loads(line)
                                if parsed.get("type") == "assistant" and parsed.get("message", {}).get("usage"):
                                    if not process_claude_line(parsed):
                                        return
                                    break
                            except Exception:
                                pass
                        offsets[file_path] = len(lines)
                        signatures[file_path] = sig
                        continue

                    last_processed = last_read
                    for i in range(last_read, len(lines)):
                        try:
                            parsed = json.loads(lines[i])
                            if parsed.get("type") == "assistant" and parsed.get("message", {}).get("usage"):
                                if not process_claude_line(parsed):
                                    offsets[file_path] = last_processed
                                    return
                        except Exception:
                            if i == len(lines) - 1:
                                break
                        last_processed = i + 1
                    offsets[file_path] = last_processed
                    signatures[file_path] = sig
                except Exception:
                    pass


def process_claude_line(parsed):
    message = parsed.get("message") or {}
    usage = message.get("usage") or {}
    input_tokens = usage.get("input_tokens") or 0
    output_tokens = usage.get("output_tokens") or 0
    cache_read = usage.get("cache_read_input_tokens") or 0
    total_tokens = input_tokens + output_tokens + cache_read
    model = message.get("model") or "claude-3-5-sonnet"
    session_id = parsed.get("sessionId") or "global"

    agent_state = "idle"
    if message.get("stop_reason") == "tool_use":
        agent_state = "tool_use"

    return post({
        "agent": "claudecode",
        "source": "claudecode",
        "product": "claudecode",
        "session_id": session_id,
        "conversation_id": session_id,
        "cwd": parsed.get("cwd") or os.getcwd(),
        "model": {"id": model, "display_name": model},
        "agent_state": agent_state,
        "context_window": {
            "total_input_tokens": input_tokens + cache_read,
            "total_output_tokens": output_tokens,
            "context_window_size": max(total_tokens, 1),
            "used_percentage": min(100, ((input_tokens + output_tokens) / max(total_tokens, 1)) * 100),
            "current_usage": {
                "input_tokens": input_tokens,
                "output_tokens": output_tokens,
                "cache_read_input_tokens": cache_read,
            },
        },
    })


def get_grok_session_info(session_id):
    if not session_id:
        return {"cwd": os.getcwd(), "model": "grok-4"}
    sessions_dir = os.path.expanduser("~/.grok/sessions")
    if not os.path.exists(sessions_dir):
        return {"cwd": os.getcwd(), "model": "grok-4"}

    try:
        for entry in os.listdir(sessions_dir):
            summary_file = os.path.join(sessions_dir, entry, session_id, "summary.json")
            if os.path.exists(summary_file):
                with open(summary_file, "r", encoding="utf-8") as f:
                    data = json.load(f)
                    return {
                        "cwd": data.get("info", {}).get("cwd") or os.getcwd(),
                        "model": data.get("current_model_id") or "grok-4",
                    }
    except Exception:
        pass
    return {"cwd": os.getcwd(), "model": "grok-4"}


def poll_grok(state):
    if not os.path.exists(GROK_LOG):
        return

    session_tokens = state.setdefault("grok_session_tokens", {})
    last_read = int(state.get("grok_last_line") or 0)

    try:
        st = os.stat(GROK_LOG)
        sig = [st.st_mtime_ns, st.st_size]
        if state.get("grok_log_sig") == sig:
            return

        with open(GROK_LOG, "r", encoding="utf-8") as f:
            lines = [line.strip() for line in f if line.strip()]

        if last_read > len(lines):
            last_read = 0

        if last_read == 0:
            for line in reversed(lines):
                try:
                    parsed = json.loads(line)
                    if parsed.get("msg") == "shell.turn.inference_done":
                        if not process_grok_event(parsed, session_tokens, is_initial=True):
                            return
                        break
                except Exception:
                    pass
            state["grok_last_line"] = len(lines)
            state["grok_log_sig"] = sig
            return

        last_processed = last_read
        for i in range(last_read, len(lines)):
            try:
                parsed = json.loads(lines[i])
                if parsed.get("msg") == "shell.turn.inference_done":
                    if not process_grok_event(parsed, session_tokens, is_initial=False):
                        state["grok_last_line"] = last_processed
                        return
            except Exception:
                if i == len(lines) - 1:
                    break
            last_processed = i + 1
        state["grok_last_line"] = last_processed
        state["grok_log_sig"] = sig
    except Exception:
        pass


def process_grok_event(parsed, session_tokens, is_initial=False):
    sid = parsed.get("sid") or "global"
    ctx = parsed.get("ctx") or {}
    prompt_tokens = int(ctx.get("prompt_tokens") or 0)
    cached_tokens = int(ctx.get("cached_prompt_tokens") or 0)
    completion_tokens = int(ctx.get("completion_tokens") or 0)
    non_cached_input = max(0, prompt_tokens - cached_tokens)

    prev = session_tokens.get(sid, {"prompt": 0, "cached": 0, "completion": 0})
    prev_non_cached = max(0, prev["prompt"] - prev["cached"])

    diff_input = non_cached_input if is_initial else max(0, non_cached_input - prev_non_cached)
    diff_output = completion_tokens if is_initial else max(0, completion_tokens - prev["completion"])
    diff_cache = cached_tokens if is_initial else max(0, cached_tokens - prev["cached"])

    session_info = get_grok_session_info(sid)
    total_tokens = prompt_tokens + completion_tokens
    context_limit = 131072

    sent = post({
        "agent": "grok",
        "source": "grok",
        "product": "grok",
        "session_id": sid,
        "conversation_id": sid,
        "cwd": session_info["cwd"],
        "model": {"id": session_info["model"], "display_name": session_info["model"]},
        "agent_state": "idle",
        "context_window": {
            "total_input_tokens": prompt_tokens,
            "total_output_tokens": completion_tokens,
            "context_window_size": max(total_tokens, context_limit),
            "used_percentage": min(100, (total_tokens / max(total_tokens, context_limit)) * 100),
            "current_usage": {
                "input_tokens": diff_input,
                "output_tokens": diff_output,
                "cache_read_input_tokens": diff_cache,
            },
        },
    })
    if sent:
        session_tokens[sid] = {
            "prompt": prompt_tokens,
            "cached": cached_tokens,
            "completion": completion_tokens,
        }
    return sent


def get_antigravity_brain_dirs():
    dirs = []
    seen = set()

    def _add_dir(dir_path):
        if not dir_path:
            return
        resolved = os.path.realpath(dir_path)
        if resolved in seen:
            return
        if os.path.isdir(resolved):
            seen.add(resolved)
            dirs.append(dir_path)

    _add_dir(ANTIGRAVITY_BRAIN_DIR)

    if ORCA_AGY_SESSIONS_DIR and os.path.isdir(ORCA_AGY_SESSIONS_DIR):
        try:
            for entry in sorted(os.listdir(ORCA_AGY_SESSIONS_DIR)):
                _add_dir(os.path.join(ORCA_AGY_SESSIONS_DIR, entry, "brain"))
        except Exception:
            pass

    return dirs


def get_antigravity_metadata(conv_id, db_path=None):
    title = None
    cwd = None
    candidates = []
    seen = set()
    for candidate in (db_path, ANTIGRAVITY_DB):
        if not candidate:
            continue
        resolved = os.path.realpath(candidate)
        if resolved in seen:
            continue
        seen.add(resolved)
        candidates.append(candidate)

    for candidate in candidates:
        if title and cwd:
            break
        if not os.path.exists(candidate):
            continue
        try:
            conn = sqlite3.connect(f"file:{candidate}?mode=ro", uri=True, timeout=3.0)
            try:
                row = conn.execute(
                    "SELECT title, workspace_uris FROM conversation_summaries WHERE conversation_id = ?",
                    (conv_id,),
                ).fetchone()
                if row:
                    if not title and row[0] and str(row[0]).strip():
                        title = str(row[0]).strip()
                    if not cwd and row[1]:
                        try:
                            uris = json.loads(row[1])
                            if uris and isinstance(uris, list) and uris[0]:
                                u = uris[0]
                                if u.startswith("file://"):
                                    cwd = urllib.request.url2pathname(u[7:])
                                else:
                                    cwd = u
                        except Exception:
                            pass
            finally:
                conn.close()
        except Exception:
            pass
    return title, cwd


def extract_fallback_title(lines):
    # 1. Look for explicit user input
    for entry in lines:
        if not isinstance(entry, dict):
            continue
        if entry.get("source") == "USER_EXPLICIT" or entry.get("type") == "USER_INPUT":
            content = entry.get("content")
            if not isinstance(content, str):
                continue
            m = re.search(r"<USER_REQUEST>\s*(.*?)\s*</USER_REQUEST>", content, re.DOTALL)
            text = m.group(1) if m else content
            lines_text = [l.strip() for l in text.split("\n") if l.strip()]
            if lines_text:
                first = re.sub(r"^@\[[^\]]+\]\s*", "", lines_text[0])
                first = re.sub(r"<[^>]+>", "", first).strip()
                if first:
                    return first[:100]

    # 2. Look for original_task (even if closing tag was truncated by field limits)
    for entry in lines:
        if not isinstance(entry, dict):
            continue
        content = entry.get("content")
        if not isinstance(content, str):
            continue
        if "<original_task>" in content:
            m = re.search(r"<original_task>\s*(.*?)(?:</original_task>|\n\n|$)", content, re.DOTALL)
            if m:
                lines_text = [l.strip() for l in m.group(1).split("\n") if l.strip()]
                if lines_text:
                    clean = re.sub(r"<[^>]+>", "", lines_text[0]).strip()
                    if clean:
                        return clean[:100]
        if "content=" in content:
            m = re.search(r"content=(?:<original_task>)?\s*(.*?)(?:\n|$)", content)
            if m:
                val = re.sub(r"<[^>]+>", "", m.group(1)).strip()
                if val:
                    return val[:100]

    # 3. Fallback to first non-empty content line without metadata tags
    for entry in lines:
        if not isinstance(entry, dict):
            continue
        content = entry.get("content")
        if not isinstance(content, str):
            continue
        lines_text = [re.sub(r"<[^>]+>", "", l).strip() for l in content.split("\n") if l.strip()]
        lines_text = [l for l in lines_text if l and not l.startswith("[Message]")]
        if lines_text:
            return lines_text[0][:100]

    return "Antigravity Session"


def process_antigravity_entry(entry, conv_id, title, cwd, totals=None):
    if not isinstance(entry, dict):
        return True
    if entry.get("source") != "MODEL" or entry.get("status") != "DONE":
        return True

    input_tokens = entry.get("input_tokens")
    output_tokens = entry.get("output_tokens")
    if input_tokens is None and output_tokens is None:
        return True

    try:
        input_tokens = int(input_tokens or 0)
    except (ValueError, TypeError):
        input_tokens = 0

    try:
        output_tokens = int(output_tokens or 0)
    except (ValueError, TypeError):
        output_tokens = 0

    try:
        cache_read = int(entry.get("cache_read_tokens") or 0)
    except (ValueError, TypeError):
        cache_read = 0

    model = entry.get("model")
    if not isinstance(model, str) or not model:
        model = "gemini"

    agent_state = "idle"
    if entry.get("tool_calls"):
        agent_state = "tool_use"

    turn_total_input = input_tokens + cache_read
    context_limit = 1048576
    context_size = max(context_limit, turn_total_input + output_tokens)

    if totals is not None:
        total_input = int(totals.get("total_in") or 0) + turn_total_input
        total_output = int(totals.get("total_out") or 0) + output_tokens
    else:
        total_input = turn_total_input
        total_output = output_tokens

    payload = {
        "agent": "antigravity",
        "source": "antigravity",
        "product": "antigravity-app",
        "session_id": conv_id,
        "conversation_id": conv_id,
        "conversation_title": title,
        "title": title,
        "cwd": cwd or os.getcwd(),
        "model": {"id": model, "display_name": model},
        "agent_state": agent_state,
        "context_window": {
            "total_input_tokens": total_input,
            "total_output_tokens": total_output,
            "context_window_size": context_size,
            "used_percentage": min(100.0, ((turn_total_input + output_tokens) / context_size) * 100.0),
            "current_usage": {
                "input_tokens": input_tokens,
                "output_tokens": output_tokens,
                "cache_read_input_tokens": cache_read,
            },
        },
    }
    sent = post(payload)
    if sent and totals is not None:
        totals["total_in"] = total_input
        totals["total_out"] = total_output
    return sent


def poll_antigravity(state):
    brain_dirs = get_antigravity_brain_dirs()
    if not brain_dirs:
        return

    offsets = state.setdefault("antigravity_file_offsets", {})
    cached_titles = state.setdefault("antigravity_titles", {})
    session_totals = state.setdefault("antigravity_session_totals", {})

    for brain_dir in brain_dirs:
        sibling_db = os.path.join(os.path.dirname(brain_dir), "conversation_summaries.db")
        try:
            entries = sorted(os.listdir(brain_dir))
        except Exception:
            continue

        for conv_id in entries:
            conv_dir = os.path.join(brain_dir, conv_id)
            if not os.path.isdir(conv_dir):
                continue

            transcript_path = os.path.join(conv_dir, ".system_generated", "logs", "transcript.jsonl")
            if not os.path.isfile(transcript_path):
                continue

            try:
                with open(transcript_path, "r", encoding="utf-8") as f:
                    lines = [line.strip() for line in f if line.strip()]

                last_read = offsets.get(transcript_path, 0)
                if last_read > len(lines):
                    # File was truncated or rotated mid-session; reset offset and totals to reread
                    last_read = 0
                    offsets[transcript_path] = 0
                    session_totals[conv_id] = {"total_in": 0, "total_out": 0}

                if last_read >= len(lines):
                    continue

                if last_read > 0 and conv_id not in session_totals:
                    seed_in = 0
                    seed_out = 0
                    for line_str in lines[:last_read]:
                        try:
                            prev = json.loads(line_str)
                            if isinstance(prev, dict) and prev.get("source") == "MODEL" and prev.get("status") == "DONE":
                                inp = int(prev.get("input_tokens") or 0)
                                cache = int(prev.get("cache_read_tokens") or 0)
                                out = int(prev.get("output_tokens") or 0)
                                seed_in += inp + cache
                                seed_out += out
                        except Exception:
                            pass
                    session_totals[conv_id] = {"total_in": seed_in, "total_out": seed_out}

                totals = session_totals.setdefault(conv_id, {"total_in": 0, "total_out": 0})

                db_title, cwd = get_antigravity_metadata(conv_id, db_path=sibling_db)
                title = db_title or cached_titles.get(conv_id)

                if not title:
                    parsed_for_title = []
                    for line_str in lines:
                        try:
                            parsed_for_title.append(json.loads(line_str))
                        except Exception:
                            parsed_for_title.append(None)
                    title = extract_fallback_title(parsed_for_title)

                if title and title != "Antigravity Session":
                    cached_titles[conv_id] = title

                last_processed = last_read
                for i in range(last_read, len(lines)):
                    try:
                        entry = json.loads(lines[i])
                    except Exception:
                        # If the trailing line is partially written / flushed mid-write,
                        # stop without advancing offset past it so the next cycle can parse it.
                        if i == len(lines) - 1:
                            break
                        # Skip corrupt line in the middle of file
                        last_processed = i + 1
                        continue

                    if isinstance(entry, dict) and entry.get("source") == "MODEL" and entry.get("status") == "DONE":
                        sent = process_antigravity_entry(entry, conv_id, title, cwd, totals=totals)
                        if not sent:
                            # Server unreachable; record current progress and exit poller cycle early
                            offsets[transcript_path] = last_processed
                            return
                    last_processed = i + 1

                offsets[transcript_path] = last_processed
            except Exception:
                pass


def run_all(state):
    poll_codex(state)
    poll_opencode(state)
    poll_claude(state)
    poll_grok(state)
    poll_antigravity(state)


def main():
    run_once = "--once" in sys.argv
    while True:
        state = load_state()
        run_all(state)
        save_state(state)
        if run_once:
            break
        time.sleep(5)


if __name__ == "__main__":
    main()
