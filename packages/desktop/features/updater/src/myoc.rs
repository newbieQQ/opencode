//! Keep Rune's Windows transaction, recovery, progress and quit protocol. Authorize the
//! directory and signed catalog independently of Rune's Authenticode ownership policy.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use rune_update::machine::Target;
use rune_update::model::Checksum;
use rune_update::platform::{LastApplyFailure, Platform, Report};
use rune_update::store::UpdateStore;
use rune_update::trust::{SignatureMode, WindowsPublisherPolicy};
use rune_update::windows::{WindowsOptions, WindowsPlatform, bundle, receipt};
use win_install::myoc::{check_layout, check_root, check_siblings, lock_for_update, verify_stage};

use crate::config::{OpenCodeUpdateHooks, build_updater_config};
use crate::release::{Release, ReleaseFeed, TARGET, sequence};
use crate::store::OpenCodeUpdateStore;
use crate::transport::ReleaseTransport;

pub fn build_platform() -> Option<Arc<dyn Platform>> {
    let product = crate::windows_product()?;
    if !win_install::myoc::stable(&product) || crate::build_channel() != "stable" {
        return None;
    }
    sequence(crate::build_version())?;
    let Checksum::Sha256(key) =
        Checksum::from_hex_sha256(option_env!("MYOC_UPDATE_PUBLIC_KEY")?).ok()?
    else {
        return None;
    };
    let source = Arc::new(ReleaseTransport::new()?);
    let exe = std::env::current_exe().ok()?;
    if exe.file_name()?.to_str()? != win_install::EXE {
        return None;
    }
    let mut trust = build_updater_config().trust;
    trust.ed25519_public_keys = vec![key];
    trust.signature_mode = SignatureMode::Required;
    trust.enforce_monotonic_sequence = true;
    trust.windows_publisher = WindowsPublisherPolicy::Disabled;
    let feed = Arc::new(ReleaseFeed {
        source,
        trust,
        candidate: Mutex::default(),
    });
    let platform = MyocPlatform {
        root: exe.parent()?.to_owned(),
        product,
        inner: OnceLock::new(),
        feed,
        ready: Mutex::default(),
    };
    // Collect previous apply failures at startup when possible. A blocked folder must
    // remain retryable without constructing Rune's sweeping backend until it is safe.
    // On relaunch the supervisor holds the install lock until it sees our ready signal
    // and retires the old bundle. Only this background startup check can wait for it.
    let grace = if rune::handoff::resolve_ready_dir().is_some() {
        rune_update::config::DEFAULT_INITIAL_DELAY
    } else {
        Duration::ZERO
    };
    if platform.preflight(grace).is_ok() {
        platform.backend()?;
    }
    Some(crate::config_os::localized(Arc::new(platform)))
}

struct MyocPlatform {
    root: PathBuf,
    product: win_install::Product,
    inner: OnceLock<Option<Arc<WindowsPlatform>>>,
    feed: Arc<ReleaseFeed>,
    // Later checks may discover another candidate while the user defers this update.
    ready: Mutex<Option<Release>>,
}

const STALE: &str = "MYOC update files have changed. Check for updates again.";

// The worker only imports helper failures at startup. A locked or mixed directory must
// not prevent it from recording a crash before a retry in this same process.
fn pending_failure() -> Option<LastApplyFailure> {
    receipt::peek_apply_failure_info(
        &crate::updates_dir()?,
        crate::build_version(),
        None,
        Some(&OpenCodeUpdateHooks),
    )
}

fn download_receipt(pid: u32) -> Option<PathBuf> {
    Some(crate::updates_dir()?.join(format!("myoc-staging-{pid}")))
}

fn download_stamp(path: &Path, staging_name: &str) -> Option<String> {
    let name = path.file_name()?.to_str()?;
    // Bind the receipt to both the parent and the unpack directory's Windows file IDs.
    let ids = bundle::current_file_id(path.parent()?, name, None)?;
    Some(format!("{staging_name}\n{ids}"))
}

// Rune creates the unpack directory after our preflight and before the asset GET.
// A fast application exit while blocked on the network skips its directory guard.
pub(crate) fn record_download() -> Option<()> {
    let pid = std::process::id();
    let exe = std::env::current_exe().ok()?;
    let root = exe.parent()?;
    let prefix = format!(".{}.staging-{pid}-", root.file_name()?.to_str()?);
    let mut dirs = fs::read_dir(root.parent()?)
        .ok()?
        .flatten()
        .filter(|entry| {
            entry
                .file_name()
                .to_str()
                .and_then(|name| name.strip_prefix(&prefix))
                .is_some_and(|seq| seq.parse::<u64>().is_ok())
        });
    let path = dirs.next()?.path();
    if dirs.next().is_some() || !fs::symlink_metadata(&path).ok()?.is_dir() {
        return None;
    }
    let receipt = download_receipt(pid)?;
    fs::create_dir_all(receipt.parent()?).ok()?;
    let tmp = receipt.with_extension("tmp");
    let stamp = download_stamp(&path, path.file_name()?.to_str()?)?;
    fs::File::create_new(&tmp)
        .ok()?
        .write_all(stamp.as_bytes())
        .ok()?;
    fs::rename(tmp, receipt).ok()
}

fn recover_download(path: &Path, pid: u32, staging_name: &str) -> bool {
    let (Some(name), Some(receipt), Some(stamp)) = (
        path.file_name(),
        download_receipt(pid),
        download_stamp(path, staging_name),
    ) else {
        return false;
    };
    if fs::read_to_string(&receipt).as_deref().ok() != Some(stamp.as_str()) {
        return false;
    }
    // Empty is common while awaiting headers. Preserve partial data and any added files
    // outside Rune's sweep namespace without recursively deleting anything.
    let preserved = path.with_file_name(format!(".interrupted-{}", name.to_string_lossy()));
    if fs::remove_dir(path).is_err() && fs::rename(path, preserved).is_err() {
        return false;
    }
    fs::remove_file(receipt).ok();
    true
}

fn failed_stage_version(path: &Path) -> Option<String> {
    let staged = receipt::staged(&OpenCodeUpdateStore)?;
    // Once a blocked launch has imported the failure, Rune clears the helper receipt.
    let (version, digest) = match pending_failure() {
        Some(failure) => (failure.version, failure.digest?),
        None => {
            let failure = OpenCodeUpdateStore.load().ok()?.failed_apply?;
            (failure.version, failure.digest?)
        }
    };
    if version != staged.version
        || digest != staged.sha256
        || staged.channel.as_deref() != Some("stable")
    {
        return None;
    }
    let expected = staged.bundle.file_id.as_deref()?;
    let current = bundle::current_file_id(path, win_install::EXE, Some(win_install::DLL))?;
    // Either the forward swap or the rollback can move individual files. Only the
    // EXE and DLL IDs survive both operations. The caller verifies all file contents.
    let files = current.split_once('/')?.1;
    (files.contains('/') && expected.split_once('/')?.1 == files).then_some(staged.version)
}

impl MyocPlatform {
    fn preflight(&self, grace: Duration) -> Result<(), String> {
        check_layout(&self.product, &self.root, self.version())?;
        let _lock = lock_for_update(&self.root, grace)?;
        check_siblings(&self.root, failed_stage_version, recover_download)
    }

    fn backend(&self) -> Option<&WindowsPlatform> {
        self.inner
            .get_or_init(|| {
                let mut config = build_updater_config();
                config.trust = self.feed.trust.clone();
                WindowsPlatform::build(
                    &self.root.join(win_install::EXE),
                    config,
                    self.feed.clone(),
                    self.feed.source.clone(),
                    Some(Arc::new(OpenCodeUpdateStore)),
                    Some(Arc::new(OpenCodeUpdateHooks)),
                    WindowsOptions {
                        policy_key: Some(crate::windows::POLICY_KEY.to_owned()),
                        product: Some(self.product.to_spec()),
                        preferred_targets: vec![TARGET.to_owned()],
                        ..Default::default()
                    },
                )
            })
            .as_deref()
    }

    fn active(&self) -> Option<&WindowsPlatform> {
        self.inner.get()?.as_deref()
    }

    fn verify(&self, inner: &WindowsPlatform, release: &Release) -> Result<(), String> {
        let dir = inner.staged_dir().ok_or(STALE)?;
        if inner.staged_digest().as_deref() != Some(&release.archive)
            || dir.parent() != self.root.parent()
        {
            return Err(STALE.into());
        }
        if let Err(error) = verify_stage(&self.root, &dir, &release.version, &release.catalog) {
            // Keep a damaged stage out of both fast paths on retry. Preserve its contents.
            if let Some(name) = dir.file_name().and_then(|n| n.to_str()) {
                receipt::clear_stage_if_dir(&self.root, &OpenCodeUpdateStore, name);
                std::fs::rename(&dir, dir.with_file_name(format!(".invalid-{name}"))).ok();
            }
            return Err(error);
        }
        check_siblings(&self.root, failed_stage_version, recover_download)
    }

    fn hand_off(&self, restart: bool, click: Option<u64>) -> Result<(), String> {
        let release = self.ready.lock().map_err(|_| STALE)?.clone().ok_or(STALE)?;
        let inner = self.active().ok_or(STALE)?;
        let _lock = lock_for_update(&self.root, Duration::ZERO)?;
        if let Err(error) = check_root(&self.product, &self.root, self.version())
            .and_then(|()| self.verify(inner, &release))
        {
            *self.ready.lock().map_err(|_| STALE)? = None;
            return Err(error);
        }
        if restart {
            return inner.install_with_click_epoch_us(click);
        }
        inner.hand_off_child(false).map(|_| ())
    }
}

impl Platform for MyocPlatform {
    fn version(&self) -> &str {
        crate::build_version()
    }

    fn check(&self) -> Result<Option<Target>, String> {
        self.preflight(Duration::ZERO)?;
        match self.backend().ok_or(STALE)?.check()? {
            Some(Target::External { .. }) => Err("MYOC requires an in-app update".into()),
            result => Ok(result),
        }
    }

    fn stage(&self, report: Report<'_>) -> Result<(), String> {
        let release = self
            .feed
            .candidate
            .lock()
            .map_err(|_| STALE)?
            .clone()
            .ok_or(STALE)?;
        let inner = self.active().ok_or(STALE)?;
        if inner.pending_version_digest()
            != Some((release.version.clone(), Some(release.archive.clone())))
        {
            return Err(STALE.into());
        }
        // Rune skips crashed builds on scheduled checks only. A manual check after a
        // rollback must not offer the same broken release for another restart.
        if OpenCodeUpdateStore
            .load()
            .map_err(|e| e.to_string())?
            .is_quarantined(&release.version, Some(&release.archive))
        {
            return Err(format!(
                "MYOC {} failed to start. Keep using this version until a newer update is available.",
                release.version
            ));
        }
        self.preflight(Duration::ZERO)?;
        let result = inner.stage(report);
        if let Some(receipt) = download_receipt(std::process::id()) {
            fs::remove_file(receipt).ok();
        }
        result?;
        check_layout(&self.product, &self.root, self.version())?;
        self.verify(inner, &release)?;
        *self.ready.lock().map_err(|_| STALE)? = Some(release);
        Ok(())
    }

    fn install(&self) -> Result<(), String> {
        self.hand_off(true, None)
    }
    fn install_with_click_epoch_us(&self, click: Option<u64>) -> Result<(), String> {
        self.hand_off(true, click)
    }
    fn supports_install_on_quit(&self) -> bool {
        true
    }
    fn installs_on_quit(&self) -> bool {
        crate::install_on_quit_enabled()
    }
    fn install_on_quit(&self) {
        if let Err(why) = self.hand_off(false, None) {
            opencode_kernel::diag_eprintln!("MYOC could not install on quit: {why}");
        }
    }
    fn stage_allows_external_fallback(&self) -> bool {
        false
    }
    fn cancel_in_flight(&self) {
        if let Some(inner) = self.active() {
            inner.cancel_in_flight();
        }
    }
    fn has_staged(&self) -> bool {
        self.ready.lock().is_ok_and(|r| r.is_some())
    }
    fn staged_digest(&self) -> Option<String> {
        self.ready.lock().ok()?.as_ref().map(|r| r.archive.clone())
    }
    fn pending_version_digest(&self) -> Option<(String, Option<String>)> {
        self.active()?.pending_version_digest()
    }
    fn is_install_intact(&self) -> bool {
        self.root.join(win_install::EXE).is_file()
    }
    fn peek_last_apply_failure(&self) -> Option<LastApplyFailure> {
        match self.active() {
            Some(inner) => inner.peek_last_apply_failure(),
            None => pending_failure(),
        }
    }
    fn clear_last_apply_failure(&self) {
        if let Some(inner) = self.active() {
            inner.clear_last_apply_failure();
        } else if let Some(dir) = crate::updates_dir() {
            receipt::clear_apply_failure(&dir);
        }
    }
    fn take_last_apply_failure(&self) -> Option<LastApplyFailure> {
        let failure = self.peek_last_apply_failure()?;
        self.clear_last_apply_failure();
        Some(failure)
    }
    fn take_last_error(&self) -> Option<String> {
        self.take_last_apply_failure()
            .map(|failure| failure.message)
    }
}
