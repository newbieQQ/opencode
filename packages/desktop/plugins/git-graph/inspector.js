// Hover popover and read-only bottom inspector views for the built-in git-graph plugin.
//
// Strictly read-only + navigation: renders the Worktree Summary Card (`在 Review 查看改动`),
// collapsible/expandable Subagents section (`查看会话 →`), collapsible Changed Files section,
// and historical commit `ui.diffView` preview (or clean "Patch truncated" notice when omitted).
// Every color uses a `SemanticToken` name so light, dark, and custom themes adapt automatically.

const ui = require("@opencode/ui");

const MAX_POPOVER_AGENTS = 6;
const MAX_TOUCHED_CHIPS = 6;

const STYLE_POPOVER = Object.freeze({ w: "full", pad: 8, gap: 6, fill: "surface-1", radius: 6 });
const STYLE_POPOVER_ROW = Object.freeze({
    w: "full",
    px: 6,
    py: 4,
    gap: 6,
    align: "center",
    radius: 4,
    hover: "surface-hover",
    press: "surface-press",
});

const STYLE_INSPECTOR_WRAP = Object.freeze({ w: "full", shrink: false, maxH: 360, fill: "surface-1" });
const STYLE_INSPECTOR_HEAD = Object.freeze({ w: "full", shrink: false, px: 10, pt: 8, pb: 4, gap: 4 });
const STYLE_INSPECTOR_BODY = Object.freeze({ w: "full", grow: 1, minH: 0, scrollY: true, px: 10, pb: 10, gap: 8 });
const STYLE_WT_CARD = Object.freeze({
    w: "full",
    pad: 8,
    gap: 6,
    radius: 6,
    fill: "surface-2",
    border: "border-weak",
    borderWidth: 1,
});
const STYLE_SECTION = Object.freeze({ w: "full", gap: 4, pt: 2 });
const STYLE_AGENT_CARD = Object.freeze({
    w: "full",
    radius: 6,
    fill: "surface-2",
    border: "border-weak",
    borderWidth: 1,
});
const STYLE_AGENT_HEADER = Object.freeze({
    w: "full",
    px: 8,
    py: 6,
    gap: 6,
    align: "center",
    radius: 6,
    hover: "surface-hover",
    press: "surface-press",
});
const STYLE_AGENT_DETAIL = Object.freeze({ w: "full", px: 8, pb: 8, pt: 2, gap: 6 });
const STYLE_FILE_ROW = Object.freeze({
    w: "full",
    px: 6,
    py: 4,
    gap: 6,
    align: "center",
    radius: 4,
    hover: "surface-hover",
    press: "surface-press",
});
const STYLE_CHIP = Object.freeze({
    px: 5,
    py: 2,
    radius: 4,
    gap: 4,
    align: "center",
    fill: "surface-1",
    border: "border-weak",
    borderWidth: 1,
    maxW: 180,
    shrink: true,
    minW: 0,
});
const STYLE_DIFF_BOX = Object.freeze({
    w: "full",
    gap: 6,
    pt: 4,
    radius: 6,
    fill: "bg-base",
    border: "border-weak",
    borderWidth: 1,
    pad: 6,
});
const STYLE_TRUNCATED_BOX = Object.freeze({
    w: "full",
    pad: 8,
    gap: 6,
    radius: 6,
    fill: "status-warning-bg",
    align: "center",
});

const STYLE_TITLE = Object.freeze({
    size: 13,
    weight: "medium",
    lineHeight: 18,
    color: "text-strong",
    truncate: true,
    shrink: true,
    minW: 0,
    grow: 1,
});
const STYLE_BODY = Object.freeze({ size: 12, lineHeight: 17, color: "text-base", wrap: true });
const STYLE_BODY_STRONG = Object.freeze({ size: 12, weight: "medium", lineHeight: 17, color: "text-strong", wrap: true });
const STYLE_BODY_ONE_LINE = Object.freeze({
    size: 12,
    lineHeight: 17,
    color: "text-base",
    noWrap: true,
    truncate: true,
    shrink: true,
    minW: 0,
});
const STYLE_META = Object.freeze({ size: 11, lineHeight: 15, color: "text-weak", truncate: true, shrink: true, minW: 0 });
const STYLE_META_WRAP = Object.freeze({ size: 11, lineHeight: 15, color: "text-weak", wrap: true });
const STYLE_HINT = Object.freeze({ size: 11, lineHeight: 15, color: "text-weaker", wrap: true });
const STYLE_HASH = Object.freeze({ size: 11, lineHeight: 15, color: "text-weaker", mono: true, noWrap: true, shrink: false });
const STYLE_STATS = Object.freeze({ size: 11, lineHeight: 15, color: "text-weak", mono: true, tabular: true, noWrap: true, shrink: false });

function t(I18n, key, args, fallback) {
    if (I18n && typeof I18n.T === "function") {
        const text = I18n.T(key, args);
        if (typeof text === "string" && text !== "" && text !== key) return text;
    }
    return fallback;
}

function statusBadgeVariant(status) {
    if (status === "running") return "warning";
    if (status === "done") return "success";
    return "accent";
}

function agentDotColor(agent) {
    if (!agent) return "text-weak";
    if (agent.active) return "status-warning";
    if (agent.status === "error") return "status-danger";
    return "status-success";
}

function agentStatusLabel(agent, I18n) {
    if (!agent) return "";
    if (agent.status === "waiting-permission") {
        return t(I18n, "worktree.agentWaitingPermission", undefined, "Waiting permission");
    }
    if (agent.status === "waiting-question") {
        return t(I18n, "worktree.agentWaitingQuestion", undefined, "Waiting input");
    }
    if (agent.status === "busy" || agent.active) {
        return t(I18n, "worktree.agentActive", undefined, "Running");
    }
    if (agent.status === "error") {
        return t(I18n, "worktree.agentError", undefined, "Error");
    }
    return t(I18n, "worktree.agentIdle", undefined, "Done");
}

function formatElapsed(ms, I18n) {
    if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return "";
    const totalSec = Math.floor(ms / 1000);
    if (totalSec < 60) {
        const dur = `${totalSec}s`;
        return t(I18n, "inspector.elapsed", { duration: dur }, `Elapsed ${dur}`);
    }
    const min = Math.floor(totalSec / 60);
    const sec = totalSec % 60;
    const dur = min < 60 ? `${min}m ${sec}s` : `${Math.floor(min / 60)}h ${min % 60}m`;
    return t(I18n, "inspector.elapsed", { duration: dur }, `Elapsed ${dur}`);
}

function fileBadgeVariant(status) {
    if (status === "A") return "success";
    if (status === "D") return "danger";
    if (status === "R") return "accent";
    return "neutral";
}

function fileBaseName(path) {
    if (typeof path !== "string" || path === "") return "";
    const parts = path.split(/[\\/]+/).filter(Boolean);
    return parts.length > 0 ? parts[parts.length - 1] : path;
}

// Popover content shown on hover/click of a commit row's Worktree agent chip.
function renderHoverPopover(wtModel, commit, I18n, handlers) {
    if (!wtModel || !commit) return null;
    const h = handlers || {};
    const agents = Array.isArray(wtModel.agents) ? wtModel.agents : [];
    const shown = agents.slice(0, MAX_POPOVER_AGENTS);

    const children = [
        ui.row({ key: `git-graph-pop-head-${commit.hash}`, w: "full", gap: 6, align: "center" }, [
            ui.icon("outline-worktree", { key: `git-graph-pop-icon-${commit.hash}`, size: 14, color: "icon-weak", shrink: false }),
            ui.text(wtModel.name || "", STYLE_TITLE, { key: `git-graph-pop-name-${commit.hash}` }),
            ui.badge({
                key: `git-graph-pop-status-${commit.hash}`,
                text: wtModel.statusText || wtModel.status,
                variant: statusBadgeVariant(wtModel.status),
            }),
        ]),
        ui.text(wtModel.summary || commit.subject || "", STYLE_BODY_ONE_LINE, {
            key: `git-graph-pop-summary-${commit.hash}`,
        }),
    ];

    if (wtModel.dirtyText) {
        children.push(
            ui.text(wtModel.dirtyText, STYLE_META, {
                key: `git-graph-pop-dirty-${commit.hash}`,
            })
        );
    }

    if (shown.length > 0) {
        children.push(ui.divider({ key: `git-graph-pop-div-${commit.hash}`, color: "border-weak", shrink: false }));
        for (const agent of shown) {
            const agentTitle = agent.title || agent.id;
            const statusText = agentStatusLabel(agent, I18n);
            const rowChildren = [
                ui.box({
                    key: `git-graph-pop-dot-${agent.id}`,
                    w: 6,
                    h: 6,
                    radius: 3,
                    fill: agentDotColor(agent),
                    shrink: false,
                }),
            ];
            if (agent.role) {
                rowChildren.push(
                    ui.badge({
                        key: `git-graph-pop-role-${agent.id}`,
                        text: agent.role,
                        variant: "subtle",
                    })
                );
            }
            rowChildren.push(
                ui.text(agentTitle, STYLE_BODY_ONE_LINE, {
                    key: `git-graph-pop-title-${agent.id}`,
                    grow: 1,
                }),
                ui.text(statusText, STYLE_META, {
                    key: `git-graph-pop-state-${agent.id}`,
                    color: agent.active ? "status-warning" : "text-weaker",
                    shrink: false,
                })
            );
            children.push(
                ui.row(
                    STYLE_POPOVER_ROW,
                    {
                        key: `git-graph-pop-agent-${agent.id}`,
                        role: "button",
                        label: `${agentTitle} · ${statusText}`,
                        onPress: () => {
                            if (typeof h.onSelectAgent === "function") {
                                h.onSelectAgent(commit.hash, agent.id, agent.updated || agent.created || 0);
                            }
                        },
                    },
                    rowChildren
                )
            );
        }
        if (agents.length > shown.length) {
            const remaining = agents.length - shown.length;
            children.push(
                ui.text(
                    t(I18n, "popover.moreAgents", { count: remaining }, `+${remaining} more`),
                    STYLE_HINT,
                    { key: `git-graph-pop-more-${commit.hash}` }
                )
            );
        }
    } else {
        children.push(
            ui.text(t(I18n, "worktree.noAgents", undefined, "No attached subagents"), STYLE_HINT, {
                key: `git-graph-pop-empty-${commit.hash}`,
            })
        );
    }

    return ui.col(STYLE_POPOVER, { key: `git-graph-popover-${commit.hash}` }, children);
}

function renderWorktreeCard(wtModel, I18n, handlers) {
    const canReview = Boolean(wtModel.reviewSessionId);
    const reviewHelp = canReview
        ? t(I18n, "inspector.openReviewHelp", undefined, "Inspect uncommitted changes in Review")
        : t(I18n, "inspector.openReviewDisabled", undefined, "No session attached to this worktree");
    const dirtyLabel = wtModel.dirtyText || t(I18n, "worktree.clean", undefined, "Working tree clean");

    return ui.col(STYLE_WT_CARD, { key: "git-graph-wt-card" }, [
        ui.row({ key: "git-graph-wt-card-head", w: "full", gap: 6, align: "center" }, [
            ui.icon("outline-worktree", { key: "git-graph-wt-card-icon", size: 14, color: "icon-weak", shrink: false }),
            ui.text(wtModel.name || "", STYLE_TITLE, { key: "git-graph-wt-card-name" }),
            ui.badge({
                key: "git-graph-wt-card-badge",
                text: wtModel.statusText || wtModel.status,
                variant: statusBadgeVariant(wtModel.status),
            }),
        ]),
        ui.text(wtModel.summary || "", STYLE_BODY_STRONG, { key: "git-graph-wt-card-summary" }),
        wtModel.outcome ? ui.text(wtModel.outcome, STYLE_META_WRAP, { key: "git-graph-wt-card-outcome" }) : null,
        ui.row({ key: "git-graph-wt-card-actions", w: "full", gap: 8, align: "center", wrap: true }, [
            ui.text(dirtyLabel, STYLE_META, { key: "git-graph-wt-card-dirty", grow: 1 }),
            ui.button({
                key: "git-graph-open-review",
                text: t(I18n, "inspector.openReview", undefined, "Open in Review"),
                icon: "review",
                variant: "neutral",
                size: "small",
                disabled: !canReview,
                help: reviewHelp,
                onPress: () => {
                    if (canReview && typeof handlers.onOpenReview === "function") {
                        handlers.onOpenReview(wtModel.reviewSessionId);
                    }
                },
            }),
        ]),
    ]);
}

function renderSubagentRow(agent, expanded, detail, I18n, handlers) {
    const title = agent.title || agent.id;
    const statusText = agentStatusLabel(agent, I18n);
    const headerChildren = [
        ui.icon(expanded ? "chevron-down" : "chevron-right", {
            key: `git-graph-agent-chev-${agent.id}`,
            size: 12,
            color: "icon-weak",
            shrink: false,
        }),
        ui.box({
            key: `git-graph-agent-dot-${agent.id}`,
            w: 6,
            h: 6,
            radius: 3,
            fill: agentDotColor(agent),
            shrink: false,
        }),
    ];
    if (agent.role) {
        headerChildren.push(
            ui.badge({
                key: `git-graph-agent-role-${agent.id}`,
                text: agent.role,
                variant: "subtle",
            })
        );
    }
    headerChildren.push(
        ui.text(title, STYLE_BODY_ONE_LINE, { key: `git-graph-agent-title-${agent.id}`, grow: 1 }),
        ui.text(statusText, STYLE_META, {
            key: `git-graph-agent-state-${agent.id}`,
            color: agent.active ? "status-warning" : "text-weaker",
            shrink: false,
        })
    );

    const children = [
        ui.row(
            STYLE_AGENT_HEADER,
            {
                key: `git-graph-agent-head-${agent.id}`,
                role: "button",
                label: `${title} · ${statusText}`,
                onPress: () => {
                    if (typeof handlers.onToggleAgent === "function") {
                        handlers.onToggleAgent(agent.id, agent.updated || agent.created || 0);
                    }
                },
            },
            headerChildren
        ),
    ];

    if (expanded) {
        const detailNodes = [];
        const status = detail ? detail.status : "idle";
        if (status === "loading") {
            detailNodes.push(
                ui.text(t(I18n, "inspector.agentLoading", undefined, "Loading activity…"), STYLE_META_WRAP, {
                    key: `git-graph-agent-loading-${agent.id}`,
                })
            );
        } else if (status === "error") {
            detailNodes.push(
                ui.text(
                    detail.error || t(I18n, "inspector.agentError", undefined, "Couldn't load activity"),
                    STYLE_META_WRAP,
                    { key: `git-graph-agent-err-${agent.id}`, color: "status-danger" }
                )
            );
        }

        const activityText = (detail && detail.activity) || (detail && detail.prompt) || title;
        if (activityText) {
            detailNodes.push(
                ui.text(activityText, STYLE_BODY, {
                    key: `git-graph-agent-activity-${agent.id}`,
                })
            );
        }

        const touchedFiles = detail && Array.isArray(detail.touchedFiles) ? detail.touchedFiles : [];
        if (touchedFiles.length > 0) {
            const shownChips = touchedFiles.slice(0, MAX_TOUCHED_CHIPS).map((tf, index) => {
                const stats = tf.added > 0 || tf.removed > 0 ? `+${tf.added}/-${tf.removed}` : "";
                const chipChildren = [
                    ui.icon("file-document", {
                        key: `git-graph-agent-file-icon-${agent.id}-${index}`,
                        size: 11,
                        color: "icon-weak",
                        shrink: false,
                    }),
                    ui.text(fileBaseName(tf.path), STYLE_META, {
                        key: `git-graph-agent-file-name-${agent.id}-${index}`,
                        color: "text-base",
                        dir: "ltr",
                    }),
                ];
                if (stats) {
                    chipChildren.push(
                        ui.text(stats, STYLE_STATS, {
                            key: `git-graph-agent-file-stats-${agent.id}-${index}`,
                        })
                    );
                }
                return ui.row(
                    STYLE_CHIP,
                    {
                        key: `git-graph-agent-file-${agent.id}-${index}`,
                        help: tf.path,
                    },
                    chipChildren
                );
            });
            if (touchedFiles.length > shownChips.length) {
                shownChips.push(
                    ui.text(`+${touchedFiles.length - shownChips.length}`, STYLE_HASH, {
                        key: `git-graph-agent-file-more-${agent.id}`,
                    })
                );
            }
            detailNodes.push(
                ui.row(
                    {
                        key: `git-graph-agent-files-${agent.id}`,
                        w: "full",
                        gap: 4,
                        wrap: true,
                        align: "center",
                    },
                    shownChips
                )
            );
        }

        const elapsedMs = (detail && typeof detail.elapsedMs === "number" ? detail.elapsedMs : null) ?? agent.elapsedMs;
        const elapsedText = formatElapsed(elapsedMs, I18n);
        detailNodes.push(
            ui.row({ key: `git-graph-agent-footer-${agent.id}`, w: "full", gap: 6, align: "center" }, [
                elapsedText
                    ? ui.text(elapsedText, STYLE_META, { key: `git-graph-agent-elapsed-${agent.id}`, grow: 1 })
                    : ui.spacer({ key: `git-graph-agent-spacer-${agent.id}` }),
                ui.button({
                    key: `git-graph-agent-open-${agent.id}`,
                    text: t(I18n, "inspector.openSession", undefined, "Open session →"),
                    variant: "ghost",
                    size: "small",
                    onPress: () => {
                        if (typeof handlers.onOpenSession === "function") {
                            handlers.onOpenSession(agent.id);
                        }
                    },
                }),
            ])
        );

        children.push(ui.col(STYLE_AGENT_DETAIL, { key: `git-graph-agent-detail-${agent.id}` }, detailNodes));
    }

    return ui.col(STYLE_AGENT_CARD, { key: `git-graph-agent-card-${agent.id}` }, children);
}

function renderSubagentsSection(wtModel, state, I18n, handlers) {
    if (!wtModel) return null;
    const agents = Array.isArray(wtModel.agents) ? wtModel.agents : [];
    const expandedMap = state.expandedAgentIds || {};
    const body =
        agents.length === 0
            ? [ui.text(t(I18n, "worktree.noAgents", undefined, "No attached subagents"), STYLE_HINT, { key: "git-graph-agents-empty" })]
            : agents.map((agent) => {
                  const expanded = Boolean(expandedMap[agent.id]);
                  const detail = expanded && typeof handlers.getAgentDetail === "function" ? handlers.getAgentDetail(agent.id) : null;
                  return renderSubagentRow(agent, expanded, detail, I18n, handlers);
              });

    return ui.collapsible(
        {
            key: "git-graph-agents-fold",
            title: t(I18n, "inspector.subagents", undefined, "Subagents"),
            open: Boolean(state.agentsFoldOpen),
            icon: "task",
            badge: String(agents.length),
            arrow: "start",
            ghost: true,
            size: "small",
            w: "full",
            minW: 0,
            onToggle: (ev) => {
                if (typeof handlers.onToggleAgentsFold === "function") {
                    handlers.onToggleAgentsFold(Boolean(ev && ev.open));
                }
            },
        },
        [ui.col(STYLE_SECTION, { key: "git-graph-agents-list" }, body)]
    );
}

function renderDiffPreview(commit, activeFile, state, I18n, handlers) {
    if (!activeFile) return null;
    const hasPatch = typeof activeFile.patch === "string" && activeFile.patch !== "";
    const diffMode = state.diffMode === "split" ? "split" : "unified";
    const diffDoc =
        hasPatch && typeof handlers.getDiffDocument === "function"
            ? handlers.getDiffDocument(commit.hash, activeFile.path, activeFile.patch)
            : null;

    const headerChildren = [
        ui.icon("file-document", { key: "git-graph-diff-icon", size: 13, color: "icon-weak", shrink: false }),
        ui.text(activeFile.path, STYLE_BODY_ONE_LINE, {
            key: "git-graph-diff-path",
            color: "text-strong",
            grow: 1,
            dir: "ltr",
        }),
    ];
    if (diffDoc) {
        headerChildren.push(
            ui.button({
                key: "git-graph-diff-mode",
                text:
                    diffMode === "split"
                        ? t(I18n, "inspector.diffModeSplit", undefined, "Split")
                        : t(I18n, "inspector.diffModeUnified", undefined, "Unified"),
                icon: diffMode === "split" ? "review-split" : "review-unified",
                variant: "ghost",
                size: "small",
                onPress: () => {
                    if (typeof handlers.onToggleDiffMode === "function") {
                        handlers.onToggleDiffMode();
                    }
                },
            })
        );
    }
    headerChildren.push(
        ui.iconButton({
            key: "git-graph-diff-close",
            icon: "close",
            variant: "ghost",
            size: "small",
            label: t(I18n, "inspector.closeDiff", undefined, "Close diff"),
            help: t(I18n, "inspector.closeDiff", undefined, "Close diff"),
            onPress: () => {
                if (typeof handlers.onCloseDiff === "function") {
                    handlers.onCloseDiff();
                }
            },
        })
    );

    const children = [ui.row({ key: "git-graph-diff-head", w: "full", gap: 6, align: "center" }, headerChildren)];
    if (diffDoc) {
        children.push(
            ui.diffView({
                key: `git-graph-diff-view-${commit.hash}-${activeFile.path}-${diffMode}`,
                diff: diffDoc,
                mode: diffMode,
                file: activeFile.path,
                w: "full",
                h: 220,
                minH: 140,
            })
        );
    } else {
        children.push(
            ui.row(STYLE_TRUNCATED_BOX, { key: "git-graph-diff-truncated" }, [
                ui.icon("warning", { key: "git-graph-diff-trunc-icon", size: 14, color: "status-warning", shrink: false }),
                ui.col({ key: "git-graph-diff-trunc-text", grow: 1, minW: 0, gap: 2 }, [
                    ui.text(t(I18n, "inspector.patchTruncated", undefined, "Patch truncated"), STYLE_BODY_STRONG, {
                        key: "git-graph-diff-trunc-title",
                        color: "status-warning",
                    }),
                    ui.text(
                        t(
                            I18n,
                            "inspector.patchTruncatedDetail",
                            undefined,
                            "Diff preview is omitted because this commit patch exceeds the size limit."
                        ),
                        STYLE_META_WRAP,
                        { key: "git-graph-diff-trunc-desc" }
                    ),
                ]),
            ])
        );
    }

    return ui.col(STYLE_DIFF_BOX, { key: "git-graph-diff-preview" }, children);
}

function renderFilesSection(commit, state, I18n, handlers) {
    const commitState = typeof handlers.getCommitDetail === "function" ? handlers.getCommitDetail(commit.hash) : null;
    const files = commitState && commitState.detail && Array.isArray(commitState.detail.files) ? commitState.detail.files : [];
    const badge = commitState && commitState.status === "ready" ? String(files.length) : undefined;
    const body = [];

    if (!commitState || commitState.status === "loading" || commitState.status === "idle") {
        body.push(
            ui.text(t(I18n, "inspector.filesLoading", undefined, "Loading changed files…"), STYLE_META_WRAP, {
                key: "git-graph-files-loading",
            })
        );
    } else if (commitState.status === "error") {
        body.push(
            ui.row({ key: "git-graph-files-error-row", w: "full", gap: 6, align: "center" }, [
                ui.text(
                    commitState.error || t(I18n, "inspector.filesError", undefined, "Couldn't load commit details"),
                    STYLE_META_WRAP,
                    { key: "git-graph-files-error-text", color: "status-danger", grow: 1 }
                ),
                ui.button({
                    key: "git-graph-files-retry",
                    text: t(I18n, "status.retry", undefined, "Try again"),
                    variant: "ghost",
                    size: "small",
                    onPress: () => {
                        if (typeof handlers.onRetryCommit === "function") {
                            handlers.onRetryCommit(commit.hash);
                        }
                    },
                }),
            ])
        );
    } else if (files.length === 0) {
        body.push(
            ui.text(t(I18n, "inspector.noFiles", undefined, "No changed files in this commit"), STYLE_HINT, {
                key: "git-graph-files-empty",
            })
        );
    } else {
        for (let i = 0; i < files.length; i++) {
            const file = files[i];
            if (!file || typeof file.path !== "string") continue;
            const selected = state.activeDiffFile === file.path;
            body.push(
                ui.row(
                    STYLE_FILE_ROW,
                    {
                        key: `git-graph-file-${i}`,
                        selected,
                        role: "button",
                        label: file.path,
                        onPress: () => {
                            if (typeof handlers.onSelectDiffFile === "function") {
                                handlers.onSelectDiffFile(commit.hash, file.path);
                            }
                        },
                    },
                    [
                        ui.badge({
                            key: `git-graph-file-status-${i}`,
                            text: file.status || "M",
                            variant: fileBadgeVariant(file.status),
                            mono: true,
                        }),
                        ui.text(file.path, STYLE_BODY_ONE_LINE, {
                            key: `git-graph-file-path-${i}`,
                            grow: 1,
                            dir: "ltr",
                        }),
                        ui.text(`+${file.additions || 0} / -${file.deletions || 0}`, STYLE_STATS, {
                            key: `git-graph-file-stats-${i}`,
                        }),
                    ]
                )
            );
        }

        const activeFile = state.activeDiffFile ? files.find((f) => f && f.path === state.activeDiffFile) || null : null;
        if (activeFile) {
            body.push(renderDiffPreview(commit, activeFile, state, I18n, handlers));
        }
    }

    const collapsibleProps = {
        key: "git-graph-files-fold",
        title: t(I18n, "inspector.changedFiles", undefined, "Changed files"),
        open: Boolean(state.filesFoldOpen),
        icon: "code-lines",
        arrow: "start",
        ghost: true,
        size: "small",
        w: "full",
        minW: 0,
        onToggle: (ev) => {
            if (typeof handlers.onToggleFilesFold === "function") {
                handlers.onToggleFilesFold(Boolean(ev && ev.open));
            }
        },
    };
    if (badge !== undefined) collapsibleProps.badge = badge;

    return ui.collapsible(collapsibleProps, [ui.col(STYLE_SECTION, { key: "git-graph-files-list" }, body)]);
}

function renderInspector(commit, wtModel, state, I18n, handlers) {
    if (!state || !state.inspectorOpen || !commit) return null;
    const h = handlers || {};
    const meta = [ui.text(commit.shortHash || "", STYLE_HASH, { key: "git-graph-inspector-hash" })];
    if (typeof commit.authorName === "string" && commit.authorName !== "") {
        meta.push(ui.text(commit.authorName, STYLE_META, { key: "git-graph-inspector-author" }));
    }
    if (typeof commit.timestamp === "number" && commit.timestamp > 0 && I18n && typeof I18n.Date === "function") {
        meta.push(ui.text(I18n.Date(commit.timestamp * 1000, "monthDayTime"), STYLE_META, { key: "git-graph-inspector-date" }));
    }

    const bodyChildren = [];
    if (wtModel) {
        bodyChildren.push(renderWorktreeCard(wtModel, I18n, h));
        const subagents = renderSubagentsSection(wtModel, state, I18n, h);
        if (subagents) bodyChildren.push(subagents);
    }
    bodyChildren.push(renderFilesSection(commit, state, I18n, h));

    return ui.col(STYLE_INSPECTOR_WRAP, { key: "git-graph-inspector" }, [
        ui.divider({ key: "git-graph-inspector-divider", color: "border-weak", shrink: false }),
        ui.col(STYLE_INSPECTOR_HEAD, { key: "git-graph-inspector-header" }, [
            ui.row({ key: "git-graph-inspector-head-row", w: "full", gap: 6, align: "center" }, [
                ui.icon("git-graph", { key: "git-graph-inspector-icon", size: 14, color: "icon-weak", shrink: false }),
                ui.text(commit.subject || commit.shortHash || "", STYLE_TITLE, { key: "git-graph-inspector-subject" }),
                ui.iconButton({
                    key: "git-graph-inspector-close",
                    icon: "close",
                    variant: "ghost",
                    size: "small",
                    label: t(I18n, "inspector.close", undefined, "Close details"),
                    help: t(I18n, "inspector.close", undefined, "Close details"),
                    onPress: () => {
                        if (typeof h.onClose === "function") h.onClose();
                    },
                }),
            ]),
            ui.row({ key: "git-graph-inspector-meta", w: "full", gap: 8, align: "center", wrap: true }, meta),
        ]),
        ui.col(STYLE_INSPECTOR_BODY, { key: "git-graph-inspector-body" }, bodyChildren),
    ]);
}

module.exports = {
    renderHoverPopover,
    renderInspector,
};
