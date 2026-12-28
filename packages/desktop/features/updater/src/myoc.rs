//! Keep Rune's Windows transaction, recovery, progress and quit protocol. Authorize the
//! directory and signed catalog independently of Rune's Authenticode ownership policy.

use std::sync::{Arc, Mutex};

use rune_update::machine::Target;
use rune_update::model::Checksum;
use rune_update::platform::{LastApplyFailure, Platform, Report};
use rune_update::trust::{SignatureMode, WindowsPublisherPolicy};
use rune_update::windows::{WindowsOptions, WindowsPlatform, receipt};
use win_install::myoc::{check_root, verify_stage};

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
    if let Err(why) = check_root(&product, exe.parent()?, crate::build_version()) {
        return Some(Arc::new(Blocked(why)));
    }
    let mut config = build_updater_config();
    config.trust.ed25519_public_keys = vec![key];
    config.trust.signature_mode = SignatureMode::Required;
    config.trust.enforce_monotonic_sequence = true;
    config.trust.windows_publisher = WindowsPublisherPolicy::Disabled;
    let feed = Arc::new(ReleaseFeed {
        source: source.clone(),
        trust: config.trust.clone(),
        candidate: Mutex::default(),
    });
    let inner = WindowsPlatform::build(
        &exe,
        config,
        feed.clone(),
        source,
        Some(Arc::new(OpenCodeUpdateStore)),
        Some(Arc::new(OpenCodeUpdateHooks)),
        WindowsOptions {
            policy_key: Some(crate::windows::POLICY_KEY.to_owned()),
            product: Some(product.to_spec()),
            preferred_targets: vec![TARGET.to_owned()],
            ..Default::default()
        },
    )?;
    Some(crate::config_os::localized(Arc::new(MyocPlatform {
        product,
        inner,
        feed,
        ready: Mutex::default(),
    })))
}

/// Report the actionable directory error without constructing a backend that sweeps stages.
struct Blocked(String);

impl Platform for Blocked {
    fn version(&self) -> &str {
        crate::build_version()
    }
    fn check(&self) -> Result<Option<Target>, String> {
        Err(self.0.clone())
    }
    fn stage(&self, _: Report<'_>) -> Result<(), String> {
        Err(self.0.clone())
    }
    fn install(&self) -> Result<(), String> {
        Err(self.0.clone())
    }
}

struct MyocPlatform {
    product: win_install::Product,
    inner: Arc<WindowsPlatform>,
    feed: Arc<ReleaseFeed>,
    // Later checks may discover another candidate while the user defers this update.
    ready: Mutex<Option<Release>>,
}

const STALE: &str = "MYOC update files have changed. Check for updates again.";

impl MyocPlatform {
    fn verify(&self, release: &Release) -> Result<(), String> {
        check_root(&self.product, self.inner.root(), self.version())?;
        let dir = self.inner.staged_dir().ok_or(STALE)?;
        if self.inner.staged_digest().as_deref() != Some(&release.archive)
            || dir.parent() != self.inner.root().parent()
        {
            return Err(STALE.into());
        }
        if let Err(error) = verify_stage(&dir, &release.version, &release.catalog) {
            // Keep a damaged stage out of both fast paths on retry. Preserve its contents.
            if let Some(name) = dir.file_name().and_then(|n| n.to_str()) {
                receipt::clear_stage_if_dir(self.inner.root(), &OpenCodeUpdateStore, name);
                std::fs::rename(&dir, dir.with_file_name(format!(".invalid-{name}"))).ok();
            }
            return Err(error);
        }
        Ok(())
    }

    fn hand_off(&self, restart: bool, click: Option<u64>) -> Result<(), String> {
        let release = self.ready.lock().map_err(|_| STALE)?.clone().ok_or(STALE)?;
        if let Err(error) = self.verify(&release) {
            *self.ready.lock().map_err(|_| STALE)? = None;
            return Err(error);
        }
        if restart {
            return self.inner.install_with_click_epoch_us(click);
        }
        self.inner.hand_off_child(false).map(|_| ())
    }
}

impl Platform for MyocPlatform {
    fn version(&self) -> &str {
        self.inner.version()
    }

    fn check(&self) -> Result<Option<Target>, String> {
        check_root(&self.product, self.inner.root(), self.version())?;
        match self.inner.check()? {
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
        if self.inner.pending_version_digest()
            != Some((release.version.clone(), Some(release.archive.clone())))
        {
            return Err(STALE.into());
        }
        check_root(&self.product, self.inner.root(), self.version())?;
        self.inner.stage(report)?;
        self.verify(&release)?;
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
        self.inner.cancel_in_flight();
    }
    fn has_staged(&self) -> bool {
        self.ready.lock().is_ok_and(|r| r.is_some())
    }
    fn staged_digest(&self) -> Option<String> {
        self.ready.lock().ok()?.as_ref().map(|r| r.archive.clone())
    }
    fn pending_version_digest(&self) -> Option<(String, Option<String>)> {
        self.inner.pending_version_digest()
    }
    fn is_install_intact(&self) -> bool {
        self.inner.is_install_intact()
    }
    fn peek_last_apply_failure(&self) -> Option<LastApplyFailure> {
        self.inner.peek_last_apply_failure()
    }
    fn clear_last_apply_failure(&self) {
        self.inner.clear_last_apply_failure();
    }
    fn take_last_apply_failure(&self) -> Option<LastApplyFailure> {
        self.inner.take_last_apply_failure()
    }
    fn take_last_error(&self) -> Option<String> {
        self.inner.take_last_error()
    }
}
