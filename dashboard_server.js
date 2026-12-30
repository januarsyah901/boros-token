const http = require('http');
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { fileURLToPath } = require('url');
const { dbInstance } = require('./src/db');
const { PRICING_TABLE, calculateCost } = require('./src/pricing_registry');

const PORT = Number.parseInt(process.env.BOROS_PORT || '4000', 10) || 4000;
const HOST = process.env.BOROS_HOST || '127.0.0.1';
const MAX_BODY_BYTES = 1024 * 1024; // 1 MB
const PUBLIC_DIR = path.join(__dirname, 'public');
const DB_FILE = path.join(__dirname, 'history_log.json');
const CODEX_DB = path.join(process.env.HOME || '', '.codex', 'logs_2.sqlite');
const CODEX_STATE_DB = path.join(process.env.HOME || '', '.codex', 'state_5.sqlite');
const CODEX_SESSIONS_DIR = path.join(process.env.HOME || '', '.codex', 'sessions');
const OPENCODE_DB = path.join(process.env.HOME || '', '.local', 'share', 'opencode', 'opencode.db');
const ANTIGRAVITY_BRAIN_DIR = path.join(process.env.HOME || '', '.gemini', 'antigravity', 'brain');
const ANTIGRAVITY_DB = path.join(process.env.HOME || '', '.gemini', 'antigravity', 'conversation_summaries.db');
const antigravityMetaCache = {};

// Latest state keyed by source/session so multiple agents can coexist.
let latestStates = {};
// Single latestState: the most recently received state (for backwards compat)
let latestState = null;
let history = [];
const clients = [];
let pollStateDirty = false;
const pollState = {
    codexLastLogId: 0,
    codexDbMtime: 0,
    codexStateDbMtime: 0,
    codexSessionOffsets: {},
    codexSessionMtimes: {},
    codexSessionMeta: {},
    opencodeLastTime: 0,
    opencodeDbMtime: 0,
    claudeFileOffsets: {},
    claudeFileMtimes: {},
    codexThreadTokens: {},
    antigravityLastMtime: 0,
    antigravityFileOffsets: {},
    antigravityFileMtimes: {},
    antigravitySessionTotals: {},
    grokLastLine: 0,
    grokLastMtime: 0,
    grokSessionTokens: {}
};

// Load state from disk and SQLite on startup
function loadStateFromDisk() {
    try {
        // 1. Initial migration to SQLite if needed
        if (fs.existsSync(DB_FILE)) {
            dbInstance.migrateFromHistoryJson(DB_FILE);

            const raw = fs.readFileSync(DB_FILE, 'utf8');
            const parsed = JSON.parse(raw);
            latestState = parsed.latestState || null;
            latestStates = parsed.latestStates || {};
            history = parsed.history || [];

            // Downgrade stale active states (> 2 min old) to idle on startup
            const now = Date.now();
            Object.values(latestStates).forEach(s => {
                if ((s.agent_state === 'working' || s.agent_state === 'tool_use') && (now - new Date(s._receivedAt || 0).getTime()) > 2 * 60 * 1000) {
                    s.agent_state = 'idle';
                }
            });

            console.log(`[Dashboard Server] Loaded history from disk. In-memory events: ${history.length}, SQLite events: ${dbInstance.getTotalEventCount()}`);
        }

        // 2. Restore persistent pollState from SQLite
        const savedPoll = dbInstance.loadPollState('agent_poll_state', null);
        if (savedPoll) {
            if (savedPoll.codexLastLogId) pollState.codexLastLogId = savedPoll.codexLastLogId;
            if (savedPoll.codexDbMtime) pollState.codexDbMtime = savedPoll.codexDbMtime;
            if (savedPoll.codexStateDbMtime) pollState.codexStateDbMtime = savedPoll.codexStateDbMtime;
            if (savedPoll.codexSessionOffsets) pollState.codexSessionOffsets = savedPoll.codexSessionOffsets;
            if (savedPoll.codexSessionMtimes) pollState.codexSessionMtimes = savedPoll.codexSessionMtimes;
            if (savedPoll.codexSessionMeta) pollState.codexSessionMeta = savedPoll.codexSessionMeta;
            if (savedPoll.opencodeLastTime) pollState.opencodeLastTime = savedPoll.opencodeLastTime;
            if (savedPoll.opencodeDbMtime) pollState.opencodeDbMtime = savedPoll.opencodeDbMtime;
            if (savedPoll.claudeFileOffsets) pollState.claudeFileOffsets = savedPoll.claudeFileOffsets;
            if (savedPoll.claudeFileMtimes) pollState.claudeFileMtimes = savedPoll.claudeFileMtimes;
            if (savedPoll.codexThreadTokens) pollState.codexThreadTokens = savedPoll.codexThreadTokens;
            if (savedPoll.antigravityLastMtime) pollState.antigravityLastMtime = savedPoll.antigravityLastMtime;
            if (savedPoll.antigravityFileOffsets) pollState.antigravityFileOffsets = savedPoll.antigravityFileOffsets;
            if (savedPoll.antigravityFileMtimes) pollState.antigravityFileMtimes = savedPoll.antigravityFileMtimes;
            if (savedPoll.antigravitySessionTotals) pollState.antigravitySessionTotals = savedPoll.antigravitySessionTotals;
            if (savedPoll.grokLastLine) pollState.grokLastLine = savedPoll.grokLastLine;
            if (savedPoll.grokLastMtime) pollState.grokLastMtime = savedPoll.grokLastMtime;
            if (savedPoll.grokSessionTokens) pollState.grokSessionTokens = savedPoll.grokSessionTokens;
            console.log('[Dashboard Server] Restored persistent poller state from database.');
        }

        // 3. Fallback active sessions from SQLite if empty
        if (Object.keys(latestStates).length === 0) {
            const dbSessions = dbInstance.loadActiveSessions();
            if (Object.keys(dbSessions).length > 0) {
                latestStates = dbSessions;
                console.log(`[Dashboard Server] Restored ${Object.keys(latestStates).length} active sessions from database.`);
            }
        }
    } catch (e) {
        console.error('Error loading history from disk:', e);
    }
}

function normalizeSource(payload) {
    const raw = payload?.agent || payload?.source || payload?.product || payload?.client || 'unknown';
    return String(raw).trim().toLowerCase() || 'unknown';
}

function getDisplaySource(source) {
    const map = {
        codex: 'Codex',
        'codex-desktop': 'Codex Desktop',
        opencode: 'OpenCode',
        agy: 'Agy',
        claudecode: 'Claude Code',
        claude: 'Claude Code',
        grok: 'Grok',
        terminal: 'Antigravity CLI',
        antigravity: 'Antigravity',
        'antigravity-app': 'Antigravity App',
        code: 'Antigravity IDE',
        sdk: 'Antigravity SDK'
    };
    return map[source] || source;
}

function processPayload(payload) {
    const source = normalizeSource(payload);

    const receivedAt = payload._receivedAt || payload._eventTime || new Date().toISOString();
    delete payload._eventTime;
    payload._receivedAt = receivedAt;
    payload.source = source;
    payload.agent = payload.agent || source;

    const sessionKey = `${source}:${payload.session_id || payload.conversation_id || 'global'}`;
    latestStates[sessionKey] = payload;
    latestState = payload;

    // Persist active session in database
    const modelName = payload.model?.display_name || payload.model?.id || 'Unknown Model';
    dbInstance.saveActiveSession(
        sessionKey,
        payload.agent,
        source,
        payload.session_id || payload.conversation_id || 'global',
        payload.agent_state || 'idle',
        modelName,
        payload
    );

    addToHistory(payload);
    saveStateToDisk();
    broadcast();

    return { source, displaySource: getDisplaySource(source), historyLength: history.length };
}

// Save state to disk (debounced to reduce I/O)
let saveTimer = null;
function flushStateToDisk() {
    if (saveTimer) {
        clearTimeout(saveTimer);
        saveTimer = null;
    }
    try {
        const data = JSON.stringify({ latestState, latestStates, history }, null, 2);
        fs.writeFileSync(DB_FILE, data, 'utf8');
    } catch (e) {
        console.error('Error saving history to disk:', e);
    }
}

function saveStateToDisk() {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(flushStateToDisk, 500);
}

// Load state
loadStateFromDisk();

function isActiveAgentState(state) {
    return state === 'working' || state === 'tool_use';
}

function getReceivedAtMs(state) {
    const ms = new Date(state?._receivedAt || 0).getTime();
    return Number.isFinite(ms) ? ms : 0;
}

// Compute the "best" latestState for display:
// Always pick the most recently received request across all agents.
// Only break near-ties (within 2 seconds) in favor of active ('working' or 'tool_use') states.
function computeBestState() {
    const all = Object.values(latestStates);
    if (all.length === 0) return latestState;

    const TIE_WINDOW_MS = 2000;
    const sorted = [...all].sort((a, b) => getReceivedAtMs(b) - getReceivedAtMs(a));
    const newest = sorted[0];
    const newestMs = getReceivedAtMs(newest);

    if (isActiveAgentState(newest.agent_state)) {
        return newest;
    }

    const activeTie = sorted.find(s =>
        isActiveAgentState(s.agent_state) && (newestMs - getReceivedAtMs(s)) <= TIE_WINDOW_MS
    );

    return activeTie || newest || latestState;
}

// Broadcast to all connected SSE clients
function broadcast() {
    const best = computeBestState();
    const eventData = JSON.stringify({ latestState: best, latestStates, history });
    const deadClients = [];
    clients.forEach((client, i) => {
        try {
            client.write(`data: ${eventData}\n\n`);
        } catch (e) {
            deadClients.push(i);
        }
    });
    for (let i = deadClients.length - 1; i >= 0; i--) {
        clients.splice(deadClients[i], 1);
    }
}

// Add event to history
// Session-aware deduplication rules:
//  - Match by source + session_id to prevent cross-agent phantom entries
//  - If state is 'working': UPDATE the session's most recent event in place
//  - If transitioned from 'working' to done: UPDATE to finalize
//  - If idle->idle with no token change for same session: skip
//  - Extra: if idle and exact same tokens exist in history: update in-place
//  - Otherwise: push new event and insert into SQLite
function addToHistory(state) {
    if (!state || !state.context_window) return;

    const timestamp = state._receivedAt || new Date().toISOString();
    const currentInput = state.context_window.current_usage?.input_tokens || 0;
    const currentOutput = state.context_window.current_usage?.output_tokens || 0;
    const currentCacheRead = state.context_window.current_usage?.cache_read_input_tokens || 0;
    const source = normalizeSource(state);
    const agentState = state.agent_state || 'idle';
    const modelName = state.model?.display_name || state.model?.id || 'Unknown Model';
    const totalInput = state.context_window.total_input_tokens || 0;
    const totalOutput = state.context_window.total_output_tokens || 0;
    const sessionId = state.session_id || state.conversation_id || null;

    const costDetails = calculateCost(modelName, currentInput, currentOutput, currentCacheRead);

    const event = {
        timestamp,
        cwd: state.cwd || 'Global',
        agent: state.agent || source,
        source,
        session_id: sessionId,
        conversation_title: state.conversation_title || state.title || null,
        title: state.conversation_title || state.title || null,
        total_input: totalInput,
        total_output: totalOutput,
        current_input: currentInput,
        current_output: currentOutput,
        current_cache_read: currentCacheRead,
        model: modelName,
        state: agentState,
        cost: costDetails.totalCost
    };

    // --- Session-aware matching ---
    let lastIdx = -1;
    if (sessionId) {
        for (let i = history.length - 1; i >= 0; i--) {
            if ((history[i].source || history[i].product) === source && history[i].session_id === sessionId) {
                lastIdx = i;
                break;
            }
        }
    }

    if (lastIdx === -1 && !sessionId) {
        for (let i = history.length - 1; i >= 0; i--) {
            if ((history[i].source || history[i].product) === source && !history[i].session_id) {
                lastIdx = i;
                break;
            }
        }
    }

    const lastEvent = lastIdx >= 0 ? history[lastIdx] : null;

    if (!lastEvent) {
        // First event for this session
        if (agentState !== 'working' && agentState !== 'tool_use') {
            for (let i = history.length - 1; i >= 0; i--) {
                if ((history[i].source || history[i].product) === source &&
                    history[i].current_input === currentInput &&
                    history[i].current_output === currentOutput &&
                    history[i].total_input === totalInput &&
                    history[i].total_output === totalOutput) {
                    history[i] = event;
                    return;
                }
            }
        }
        history.push(event);
        dbInstance.insertEvent(event);
    } else {
        const tokensChanged = Math.abs(lastEvent.current_input - currentInput) > 50 ||
                              Math.abs(lastEvent.current_output - currentOutput) > 50;
        const totalChanged = lastEvent.total_input !== totalInput || lastEvent.total_output !== totalOutput;
        const wasWorking = lastEvent.state === 'working';
        const isWorking = agentState === 'working';

        if (wasWorking || isWorking) {
            // Update the existing slot (streaming update or finalize)
            history[lastIdx] = event;
            if (!isWorking && wasWorking) {
                // Finalized turn: record to SQLite
                dbInstance.insertEvent(event);
            }
        } else if (tokensChanged || totalChanged) {
            // Push new entry when tokens meaningfully changed
            history.push(event);
            dbInstance.insertEvent(event);
        }
    }

    // Keep in-memory history window at 500 entries (SQLite preserves full history)
    if (history.length > 500) history.shift();
}

function getSqliteLatestMtime(dbPath) {
    let latestMtime = fs.statSync(dbPath).mtimeMs;
    const walPath = `${dbPath}-wal`;
    if (fs.existsSync(walPath)) {
        try {
            latestMtime = Math.max(latestMtime, fs.statSync(walPath).mtimeMs);
        } catch {}
    }
    return latestMtime;
}

function querySqliteReadOnly(dbPath, sql, params = []) {
    if (!fs.existsSync(dbPath)) return [];
    let db = null;
    try {
        db = new DatabaseSync(dbPath, { readOnly: true });
        return db.prepare(sql).all(...params);
    } catch {
        return [];
    } finally {
        try {
            if (db) db.close();
        } catch {}
    }
}

function parseKv(body, key) {
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const match = String(body || '').match(new RegExp(`${escaped}=("[^"]*"|[^ ]+)`));
    if (!match) return null;
    const value = match[1];
    return value.startsWith('"') && value.endsWith('"') ? value.slice(1, -1) : value;
}

function parseIntKv(body, key) {
    const value = parseKv(body, key);
    const parsed = Number.parseInt(value || '0', 10);
    return Number.isFinite(parsed) ? parsed : 0;
}

function listJsonlFiles(dir, maxDepth = 4, depth = 0) {
    if (depth > maxDepth || !fs.existsSync(dir)) return [];
    const results = [];
    try {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const fullPath = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                results.push(...listJsonlFiles(fullPath, maxDepth, depth + 1));
            } else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
                results.push(fullPath);
            }
        }
    } catch {}
    return results;
}

function emitCodexTokenCount(info, meta, fallbackId) {
    const total = info.total_token_usage || {};
    const last = info.last_token_usage || {};
    const totalIn = Number(total.input_tokens) || 0;
    const totalOut = Number(total.output_tokens) || 0;
    const totalTokens = Number(total.total_tokens) || (totalIn + totalOut);
    if (totalTokens <= (meta.lastTotalTokens || 0)) return false;

    const lastIn = Number(last.input_tokens) || 0;
    const lastOut = Number(last.output_tokens) || 0;
    const lastCache = Number(last.cached_input_tokens) || 0;
    const nonCachedLastIn = Math.max(0, lastIn - lastCache);
    if (nonCachedLastIn === 0 && lastOut === 0 && lastCache === 0) return false;

    meta.lastTotalTokens = totalTokens;
    const isDesktop = /desktop/i.test(meta.originator || '');
    const agent = isDesktop ? 'codex-desktop' : 'codex';
    const sessionId = meta.sessionId || fallbackId;
    const model = meta.model || 'codex';
    const ctxWindow = Number(info.model_context_window) || Math.max(totalIn + totalOut, 200000);

    processPayload({
        agent,
        source: agent,
        product: agent,
        session_id: sessionId,
        conversation_id: sessionId,
        cwd: meta.cwd || __dirname,
        model: { id: model, display_name: model },
        agent_state: 'idle',
        context_window: {
            total_input_tokens: totalIn,
            total_output_tokens: totalOut,
            context_window_size: ctxWindow,
            used_percentage: Math.min(100, ((lastIn + lastOut) / Math.max(ctxWindow, 1)) * 100),
            current_usage: {
                input_tokens: nonCachedLastIn,
                output_tokens: lastOut,
                cache_read_input_tokens: lastCache
            }
        }
    });
    return true;
}

function pollCodexSessions() {
    const trackedThreads = new Set();
    if (!fs.existsSync(CODEX_SESSIONS_DIR)) return trackedThreads;

    pollState.codexSessionOffsets = pollState.codexSessionOffsets || {};
    pollState.codexSessionMtimes = pollState.codexSessionMtimes || {};
    pollState.codexSessionMeta = pollState.codexSessionMeta || {};

    const RECENT_MS = 5 * 60 * 1000;
    const now = Date.now();
    const files = listJsonlFiles(CODEX_SESSIONS_DIR, 4);

    for (const filePath of files) {
        const meta = pollState.codexSessionMeta[filePath] || {};
        if (meta.sessionId) trackedThreads.add(meta.sessionId);

        let stats;
        try {
            stats = fs.statSync(filePath);
        } catch {
            continue;
        }

        const lastMtime = pollState.codexSessionMtimes[filePath] || 0;
        if (lastMtime > 0 && stats.mtimeMs <= lastMtime) continue;

        try {
            const lines = fs.readFileSync(filePath, 'utf8').split('\n').filter(Boolean);
            let lastRead = pollState.codexSessionOffsets[filePath] || 0;
            if (lastRead > lines.length) {
                lastRead = 0;
                meta.lastTotalTokens = 0;
            }

            const fallbackId = path.basename(filePath, '.jsonl');
            if (lastRead === 0) {
                let latestInfo = null;
                for (let i = 0; i < lines.length; i++) {
                    try {
                        const obj = JSON.parse(lines[i]);
                        const pl = obj.payload || {};
                        if (obj.type === 'session_meta') {
                            if (pl.id) meta.sessionId = pl.id;
                            if (pl.originator) meta.originator = pl.originator;
                            if (pl.cwd) meta.cwd = pl.cwd;
                        } else if (obj.type === 'turn_context') {
                            if (pl.model) meta.model = pl.model;
                            if (pl.cwd) meta.cwd = pl.cwd;
                        } else if (obj.type === 'event_msg' && pl.type === 'token_count' && pl.info) {
                            latestInfo = pl.info;
                        }
                    } catch {}
                }
                if (latestInfo) {
                    if ((now - stats.mtimeMs) < RECENT_MS) {
                        emitCodexTokenCount(latestInfo, meta, fallbackId);
                    } else {
                        const t = latestInfo.total_token_usage || {};
                        meta.lastTotalTokens = Number(t.total_tokens) || ((Number(t.input_tokens) || 0) + (Number(t.output_tokens) || 0));
                    }
                }
                pollState.codexSessionOffsets[filePath] = lines.length;
            } else {
                let lastProcessed = lastRead;
                for (let i = lastRead; i < lines.length; i++) {
                    let obj;
                    try {
                        obj = JSON.parse(lines[i]);
                    } catch {
                        if (i === lines.length - 1) break;
                        lastProcessed = i + 1;
                        continue;
                    }
                    const pl = obj.payload || {};
                    if (obj.type === 'session_meta') {
                        if (pl.id) meta.sessionId = pl.id;
                        if (pl.originator) meta.originator = pl.originator;
                        if (pl.cwd) meta.cwd = pl.cwd;
                    } else if (obj.type === 'turn_context') {
                        if (pl.model) meta.model = pl.model;
                        if (pl.cwd) meta.cwd = pl.cwd;
                    } else if (obj.type === 'event_msg' && pl.type === 'token_count' && pl.info) {
                        emitCodexTokenCount(pl.info, meta, fallbackId);
                    }
                    lastProcessed = i + 1;
                }
                pollState.codexSessionOffsets[filePath] = lastProcessed;
            }

            pollState.codexSessionMeta[filePath] = meta;
            if (meta.sessionId) trackedThreads.add(meta.sessionId);
            pollState.codexSessionMtimes[filePath] = stats.mtimeMs;
            pollStateDirty = true;
        } catch {}
    }

    return trackedThreads;
}

function pollCodex() {
    // 0. Poll rollout JSONL sessions first (Codex Desktop & CLI exact token breakdown)
    const trackedSessionThreads = pollCodexSessions();

    // 1. Poll from state_5.sqlite as fallback for threads without rollout files
    if (fs.existsSync(CODEX_STATE_DB)) {
        try {
            const latestMtime = getSqliteLatestMtime(CODEX_STATE_DB);
            const lastMtime = pollState.codexStateDbMtime || 0;
            if (!lastMtime || latestMtime > lastMtime) {
                pollState.codexStateDbMtime = latestMtime;
                pollStateDirty = true;
                const rows = querySqliteReadOnly(
                    CODEX_STATE_DB,
                    'select id, model, tokens_used, cwd, originator from threads where tokens_used > 0'
                );

                if (rows.length) {
                    if (!pollState.codexThreadTokens) {
                        pollState.codexThreadTokens = {};
                    }

                    rows.forEach(row => {
                        const threadId = row.id;
                        if (trackedSessionThreads.has(threadId)) return;

                        const tokensUsed = parseInt(row.tokens_used, 10) || 0;
                        const model = row.model || 'codex';
                        const cwd = row.cwd || __dirname;
                        const isDesktop = /desktop/i.test(row.originator || '');
                        const agent = isDesktop ? 'codex-desktop' : 'codex';

                        const prevTokens = pollState.codexThreadTokens[threadId];

                        if (prevTokens === undefined) {
                            pollState.codexThreadTokens[threadId] = tokensUsed;
                            return;
                        }

                        if (tokensUsed > prevTokens) {
                            const diff = tokensUsed - prevTokens;
                            pollState.codexThreadTokens[threadId] = tokensUsed;

                            processPayload({
                                agent: agent,
                                source: agent,
                                product: agent,
                                session_id: threadId,
                                conversation_id: threadId,
                                cwd: cwd,
                                model: { id: model, display_name: model },
                                agent_state: 'idle',
                                context_window: {
                                    total_input_tokens: tokensUsed,
                                    total_output_tokens: 0,
                                    context_window_size: Math.max(tokensUsed, 200000),
                                    used_percentage: Math.min(100, (tokensUsed / Math.max(tokensUsed, 200000)) * 100),
                                    current_usage: {
                                        input_tokens: diff,
                                        output_tokens: 0,
                                        cache_read_input_tokens: 0
                                    }
                                }
                            });
                        }
                    });
                }
            }
        } catch {}
    }

    // 2. Poll from logs_2.sqlite (backward compatibility)
    if (fs.existsSync(CODEX_DB)) {
        try {
            const latestMtime = getSqliteLatestMtime(CODEX_DB);
            const lastMtime = pollState.codexDbMtime || 0;
            if (!lastMtime || latestMtime > lastMtime) {
                pollState.codexDbMtime = latestMtime;
                pollStateDirty = true;
                const where = `
                    target = 'codex_otel.trace_safe'
                    and feedback_log_body like '%event.name="codex.sse_event"%'
                    and feedback_log_body like '%event.kind=response.completed%'
                    and feedback_log_body like '%input_token_count=%'
                `;
                const lastId = Number(pollState.codexLastLogId) || 0;
                const rows = lastId > 0
                    ? querySqliteReadOnly(
                        CODEX_DB,
                        `select id, ts, feedback_log_body from logs where id > ? and ${where} order by id asc limit 20`,
                        [lastId]
                    )
                    : querySqliteReadOnly(
                        CODEX_DB,
                        `select id, ts, feedback_log_body from logs where ${where} order by id desc limit 1`
                    );

                if (rows.length) {
                    if (lastId === 0) rows.reverse();

                    rows.forEach(row => {
                        const body = row.feedback_log_body || '';
                        const sessionId = parseKv(body, 'conversation.id') || `codex-${row.id}`;
                        const model = parseKv(body, 'model') || parseKv(body, 'slug') || 'codex';
                        const inputTokens = parseIntKv(body, 'input_token_count');
                        const outputTokens = parseIntKv(body, 'output_token_count');
                        const cacheRead = parseIntKv(body, 'cached_token_count');
                        const contextSize = Math.max(inputTokens + outputTokens + cacheRead, 1);

                        processPayload({
                            agent: 'codex',
                            source: 'codex',
                            product: 'codex',
                            session_id: sessionId,
                            conversation_id: sessionId,
                            cwd: parseKv(body, 'cwd') || __dirname,
                            model: { id: model, display_name: model },
                            agent_state: 'idle',
                            context_window: {
                                total_input_tokens: inputTokens + cacheRead,
                                total_output_tokens: outputTokens,
                                context_window_size: contextSize,
                                used_percentage: Math.min(100, ((inputTokens + outputTokens) / contextSize) * 100),
                                current_usage: {
                                    input_tokens: inputTokens,
                                    output_tokens: outputTokens,
                                    cache_read_input_tokens: cacheRead
                                }
                            }
                        });
                        pollState.codexLastLogId = Math.max(pollState.codexLastLogId, row.id);
                    });
                }
            }
        } catch {}
    }
}

function pollOpenCode() {
    if (!fs.existsSync(OPENCODE_DB)) return;

    try {
        const latestMtime = getSqliteLatestMtime(OPENCODE_DB);
        const lastMtime = pollState.opencodeDbMtime || 0;
        if (lastMtime > 0 && latestMtime <= lastMtime) {
            return;
        }
        pollState.opencodeDbMtime = latestMtime;
        pollStateDirty = true;
    } catch {
        return;
    }

    const where = `
        json_extract(m.data, '$.role') = 'assistant'
        and json_extract(m.data, '$.tokens.input') is not null
        and (json_extract(m.data, '$.tokens.input') > 0 or json_extract(m.data, '$.tokens.output') > 0)
    `;
    const lastTime = Number(pollState.opencodeLastTime) || 0;
    const rows = lastTime > 0
        ? querySqliteReadOnly(
            OPENCODE_DB,
            `select m.id, m.session_id, m.time_created, m.data, s.directory from message m left join session s on s.id = m.session_id where m.time_created > ? and ${where} order by m.time_created asc limit 20`,
            [lastTime]
        )
        : querySqliteReadOnly(
            OPENCODE_DB,
            `select m.id, m.session_id, m.time_created, m.data, s.directory from message m left join session s on s.id = m.session_id where ${where} order by m.time_created desc limit 1`
        );

    if (!rows.length) return;
    if (lastTime === 0) rows.reverse();

    rows.forEach(row => {
        let data;
        try {
            data = JSON.parse(row.data || '{}');
        } catch (e) {
            return;
        }

        const tokens = data.tokens || {};
        const cache = tokens.cache || {};
        const inputTokens = tokens.input || 0;
        const outputTokens = tokens.output || 0;
        const cacheRead = cache.read || 0;
        const totalTokens = tokens.total || inputTokens + outputTokens + cacheRead || 1;
        const model = data.modelID || data.model?.modelID || 'opencode';

        processPayload({
            agent: 'opencode',
            source: 'opencode',
            product: 'opencode',
            session_id: row.session_id,
            conversation_id: row.session_id,
            cwd: row.directory || data.path?.cwd || __dirname,
            model: { id: model, display_name: model },
            agent_state: 'idle',
            context_window: {
                total_input_tokens: inputTokens + cacheRead,
                total_output_tokens: outputTokens,
                context_window_size: Math.max(totalTokens, 1),
                used_percentage: Math.min(100, ((inputTokens + outputTokens) / Math.max(totalTokens, 1)) * 100),
                current_usage: {
                    input_tokens: inputTokens,
                    output_tokens: outputTokens,
                    cache_read_input_tokens: cacheRead
                }
            }
        });
        pollState.opencodeLastTime = Math.max(pollState.opencodeLastTime, row.time_created);
    });
}

function pollClaude() {
    const CLAUDE_DIR = path.join(process.env.HOME || '', '.claude', 'projects');
    if (!fs.existsSync(CLAUDE_DIR)) return;

    if (!pollState.claudeFileOffsets) {
        pollState.claudeFileOffsets = {};
    }
    if (!pollState.claudeFileMtimes) {
        pollState.claudeFileMtimes = {};
    }

    try {
        const projects = fs.readdirSync(CLAUDE_DIR);
        for (const project of projects) {
            const projectPath = path.join(CLAUDE_DIR, project);
            try {
                if (!fs.statSync(projectPath).isDirectory()) continue;
            } catch {
                continue;
            }

            let files;
            try {
                files = fs.readdirSync(projectPath);
            } catch {
                continue;
            }

            for (const file of files) {
                if (file.endsWith('.jsonl')) {
                    const filePath = path.join(projectPath, file);
                    try {
                        const stats = fs.statSync(filePath);
                        const lastMtime = pollState.claudeFileMtimes[filePath] || 0;
                        if (lastMtime > 0 && stats.mtimeMs <= lastMtime) {
                            continue;
                        }

                        let lastRead = pollState.claudeFileOffsets[filePath] || 0;
                        const content = fs.readFileSync(filePath, 'utf8');
                        const lines = content.split('\n').filter(Boolean);
                        if (lastRead > lines.length) lastRead = 0;

                        if (lastRead === 0) {
                            pollState.claudeFileOffsets[filePath] = lines.length;
                            for (let i = lines.length - 1; i >= 0; i--) {
                                try {
                                    const parsed = JSON.parse(lines[i]);
                                    if (parsed.type === 'assistant' && parsed.message?.usage) {
                                        processClaudeLine(parsed);
                                        break;
                                    }
                                } catch {}
                            }
                        } else {
                            for (let i = lastRead; i < lines.length; i++) {
                                try {
                                    const parsed = JSON.parse(lines[i]);
                                    if (parsed.type === 'assistant' && parsed.message?.usage) {
                                        processClaudeLine(parsed);
                                    }
                                } catch (err) {
                                    console.error('Error parsing Claude JSONL line:', err);
                                }
                            }
                            pollState.claudeFileOffsets[filePath] = lines.length;
                        }

                        pollState.claudeFileMtimes[filePath] = stats.mtimeMs;
                        pollStateDirty = true;
                    } catch (e) {
                        console.error(`Error polling Claude file ${filePath}:`, e);
                    }
                }
            }
        }
    } catch (e) {
        console.error('Error scanning Claude projects dir:', e);
    }
}

function processClaudeLine(parsed) {
    const usage = parsed.message.usage || {};
    const inputTokens = usage.input_tokens || 0;
    const outputTokens = usage.output_tokens || 0;
    const cacheRead = usage.cache_read_input_tokens || 0;
    const totalTokens = inputTokens + outputTokens + cacheRead;
    const model = parsed.message.model || 'claude-3-5-sonnet';
    const sessionId = parsed.sessionId || 'global';

    let agentState = 'idle';
    if (parsed.message.stop_reason === 'tool_use') {
        agentState = 'tool_use';
    }

    processPayload({
        agent: 'claudecode',
        source: 'claudecode',
        product: 'claudecode',
        session_id: sessionId,
        conversation_id: sessionId,
        cwd: parsed.cwd || __dirname,
        model: { id: model, display_name: model },
        agent_state: agentState,
        context_window: {
            total_input_tokens: inputTokens + cacheRead,
            total_output_tokens: outputTokens,
            context_window_size: Math.max(totalTokens, 1),
            used_percentage: Math.min(100, ((inputTokens + outputTokens) / Math.max(totalTokens, 1)) * 100),
            current_usage: {
                input_tokens: inputTokens,
                output_tokens: outputTokens,
                cache_read_input_tokens: cacheRead
            }
        }
    });
}

function getOrcaAgySessionsDirs() {
    const home = process.env.HOME || '';
    const candidates = [];
    if (process.platform === 'darwin') {
        candidates.push(path.join(home, 'Library', 'Application Support', 'orca', 'agy-sessions'));
    }
    if (process.env.XDG_CONFIG_HOME) {
        candidates.push(path.join(process.env.XDG_CONFIG_HOME, 'orca', 'agy-sessions'));
    }
    candidates.push(path.join(home, '.config', 'orca', 'agy-sessions'));
    return [...new Set(candidates.filter(Boolean))];
}

function getAntigravityBrainDirs() {
    const dirs = [];
    const seen = new Set();

    const addDir = (dirPath) => {
        if (!dirPath) return;
        const resolved = path.resolve(dirPath);
        if (seen.has(resolved)) return;
        try {
            if (fs.statSync(resolved).isDirectory()) {
                seen.add(resolved);
                dirs.push(resolved);
            }
        } catch {}
    };

    addDir(ANTIGRAVITY_BRAIN_DIR);

    for (const sessionsRoot of getOrcaAgySessionsDirs()) {
        try {
            if (!fs.existsSync(sessionsRoot) || !fs.statSync(sessionsRoot).isDirectory()) continue;
            for (const entry of fs.readdirSync(sessionsRoot)) {
                addDir(path.join(sessionsRoot, entry, 'brain'));
            }
        } catch {}
    }

    return dirs;
}

function getAntigravityMetadata(convId, siblingDbPath) {
    const cached = antigravityMetaCache[convId];
    if (cached && cached.title && cached.cwd) return cached;

    let title = cached?.title || null;
    let cwd = cached?.cwd || null;
    const candidates = [];
    const seen = new Set();

    for (const dbPath of [siblingDbPath, ANTIGRAVITY_DB]) {
        if (!dbPath) continue;
        const resolved = path.resolve(dbPath);
        if (seen.has(resolved)) continue;
        seen.add(resolved);
        candidates.push(dbPath);
    }

    for (const dbPath of candidates) {
        if (title && cwd) break;
        if (!fs.existsSync(dbPath)) continue;
        let db = null;
        try {
            db = new DatabaseSync(dbPath, { readOnly: true });
            const row = db.prepare(
                'SELECT title, workspace_uris FROM conversation_summaries WHERE conversation_id = ?'
            ).get(convId);
            if (row) {
                if (!title && row.title && String(row.title).trim()) {
                    title = String(row.title).trim();
                }
                if (!cwd && row.workspace_uris) {
                    try {
                        const uris = JSON.parse(row.workspace_uris);
                        if (Array.isArray(uris) && uris[0]) {
                            const u = String(uris[0]);
                            if (u.startsWith('file://')) {
                                try {
                                    cwd = fileURLToPath(u);
                                } catch {
                                    cwd = decodeURIComponent(u.slice(7));
                                }
                            } else {
                                cwd = u;
                            }
                        }
                    } catch {}
                }
            }
        } catch {} finally {
            try {
                if (db) db.close();
            } catch {}
        }
    }

    if (title || cwd) {
        antigravityMetaCache[convId] = { title, cwd };
    }
    return { title, cwd };
}

function emitAntigravityAppEntry(entry, convId, opts = {}) {
    const inputTokens = Number(entry.input_tokens) || 0;
    const outputTokens = Number(entry.output_tokens) || 0;
    const cacheRead = Number(entry.cache_read_tokens) || 0;
    if (inputTokens === 0 && outputTokens === 0 && cacheRead === 0) return;

    const model = (typeof entry.model === 'string' && entry.model) ? entry.model : 'gemini';
    const agentState = (Array.isArray(entry.tool_calls) && entry.tool_calls.length > 0) ? 'tool_use' : 'idle';
    const turnTotalIn = inputTokens + cacheRead;
    const contextLimit = 1048576;
    const contextSize = Math.max(contextLimit, turnTotalIn + outputTokens);

    pollState.antigravitySessionTotals = pollState.antigravitySessionTotals || {};
    const totals = pollState.antigravitySessionTotals[convId] || { totalIn: 0, totalOut: 0 };
    if (opts.useExistingTotals) {
        totals.totalIn = Math.max(Number(totals.totalIn) || 0, Number(opts.sumIn) || 0);
        totals.totalOut = Math.max(Number(totals.totalOut) || 0, Number(opts.sumOut) || 0);
    } else {
        totals.totalIn = (Number(totals.totalIn) || 0) + turnTotalIn;
        totals.totalOut = (Number(totals.totalOut) || 0) + outputTokens;
    }
    pollState.antigravitySessionTotals[convId] = totals;
    pollStateDirty = true;

    const payload = {
        agent: 'antigravity-app',
        source: 'antigravity-app',
        product: 'antigravity-app',
        session_id: convId,
        conversation_id: convId,
        cwd: opts.cwd || __dirname,
        model: { id: model, display_name: model },
        agent_state: agentState,
        context_window: {
            total_input_tokens: totals.totalIn,
            total_output_tokens: totals.totalOut,
            context_window_size: contextSize,
            used_percentage: Math.min(100, ((turnTotalIn + outputTokens) / contextSize) * 100),
            current_usage: {
                input_tokens: inputTokens,
                output_tokens: outputTokens,
                cache_read_input_tokens: cacheRead
            }
        }
    };
    if (opts.title) {
        payload.conversation_title = opts.title;
        payload.title = opts.title;
    }
    if (opts.eventTime) {
        payload._eventTime = opts.eventTime;
    }

    processPayload(payload);
}

function pollAntigravityApp() {
    const brainDirs = getAntigravityBrainDirs();
    if (brainDirs.length === 0) return;

    pollState.antigravityFileOffsets = pollState.antigravityFileOffsets || {};
    pollState.antigravityFileMtimes = pollState.antigravityFileMtimes || {};
    pollState.antigravitySessionTotals = pollState.antigravitySessionTotals || {};

    const RECENT_MS = 5 * 60 * 1000;
    const now = Date.now();

    for (const brainDir of brainDirs) {
        const siblingDbPath = path.join(path.dirname(brainDir), 'conversation_summaries.db');
        let convIds;
        try {
            convIds = fs.readdirSync(brainDir);
        } catch {
            continue;
        }

        for (const convId of convIds) {
            const transcriptPath = path.join(brainDir, convId, '.system_generated', 'logs', 'transcript.jsonl');
            let stats;
            try {
                stats = fs.statSync(transcriptPath);
                if (!stats.isFile()) continue;
            } catch {
                continue;
            }

            const lastMtime = pollState.antigravityFileMtimes[transcriptPath] || 0;
            if (lastMtime > 0 && stats.mtimeMs <= lastMtime) continue;

            try {
                const lines = fs.readFileSync(transcriptPath, 'utf8').split('\n').filter(Boolean);
                let lastRead = pollState.antigravityFileOffsets[transcriptPath] || 0;
                if (lastRead > lines.length) {
                    lastRead = 0;
                    pollState.antigravitySessionTotals[convId] = { totalIn: 0, totalOut: 0 };
                }

                const meta = getAntigravityMetadata(convId, siblingDbPath);

                if (lastRead === 0) {
                    let sumIn = 0;
                    let sumOut = 0;
                    let latestEntry = null;
                    let lastProcessed = 0;

                    for (let i = 0; i < lines.length; i++) {
                        let entry;
                        try {
                            entry = JSON.parse(lines[i]);
                        } catch {
                            if (i === lines.length - 1) break;
                            lastProcessed = i + 1;
                            continue;
                        }
                        if (entry && entry.source === 'MODEL' && entry.status === 'DONE') {
                            const inp = Number(entry.input_tokens) || 0;
                            const out = Number(entry.output_tokens) || 0;
                            const cache = Number(entry.cache_read_tokens) || 0;
                            if (inp !== 0 || out !== 0 || cache !== 0) {
                                sumIn += inp + cache;
                                sumOut += out;
                                latestEntry = entry;
                            }
                        }
                        lastProcessed = i + 1;
                    }

                    pollState.antigravitySessionTotals[convId] = { totalIn: sumIn, totalOut: sumOut };
                    pollState.antigravityFileOffsets[transcriptPath] = lastProcessed;

                    if (latestEntry && (now - stats.mtimeMs) < RECENT_MS) {
                        emitAntigravityAppEntry(latestEntry, convId, {
                            useExistingTotals: true,
                            sumIn,
                            sumOut,
                            eventTime: new Date(stats.mtimeMs).toISOString(),
                            cwd: meta.cwd,
                            title: meta.title
                        });
                    }
                } else {
                    // Seed cumulative totals if upgrading from an older pollState without them
                    if (!pollState.antigravitySessionTotals[convId]) {
                        let seedIn = 0;
                        let seedOut = 0;
                        for (let i = 0; i < lastRead; i++) {
                            try {
                                const entry = JSON.parse(lines[i]);
                                if (entry && entry.source === 'MODEL' && entry.status === 'DONE') {
                                    const inp = Number(entry.input_tokens) || 0;
                                    const out = Number(entry.output_tokens) || 0;
                                    const cache = Number(entry.cache_read_tokens) || 0;
                                    if (inp !== 0 || out !== 0 || cache !== 0) {
                                        seedIn += inp + cache;
                                        seedOut += out;
                                    }
                                }
                            } catch {}
                        }
                        pollState.antigravitySessionTotals[convId] = { totalIn: seedIn, totalOut: seedOut };
                    }

                    let lastProcessed = lastRead;
                    for (let i = lastRead; i < lines.length; i++) {
                        let entry;
                        try {
                            entry = JSON.parse(lines[i]);
                        } catch {
                            if (i === lines.length - 1) break;
                            lastProcessed = i + 1;
                            continue;
                        }
                        if (entry && entry.source === 'MODEL' && entry.status === 'DONE') {
                            emitAntigravityAppEntry(entry, convId, {
                                cwd: meta.cwd,
                                title: meta.title
                            });
                        }
                        lastProcessed = i + 1;
                    }
                    pollState.antigravityFileOffsets[transcriptPath] = lastProcessed;
                }

                pollState.antigravityFileMtimes[transcriptPath] = stats.mtimeMs;
                pollStateDirty = true;
            } catch {}
        }
    }
}

function pollAntigravity() {
    // 1. Antigravity App transcripts (~/.gemini/antigravity/brain & Orca agy-sessions/*/brain)
    pollAntigravityApp();

    // 2. Antigravity CLI status file
    const AGY_STATUS_FILE = path.join(process.env.HOME || '', '.gemini', 'antigravity-cli', 'agy_status.json');
    if (!fs.existsSync(AGY_STATUS_FILE)) return;

    try {
        const stats = fs.statSync(AGY_STATUS_FILE);
        const lastMtime = pollState.antigravityLastMtime || 0;
        if (stats.mtimeMs > lastMtime) {
            pollState.antigravityLastMtime = stats.mtimeMs;
            pollStateDirty = true;
            const content = fs.readFileSync(AGY_STATUS_FILE, 'utf8');
            if (content.trim()) {
                const payload = JSON.parse(content);
                payload.agent = payload.agent || 'antigravity';
                payload.source = payload.source || 'antigravity';
                payload.product = payload.product || 'terminal';
                processPayload(payload);
            }
        }
    } catch (e) {
        // Ignore read errors from concurrent writes
    }
}

function getGrokSessionInfo(sessionId) {
    if (!sessionId) return { cwd: process.cwd(), model: 'grok-4' };
    const sessionsDir = path.join(process.env.HOME || '', '.grok', 'sessions');
    if (!fs.existsSync(sessionsDir)) return { cwd: process.cwd(), model: 'grok-4' };

    try {
        const entries = fs.readdirSync(sessionsDir);
        for (const entry of entries) {
            const summaryFile = path.join(sessionsDir, entry, sessionId, 'summary.json');
            if (fs.existsSync(summaryFile)) {
                const data = JSON.parse(fs.readFileSync(summaryFile, 'utf8'));
                return {
                    cwd: data.info?.cwd || process.cwd(),
                    model: data.current_model_id || 'grok-4'
                };
            }
        }
    } catch (e) {
        // Ignore read errors
    }
    return { cwd: process.cwd(), model: 'grok-4' };
}

function pollGrok() {
    const GROK_LOG = path.join(process.env.HOME || '', '.grok', 'logs', 'unified.jsonl');
    if (!fs.existsSync(GROK_LOG)) return;

    if (!pollState.grokSessionTokens) {
        pollState.grokSessionTokens = {};
    }

    try {
        const stats = fs.statSync(GROK_LOG);
        const lastMtime = pollState.grokLastMtime || 0;
        if (lastMtime > 0 && stats.mtimeMs <= lastMtime) {
            return;
        }

        const content = fs.readFileSync(GROK_LOG, 'utf8');
        const lines = content.split('\n').filter(Boolean);
        let lastRead = pollState.grokLastLine || 0;
        if (lastRead > lines.length) lastRead = 0;

        if (lastRead === 0) {
            pollState.grokLastLine = lines.length;
            // Scan backwards to find the most recent inference done event
            for (let i = lines.length - 1; i >= 0; i--) {
                try {
                    const parsed = JSON.parse(lines[i]);
                    if (parsed.msg === 'shell.turn.inference_done') {
                        processGrokEvent(parsed, true);
                        break;
                    }
                } catch (err) {}
            }
        } else {
            for (let i = lastRead; i < lines.length; i++) {
                try {
                    const parsed = JSON.parse(lines[i]);
                    if (parsed.msg === 'shell.turn.inference_done') {
                        processGrokEvent(parsed, false);
                    }
                } catch (err) {
                    console.error('Error parsing Grok JSONL line:', err);
                }
            }
            pollState.grokLastLine = lines.length;
        }

        pollState.grokLastMtime = stats.mtimeMs;
        pollStateDirty = true;
    } catch (e) {
        console.error('Error polling Grok log file:', e);
    }
}

function processGrokEvent(parsed, isInitial) {
    const sid = parsed.sid || 'global';
    const ctx = parsed.ctx || {};
    const promptTokens = Number(ctx.prompt_tokens) || 0;
    const cachedTokens = Number(ctx.cached_prompt_tokens) || 0;
    const completionTokens = Number(ctx.completion_tokens) || 0;
    const nonCachedInput = Math.max(0, promptTokens - cachedTokens);

    const prev = pollState.grokSessionTokens[sid] || { prompt: 0, cached: 0, completion: 0 };
    const prevNonCached = Math.max(0, prev.prompt - prev.cached);

    const diffInput = isInitial ? nonCachedInput : Math.max(0, nonCachedInput - prevNonCached);
    const diffOutput = isInitial ? completionTokens : Math.max(0, completionTokens - prev.completion);
    const diffCache = isInitial ? cachedTokens : Math.max(0, cachedTokens - prev.cached);

    pollState.grokSessionTokens[sid] = {
        prompt: promptTokens,
        cached: cachedTokens,
        completion: completionTokens
    };

    const sessionInfo = getGrokSessionInfo(sid);
    const totalTokens = promptTokens + completionTokens;
    const contextLimit = 131072; // Standard Grok context window

    processPayload({
        agent: 'grok',
        source: 'grok',
        product: 'grok',
        session_id: sid,
        conversation_id: sid,
        cwd: sessionInfo.cwd,
        model: { id: sessionInfo.model, display_name: sessionInfo.model },
        agent_state: 'idle',
        context_window: {
            total_input_tokens: promptTokens,
            total_output_tokens: completionTokens,
            context_window_size: Math.max(totalTokens, contextLimit),
            used_percentage: Math.min(100, (totalTokens / Math.max(totalTokens, contextLimit)) * 100),
            current_usage: {
                input_tokens: diffInput,
                output_tokens: diffOutput,
                cache_read_input_tokens: diffCache
            }
        }
    });
}

function pollAgentDatabases() {
    pollCodex();
    pollOpenCode();
    pollClaude();
    pollAntigravity();
    pollGrok();

    // Persist poller offsets to database after polling cycle only when changed
    if (pollStateDirty) {
        dbInstance.savePollState('agent_poll_state', pollState);
        pollStateDirty = false;
    }
}

const server = http.createServer((req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

    if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
    }

    const [pathname, search] = req.url.split('?');
    const queryParams = new URLSearchParams(search || '');

    if (req.method === 'GET' && pathname === '/') {
        fs.readFile(path.join(PUBLIC_DIR, 'index.html'), 'utf8', (err, html) => {
            if (err) {
                res.writeHead(500, { 'Content-Type': 'text/plain' });
                res.end('Error loading dashboard UI');
                return;
            }
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(html);
        });
    }
    else if (req.method === 'GET' && (pathname === '/favicon.png' || pathname === '/favicon.ico')) {
        fs.readFile(path.join(PUBLIC_DIR, 'favicon.png'), (err, content) => {
            if (err) {
                res.writeHead(404, { 'Content-Type': 'text/plain' });
                res.end('Not Found');
                return;
            }
            res.writeHead(200, { 'Content-Type': 'image/png' });
            res.end(content);
        });
    }
    else if (req.method === 'GET' && pathname === '/api/health') {
        const payload = {
            status: 'ok',
            uptime: Math.round(process.uptime()),
            eventsCount: dbInstance.getTotalEventCount(),
            clientsConnected: clients.length,
            timestamp: new Date().toISOString()
        };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));
    }
    else if (req.method === 'GET' && pathname === '/api/pricing') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(PRICING_TABLE));
    }
    else if (req.method === 'GET' && pathname === '/api/stats/daily') {
        const rawDays = Number.parseInt(queryParams.get('days') || '30', 10);
        const days = Math.min(Math.max(Number.isFinite(rawDays) ? rawDays : 30, 1), 3650);
        const stats = dbInstance.getDailyStats(days);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(stats));
    }
    else if (req.method === 'GET' && pathname === '/api/stats/models') {
        const stats = dbInstance.getModelStats();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(stats));
    }
    else if (req.method === 'GET' && pathname === '/api/history') {
        try {
            const agent = queryParams.get('agent');
            const from = queryParams.get('from');
            const to = queryParams.get('to');
            const rawLimit = Number.parseInt(queryParams.get('limit') || '100', 10);
            const rawOffset = Number.parseInt(queryParams.get('offset') || '0', 10);
            const limit = Math.min(Math.max(Number.isFinite(rawLimit) ? rawLimit : 100, 1), 1000);
            const offset = Math.max(Number.isFinite(rawOffset) ? rawOffset : 0, 0);

            const events = dbInstance.getFilteredEvents({ agent, from, to, limit, offset });
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({
                total: dbInstance.getTotalEventCount(),
                count: events.length,
                events
            }));
        } catch (e) {
            res.writeHead(500, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: e.message || 'Database query error' }));
        }
    }
    else if (req.method === 'POST' && pathname === '/api/metadata') {
        let body = '';
        let bodyBytes = 0;
        let tooLarge = false;
        req.on('data', chunk => {
            if (tooLarge) return;
            bodyBytes += chunk.length;
            if (bodyBytes > MAX_BODY_BYTES) {
                tooLarge = true;
                res.writeHead(413, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'Payload too large' }));
                req.resume();
                return;
            }
            body += chunk.toString('utf8');
        });
        req.on('end', () => {
            if (tooLarge) return;
            try {
                const payload = JSON.parse(body);
                if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
                    res.writeHead(400, { 'Content-Type': 'application/json' });
                    res.end(JSON.stringify({ error: 'Payload must be a JSON object' }));
                    return;
                }
                const result = processPayload(payload);

                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ success: true, ...result }));
            } catch (e) {
                res.writeHead(400, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ error: 'Invalid JSON payload' }));
            }
        });
    }
    else if (req.method === 'GET' && pathname === '/api/stream') {
        res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            'Connection': 'keep-alive',
            'X-Accel-Buffering': 'no'
        });

        // Send current state immediately on connect
        const best = computeBestState();
        const initialData = JSON.stringify({ latestState: best, latestStates, history });
        res.write(`data: ${initialData}\n\n`);

        // Heartbeat every 15s
        const heartbeat = setInterval(() => {
            try {
                res.write(': heartbeat\n\n');
            } catch (e) {
                clearInterval(heartbeat);
            }
        }, 15000);

        clients.push(res);

        req.on('close', () => {
            clearInterval(heartbeat);
            const index = clients.indexOf(res);
            if (index !== -1) clients.splice(index, 1);
        });
    }
    else if (req.method === 'GET' && pathname === '/api/state') {
        const best = computeBestState();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ latestState: best, latestStates, history }));
    }
    else {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('Not Found');
    }
});

let pollTimer = null;

function shutdown(signal) {
    console.log(`[Dashboard Server] Received ${signal}, shutting down cleanly...`);
    if (pollTimer) clearInterval(pollTimer);
    if (pollStateDirty) {
        try {
            dbInstance.savePollState('agent_poll_state', pollState);
            pollStateDirty = false;
        } catch {}
    }
    flushStateToDisk();
    while (clients.length > 0) {
        const client = clients.pop();
        try { client.end(); } catch {}
    }
    server.close(() => {
        try { dbInstance.close(); } catch {}
        process.exit(0);
    });
    setTimeout(() => {
        try { dbInstance.close(); } catch {}
        process.exit(0);
    }, 1500).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

server.listen(PORT, HOST, () => {
    console.log(`[Dashboard Server] Running at http://${HOST}:${PORT}`);
    console.log(`[Dashboard Server] ${history.length} in-memory events loaded.`);
    pollAgentDatabases();
    pollTimer = setInterval(pollAgentDatabases, 2000);
});
