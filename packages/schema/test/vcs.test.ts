import { expect, test } from "bun:test"
import { Schema } from "effect"
import { Vcs } from "../src/vcs.js"

test("review base preserves its stable identity and local provenance", () => {
  expect(Vcs.Base.ast.annotations?.identifier).toBe("Vcs.Base")
  const base = { name: "release", ref: "refs/heads/release" }
  for (const source of ["reflog", "default"] as const) {
    expect(Schema.encodeSync(Vcs.Base)(Schema.decodeUnknownSync(Vcs.Base)({ ...base, source }))).toEqual({
      ...base,
      source,
    })
  }
  expect(() => Schema.decodeUnknownSync(Vcs.Base)({ ...base, source: "configured" })).toThrow()
  expect(() => Schema.decodeUnknownSync(Vcs.Base)({ ...base, source: "worktree" })).toThrow()
})

test("review modes preserve shipped working and combined branch names", () => {
  for (const mode of ["working", "branch", "committed"] as const) {
    expect(Schema.decodeUnknownSync(Vcs.Mode)(mode)).toBe(mode)
  }
  expect(() => Schema.decodeUnknownSync(Vcs.Mode)("unknown")).toThrow()
})

test("commit log decodes optional fields and omits undefined keys on encode", () => {
  const commit = {
    hash: "a".repeat(40),
    shortHash: "aaaaaaa",
    parents: ["b".repeat(40)],
    subject: "feat: graph",
    authorName: "Ada",
    authorEmail: "ada@example.com",
    timestamp: 1_700_000_000,
    refs: [{ name: "main", kind: "head" as const }],
  }
  const worktree = {
    directory: "/repo",
    isMain: true,
    dirtyCount: 0,
    additions: 0,
    deletions: 0,
  }
  const withoutCursor = Schema.decodeUnknownSync(Vcs.CommitLog)({
    commits: [commit],
    worktrees: [worktree],
  })
  expect(withoutCursor).toEqual({ commits: [commit], worktrees: [worktree] })
  expect(Schema.encodeSync(Vcs.CommitLog)(withoutCursor)).toEqual({
    commits: [commit],
    worktrees: [worktree],
  })
  expect("nextCursor" in (Schema.encodeSync(Vcs.CommitLog)(withoutCursor) as object)).toBe(false)
  expect("branch" in (Schema.encodeSync(Vcs.CommitLog)(withoutCursor).worktrees[0] as object)).toBe(false)
  expect("head" in (Schema.encodeSync(Vcs.CommitLog)(withoutCursor).worktrees[0] as object)).toBe(false)

  const withCursor = Schema.decodeUnknownSync(Vcs.CommitLog)({
    commits: [commit],
    worktrees: [{ ...worktree, branch: "main", head: "a".repeat(40) }],
    nextCursor: "cursor-1",
  })
  expect(Schema.encodeSync(Vcs.CommitLog)(withCursor)).toEqual({
    commits: [commit],
    worktrees: [{ ...worktree, branch: "main", head: "a".repeat(40) }],
    nextCursor: "cursor-1",
  })
})

test("commit detail decodes optional body and patch and omits undefined keys on encode", () => {
  const detail = {
    hash: "a".repeat(40),
    parents: ["b".repeat(40)],
    subject: "feat: graph",
    authorName: "Ada",
    timestamp: 1_700_000_000,
    files: [{ path: "src/a.ts", status: "A" as const, additions: 3, deletions: 0 }],
  }
  const decoded = Schema.decodeUnknownSync(Vcs.CommitDetail)(detail)
  expect(decoded).toEqual(detail)
  const encoded = Schema.encodeSync(Vcs.CommitDetail)(decoded)
  expect(encoded).toEqual(detail)
  expect("body" in (encoded as object)).toBe(false)
  expect("patch" in (encoded.files[0] as object)).toBe(false)

  const full = {
    ...detail,
    body: "details",
    files: [
      { path: "src/a.ts", status: "M" as const, additions: 3, deletions: 1, patch: "@@ -1 +1 @@" },
      { path: "src/b.ts", status: "R" as const, additions: 0, deletions: 0 },
    ],
  }
  expect(Schema.encodeSync(Vcs.CommitDetail)(Schema.decodeUnknownSync(Vcs.CommitDetail)(full))).toEqual(full)
})

test("commit graph schemas expose unique stable identifiers", () => {
  const schemas = {
    CommitRef: Vcs.CommitRef,
    CommitSummary: Vcs.CommitSummary,
    WorktreeHead: Vcs.WorktreeHead,
    CommitLog: Vcs.CommitLog,
    CommitFile: Vcs.CommitFile,
    CommitDetail: Vcs.CommitDetail,
  }
  const identifiers = Object.entries(schemas).map(([name, schema]) => {
    const identifier = schema.ast.annotations?.identifier
    expect(identifier).toBe(`Vcs.${name}`)
    return identifier
  })
  expect(new Set(identifiers).size).toBe(identifiers.length)
})
