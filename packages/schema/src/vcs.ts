export * as Vcs from "./vcs.js"

import { Schema } from "effect"
import { NonNegativeInt, optional } from "./schema.js"

export const Branch = Schema.Struct({
  current: optional(Schema.String),
  default: optional(Schema.String),
}).annotate({ identifier: "Vcs.Branch" })
export interface Branch extends Schema.Schema.Type<typeof Branch> {}

export const Info = Schema.Struct({
  provider: optional(Schema.String),
  branch: Branch,
}).annotate({ identifier: "Vcs.Info" })
export interface Info extends Schema.Schema.Type<typeof Info> {}

export const BranchList = Schema.Array(Schema.String).annotate({ identifier: "Vcs.BranchList" })
export type BranchList = typeof BranchList.Type

export const Base = Schema.Struct({
  name: Schema.String,
  ref: Schema.String,
  source: Schema.Literals(["reflog", "default"]),
}).annotate({ identifier: "Vcs.Base" })
export interface Base extends Schema.Schema.Type<typeof Base> {}

export const Mode = Schema.Literals(["working", "branch", "committed"]).annotate({ identifier: "Vcs.Mode" })
export type Mode = typeof Mode.Type

/** How a diff lists untracked files: one by one, or each untracked folder as one `dir/` entry. */
export const Untracked = Schema.Literals(["files", "folders"]).annotate({ identifier: "Vcs.Untracked" })
export type Untracked = typeof Untracked.Type

export const FileStatus = Schema.Struct({
  file: Schema.String,
  additions: NonNegativeInt,
  deletions: NonNegativeInt,
  status: Schema.Literals(["added", "deleted", "modified"]),
}).annotate({ identifier: "Vcs.FileStatus" })
export interface FileStatus extends Schema.Schema.Type<typeof FileStatus> {}

export const LogBranches = Schema.Literals(["all", "current", "local"]).annotate({
  identifier: "Vcs.LogBranches",
})
export type LogBranches = typeof LogBranches.Type

export const CommitRefKind = Schema.Literals(["head", "local", "remote", "tag"]).annotate({
  identifier: "Vcs.CommitRefKind",
})
export type CommitRefKind = typeof CommitRefKind.Type

export const CommitRef = Schema.Struct({
  name: Schema.String,
  kind: CommitRefKind,
}).annotate({ identifier: "Vcs.CommitRef" })
export interface CommitRef extends Schema.Schema.Type<typeof CommitRef> {}

export const CommitSummary = Schema.Struct({
  hash: Schema.String,
  shortHash: Schema.String,
  parents: Schema.Array(Schema.String),
  subject: Schema.String,
  authorName: Schema.String,
  authorEmail: Schema.String,
  timestamp: Schema.Number,
  refs: Schema.Array(CommitRef),
}).annotate({ identifier: "Vcs.CommitSummary" })
export interface CommitSummary extends Schema.Schema.Type<typeof CommitSummary> {}

export const WorktreeHead = Schema.Struct({
  directory: Schema.String,
  branch: optional(Schema.String),
  head: optional(Schema.String),
  isMain: Schema.Boolean,
  dirtyCount: NonNegativeInt,
  additions: NonNegativeInt,
  deletions: NonNegativeInt,
}).annotate({ identifier: "Vcs.WorktreeHead" })
export interface WorktreeHead extends Schema.Schema.Type<typeof WorktreeHead> {}

export const CommitLog = Schema.Struct({
  commits: Schema.Array(CommitSummary),
  worktrees: Schema.Array(WorktreeHead),
  nextCursor: optional(Schema.String),
}).annotate({ identifier: "Vcs.CommitLog" })
export interface CommitLog extends Schema.Schema.Type<typeof CommitLog> {}

export const CommitFileStatus = Schema.Literals(["A", "M", "D", "R"]).annotate({
  identifier: "Vcs.CommitFileStatus",
})
export type CommitFileStatus = typeof CommitFileStatus.Type

export const CommitFile = Schema.Struct({
  path: Schema.String,
  status: CommitFileStatus,
  additions: NonNegativeInt,
  deletions: NonNegativeInt,
  patch: optional(Schema.String),
}).annotate({ identifier: "Vcs.CommitFile" })
export interface CommitFile extends Schema.Schema.Type<typeof CommitFile> {}

export const CommitDetail = Schema.Struct({
  hash: Schema.String,
  parents: Schema.Array(Schema.String),
  subject: Schema.String,
  body: optional(Schema.String),
  authorName: Schema.String,
  timestamp: Schema.Number,
  files: Schema.Array(CommitFile),
}).annotate({ identifier: "Vcs.CommitDetail" })
export interface CommitDetail extends Schema.Schema.Type<typeof CommitDetail> {}
