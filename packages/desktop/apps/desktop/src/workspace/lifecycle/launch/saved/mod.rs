//! What a launch draws from the app's saved state before its server answers, each kept in the
//! boot record so the first frame has it with no file read of its own: the session list, the
//! models' names and the scroll bars' gutters; and the tab a restored subagent's page belongs to.

pub mod catalog;
pub mod gutters;
pub mod list;
pub mod page_tab;

/// Keeps the first screen (each server's session list, the app's own server's picker catalog, the
/// gutters) for the next launch.
pub(crate) fn save(s: &mut crate::App) {
    for key in s.checkout.keys() {
        let _ = crate::servers::runtime::with_server_no_snap(s, &key, |s| {
            list::save(s);
            catalog::save(s);
        });
    }
    gutters::save(s);
}

/// Stable `(storage_key, server_id)` pair for `saved_list` / `saved_catalog`:
/// - Managed native sidecar (`!wasm32 && !has_explicit_server()`): uses the unhashed key and
///   `"sidecar:local"` so Frame-0 restore hits before an ephemeral port is discovered.
/// - Browser (`wasm32`) and explicit `--server` / `OPENCODE_SERVER_URL`: namespaces the key by
///   the 64-bit FNV-1a hash of canonical `server_base` so switching A -> B -> A retains both caches.
pub(super) fn scope(server_base: &str, base_key: &str) -> (String, String) {
    if !sidecar_uses_address() {
        return (base_key.to_owned(), "sidecar:local".to_owned());
    }
    hashed(server_base, base_key)
}

/// The managed service's ephemeral port must not become part of a persisted key.
pub(crate) fn sidecar_uses_address() -> bool {
    cfg!(target_arch = "wasm32") || crate::servers::has_explicit_server()
}

/// `base_key` namespaced by `server`: the canonical address of an explicit server, or the key of
/// one the app added.
fn hashed(server: &str, base_key: &str) -> (String, String) {
    let hash = server_hash(server);
    (format!("{base_key}.{hash:016x}"), server.trim_end_matches('/').to_owned())
}

pub(crate) fn server_hash(server: &str) -> u64 {
    crate::windows::fnv1a_64(server.trim_end_matches('/').as_bytes())
}
