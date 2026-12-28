//! Out-of-process `--apply-update` (and Linux `--install-linux` / `--uninstall-linux`)
//! dispatch delegating directly to `rune_update::apply::run_if_asked_with`.

use std::path::PathBuf;

use rune_update::apply::ApplyHostConfig;

#[cfg(windows)]
pub fn run_if_asked_with(
    data_dir: impl FnOnce() -> Option<PathBuf>,
    product: impl FnOnce() -> win_install::Product + 'static,
) {
    // Rune's generic Windows CLI also handles --uninstall and sweeps all matching
    // siblings. MYOC uses its own Setup and the desktop's guarded uninstall entry.
    if crate::build_channel() == "stable"
        && crate::build_info().product_name == "MYOC"
        && !std::env::args_os()
            .nth(1)
            .is_some_and(|arg| arg == "--apply-update")
    {
        return;
    }
    let cfg = ApplyHostConfig::new(data_dir)
        .with_windows(move || crate::windows::supervisor_config(&product()));
    rune_update::apply::run_if_asked_with(cfg);
}

#[cfg(target_os = "macos")]
pub fn run_if_asked_with(data_dir: impl FnOnce() -> Option<PathBuf>) {
    let cfg = ApplyHostConfig::new(data_dir).with_macos(crate::config_os::macos_supervisor_options);
    rune_update::apply::run_if_asked_with(cfg);
}

#[cfg(target_os = "linux")]
pub fn run_if_asked_with(data_dir: impl FnOnce() -> Option<PathBuf>) {
    let cfg = ApplyHostConfig::new(data_dir).with_linux(crate::config_os::linux_apply_config);
    rune_update::apply::run_if_asked_with(cfg);
}
