// Official built-in Git Graph plugin: a read-only observability and navigation board for the
// workspace's commit history and live Worktrees. Ships the side-panel tab (`git-graph:main`), the
// `session.panel` `+` menu row, the `git-graph.open` command, pure single-line `ui.canvas` graph
// rows with Worktree pills + hoverable agent chips, hover agent popover, and the read-only bottom
// inspector (Worktree Summary Card, expandable subagent rows, changed files & `ui.diffView` preview).
// Stays dormant while hidden and revalidates on server events while preserving selection & scroll.

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");
const graph = require("./graph-layout");
const worktreeModel = require("./worktree-model");
const inspector = require("./inspector");

const TAB = "main";
const POPOVER_AGENTS = "worktree-agents";
const SCROLL_KEY = "git-graph:scroll";
const PAGE_SIZE = 100;
const REQUEST_TIMEOUT_S = 15;
const REVALIDATE_DELAY_S = 0.6;
const QUERY_DELAY_S = 0.25;
const HOVER_POPOVER_DELAY_S = 0.16;
const MAX_COMMIT_CACHE = 32;
const MAX_DIFF_DOC_CACHE = 8;
const BRANCH_FILTERS = Object.freeze(["all", "current", "local"]);

// Frozen styles are decoded once by the host and shared by every node built from them.
const STYLE_ROOT = Object.freeze({ w: "full", h: "full", fill: "bg-base" });
const STYLE_TOOLBAR = Object.freeze({ w: "full", shrink: false, gap: 6, px: 10, py: 8, align: "stretch", fill: "surface-1" });
const STYLE_SEARCH_ROW = Object.freeze({ w: "full", gap: 6, align: "center" });
const STYLE_FILTER_ROW = Object.freeze({ w: "full", gap: 4, align: "center", wrap: true });
const STYLE_LIST = Object.freeze({ w: "full", grow: 1, minH: 0, scrollY: true });
const STYLE_ROWS = Object.freeze({ w: "full", py: 4 });
const STYLE_FOOTER = Object.freeze({ w: "full", shrink: false, py: 8, align: "center" });
const STYLE_ROW = Object.freeze({ w: "full", h: graph.ROW_HEIGHT, gap: 6, align: "center", px: 8, hover: "surface-hover" });
const STYLE_SUBJECT = Object.freeze({
    size: 13,
    lineHeight: 18,
    color: "text-base",
    noWrap: true,
    truncate: true,
    grow: 1,
    shrink: true,
    minW: 0,
});
const STYLE_META = Object.freeze({ size: 11, lineHeight: 14, color: "text-weak", truncate: true, shrink: true, minW: 0 });
const STYLE_HASH = Object.freeze({ size: 11, lineHeight: 14, color: "text-weaker", mono: true, noWrap: true, shrink: false });
const STYLE_TIME = Object.freeze({ size: 11, lineHeight: 14, color: "text-weaker", tabular: true, noWrap: true, shrink: false });
const STYLE_PILL = Object.freeze({ px: 5, py: 1, radius: 4, align: "center", shrink: true, minW: 0, maxW: 120, gap: 4 });
const STYLE_AGENT_CHIP = Object.freeze({
    px: 5,
    py: 1,
    radius: 4,
    align: "center",
    shrink: false,
    maxW: 128,
    gap: 4,
    hover: "surface-hover",
    press: "surface-press",
});
const STYLE_PILL_TEXT = Object.freeze({ size: 10, lineHeight: 13, color: "text-weak", noWrap: true, truncate: true, shrink: true, minW: 0 });
const STYLE_STATE = Object.freeze({ w: "full", grow: 1, center: true, gap: 8, px: 16, py: 24 });
const STYLE_STATE_TEXT = Object.freeze({ size: 13, lineHeight: 18, color: "text-weak", wrap: true, textAlign: "center" });
const STYLE_STATE_DETAIL = Object.freeze({ size: 11, lineHeight: 15, color: "text-weaker", wrap: true, textAlign: "center" });
const STYLE_BANNER = Object.freeze({ w: "full", shrink: false, gap: 6, px: 10, py: 6, align: "center", fill: "status-warning-bg" });

// The data & inspector lifecycle state machine. Every transition returns `[nextState, effects]`;
// effects are run by the plugin outside the transition. `requestSeq` is monotonic so a late answer
// from an older request or directory is dropped.
const machine = Object.freeze({
    initial() {
        return {
            status: "idle",
            directory: "",
            commits: [],
            worktrees: [],
            nextCursor: null,
            selectedHash: null,
            search: "",
            branchesFilter: "all",
            inspectorOpen: false,
            agentsFoldOpen: true,
            filesFoldOpen: true,
            expandedAgentIds: {},
            hoveredCommitHash: null,
            activeDiffFile: null,
            diffMode: "unified",
            requestSeq: 0,
            error: null,
        };
    },
    step(state, event) {
        if (event.type === "show") {
            const directory = typeof event.directory === "string" ? event.directory : "";
            const sameDirectory = state.directory === directory;
            if (sameDirectory && (state.status === "ready" || state.status === "loading")) {
                return [state, []];
            }
            const seq = state.requestSeq + 1;
            const base = sameDirectory
                ? state
                : { ...machine.initial(), search: state.search, branchesFilter: state.branchesFilter };
            const effects = [
                {
                    type: "fetch",
                    seq,
                    directory,
                    search: state.search,
                    branchesFilter: state.branchesFilter,
                    cursor: null,
                    append: false,
                },
            ];
            if (!sameDirectory) effects.unshift({ type: "clear-caches" });
            return [{ ...base, status: "loading", directory, requestSeq: seq, error: null }, effects];
        }
        if (event.type === "refresh") {
            const seq = state.requestSeq + 1;
            return [
                { ...state, status: "loading", requestSeq: seq, error: null },
                [
                    {
                        type: "fetch",
                        seq,
                        directory: state.directory,
                        search: state.search,
                        branchesFilter: state.branchesFilter,
                        cursor: null,
                        append: false,
                    },
                ],
            ];
        }
        if (event.type === "revalidate") {
            if (state.directory === "" && state.status === "idle") {
                return [state, []];
            }
            const seq = state.requestSeq + 1;
            return [
                { ...state, status: "loading", requestSeq: seq, error: null },
                [
                    {
                        type: "fetch",
                        seq,
                        directory: state.directory,
                        search: state.search,
                        branchesFilter: state.branchesFilter,
                        cursor: null,
                        append: false,
                    },
                ],
            ];
        }
        if (event.type === "search.changed") {
            const search = typeof event.search === "string" ? event.search : "";
            if (search === state.search) return [state, []];
            return [{ ...state, search }, [{ type: "schedule-revalidate", delay: QUERY_DELAY_S }]];
        }
        if (event.type === "branches.changed") {
            if (!BRANCH_FILTERS.includes(event.branchesFilter)) return [state, []];
            if (event.branchesFilter === state.branchesFilter) return [state, []];
            return [
                { ...state, branchesFilter: event.branchesFilter },
                [{ type: "schedule-revalidate", delay: QUERY_DELAY_S }],
            ];
        }
        if (event.type === "load-more") {
            if (!state.nextCursor || state.status === "loading") return [state, []];
            const seq = state.requestSeq + 1;
            return [
                { ...state, status: "loading", requestSeq: seq, error: null },
                [
                    {
                        type: "fetch",
                        seq,
                        directory: state.directory,
                        search: state.search,
                        branchesFilter: state.branchesFilter,
                        cursor: state.nextCursor,
                        append: true,
                    },
                ],
            ];
        }
        if (event.type === "fetch.succeeded") {
            if (event.seq !== state.requestSeq) return [state, []];
            const incoming = Array.isArray(event.commits) ? event.commits : [];
            const commits = event.append ? appendCommits(state.commits, incoming) : incoming;
            const worktrees = Array.isArray(event.worktrees) ? event.worktrees : [];
            const nextCursor = typeof event.nextCursor === "string" && event.nextCursor !== "" ? event.nextCursor : null;
            return [{ ...state, status: "ready", commits, worktrees, nextCursor, error: null }, []];
        }
        if (event.type === "fetch.failed") {
            if (event.seq !== state.requestSeq) return [state, []];
            return [
                {
                    ...state,
                    status: "error",
                    error: typeof event.error === "string" ? event.error : "",
                },
                [],
            ];
        }
        if (event.type === "select") {
            if (typeof event.hash !== "string" || event.hash === "") return [state, []];
            const sameHash = state.selectedHash === event.hash;
            if (sameHash && state.inspectorOpen) return [state, []];
            return [
                {
                    ...state,
                    selectedHash: event.hash,
                    inspectorOpen: true,
                    activeDiffFile: sameHash ? state.activeDiffFile : null,
                },
                [{ type: "ensure-commit-detail", hash: event.hash }],
            ];
        }
        if (event.type === "select-agent") {
            if (typeof event.hash !== "string" || event.hash === "" || typeof event.sessionId !== "string" || event.sessionId === "") {
                return [state, []];
            }
            const sameHash = state.selectedHash === event.hash;
            const expandedAgentIds = { ...state.expandedAgentIds, [event.sessionId]: true };
            return [
                {
                    ...state,
                    selectedHash: event.hash,
                    inspectorOpen: true,
                    agentsFoldOpen: true,
                    expandedAgentIds,
                    activeDiffFile: sameHash ? state.activeDiffFile : null,
                },
                [
                    { type: "ensure-commit-detail", hash: event.hash },
                    { type: "ensure-subagent-detail", sessionId: event.sessionId, stamp: event.stamp },
                ],
            ];
        }
        if (event.type === "inspector.closed") {
            if (!state.inspectorOpen) return [state, []];
            return [{ ...state, inspectorOpen: false }, []];
        }
        if (event.type === "inspector.toggled") {
            const nextOpen = !state.inspectorOpen;
            const effects =
                nextOpen && state.selectedHash ? [{ type: "ensure-commit-detail", hash: state.selectedHash }] : [];
            return [{ ...state, inspectorOpen: nextOpen }, effects];
        }
        if (event.type === "agents-fold.toggled") {
            const open = Boolean(event.open);
            if (state.agentsFoldOpen === open) return [state, []];
            return [{ ...state, agentsFoldOpen: open }, []];
        }
        if (event.type === "files-fold.toggled") {
            const open = Boolean(event.open);
            if (state.filesFoldOpen === open) return [state, []];
            const effects =
                open && state.selectedHash ? [{ type: "ensure-commit-detail", hash: state.selectedHash }] : [];
            return [{ ...state, filesFoldOpen: open }, effects];
        }
        if (event.type === "agent.toggled") {
            if (typeof event.sessionId !== "string" || event.sessionId === "") return [state, []];
            const nextExpanded = { ...state.expandedAgentIds };
            const opening = !nextExpanded[event.sessionId];
            if (opening) {
                nextExpanded[event.sessionId] = true;
            } else {
                delete nextExpanded[event.sessionId];
            }
            const effects = opening
                ? [{ type: "ensure-subagent-detail", sessionId: event.sessionId, stamp: event.stamp }]
                : [];
            return [{ ...state, expandedAgentIds: nextExpanded }, effects];
        }
        if (event.type === "diff-file.selected") {
            if (typeof event.path !== "string" || event.path === "") return [state, []];
            const nextFile = state.activeDiffFile === event.path ? null : event.path;
            return [{ ...state, activeDiffFile: nextFile }, []];
        }
        if (event.type === "diff-file.closed") {
            if (!state.activeDiffFile) return [state, []];
            return [{ ...state, activeDiffFile: null }, []];
        }
        if (event.type === "diff-mode.toggled") {
            return [{ ...state, diffMode: state.diffMode === "split" ? "unified" : "split" }, []];
        }
        if (event.type === "hover.changed") {
            const hash = typeof event.hash === "string" && event.hash !== "" ? event.hash : null;
            if (state.hoveredCommitHash === hash) return [state, []];
            return [{ ...state, hoveredCommitHash: hash }, []];
        }
        return [state, []];
    },
});

function appendCommits(existing, incoming) {
    const seen = new Set(existing.map((commit) => commit.hash));
    const out = existing.slice();
    for (const commit of incoming) {
        if (seen.has(commit.hash)) continue;
        seen.add(commit.hash);
        out.push(commit);
    }
    return out;
}

function touchLru(cache, key, maxEntries, onEvict) {
    const idx = cache.order.indexOf(key);
    if (idx !== -1) cache.order.splice(idx, 1);
    cache.order.push(key);
    while (cache.order.length > maxEntries) {
        const oldest = cache.order.shift();
        if (oldest === key) continue;
        const removed = cache.map.get(oldest);
        cache.map.delete(oldest);
        if (onEvict && removed !== undefined) onEvict(removed, oldest);
    }
}

module.exports = plugin.defineWindow((ctx) => {
    const I18n = ctx.GetService("I18n");
    const Sessions = ctx.GetService("Sessions");
    const Server = ctx.GetService("Server");
    const Layout = ctx.GetService("Layout");
    const Theme = ctx.GetService("Theme");
    const Popover = ctx.GetService("Popover");
    const Tabs = ctx.GetService("Tabs");
    const Diff = ctx.GetService("Diff");
    const Contracts = ctx.GetService("Contracts");
    const App = ctx.GetService("App");
    const reviewChanges = Contracts.Use("review.changes");
    const changed = ctx.CreateSignal();
    const searchEditor = ctx.CreateEditor("");

    let state = { ...machine.initial(), search: searchEditor.Text() };
    let disposed = false;
    let debounceHandle = null;
    let hoverTimerHandle = null;
    let hoverPendingHash = null;
    let showScheduled = false;
    let wasActive = false;
    let activeSessionId = null;
    let activeDirectory = "";
    let sessionsVersion = 0;
    let detailVersion = 0;
    let cachedLayout = null;
    let cachedWorktreeKey = "";
    let cachedWorktreeMap = null;
    const savedScroll = Layout.ScrollGet(SCROLL_KEY);

    const commitDetailCache = { map: new Map(), order: [] };
    const diffDocCache = { map: new Map(), order: [] };

    const env = {
        scrollOffset: typeof savedScroll === "number" ? savedScroll : 0,
        Server,
        Diff,
        task,
        disposed: false,
        subagentDetailCache: null,
        onUpdated() {
            if (disposed) return;
            detailVersion += 1;
            changed.Fire();
        },
    };

    function sessionDirectory(sessionId) {
        const session = sessionId ? Sessions.Get(sessionId) : Sessions.Routed();
        return session && typeof session.directory === "string" ? session.directory : "";
    }

    function isVisible() {
        const routed = Sessions.Routed();
        const sid = activeSessionId || (routed ? routed.id : null);
        if (!sid) return false;
        return Layout.PanelState(TAB, sid) === "visible";
    }

    function cancelDebounce() {
        if (debounceHandle !== null) {
            task.cancel(debounceHandle);
            debounceHandle = null;
        }
    }

    function cancelHoverTimer() {
        hoverPendingHash = null;
        if (hoverTimerHandle !== null) {
            task.cancel(hoverTimerHandle);
            hoverTimerHandle = null;
        }
    }

    function closeDiffDoc(doc) {
        if (doc && typeof doc.Close === "function") {
            try {
                doc.Close();
            } catch {}
        }
    }

    function clearCaches() {
        cancelHoverTimer();
        if (Popover && typeof Popover.IsOpen === "function" && Popover.IsOpen(POPOVER_AGENTS)) {
            Popover.Close();
        }
        commitDetailCache.map.clear();
        commitDetailCache.order.length = 0;
        worktreeModel.clearSubagentCache(env);
        for (const doc of diffDocCache.map.values()) closeDiffDoc(doc);
        diffDocCache.map.clear();
        diffDocCache.order.length = 0;
        cachedWorktreeKey = "";
        cachedWorktreeMap = null;
    }

    function scheduleRevalidate(delay) {
        if (disposed) return;
        if (!isVisible() && !wasActive) return;
        cancelDebounce();
        const seconds = typeof delay === "number" ? delay : REVALIDATE_DELAY_S;
        debounceHandle = task.delay(seconds, () => {
            debounceHandle = null;
            if (disposed || !isVisible()) return;
            dispatch({ type: "revalidate" });
        });
    }

    function logPath(effect) {
        const parts = [`limit=${PAGE_SIZE}`];
        if (effect.search) parts.push(`search=${Server.EncodeUri(effect.search)}`);
        if (effect.branchesFilter && effect.branchesFilter !== "all") {
            parts.push(`branches=${Server.EncodeUri(effect.branchesFilter)}`);
        }
        if (effect.cursor) parts.push(`cursor=${Server.EncodeUri(effect.cursor)}`);
        return `/api/experimental/vcs/log?${parts.join("&")}`;
    }

    function parseLog(res) {
        if (!res || !res.ok) {
            const why = res && typeof res.error === "string" && res.error !== ""
                ? res.error
                : res && typeof res.status === "number" && res.status > 0
                    ? `HTTP ${res.status}`
                    : "";
            return { ok: false, error: why };
        }
        const body = res.json && typeof res.json === "object" ? res.json : {};
        const payload = body && typeof body.data === "object" && body.data !== null ? body.data : body;
        const commits = Array.isArray(payload.commits)
            ? payload.commits.filter((commit) => commit && typeof commit.hash === "string" && commit.hash !== "")
            : [];
        const worktrees = Array.isArray(payload.worktrees)
            ? payload.worktrees.filter((wt) => wt && typeof wt.directory === "string")
            : [];
        const nextCursor = typeof payload.nextCursor === "string" && payload.nextCursor !== "" ? payload.nextCursor : null;
        return { ok: true, commits, worktrees, nextCursor };
    }

    function parseCommitDetail(res) {
        if (!res || !res.ok) {
            const why = res && typeof res.error === "string" && res.error !== ""
                ? res.error
                : res && typeof res.status === "number" && res.status > 0
                    ? `HTTP ${res.status}`
                    : "";
            return { ok: false, error: why };
        }
        const body = res.json && typeof res.json === "object" ? res.json : {};
        const payload = body && typeof body.data === "object" && body.data !== null ? body.data : body;
        const files = Array.isArray(payload.files) ? payload.files : [];
        return { ok: true, detail: { ...payload, files } };
    }

    function getCommitDetail(hash) {
        if (!hash) return null;
        const entry = commitDetailCache.map.get(hash) || null;
        if (entry) touchLru(commitDetailCache, hash, MAX_COMMIT_CACHE);
        return entry;
    }

    function ensureCommitDetail(hash, force) {
        if (disposed || typeof hash !== "string" || hash === "") return null;
        const existing = commitDetailCache.map.get(hash);
        if (!force && existing && (existing.status === "ready" || existing.status === "loading")) {
            touchLru(commitDetailCache, hash, MAX_COMMIT_CACHE);
            return existing;
        }
        const targetDir = state.directory || activeDirectory;
        const entry = { status: "loading", detail: existing ? existing.detail : null, error: "", directory: targetDir };
        commitDetailCache.map.set(hash, entry);
        touchLru(commitDetailCache, hash, MAX_COMMIT_CACHE);
        detailVersion += 1;
        changed.Fire();

        task.spawn(async () => {
            try {
                const options = { timeout: REQUEST_TIMEOUT_S };
                if (targetDir) options.directory = targetDir;
                const path = `/api/experimental/vcs/commit?hash=${Server.EncodeUri(hash)}`;
                const res = await Server.RequestAsync("GET", path, null, options);
                if (disposed) return;
                const curDir = state.directory || activeDirectory;
                if (curDir !== targetDir) return;
                const parsed = parseCommitDetail(res);
                if (!parsed.ok) {
                    commitDetailCache.map.set(hash, {
                        status: "error",
                        detail: null,
                        error: parsed.error,
                        directory: targetDir,
                    });
                } else {
                    commitDetailCache.map.set(hash, {
                        status: "ready",
                        detail: parsed.detail,
                        error: "",
                        directory: targetDir,
                    });
                }
            } catch (err) {
                if (disposed) return;
                const curDir = state.directory || activeDirectory;
                if (curDir !== targetDir) return;
                const message = err && typeof err.message === "string" ? err.message : String(err);
                commitDetailCache.map.set(hash, {
                    status: "error",
                    detail: null,
                    error: message,
                    directory: targetDir,
                });
            }
            detailVersion += 1;
            changed.Fire();
        });
        return entry;
    }

    function getDiffDocument(hash, filePath, patch) {
        if (!hash || !filePath || typeof patch !== "string" || patch === "") return null;
        if (!Diff || typeof Diff.FromPatch !== "function") return null;
        const key = `${hash}:${filePath}:${patch.length}`;
        const cached = diffDocCache.map.get(key);
        if (cached) {
            touchLru(diffDocCache, key, MAX_DIFF_DOC_CACHE, closeDiffDoc);
            return cached;
        }
        try {
            const doc = Diff.FromPatch(patch);
            if (!doc) return null;
            diffDocCache.map.set(key, doc);
            touchLru(diffDocCache, key, MAX_DIFF_DOC_CACHE, closeDiffDoc);
            return doc;
        } catch {
            return null;
        }
    }

    function runEffect(effect) {
        if (effect.type === "clear-caches") {
            clearCaches();
            return;
        }
        if (effect.type === "fetch") {
            const seq = effect.seq;
            task.spawn(async () => {
                try {
                    const options = { timeout: REQUEST_TIMEOUT_S };
                    if (effect.directory) options.directory = effect.directory;
                    const res = await Server.RequestAsync("GET", logPath(effect), null, options);
                    if (disposed) return;
                    const parsed = parseLog(res);
                    if (!parsed.ok) {
                        dispatch({ type: "fetch.failed", seq, error: parsed.error });
                        return;
                    }
                    dispatch({
                        type: "fetch.succeeded",
                        seq,
                        commits: parsed.commits,
                        worktrees: parsed.worktrees,
                        nextCursor: parsed.nextCursor,
                        append: effect.append,
                    });
                } catch (err) {
                    if (disposed) return;
                    const message = err && typeof err.message === "string" ? err.message : String(err);
                    dispatch({ type: "fetch.failed", seq, error: message });
                }
            });
            return;
        }
        if (effect.type === "schedule-revalidate") {
            scheduleRevalidate(effect.delay);
            return;
        }
        if (effect.type === "ensure-commit-detail") {
            ensureCommitDetail(effect.hash, false);
            return;
        }
        if (effect.type === "ensure-subagent-detail") {
            worktreeModel.loadSubagentDetail(env, effect.sessionId, effect.stamp);
        }
    }

    function dispatch(event) {
        if (disposed) return;
        const prevSearchEmpty = state.search === "";
        const [next, effects] = machine.step(state, event);
        if (next === state && effects.length === 0) return;
        state = next;
        for (const effect of effects) runEffect(effect);
        // Typing only changes the query and hover tracking only drives the popover overlay; avoid
        // rebuilding commit rows unless the visible panel state actually changed.
        if (event.type === "hover.changed") return;
        if (event.type !== "search.changed" || prevSearchEmpty !== (state.search === "")) changed.Fire();
    }

    function ensureShown(directory) {
        if (disposed) return;
        if (state.directory === directory && state.status !== "idle" && state.status !== "error") return;
        if (showScheduled) return;
        showScheduled = true;
        task.defer(() => {
            showScheduled = false;
            if (disposed || !isVisible()) return;
            dispatch({ type: "show", directory: activeDirectory });
        });
    }

    function activate(sessionId, directory) {
        activeSessionId = sessionId;
        activeDirectory = directory;
        if (state.directory === directory && state.status === "ready") {
            scheduleRevalidate(0.05);
            return;
        }
        if (state.directory === directory && state.status === "loading") return;
        ensureShown(directory);
    }

    function show(sid) {
        const session = sid ? Sessions.Get(sid) : Sessions.Routed();
        if (!session) return;
        Layout.OpenPanel(TAB, { sessionId: session.id });
    }

    function layoutOf(commits) {
        if (cachedLayout !== null && cachedLayout.commits === commits) return cachedLayout.layout;
        const layout = graph.computeLanes(commits);
        cachedLayout = { commits, layout };
        return layout;
    }

    function worktreeMapOf(commits, worktrees) {
        const routed = Sessions.Routed();
        const routedId = routed ? routed.id : activeSessionId || "";
        const localeId = I18n.Locale().id;
        const key = `${state.requestSeq}:${commits.length}:${worktrees.length}:${sessionsVersion}:${routedId}:${localeId}`;
        if (cachedWorktreeMap !== null && cachedWorktreeKey === key) return cachedWorktreeMap;
        const sessions = typeof Sessions.List === "function" ? Sessions.List() : [];
        const map = worktreeModel.attachWorktrees(commits, worktrees, sessions, routedId, {
            I18n,
            platform: App ? App.Platform : undefined,
        });
        cachedWorktreeKey = key;
        cachedWorktreeMap = map;
        return map;
    }

    function openAgentsPopover(hash, anchorKey, toggle) {
        if (disposed || !Popover) return;
        dispatch({ type: "hover.changed", hash });
        const spec = {
            id: POPOVER_AGENTS,
            anchorKey,
            triggerKey: anchorKey,
            side: "bottom",
            align: "start",
            gap: 6,
            data: { hash },
        };
        if (toggle && typeof Popover.Toggle === "function") {
            Popover.Toggle(spec);
        } else if (typeof Popover.Open === "function") {
            Popover.Open(spec);
        }
    }

    function handleAgentChipHover(hash, anchorKey, event) {
        if (disposed || !event) return;
        if (event.entered) {
            cancelHoverTimer();
            hoverPendingHash = hash;
            hoverTimerHandle = task.delay(HOVER_POPOVER_DELAY_S, () => {
                hoverTimerHandle = null;
                if (disposed || hoverPendingHash !== hash || !isVisible()) return;
                hoverPendingHash = null;
                openAgentsPopover(hash, anchorKey, false);
            });
            return;
        }
        if (hoverPendingHash === hash) cancelHoverTimer();
    }

    function openReviewForSession(sessionId) {
        if (!sessionId) return;
        const contract = reviewChanges ? reviewChanges.Get() : null;
        if (contract && typeof contract.open === "function") {
            contract.open(sessionId);
            return;
        }
        if (Tabs && typeof Tabs.Open === "function") {
            Tabs.Open({ sessionId, focus: true });
        }
    }

    function openAgentSession(sessionId) {
        if (!sessionId || !Tabs || typeof Tabs.Open !== "function") return;
        Tabs.Open({ sessionId, focus: true });
    }

    function inspectorHandlers() {
        return {
            onClose: () => dispatch({ type: "inspector.closed" }),
            onOpenReview: openReviewForSession,
            onOpenSession: openAgentSession,
            onToggleAgentsFold: (open) => dispatch({ type: "agents-fold.toggled", open }),
            onToggleFilesFold: (open) => dispatch({ type: "files-fold.toggled", open }),
            onToggleAgent: (sessionId, stamp) => dispatch({ type: "agent.toggled", sessionId, stamp }),
            onSelectAgent: (hash, sessionId, stamp) => {
                if (Popover && typeof Popover.Close === "function") Popover.Close();
                dispatch({ type: "select-agent", hash, sessionId, stamp });
            },
            onSelectDiffFile: (hash, path) => dispatch({ type: "diff-file.selected", hash, path }),
            onCloseDiff: () => dispatch({ type: "diff-file.closed" }),
            onToggleDiffMode: () => dispatch({ type: "diff-mode.toggled" }),
            onRetryCommit: (hash) => ensureCommitDetail(hash, true),
            getCommitDetail,
            getAgentDetail: (sessionId) => worktreeModel.getSubagentDetail(env, sessionId),
            getDiffDocument,
        };
    }

    function formatRelativeTime(timestamp) {
        if (typeof timestamp !== "number" || !Number.isFinite(timestamp) || timestamp <= 0) return "";
        const diffSec = Math.max(0, Math.floor(Date.now() / 1000 - timestamp));
        if (diffSec < 60) return I18n.RelativeTime(-diffSec, "second");
        if (diffSec < 3600) return I18n.RelativeTime(-Math.floor(diffSec / 60), "minute");
        if (diffSec < 86400) return I18n.RelativeTime(-Math.floor(diffSec / 3600), "hour");
        if (diffSec < 604800) return I18n.RelativeTime(-Math.floor(diffSec / 86400), "day");
        if (diffSec < 2592000) return I18n.RelativeTime(-Math.floor(diffSec / 604800), "week");
        if (diffSec < 31536000) return I18n.RelativeTime(-Math.floor(diffSec / 2592000), "month");
        return I18n.RelativeTime(-Math.floor(diffSec / 31536000), "year");
    }

    function renderRefs(row, refs) {
        const shown = refs.slice(0, 2);
        const nodes = shown.map((ref, index) => {
            const kind = ref && typeof ref.kind === "string" ? ref.kind : "local";
            const fill = kind === "head" ? "accent-subtle" : kind === "tag" ? "status-warning-bg" : "surface-2";
            const ink = kind === "head" ? "accent" : kind === "tag" ? "status-warning" : "text-weak";
            const name = ref && typeof ref.name === "string" ? ref.name : "";
            return ui.row(STYLE_PILL, { key: `git-graph-ref-${row.hash}-${index}`, fill }, [
                ui.text(name, STYLE_PILL_TEXT, { key: `git-graph-ref-text-${row.hash}-${index}`, color: ink }),
            ]);
        });
        if (refs.length > shown.length) {
            nodes.push(ui.text(`+${refs.length - shown.length}`, STYLE_HASH, { key: `git-graph-ref-more-${row.hash}` }));
        }
        return ui.row({ key: `git-graph-refs-${row.hash}`, gap: 4, align: "center", shrink: true, minW: 0 }, nodes);
    }

    function renderWorktreeChip(row, wtModel) {
        const children = [
            ui.box({ key: `git-graph-wt-dot-${row.hash}`, w: 6, h: 6, radius: 3, fill: graph.worktreeColor(wtModel), shrink: false }),
            ui.text(wtModel.name, STYLE_PILL_TEXT, { key: `git-graph-wt-label-${row.hash}`, color: "text-strong" }),
        ];
        if (wtModel.agents.length === 0 && wtModel.worktree && wtModel.worktree.dirtyCount > 0) {
            children.push(
                ui.text(I18n.T("worktree.dirty", { count: wtModel.worktree.dirtyCount }), STYLE_PILL_TEXT, {
                    key: `git-graph-wt-dirty-${row.hash}`,
                    color: "text-weak",
                })
            );
        }
        return ui.row(
            STYLE_PILL,
            {
                key: `git-graph-wt-${row.hash}`,
                fill: "surface-selected",
                help: wtModel.statusText,
            },
            children
        );
    }

    function renderAgentChip(row, wtModel) {
        if (!wtModel || !wtModel.agentChipText) return null;
        const anchorKey = `git-graph-wt-agents-${row.hash}`;
        const fill =
            wtModel.status === "running"
                ? "status-warning-bg"
                : wtModel.status === "done"
                    ? "status-success-bg"
                    : "accent-subtle";
        const ink =
            wtModel.status === "running"
                ? "status-warning"
                : wtModel.status === "done"
                    ? "status-success"
                    : "accent";
        return ui.row(
            STYLE_AGENT_CHIP,
            {
                key: anchorKey,
                fill,
                role: "button",
                label: `${wtModel.name} · ${wtModel.agentChipText}`,
                onHover: (event) => handleAgentChipHover(row.hash, anchorKey, event),
                onPress: () => openAgentsPopover(row.hash, anchorKey, true),
            },
            [ui.text(wtModel.agentChipText, STYLE_PILL_TEXT, { key: `git-graph-wt-agents-text-${row.hash}`, color: ink })]
        );
    }

    function renderCommitRow(layout, row, selectedHash, wtModel, width) {
        const selected = row.hash === selectedHash;
        const wtState = wtModel ? { status: wtModel.status, selected } : null;
        const rowView = selected ? { ...row, selected: true } : row;
        const graphNode = ui.canvas({
            key: `git-graph-canvas-${row.hash}`,
            w: width,
            h: graph.ROW_HEIGHT,
            shrink: false,
            viewBox: [0, 0, width, graph.ROW_HEIGHT],
            shapes: graph.buildRowCanvasOps(rowView, layout, wtState),
        });
        const subject = typeof row.subject === "string" && row.subject !== "" ? row.subject : row.shortHash || row.hash;
        const refs = Array.isArray(row.refs) ? row.refs : [];
        const relTime = formatRelativeTime(row.timestamp);
        const rowChildren = [graphNode];
        if (wtModel) {
            rowChildren.push(renderWorktreeChip(row, wtModel));
            const agentChip = renderAgentChip(row, wtModel);
            if (agentChip) rowChildren.push(agentChip);
        }
        if (refs.length > 0) rowChildren.push(renderRefs(row, refs));
        rowChildren.push(ui.text(subject, STYLE_SUBJECT, { key: `git-graph-subject-${row.hash}` }));
        if (row.shortHash) rowChildren.push(ui.text(row.shortHash, STYLE_HASH, { key: `git-graph-hash-${row.hash}` }));
        if (relTime) rowChildren.push(ui.text(relTime, STYLE_TIME, { key: `git-graph-time-${row.hash}` }));
        return ui.row(
            STYLE_ROW,
            {
                key: `git-graph-row-${row.hash}`,
                selected,
                onPress: () => dispatch({ type: "select", hash: row.hash }),
            },
            rowChildren
        );
    }

    function renderToolbar() {
        const branchButtons = BRANCH_FILTERS.map((value) => ui.button({
            key: `git-graph-branch-${value}`,
            text: I18n.T(`toolbar.branches.${value}`),
            variant: state.branchesFilter === value ? "contrast" : "ghost",
            size: "small",
            pressed: state.branchesFilter === value,
            onPress: () => dispatch({ type: "branches.changed", branchesFilter: value }),
        }));
        return ui.col(STYLE_TOOLBAR, [
            ui.row(STYLE_SEARCH_ROW, [
                ui.field({
                    key: "git-graph-search",
                    editor: searchEditor,
                    variant: "default",
                    placeholder: I18n.T("toolbar.searchPlaceholder"),
                    icon: "magnifying-glass",
                    clearable: state.search !== "",
                    grow: 1,
                    minW: 0,
                }),
                ui.button({
                    key: "git-graph-refresh",
                    text: I18n.T("toolbar.refresh"),
                    icon: "refresh",
                    variant: "ghost",
                    size: "small",
                    loading: state.status === "loading",
                    onPress: () => dispatch({ type: "refresh" }),
                }),
            ]),
            ui.row(STYLE_FILTER_ROW, [
                ...branchButtons,
                ui.spacer(),
                ui.text(I18n.T("list.count", { count: state.commits.length }), STYLE_META, { key: "git-graph-count" }),
            ]),
        ]);
    }

    function renderList(layout, worktreeMap) {
        const width = graph.layoutWidth(layout);
        const rows = layout.rows.map((row) => renderCommitRow(layout, row, state.selectedHash, worktreeMap.get(row.hash) || null, width));
        const children = [ui.col(STYLE_ROWS, { key: "git-graph-rows" }, rows)];
        if (state.nextCursor) {
            children.push(ui.row(STYLE_FOOTER, [
                ui.button({
                    key: "git-graph-load-more",
                    text: I18n.T("list.loadMore"),
                    variant: "ghost",
                    size: "small",
                    loading: state.status === "loading",
                    onPress: () => dispatch({ type: "load-more" }),
                }),
            ]));
        }
        return ui.col(
            STYLE_LIST,
            {
                key: "git-graph-list",
                onScroll: (event) => {
                    if (typeof event.y === "number") {
                        env.scrollOffset = event.y;
                        Layout.ScrollSet(SCROLL_KEY, event.y);
                    }
                },
            },
            children
        );
    }

    function renderMessage(key, icon, color, message, detail, retry) {
        const children = [
            ui.icon(icon, { key: `${key}-icon`, size: 20, color, shrink: false }),
            ui.text(message, STYLE_STATE_TEXT, { key: `${key}-text` }),
        ];
        if (detail) children.push(ui.text(detail, STYLE_STATE_DETAIL, { key: `${key}-detail` }));
        if (retry) {
            children.push(ui.button({
                key: `${key}-retry`,
                text: I18n.T("status.retry"),
                variant: "neutral",
                size: "small",
                onPress: () => dispatch({ type: "refresh" }),
            }));
        }
        return ui.col(STYLE_STATE, { key }, children);
    }

    function renderErrorBanner() {
        return ui.row(STYLE_BANNER, { key: "git-graph-error-banner" }, [
            ui.icon("warning", { key: "git-graph-error-icon", size: 14, color: "status-warning", shrink: false }),
            ui.text(I18n.T("status.error"), STYLE_META, { key: "git-graph-error-text", grow: 1, minW: 0 }),
            ui.button({
                key: "git-graph-error-retry",
                text: I18n.T("status.retry"),
                variant: "ghost",
                size: "small",
                onPress: () => dispatch({ type: "refresh" }),
            }),
        ]);
    }

    function buildPanel(view, props) {
        const layout = layoutOf(state.commits);
        const worktreeMap = worktreeMapOf(state.commits, state.worktrees);
        const children = [renderToolbar()];
        if (state.status === "error" && state.commits.length > 0) children.push(renderErrorBanner());
        if (state.status === "loading" && state.commits.length === 0) {
            children.push(renderMessage("git-graph-loading", "git-graph", "icon-weaker", I18n.T("status.loading"), "", false));
        } else if (state.status === "error" && state.commits.length === 0) {
            children.push(renderMessage("git-graph-error", "warning", "status-warning", I18n.T("status.error"), state.error, true));
        } else if (state.commits.length === 0) {
            children.push(renderMessage("git-graph-empty", "git-graph", "icon-weaker", I18n.T("status.empty"), "", false));
        } else {
            children.push(renderList(layout, worktreeMap));
        }
        const selected = state.selectedHash ? state.commits.find((commit) => commit && commit.hash === state.selectedHash) || null : null;
        const selectedWt = selected ? worktreeMap.get(selected.hash) || null : null;
        const inspectorNode = inspector.renderInspector(selected, selectedWt, state, I18n, inspectorHandlers());
        if (inspectorNode) children.push(inspectorNode);
        return ui.col(STYLE_ROOT, { key: `git-graph-root-${props.sessionId}` }, children);
    }

    function render(view, props) {
        const directory = props.directory || sessionDirectory(props.sessionId);
        if (props.active) {
            activeSessionId = props.sessionId;
            activeDirectory = directory;
            if (!wasActive) {
                wasActive = true;
                const sessionId = props.sessionId;
                task.defer(() => {
                    if (disposed || !wasActive) return;
                    activate(sessionId, directory);
                });
            } else if (state.status === "idle" || state.directory !== directory) {
                ensureShown(directory);
            }
        } else {
            wasActive = false;
            cancelDebounce();
            cancelHoverTimer();
        }
        const expandedKey = Object.keys(state.expandedAgentIds).sort().join(",");
        const version = [
            changed.Version(),
            sessionsVersion,
            detailVersion,
            state.requestSeq,
            state.status,
            state.directory,
            state.selectedHash || "",
            state.inspectorOpen ? 1 : 0,
            state.agentsFoldOpen ? 1 : 0,
            state.filesFoldOpen ? 1 : 0,
            expandedKey,
            state.activeDiffFile || "",
            state.diffMode,
            state.search,
            state.branchesFilter,
            state.commits.length,
            state.nextCursor || "",
            props.width,
            props.height,
            I18n.Locale().id,
            Theme.Current().id,
            view.dark ? "d" : "l",
        ].join(":");
        return view.Memo(`git-graph-panel-${props.sessionId}`, version, () => buildPanel(view, props));
    }

    ctx.AddPopover({
        id: POPOVER_AGENTS,
        title: I18n.T("popover.agentsTitle"),
        width: 320,
        render: (_view, props) => {
            const hash = (props && props.data && props.data.hash) || state.hoveredCommitHash;
            if (!hash) return null;
            const commit = state.commits.find((item) => item && item.hash === hash) || null;
            if (!commit) return null;
            const wtMap = worktreeMapOf(state.commits, state.worktrees);
            const wtModel = wtMap.get(hash) || null;
            if (!wtModel) return null;
            return inspector.renderHoverPopover(wtModel, commit, I18n, inspectorHandlers());
        },
    });

    ctx.AddPanel({
        id: TAB,
        title: I18n.T("tab.title"),
        description: I18n.T("tab.description"),
        icon: "git-graph",
        launcher: false,
        closed: { title: I18n.T("tab.title"), icon: "git-graph" },
        mobile: { title: I18n.T("tab.title"), order: 15, kind: "menu", icon: "git-graph" },
        render,
        onFocus(props) {
            const directory = props.directory || sessionDirectory(props.sessionId);
            wasActive = true;
            activate(props.sessionId, directory);
        },
        onClose() {
            wasActive = false;
            cancelDebounce();
            clearCaches();
        },
    });

    ctx.AddCommand({
        id: "open",
        title: I18n.T("command.open"),
        description: I18n.T("tab.description"),
        group: I18n.T("command.group"),
        section: "session",
        requiresSession: true,
        run() {
            show(null);
        },
    });

    ctx.AddMenuItem({
        menu: "session.panel",
        id: "open",
        title: I18n.T("command.open"),
        icon: "git-graph",
        order: 15,
        when(sid) {
            return Boolean(sid) && Sessions.Get(sid) != null;
        },
        opened(sid) {
            return Layout.PanelState(TAB, sid) !== "closed";
        },
        run(sid) {
            show(sid ?? null);
        },
    });

    searchEditor.Changed.Connect((text) => {
        dispatch({ type: "search.changed", search: text });
    });

    searchEditor.Submitted.Connect(() => {
        cancelDebounce();
        if (isVisible()) dispatch({ type: "revalidate" });
    });

    // Event-driven revalidation while visible; hidden tabs ignore events and keep zero timers.
    Sessions.Changed.Connect(() => {
        if (disposed || (!isVisible() && !wasActive)) return;
        sessionsVersion += 1;
        changed.Fire();
        scheduleRevalidate();
    });
    Sessions.RoutedChanged.Connect(() => {
        if (disposed || (!isVisible() && !wasActive)) return;
        sessionsVersion += 1;
        changed.Fire();
    });
    Server.OnEvent("vcs.").Connect(() => scheduleRevalidate());
    Server.OnEvent("worktree.").Connect(() => scheduleRevalidate());
    Server.Connected.Connect((up) => {
        if (up) scheduleRevalidate();
    });

    I18n.Changed.Connect(() => changed.Fire());
    Theme.Changed.Connect(() => changed.Fire());

    ctx.Disposing.Connect(() => {
        disposed = true;
        env.disposed = true;
        cancelDebounce();
        clearCaches();
    });
});
