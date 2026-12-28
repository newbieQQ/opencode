//! MYOC shares the stable Windows application ID with upstream. Neither that ID nor a
//! same-named launcher alone identifies a directory suitable for whole-folder replacement.

use std::collections::BTreeMap;
use std::fs;
use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
use std::path::Path;

use rune_sha::{hex_lower, sha256};
use rune_update::tx::windows::EVACUATION_COMPLETE_MARKER;
use rune_update::win_install::{self as ru, scheme::same_path};
use windows::Win32::Storage::FileSystem::{
    FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_OPEN_REPARSE_POINT,
};
use windows_registry::CURRENT_USER;

use crate::{DLL, EXE, Product, RECEIPT, STABLE_ID};

const CATALOG: &str = "myoc-package.json";
const KEEP: &str = "MYOC could not confirm ownership of this installation. Keep it intact and extract the portable MYOC ZIP into a separate empty folder.";
const INVALID: &str = "MYOC program files have changed. Move any personal files to a separate folder or use a fresh copy of MYOC.";

pub fn stable(p: &Product) -> bool {
    p.name() == "MYOC" && p.id() == STABLE_ID && p.to_spec().build_channel == "stable"
}

/// A registration at a different location is fine for a portable copy, but must never
/// be taken over by Setup or by a copied install receipt.
fn registered(p: &Product, root: &Path, installing: bool) -> Result<bool, String> {
    let entry = match CURRENT_USER.open(format!(r"{}\{}", ru::UNINSTALL_KEY, p.id())) {
        Ok(entry) => entry,
        Err(error) if error.code().0 as u32 == 0x80070002 => return Ok(false),
        Err(_) => return Err(KEEP.into()),
    };
    let here = entry
        .get_string("InstallLocation")
        .is_ok_and(|s| same_path(Path::new(&s), root));
    if !here && !installing {
        return Ok(false);
    }
    if !here || entry.get_string("DisplayName").as_deref() != Ok("MYOC") {
        return Err(KEEP.into());
    }
    Ok(true)
}

fn inventory(root: &Path) -> Result<BTreeMap<String, u64>, String> {
    let mut files = BTreeMap::new();
    for prefix in ["", "i18n/"] {
        let dir = root.join(prefix);
        let meta = fs::symlink_metadata(&dir).map_err(|_| INVALID)?;
        if !meta.is_dir() || meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0 != 0 {
            return Err(INVALID.into());
        }
        for entry in fs::read_dir(dir).map_err(|_| INVALID)? {
            let entry = entry.map_err(|_| INVALID)?;
            let name = entry.file_name().into_string().map_err(|_| INVALID)?;
            let meta = entry.metadata().map_err(|_| INVALID)?;
            if meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0 != 0 {
                return Err(INVALID.into());
            }
            if prefix.is_empty() && name == "i18n" && meta.is_dir() {
                continue;
            }
            if !meta.is_file() || name.ends_with(['.', ' ']) || name.contains(':') {
                return Err(INVALID.into());
            }
            files.insert(format!("{prefix}{name}"), meta.len());
        }
    }
    Ok(files)
}

fn digest(path: &Path) -> Result<String, String> {
    let mut file = fs::File::options()
        .read(true)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT.0)
        .open(path)
        .map_err(|e| e.to_string())?;
    let hash = crate::file_sha256(&mut file, &mut [0; 65536]).map_err(|e| e.to_string())?;
    Ok(hex_lower(&hash))
}

enum Verification<'a> {
    Layout,
    Contents,
    Signed(&'a str),
}

fn verify(
    root: &Path,
    mut files: BTreeMap<String, u64>,
    version: Option<&str>,
    verification: Verification<'_>,
) -> Result<(), String> {
    if !matches!(files.remove(CATALOG), Some(1..=1048576))
        || files.contains_key(RECEIPT)
        || ![
            EXE,
            DLL,
            "opencode-cli.version",
            "opencode-cli.exe",
            "notification-icon.png",
            "LICENSE",
            "LICENSE-DSH-Remote",
            "THIRD_PARTY_NOTICES.md",
        ]
        .iter()
        .all(|name| files.get(*name).is_some_and(|size| *size > 0))
        || !files.keys().any(|name| name.starts_with("i18n/"))
    {
        return Err(INVALID.into());
    }
    let bytes = fs::read(root.join(CATALOG)).map_err(|_| INVALID)?;
    if let Verification::Signed(expected) = verification
        && hex_lower(&sha256(&bytes)) != expected
    {
        return Err("MYOC package catalog does not match the signed release.".into());
    }
    let doc: serde_json::Value = serde_json::from_slice(&bytes).map_err(|_| INVALID)?;
    let package = doc["version"].as_str().ok_or(INVALID)?;
    if doc["app"] != "myoc"
        || doc["channel"] != "stable"
        || doc["arch"] != "x64"
        || package.is_empty()
        || version.is_some_and(|v| v != package)
        || fs::read_to_string(root.join("opencode-cli.version"))
            .map_err(|_| INVALID)?
            .trim()
            != package
    {
        return Err(INVALID.into());
    }
    // Match a real directory entry before joining a name supplied by the catalog. Removing
    // it also rejects duplicate, absolute and parent-relative paths and unexpected files.
    for item in doc["files"].as_array().ok_or(INVALID)? {
        let name = item["path"].as_str().ok_or(INVALID)?;
        let size = files.remove(name).ok_or(INVALID)?;
        let hash = item["sha256"].as_str().ok_or(INVALID)?;
        if item["size"].as_u64() != Some(size)
            || hash.len() != 64
            || (!matches!(verification, Verification::Layout) && digest(&root.join(name))? != hash)
        {
            return Err(format!("{INVALID} ({name})"));
        }
    }
    if !files.is_empty() {
        return Err(INVALID.into());
    }
    Ok(())
}

// Rune copies the live receipt just before spawning the helper. A failed spawn can
// leave it behind. Never accept a receipt supplied by a portable or different copy.
fn staged_files(root: &Path, dir: &Path) -> Result<BTreeMap<String, u64>, String> {
    let mut files = inventory(dir)?;
    if files.remove(RECEIPT).is_some()
        && fs::read(dir.join(RECEIPT)).map_err(|_| INVALID)?
            != fs::read(root.join(RECEIPT)).map_err(|_| INVALID)?
    {
        return Err(INVALID.into());
    }
    Ok(files)
}

pub fn verify_stage(
    root: &Path,
    dir: &Path,
    version: &str,
    catalog_sha256: &str,
) -> Result<(), String> {
    verify(
        dir,
        staged_files(root, dir)?,
        Some(version),
        Verification::Signed(catalog_sha256),
    )
}

/// Avoid hashing the whole CLI and DLL every time the automatic check runs.
pub fn check_layout(p: &Product, root: &Path, version: &str) -> Result<(), String> {
    installed(p, root, version, Verification::Layout)
}

pub fn check_root(p: &Product, root: &Path, version: &str) -> Result<(), String> {
    installed(p, root, version, Verification::Contents)
}

/// Rune sweeps old transaction directories during construction, checks, staging and apply.
/// A portable app's parent can contain unrelated backups with exactly those names. Allow
/// only a known MYOC stage (including one renamed during rollback), never an orphan by PID.
pub fn check_siblings(
    root: &Path,
    failed_version: fn(&Path) -> Option<String>,
    recover_download: fn(&Path, u32, &str) -> bool,
) -> Result<(), String> {
    let parent = root.parent().ok_or(KEEP)?;
    let prefix = format!(
        ".{}.",
        root.file_name().and_then(|n| n.to_str()).ok_or(KEEP)?
    );
    let staged = ru::read_stage_receipt(root);
    for entry in fs::read_dir(parent).map_err(|_| KEEP)? {
        let entry = entry.map_err(|_| KEEP)?;
        let name = entry.file_name();
        let name = name.to_string_lossy();
        let Some(suffix) = ru::strip_prefix_ci(&name, &prefix) else {
            continue;
        };
        let ready = ru::strip_prefix_ci(suffix, "ready-");
        let backup = |prefix| {
            ru::strip_prefix_ci(suffix, prefix).is_some_and(|pid| pid.parse::<u32>().is_ok())
        };
        let failed = backup("failed-");
        let staging = ru::strip_prefix_ci(suffix, "staging-").and_then(|tail| {
            let (pid, _) = tail.split_once('-')?;
            Some((pid.parse::<u32>().ok()?, tail))
        });
        if !backup("old-")
            && !failed
            && staging.is_none()
            && ready.is_none()
            && !suffix.eq_ignore_ascii_case("staged")
        {
            continue;
        }
        let path = entry.path();
        let owner = ready.and_then(|rest| match ru::parse_ready_owner(rest) {
            ru::ReadyOwner::Pid { pid } => Some((pid, rest.split_once('-')?.1)),
            _ => None,
        });
        if let Some(stage) = &staged
            && stage.dir == name
            && stage.channel.as_deref() == Some("stable")
            && owner.is_some()
        {
            verify(
                &path,
                staged_files(root, &path)?,
                Some(&stage.version),
                Verification::Layout,
            )?;
            continue;
        }
        // Rune renames staging to ready before hashing the binaries and writing the
        // receipt. Both names carry the same PID and sequence across that rename.
        if let Some((pid, tail)) = staging.or(owner)
            && ru::process_gone(pid)
            && entry.metadata().is_ok_and(|m| {
                m.is_dir() && m.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0 == 0
            })
            && recover_download(&path, pid, &format!("{prefix}staging-{tail}"))
        {
            continue;
        }
        // The helper can still have the failed DLL mapped while restoring the old app.
        // An in-place rollback leaves an empty evacuation marker in its new directory.
        if failed && let Some(version) = failed_version(&path) {
            let mut files = staged_files(root, &path)?;
            if matches!(files.remove(EVACUATION_COMPLETE_MARKER), Some(1..)) {
                return Err(INVALID.into());
            }
            verify(&path, files, Some(&version), Verification::Contents)?;
            continue;
        }
        return Err(format!(
            "MYOC found {name} beside the app. Wait for any installation to finish, then move this item to a safe location before retrying."
        ));
    }
    Ok(())
}

/// A previously downloaded update may have been deferred across a permissions change.
pub fn lock_for_update(
    root: &Path,
    grace: std::time::Duration,
) -> Result<crate::InstallLock, String> {
    let start = std::time::Instant::now();
    let lock = loop {
        if let Ok(lock) = crate::acquire_install_lock(root, false) {
            break lock;
        }
        if start.elapsed() >= grace {
            return Err("MYOC cannot lock the install folder. Close other installers and check write access before retrying.".into());
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    };
    let probe = root.with_file_name(format!(".myoc-update-write-{}", std::process::id()));
    fs::create_dir(&probe).and_then(|()| fs::remove_dir(&probe))
        .map_err(|_| "MYOC needs permission to create and remove folders beside the app. Check write access and try again.")?;
    Ok(lock)
}

fn installed(
    p: &Product,
    root: &Path,
    version: &str,
    verification: Verification<'_>,
) -> Result<(), String> {
    let spec = p.to_spec();
    if !stable(p) || !same_path(&ru::checked_path_for(&spec, root).map_err(|_| KEEP)?, root) {
        return Err(KEEP.into());
    }
    let mut files = inventory(root)?;
    let receipt = files.remove(RECEIPT).is_some();
    let here = registered(p, root, receipt)?;
    if (receipt && !ru::has_receipt(&spec, root)) || (!here && crate::win::entry_at(root)) {
        return Err(KEEP.into());
    }
    verify(root, files, Some(version), verification)
}

pub(crate) fn registered_here(p: &Product, root: &Path) -> bool {
    registered(p, root, false) == Ok(true) && check_layout(p, root, p.version()).is_ok()
}

/// Setup and the refresh hook may create a missing scheme, but cannot take one from another app.
pub(crate) fn shell_spec(p: &Product, root: &Path) -> ru::ProductSpec {
    let mut spec = p.to_spec();
    if !stable(p) {
        return spec;
    }
    let key = format!(r"Software\Classes\{}", p.scheme());
    let ours = match CURRENT_USER.open(key) {
        Ok(key) => key
            .open(r"shell\open\command")
            .and_then(|k| k.get_string(""))
            .is_ok_and(|command| ru::scheme::command_is_current(&command, &root.join(EXE))),
        Err(error) => error.code().0 as u32 == 0x80070002,
    };
    if !ours {
        spec.scheme.clear();
    }
    spec
}

pub(crate) fn setup(p: &Product, root: &Path) -> Result<(), String> {
    let here = registered(p, root, true)?;
    if !root.try_exists().map_err(|_| KEEP)?
        || fs::read_dir(root).map_err(|_| KEEP)?.next().is_none()
    {
        return Ok(());
    }
    let mut files = inventory(root).map_err(|_| KEEP)?;
    if files.remove(RECEIPT).is_some() {
        if !ru::has_receipt(&p.to_spec(), root) {
            return Err(KEEP.into());
        }
    } else if !here {
        return Err(KEEP.into());
    }
    if files.contains_key(CATALOG) {
        return verify(root, files, None, Verification::Contents);
    }
    // The v0.0.3 Setup predates the catalog. Pin the exact sorted, LF-terminated relative
    // filenames (including all locales) and the published DLL for this one migration.
    let mut names = String::new();
    for name in files.keys() {
        names.push_str(name);
        names.push('\n');
    }
    if hex_lower(&sha256(names.as_bytes()))
        != "b7ca10df1a4a86d21c14b2be9ee247b22ae3918b4c679f530f4a6c9dbb24bbb3"
        || digest(&root.join(DLL))?
            != "8c55d4ee2d679b0fdde49b5584267d7e8591dbd41f5d60464e12fb6c6b851e1c"
    {
        return Err(KEEP.into());
    }
    Ok(())
}
