# MYOC patch for procwatch 0.1.0

The source comes from [Rune's `crates/procwatch`](https://github.com/anomalyco/rune/tree/591bc516d500b169855c176a50eab40f38c11dec/crates/procwatch)
at `591bc516d500b169855c176a50eab40f38c11dec`. The [MIT license](LICENSE) is from
the root of that revision. The desktop workspace patches Rune's Git source so
the app and all its Rune dependencies share the same allocator counters.

The Windows `alloc-sites` dump in `src/alloc/sites/os.rs` reads `alloc::heap()`
once. Its `heap <live> <peak>` line includes pending shard deltas even after
threads exit and uses the peak refreshed by that snapshot. Without a counting
allocator the line remains `heap 0 0`. The allocation hooks are unchanged.

To reproduce the import, copy the crate's production `src` files and Rune's
`LICENSE` from that revision. Omit the test files, inline tests, doctests and
test-only items, keeping the platform conditions in mixed `cfg` attributes.
Use Rune's edition, license, Unix `libc` requirement and deny/warn lint settings
directly in the crate manifest and omit the test target and dev dependency.
Apply the Windows dump change above.

When the desktop Rune pin includes an equivalent upstream fix, remove the
`procwatch` entry from `[patch."https://github.com/anomalyco/rune"]` and delete
the table if empty. Delete `vendor/procwatch`, refresh the lockfile from
`packages/desktop` with `cargo tree -i procwatch -p opencode-desktop --features alloc-sites`,
and confirm that a single Git package at the new pin serves every path. Rebuild
the Windows desktop with `alloc-sites` enabled.
