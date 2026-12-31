// Pure single-line Git commit graph geometry for the built-in git-graph plugin.
//
// Every commit owns exactly one row of `ROW_HEIGHT` points. `computeLanes` walks the
// newest-first commit list once, assigning each commit a deterministic lane and recording the
// straight pass-through lanes, incoming edges from lanes above, and outgoing edges to parent
// lanes below. `buildRowCanvasOps` turns one row into `ui.canvas` `CanvasOp[]` in the row's
// `[0..width] x [0..ROW_HEIGHT]` viewBox: vertical segments touch the row's top and bottom edges
// so adjacent canvases connect without gaps, and lane changes use cubic Bezier curves.
//
// Only SemanticToken colors are emitted, so light, dark and custom themes apply automatically.

const ROW_HEIGHT = 32;
const LANE_WIDTH = 18;
const PAD_X = 8;
const NODE_RADIUS = 4;
const RING_RADIUS = 7.5;
const STROKE_WIDTH = 1.5;
const NODE_STROKE_WIDTH = 1.75;

// Lane colors cycle through semantic tokens. Lane 0 is the trunk (accent), then success, warning,
// and a quiet weak lane; none of them are literal hex chrome colors.
const LANE_TOKENS = Object.freeze(["accent", "status-success", "status-warning", "text-weak"]);

const COLORS = Object.freeze({
    nodeFill: "bg-base",
    nodeSelected: "surface-selected",
    accent: "accent",
    current: "accent",
    running: "status-warning",
    done: "status-success",
});

function laneColor(lane) {
    const n = LANE_TOKENS.length;
    const index = ((Math.max(0, lane | 0) % n) + n) % n;
    return LANE_TOKENS[index];
}

function laneX(lane) {
    return PAD_X + LANE_WIDTH / 2 + Math.max(0, lane | 0) * LANE_WIDTH;
}

function layoutWidth(layout) {
    const count = layout && typeof layout.laneCount === "number" ? Math.max(1, layout.laneCount) : 1;
    return PAD_X * 2 + count * LANE_WIDTH;
}

function fmt(value) {
    return String(Math.round(value * 100) / 100);
}

function curve(fromX, fromY, toX, toY) {
    const midY = (fromY + toY) / 2;
    return `M ${fmt(fromX)} ${fmt(fromY)} C ${fmt(fromX)} ${fmt(midY)} ${fmt(toX)} ${fmt(midY)} ${fmt(toX)} ${fmt(toY)}`;
}

// Assign each commit a deterministic lane and the per-row edge geometry. Rows keep all commit
// fields (`hash`, `parents`, `refs`, `subject`, ...) beside the layout fields.
function computeLanes(commits) {
    const list = Array.isArray(commits) ? commits : [];
    const rows = [];
    const laneHashes = [];
    let maxLanes = 1;

    for (let index = 0; index < list.length; index++) {
        const commit = list[index] || {};
        const hash = typeof commit.hash === "string" ? commit.hash : "";
        const parents = Array.isArray(commit.parents)
            ? commit.parents.filter((parent) => typeof parent === "string" && parent !== "")
            : [];
        const before = laneHashes.slice();

        // A commit continues the first lane already waiting for it; any other lane waiting for
        // the same commit merges into it. A commit nobody waits for opens the first free lane.
        let commitLane = -1;
        for (let lane = 0; lane < laneHashes.length; lane++) {
            if (laneHashes[lane] === hash && hash !== "") {
                commitLane = lane;
                break;
            }
        }
        const incoming = [];
        if (commitLane === -1) {
            commitLane = laneHashes.indexOf(null);
            if (commitLane === -1) {
                commitLane = laneHashes.length;
                laneHashes.push(null);
            }
        } else {
            for (let lane = 0; lane < before.length; lane++) {
                if (before[lane] !== hash) continue;
                incoming.push({
                    fromLane: lane,
                    toLane: commitLane,
                    curved: lane !== commitLane,
                    colorLane: lane,
                });
                if (lane !== commitLane) laneHashes[lane] = null;
            }
        }

        const outgoing = [];
        if (parents.length > 0) {
            laneHashes[commitLane] = parents[0];
            outgoing.push({
                fromLane: commitLane,
                toLane: commitLane,
                curved: false,
                colorLane: commitLane,
            });
            for (let p = 1; p < parents.length; p++) {
                let target = -1;
                for (let lane = 0; lane < laneHashes.length; lane++) {
                    if (lane !== commitLane && laneHashes[lane] == null) {
                        target = lane;
                        break;
                    }
                }
                if (target === -1) {
                    target = laneHashes.length;
                    laneHashes.push(parents[p]);
                } else {
                    laneHashes[target] = parents[p];
                }
                outgoing.push({
                    fromLane: commitLane,
                    toLane: target,
                    curved: target !== commitLane,
                    colorLane: target,
                });
            }
        } else {
            laneHashes[commitLane] = null;
        }

        while (laneHashes.length > 0 && laneHashes[laneHashes.length - 1] == null) {
            laneHashes.pop();
        }
        while (laneHashes.length <= commitLane) {
            laneHashes.push(null);
        }

        const after = laneHashes.slice();
        const laneCount = Math.max(before.length, after.length, commitLane + 1, 1);
        if (laneCount > maxLanes) maxLanes = laneCount;

        // Lanes whose expected commit passes straight through this row untouched.
        const passes = [];
        for (let lane = 0; lane < laneCount; lane++) {
            if (lane === commitLane) continue;
            if (before[lane] != null && after[lane] === before[lane]) passes.push(lane);
        }

        rows.push({
            ...commit,
            index,
            lane: commitLane,
            laneCount,
            before,
            after,
            incoming,
            outgoing,
            passes,
        });
    }

    return { laneCount: maxLanes, rows };
}

function worktreeColor(wtState) {
    const status = wtState && wtState.status;
    if (status === "running") return COLORS.running;
    if (status === "done") return COLORS.done;
    return COLORS.current;
}

// One commit row's canvas draw commands. `wtState` is null for ordinary commits or
// `{ status?: "current" | "running" | "done", selected?: boolean }` for a worktree tip, which
// gets a subtle outer ring instead of a square box.
function buildRowCanvasOps(row, layout, wtState) {
    const ops = [];
    const mid = ROW_HEIGHT / 2;

    for (const lane of (row && row.passes) || []) {
        const x = laneX(lane);
        ops.push({
            kind: "line",
            from: [x, 0],
            to: [x, ROW_HEIGHT],
            color: laneColor(lane),
            width: STROKE_WIDTH,
            cap: "round",
        });
    }

    for (const edge of (row && row.incoming) || []) {
        const fromX = laneX(edge.fromLane);
        const toX = laneX(edge.toLane);
        const color = laneColor(edge.colorLane != null ? edge.colorLane : edge.fromLane);
        if (!edge.curved && edge.fromLane === edge.toLane) {
            ops.push({
                kind: "line",
                from: [fromX, 0],
                to: [fromX, mid],
                color,
                width: STROKE_WIDTH,
                cap: "round",
            });
        } else {
            ops.push({
                kind: "path",
                d: curve(fromX, 0, toX, mid),
                stroke: color,
                strokeWidth: STROKE_WIDTH,
                cap: "round",
                join: "round",
            });
        }
    }

    for (const edge of (row && row.outgoing) || []) {
        const fromX = laneX(edge.fromLane);
        const toX = laneX(edge.toLane);
        const color = laneColor(edge.colorLane != null ? edge.colorLane : edge.toLane);
        if (!edge.curved && edge.fromLane === edge.toLane) {
            ops.push({
                kind: "line",
                from: [fromX, mid],
                to: [fromX, ROW_HEIGHT],
                color,
                width: STROKE_WIDTH,
                cap: "round",
            });
        } else {
            ops.push({
                kind: "path",
                d: curve(fromX, mid, toX, ROW_HEIGHT),
                stroke: color,
                strokeWidth: STROKE_WIDTH,
                cap: "round",
                join: "round",
            });
        }
    }

    const lane = row && typeof row.lane === "number" ? row.lane : 0;
    const nodeX = laneX(lane);
    const refs = row && Array.isArray(row.refs) ? row.refs : [];
    const isHead = refs.some((ref) => ref && ref.kind === "head");
    const selected = Boolean((row && row.selected) || (wtState && wtState.selected));
    const nodeStroke = isHead || selected ? COLORS.accent : laneColor(lane);
    const nodeFill = selected ? COLORS.nodeSelected : isHead ? COLORS.accent : COLORS.nodeFill;
    ops.push({
        kind: "circle",
        center: [nodeX, mid],
        radius: NODE_RADIUS,
        fill: nodeFill,
        stroke: nodeStroke,
        strokeWidth: NODE_STROKE_WIDTH,
    });

    if (wtState) {
        ops.push({
            kind: "circle",
            center: [nodeX, mid],
            radius: RING_RADIUS,
            stroke: worktreeColor(wtState),
            strokeWidth: STROKE_WIDTH,
        });
    }

    return ops;
}

module.exports = {
    computeLanes,
    buildRowCanvasOps,
    layoutWidth,
    laneColor,
    worktreeColor,
    ROW_HEIGHT,
    LANE_WIDTH,
    PAD_X,
};
