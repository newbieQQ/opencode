// Worktree & subagent view-model builder and bounded lazy detail loader for git-graph.
//
// Pure read-only derivation: matches worktree directories against `Sessions.List()` using
// slash-normalized (and on Windows, case-insensitive) paths, computes worktree status
// (`running` / `done` / `current`), derives zero-LLM-cost `summary` and `outcome` strings,
// and lazily loads per-subagent recent messages + `Diff.Files(sid)` behind a 32-entry LRU cache.

const MAX_SUBAGENT_CACHE = 32;
const MAX_AGENTS_PER_WORKTREE = 24;
const MAX_TOUCHED_FILES = 12;
const MESSAGE_PAGE_LIMIT = 20;
const REQUEST_TIMEOUT_S = 15;

function normalizePath(input, caseInsensitive) {
    if (typeof input !== "string" || input === "") return "";
    let normalized = input.trim().replace(/\\/g, "/");
    while (normalized.length > 1 && normalized.endsWith("/") && !/^[A-Za-z]:\/$/.test(normalized)) {
        normalized = normalized.slice(0, -1);
    }
    if (caseInsensitive || /^[A-Za-z]:\//.test(normalized)) {
        normalized = normalized.toLowerCase();
    }
    return normalized;
}

function basename(path) {
    if (typeof path !== "string" || path === "") return "";
    const parts = path.split(/[\\/]+/).filter(Boolean);
    return parts.length > 0 ? parts[parts.length - 1] : "";
}

function translate(I18n, key, args, fallback) {
    if (I18n && typeof I18n.T === "function") {
        const text = I18n.T(key, args);
        if (typeof text === "string" && text !== "" && text !== key) return text;
    }
    return fallback;
}

function isSessionActive(session) {
    if (!session || typeof session !== "object") return false;
    if (session.busy === true) return true;
    return (
        session.status === "busy" ||
        session.status === "waiting-permission" ||
        session.status === "waiting-question"
    );
}

function normalizeAgentStatus(session) {
    if (!session || typeof session !== "object") return "idle";
    if (session.status === "waiting-permission") return "waiting-permission";
    if (session.status === "waiting-question") return "waiting-question";
    if (session.status === "busy" || session.busy === true) return "busy";
    if (session.status === "error" || (typeof session.lastErrorStatus === "number" && session.lastErrorStatus >= 400)) {
        return "error";
    }
    return "idle";
}

function sessionTimestamp(session) {
    if (!session || typeof session !== "object") return 0;
    if (typeof session.updated === "number" && Number.isFinite(session.updated)) return session.updated;
    if (typeof session.created === "number" && Number.isFinite(session.created)) return session.created;
    return 0;
}

function parseMillis(value) {
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && value !== "") {
        const parsed = Date.parse(value);
        if (Number.isFinite(parsed)) return parsed;
    }
    return null;
}

function computeElapsedMs(session) {
    if (!session || typeof session !== "object") return null;
    const created = parseMillis(session.created);
    if (created == null) return null;
    const end = isSessionActive(session) ? Date.now() : parseMillis(session.updated) ?? Date.now();
    return Math.max(0, end - created);
}

function compareSessions(a, b, routedSessionId) {
    const aActive = isSessionActive(a) ? 1 : 0;
    const bActive = isSessionActive(b) ? 1 : 0;
    if (aActive !== bActive) return bActive - aActive;
    const aRouted = a.id === routedSessionId ? 1 : 0;
    const bRouted = b.id === routedSessionId ? 1 : 0;
    if (aRouted !== bRouted) return bRouted - aRouted;
    const timeDiff = sessionTimestamp(b) - sessionTimestamp(a);
    if (timeDiff !== 0) return timeDiff;
    return String(a.id || "").localeCompare(String(b.id || ""));
}

function buildAgentViewModel(session) {
    const role = typeof session.agent === "string" ? session.agent.trim() : "";
    const title = typeof session.title === "string" && session.title.trim() !== "" ? session.title.trim() : session.id;
    return {
        id: session.id,
        title,
        role,
        status: normalizeAgentStatus(session),
        active: isSessionActive(session),
        parentId: typeof session.parentId === "string" && session.parentId !== "" ? session.parentId : null,
        directory: typeof session.directory === "string" ? session.directory : "",
        created: parseMillis(session.created),
        updated: parseMillis(session.updated),
        elapsedMs: computeElapsedMs(session),
        providerId: typeof session.providerId === "string" ? session.providerId : null,
        modelId: typeof session.modelId === "string" ? session.modelId : null,
    };
}

function formatDirtyText(wt, I18n) {
    const dirtyCount = typeof wt.dirtyCount === "number" && wt.dirtyCount > 0 ? wt.dirtyCount : 0;
    const additions = typeof wt.additions === "number" && wt.additions > 0 ? wt.additions : 0;
    const deletions = typeof wt.deletions === "number" && wt.deletions > 0 ? wt.deletions : 0;
    const parts = [];
    if (dirtyCount > 0) {
        parts.push(
            translate(
                I18n,
                "worktree.dirty",
                { count: dirtyCount },
                dirtyCount === 1 ? "1 change" : `${dirtyCount} changes`
            )
        );
    }
    if (additions > 0 || deletions > 0) {
        parts.push(translate(I18n, "worktree.stats", { added: additions, removed: deletions }, `+${additions} / -${deletions}`));
    }
    return parts.join(" · ");
}

function worktreeDisplayName(wt, I18n) {
    if (wt.isMain) return translate(I18n, "worktree.main", undefined, "Main worktree");
    if (typeof wt.branch === "string" && wt.branch !== "") return wt.branch;
    return basename(wt.directory) || translate(I18n, "worktree.label", undefined, "Worktree");
}

function worktreeRank(model) {
    if (!model) return -1;
    const statusScore = model.status === "running" ? 3 : !model.isMain && model.status === "done" ? 2 : model.isMain ? 1 : 0;
    return (
        statusScore * 10000 +
        model.activeCount * 1000 +
        model.agents.length * 10 +
        (model.worktree && typeof model.worktree.dirtyCount === "number" ? Math.min(9, model.worktree.dirtyCount) : 0)
    );
}

// Match worktrees to commits and sessions, returning a Map<commitHash, WorktreeModel>.
function attachWorktrees(commits, worktrees, sessions, routedSessionId, options) {
    const opts = options || {};
    const I18n = opts.I18n || null;
    const caseInsensitive =
        typeof opts.caseInsensitive === "boolean"
            ? opts.caseInsensitive
            : opts.platform === "windows" || (typeof process !== "undefined" && process.platform === "win32");

    const commitByHash = new Map();
    for (const commit of Array.isArray(commits) ? commits : []) {
        if (commit && typeof commit.hash === "string" && commit.hash !== "") {
            commitByHash.set(commit.hash, commit);
        }
    }

    const sessionsByDir = new Map();
    for (const session of Array.isArray(sessions) ? sessions : []) {
        if (!session || typeof session.id !== "string" || session.id === "") continue;
        const dirKey = normalizePath(session.directory, caseInsensitive);
        if (!dirKey) continue;
        let bucket = sessionsByDir.get(dirKey);
        if (!bucket) {
            bucket = [];
            sessionsByDir.set(dirKey, bucket);
        }
        bucket.push(session);
    }
    for (const bucket of sessionsByDir.values()) {
        bucket.sort((a, b) => compareSessions(a, b, routedSessionId));
    }

    const byHash = new Map();
    for (const wt of Array.isArray(worktrees) ? worktrees : []) {
        if (!wt || typeof wt.head !== "string" || wt.head === "") continue;
        const dirKey = normalizePath(wt.directory, caseInsensitive);
        const dirSessions = dirKey ? sessionsByDir.get(dirKey) || [] : [];
        const isMain = Boolean(wt.isMain);
        const isRouted = Boolean(routedSessionId) && dirSessions.some((s) => s.id === routedSessionId);

        // On the main worktree, surface subagent / parallel active sessions rather than unrelated
        // historical root chats; on isolated worktrees, all attached sessions belong to the task.
        const agentSessions = isMain
            ? dirSessions.filter((s) => Boolean(s.parentId) || (isSessionActive(s) && s.id !== routedSessionId))
            : dirSessions;
        const agents = agentSessions.slice(0, MAX_AGENTS_PER_WORKTREE).map(buildAgentViewModel);
        const activeCount = agents.filter((a) => a.active).length;
        const totalAgents = agents.length;

        let status;
        if (activeCount > 0) {
            status = "running";
        } else if (isMain || isRouted) {
            status = "current";
        } else {
            status = "done";
        }

        // Prefer routed session on this worktree, then active, then newest session; null when detached.
        let reviewSessionId = null;
        if (isRouted) {
            reviewSessionId = routedSessionId;
        } else if (dirSessions.length > 0) {
            reviewSessionId = dirSessions[0].id;
        }

        const name = worktreeDisplayName(wt, I18n);
        const tipCommit = commitByHash.get(wt.head) || null;
        const tipSubject = tipCommit && typeof tipCommit.subject === "string" ? tipCommit.subject.trim() : "";
        const dirtyText = formatDirtyText(wt, I18n);
        const primary = agents[0] || (dirSessions[0] ? buildAgentViewModel(dirSessions[0]) : null);

        const summary = primary && primary.title ? primary.title : tipSubject || name;

        const roles = [];
        for (const agent of agents) {
            if (agent.role && !roles.includes(agent.role)) {
                roles.push(agent.role);
                if (roles.length >= 3) break;
            }
        }
        const roleLabel =
            roles.length > 0
                ? I18n && typeof I18n.List === "function"
                    ? I18n.List(roles)
                    : roles.join(", ")
                : "";

        const outcomeParts = [];
        if (dirSessions.length === 0) {
            outcomeParts.push(translate(I18n, "worktree.detachedSummary", undefined, "Detached worktree (no attached session)"));
            if (tipSubject && tipSubject !== summary) outcomeParts.push(tipSubject);
        } else if (status === "running") {
            if (roleLabel) outcomeParts.push(roleLabel);
            outcomeParts.push(
                translate(
                    I18n,
                    "worktree.agentsRunning",
                    { active: activeCount, total: totalAgents },
                    `${activeCount}/${totalAgents} running`
                )
            );
        } else {
            if (roleLabel) outcomeParts.push(roleLabel);
            if (tipSubject && tipSubject !== summary) outcomeParts.push(tipSubject);
        }
        if (dirtyText) {
            outcomeParts.push(dirtyText);
        } else if (dirSessions.length > 0 && status !== "running") {
            outcomeParts.push(translate(I18n, "worktree.clean", undefined, "Working tree clean"));
        }

        let agentChipText = null;
        if (activeCount > 0) {
            agentChipText = translate(
                I18n,
                "worktree.agentsRunning",
                { active: activeCount, total: totalAgents },
                `${activeCount}/${totalAgents} running`
            );
        } else if (totalAgents > 0 && status === "done") {
            agentChipText = translate(
                I18n,
                "worktree.agentsDone",
                { count: totalAgents },
                totalAgents === 1 ? "Done · 1 agent" : `Done · ${totalAgents} agents`
            );
        } else if (totalAgents > 0) {
            agentChipText = translate(
                I18n,
                "worktree.agentsCount",
                { count: totalAgents },
                totalAgents === 1 ? "1 agent" : `${totalAgents} agents`
            );
        }

        const statusText = translate(
            I18n,
            `worktree.${status}`,
            undefined,
            status === "running" ? "In progress" : status === "done" ? "Done" : "Current"
        );

        const model = {
            commitHash: wt.head,
            worktree: wt,
            name,
            status,
            statusText,
            isMain,
            isRouted,
            isDetached: dirSessions.length === 0,
            activeCount,
            totalAgents,
            agentChipText,
            summary,
            outcome: outcomeParts.filter(Boolean).join(" · "),
            dirtyText,
            agents,
            reviewSessionId,
        };

        const existing = byHash.get(wt.head);
        if (!existing || worktreeRank(model) > worktreeRank(existing)) {
            byHash.set(wt.head, model);
        }
    }

    return byHash;
}

function ensureSubagentCache(env) {
    if (!env.subagentDetailCache) {
        env.subagentDetailCache = { map: new Map(), order: [] };
    }
    return env.subagentDetailCache;
}

function touchCacheKey(cache, key) {
    const idx = cache.order.indexOf(key);
    if (idx !== -1) cache.order.splice(idx, 1);
    cache.order.push(key);
    for (let i = 0; i < cache.order.length && cache.order.length > MAX_SUBAGENT_CACHE; ) {
        const oldest = cache.order[i];
        const entry = cache.map.get(oldest);
        if (oldest === key || (entry && entry.status === "loading")) {
            i += 1;
            continue;
        }
        cache.order.splice(i, 1);
        cache.map.delete(oldest);
    }
}

function getSubagentDetail(env, sessionId) {
    if (!env || !env.subagentDetailCache || !sessionId) return null;
    const entry = env.subagentDetailCache.map.get(sessionId) || null;
    if (entry) touchCacheKey(env.subagentDetailCache, sessionId);
    return entry;
}

function clearSubagentCache(env) {
    if (!env || !env.subagentDetailCache) return;
    env.subagentDetailCache.map.clear();
    env.subagentDetailCache.order.length = 0;
}

function truncateLine(text, maxLen) {
    if (typeof text !== "string") return "";
    const compact = text.replace(/\s+/g, " ").trim();
    if (compact.length <= maxLen) return compact;
    return `${compact.slice(0, Math.max(0, maxLen - 1))}…`;
}

function toolTargetPath(part) {
    if (!part || !part.state || typeof part.state !== "object") return "";
    const input = part.state.input;
    if (!input || typeof input !== "object") return "";
    for (const field of ["filePath", "path", "target_file", "targetPath", "file"]) {
        if (typeof input[field] === "string" && input[field] !== "") return input[field];
    }
    return "";
}

function summarizeMessages(messages, diffFiles) {
    const list = Array.isArray(messages) ? messages : [];
    let latestAssistantText = "";
    let latestToolSummary = "";
    let latestPrompt = "";
    let minTime = null;
    let maxTime = null;
    const touchedMap = new Map();

    for (const df of Array.isArray(diffFiles) ? diffFiles : []) {
        if (!df || typeof df.path !== "string" || df.path === "") continue;
        touchedMap.set(df.path, {
            path: df.path,
            status: typeof df.status === "string" ? df.status : "modified",
            added: typeof df.added === "number" ? df.added : 0,
            removed: typeof df.removed === "number" ? df.removed : 0,
        });
    }

    for (const msg of list) {
        if (!msg || typeof msg !== "object") continue;
        if (msg.time && typeof msg.time === "object") {
            const c = parseMillis(msg.time.created);
            const e = parseMillis(msg.time.completed) ?? parseMillis(msg.time.streamed) ?? c;
            if (c != null && (minTime == null || c < minTime)) minTime = c;
            if (e != null && (maxTime == null || e > maxTime)) maxTime = e;
        }
        if ((msg.type === "user" || msg.type === "synthetic") && !latestPrompt && typeof msg.text === "string") {
            latestPrompt = truncateLine(msg.text, 140);
        }
        if (msg.type === "assistant") {
            if (msg.snapshot && Array.isArray(msg.snapshot.files)) {
                for (const fp of msg.snapshot.files) {
                    if (typeof fp === "string" && fp !== "" && !touchedMap.has(fp)) {
                        touchedMap.set(fp, { path: fp, status: "modified", added: 0, removed: 0 });
                    }
                }
            }
            const content = Array.isArray(msg.content) ? msg.content : [];
            // Messages are newest-first (`order=desc`), inspect parts from newest to oldest.
            for (let i = content.length - 1; i >= 0; i--) {
                const part = content[i];
                if (!part || typeof part !== "object") continue;
                if (part.type === "text" && !latestAssistantText && typeof part.text === "string" && part.text.trim() !== "") {
                    latestAssistantText = truncateLine(part.text, 180);
                } else if (part.type === "tool") {
                    const target = toolTargetPath(part);
                    if (target && !touchedMap.has(target)) {
                        touchedMap.set(target, { path: target, status: "modified", added: 0, removed: 0 });
                    }
                    if (!latestToolSummary && typeof part.name === "string" && part.name !== "") {
                        latestToolSummary = target ? `${part.name}: ${basename(target)}` : part.name;
                    }
                }
            }
        }
    }

    const activity = latestAssistantText || latestToolSummary || latestPrompt || "";
    const touchedFiles = Array.from(touchedMap.values()).slice(0, MAX_TOUCHED_FILES);
    const elapsedMs = minTime != null && maxTime != null ? Math.max(0, maxTime - minTime) : null;
    return { activity, prompt: latestPrompt, touchedFiles, messageCount: list.length, elapsedMs };
}

function readDiffFiles(env, sessionId) {
    if (!env || !env.Diff || typeof env.Diff.Files !== "function") return [];
    try {
        const files = env.Diff.Files(sessionId);
        return Array.isArray(files) ? files : [];
    } catch {
        return [];
    }
}

function loadSubagentDetail(env, sessionId, updatedStamp) {
    if (!env || typeof sessionId !== "string" || sessionId === "") return null;
    const cache = ensureSubagentCache(env);
    const stamp = updatedStamp == null ? "" : String(updatedStamp);
    const existing = cache.map.get(sessionId);
    if (existing && existing.stamp === stamp && (existing.status === "ready" || existing.status === "loading")) {
        touchCacheKey(cache, sessionId);
        return existing;
    }

    const entry = {
        sessionId,
        stamp,
        status: "loading",
        activity: existing ? existing.activity : "",
        prompt: existing ? existing.prompt : "",
        touchedFiles: existing ? existing.touchedFiles : [],
        messageCount: existing ? existing.messageCount : 0,
        elapsedMs: existing ? existing.elapsedMs : null,
        error: "",
    };
    cache.map.set(sessionId, entry);
    touchCacheKey(cache, sessionId);

    const run = async () => {
        if (!env.Server || typeof env.Server.RequestAsync !== "function") {
            const diffFiles = readDiffFiles(env, sessionId);
            const summary = summarizeMessages([], diffFiles);
            const cur = cache.map.get(sessionId);
            if (!env.disposed && cur && cur.stamp === stamp) {
                cache.map.set(sessionId, { ...entry, status: "ready", ...summary, error: "" });
                if (typeof env.onUpdated === "function") env.onUpdated();
            }
            return;
        }
        try {
            const encodedId =
                typeof env.Server.EncodeUri === "function"
                    ? env.Server.EncodeUri(sessionId)
                    : encodeURIComponent(sessionId);
            const path = `/api/session/${encodedId}/message?limit=${MESSAGE_PAGE_LIMIT}&order=desc`;
            const res = await env.Server.RequestAsync("GET", path, null, { timeout: REQUEST_TIMEOUT_S });
            if (env.disposed) return;
            const cur = cache.map.get(sessionId);
            if (!cur || cur.stamp !== stamp) return;

            if (!res || !res.ok) {
                const msg =
                    res && typeof res.error === "string" && res.error !== ""
                        ? res.error
                        : res && typeof res.status === "number" && res.status > 0
                            ? `HTTP ${res.status}`
                            : "";
                cache.map.set(sessionId, { ...entry, status: "error", error: msg });
                touchCacheKey(cache, sessionId);
                if (typeof env.onUpdated === "function") env.onUpdated();
                return;
            }

            const json = res.json;
            const messages = Array.isArray(json)
                ? json
                : json && typeof json === "object" && Array.isArray(json.data)
                    ? json.data
                    : [];
            const diffFiles = readDiffFiles(env, sessionId);
            const summary = summarizeMessages(messages, diffFiles);
            cache.map.set(sessionId, { ...entry, status: "ready", ...summary, error: "" });
            touchCacheKey(cache, sessionId);
            if (typeof env.onUpdated === "function") env.onUpdated();
        } catch (err) {
            if (env.disposed) return;
            const cur = cache.map.get(sessionId);
            if (!cur || cur.stamp !== stamp) return;
            const msg = err && typeof err.message === "string" ? err.message : String(err);
            cache.map.set(sessionId, { ...entry, status: "error", error: msg });
            touchCacheKey(cache, sessionId);
            if (typeof env.onUpdated === "function") env.onUpdated();
        }
    };

    if (env.task && typeof env.task.spawn === "function") {
        env.task.spawn(run);
    } else {
        run();
    }
    return entry;
}

module.exports = {
    MAX_SUBAGENT_CACHE,
    normalizePath,
    attachWorktrees,
    loadSubagentDetail,
    getSubagentDetail,
    clearSubagentCache,
};
