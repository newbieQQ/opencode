//! Windows publisher constant (checked by release verification) and thin `rune_update::windows`
//! supervisor configuration builder.

/// Who signs every program and library of a release: the signing certificate's subject name as
/// `CertGetNameStringW` reads it (`CERT_NAME_SIMPLE_DISPLAY_TYPE`: the CN). The release
/// workflow's `verify-windows` job reads it from here.
pub const EXPECTED_PUBLISHER: &str = "Anomaly Innovations, Inc https://anoma.ly/";

#[cfg(windows)]
pub use authenticode::ACCEPTED_PUBLISHERS;

#[cfg(windows)]
pub(crate) const POLICY_KEY: &str = r"SOFTWARE\Policies\Anomaly\OpenCode";

#[cfg(windows)]
pub(crate) fn supervisor_config(
    product: &win_install::Product,
) -> rune_update::windows::supervisor::SupervisorConfig {
    // `--apply-update` exits before `storage::start()`, so pass `store: None` instead of an
    // unconfigured `OpenCodeUpdateStore`.
    let refresh_product = product.clone();
    rune_update::windows::supervisor::SupervisorConfig {
        companion_dll: Some(win_install::DLL.to_owned()),
        product: Some(product.to_spec()),
        registry_base: None,
        on_post_publish_refresh: Some(std::sync::Arc::new(move |root: &std::path::Path| {
            let registered =
                win_install::registered_product_for_root(&refresh_product, root).is_some();
            win_install::refresh(&refresh_product, root)?;
            Ok(registered)
        })),
        store: None,
        exit_wait_ms: None,
        ready_timeout: None,
    }
}
