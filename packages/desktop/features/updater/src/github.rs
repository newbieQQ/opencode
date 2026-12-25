//! GitHub Releases platform backend for MYOC updates.
//!
//! Queries the fixed `newbieQQ/opencode` GitHub Releases API without persistent caching, maps a
//! strictly newer release to an external download target, and opens only allow-listed release
//! URLs through the system browser. Rooted harness runs never contact GitHub unless a loopback
//! debug feed is configured.

#![forbid(unsafe_code)]

use std::cmp::Ordering;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use rune::time::Instant;
use rune_update::machine::Target;
use rune_update::platform::{LastApplyFailure, Platform, Report};

const LATEST_API_URL: &str = "https://api.github.com/repos/newbieQQ/opencode/releases/latest";
const RELEASES_URL: &str = "https://github.com/newbieQQ/opencode/releases";

/// Builds the GitHub Releases platform, or `None` when this run must not contact GitHub.
pub(crate) fn build_platform() -> Option<Arc<dyn Platform>> {
    let (feed_url, is_loopback) = match resolve_feed_source()? {
        FeedSource::GitHub => (LATEST_API_URL.to_owned(), false),
        FeedSource::Loopback(url) => (url, true),
    };
    let user_agent = format!("MYOC/{}", crate::build_version());
    let agent = build_agent(is_loopback);
    Some(Arc::new(GitHubPlatform {
        feed_url,
        user_agent,
        agent,
        rate_limited_until: Mutex::new(None),
    }) as Arc<dyn Platform>)
}

enum FeedSource {
    GitHub,
    Loopback(String),
}

fn resolve_feed_source() -> Option<FeedSource> {
    if let Some(raw) = crate::config::debug_feed() {
        if is_loopback_feed_url(&raw) {
            return Some(FeedSource::Loopback(raw));
        }
        opencode_kernel::diag_eprintln!(
            "updater: off: debug update feed must be a loopback http://127.0.0.1, http://localhost, or http://[::1] URL: {raw}"
        );
        return None;
    }
    if crate::rooted() {
        opencode_kernel::diag_eprintln!(
            "updater: off: rooted run has no loopback debug update feed; refusing to contact GitHub"
        );
        return None;
    }
    Some(FeedSource::GitHub)
}

fn build_agent(is_loopback: bool) -> ureq::Agent {
    let config = net_trust::agent_config()
        .http_status_as_error(false)
        .https_only(!is_loopback)
        .max_redirects(0)
        .timeout_global(Some(std::time::Duration::from_secs(10)))
        .build();
    net_trust::build_agent(config)
}

struct GitHubPlatform {
    feed_url: String,
    user_agent: String,
    agent: ureq::Agent,
    rate_limited_until: Mutex<Option<Instant>>,
}

/// True when `url` is exactly a canonical MYOC GitHub release or tag URL.
pub(crate) fn is_myoc_release_url(url: &str) -> bool {
    if has_invalid_url_bytes(url)
        || url.contains('\\')
        || url.contains("..")
        || url.contains(":443")
        || url.contains('@')
        || url.contains('?')
        || url.contains('#')
        || url.contains('%')
    {
        return false;
    }
    let Ok(parsed) = url::Url::parse(url) else {
        return false;
    };
    if parsed.scheme() != "https"
        || parsed.host_str() != Some("github.com")
        || parsed.port().is_some()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
        || parsed.as_str() != url
    {
        return false;
    }
    let path = parsed.path();
    if path == "/newbieQQ/opencode/releases" {
        return true;
    }
    path.strip_prefix("/newbieQQ/opencode/releases/tag/")
        .is_some_and(is_valid_tag)
}

/// True when `url` is a canonical MYOC release URL, or in debug builds a loopback URL while a
/// loopback debug feed is active.
pub(crate) fn is_allowed_release_url(url: &str) -> bool {
    if is_myoc_release_url(url) {
        return true;
    }
    cfg!(debug_assertions)
        && crate::config::debug_feed().is_some_and(|feed| is_loopback_feed_url(&feed))
        && is_loopback_feed_url(url)
}

fn is_allowed_external_url(url: &str) -> bool {
    browser_policy::is_safe_os_external_url(url) && is_allowed_release_url(url)
}

fn has_invalid_url_bytes(url: &str) -> bool {
    url.is_empty()
        || url.bytes().any(|b| b < 0x20 || b == 0x7f)
        || url.chars().any(char::is_whitespace)
}

fn is_valid_tag(tag: &str) -> bool {
    !tag.is_empty()
        && !tag.contains("..")
        && tag
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

fn is_loopback_feed_url(url: &str) -> bool {
    if has_invalid_url_bytes(url)
        || url.contains('\\')
        || url.contains('@')
        || url.contains('%')
    {
        return false;
    }
    let Ok(parsed) = url::Url::parse(url) else {
        return false;
    };
    if parsed.scheme() != "http"
        || !parsed.username().is_empty()
        || parsed.password().is_some()
    {
        return false;
    }
    matches!(
        parsed.host_str(),
        Some("127.0.0.1" | "localhost" | "[::1]" | "::1")
    )
}

impl Platform for GitHubPlatform {
    fn version(&self) -> &str {
        crate::build_version()
    }

    fn check(&self) -> Result<Option<Target>, String> {
        let cooling = match self.rate_limited_until.lock() {
            Ok(slot) => slot
                .as_ref()
                .is_some_and(|until| &Instant::now() < until),
            Err(_) => false,
        };
        if cooling {
            return Err("GitHub API rate limit cooldown is active".to_owned());
        }
        let mut builder = self.agent.get(self.feed_url.as_str()).config().build();
        builder = builder.header("Accept", "application/vnd.github+json");
        builder = builder.header("X-GitHub-Api-Version", "2022-11-28");
        builder = builder.header("User-Agent", self.user_agent.as_str());
        let mut resp = builder
            .call()
            .map_err(|err| format!("GitHub release check failed: {err}"))?;
        let status = resp.status().as_u16();
        match status {
            200 => {
                let body = net_trust::read_body_string_lossy_limited(
                    resp.body_mut(),
                    net_trust::DEFAULT_BODY_LIMIT,
                )
                .map_err(|err| format!("could not read GitHub release response: {err}"))?;
                parse_latest_release(&body)
            }
            404 => Ok(None),
            403 | 429 => {
                let retry_after = resp
                    .headers()
                    .get("retry-after")
                    .and_then(|value| value.to_str().ok())
                    .and_then(|value| value.trim().parse::<u64>().ok());
                let remaining_zero = resp
                    .headers()
                    .get("x-ratelimit-remaining")
                    .and_then(|value| value.to_str().ok())
                    .is_some_and(|value| value.trim() == "0");
                let cooldown = retry_after
                    .map(|secs| secs.clamp(1, 3600))
                    .or_else(|| (status == 429 || remaining_zero).then_some(60));
                if let Some(secs) = cooldown
                    && let Ok(mut slot) = self.rate_limited_until.lock()
                {
                    *slot = Some(Instant::now() + Duration::from_secs(secs));
                }
                Err(format!(
                    "GitHub API rate limited the update check (HTTP {status})"
                ))
            }
            _ => Err(format!(
                "GitHub API returned HTTP {status} while checking for updates"
            )),
        }
    }

    fn stage(&self, _report: Report<'_>) -> Result<(), String> {
        Err("in-app staging is unavailable for GitHub releases".to_owned())
    }

    fn install(&self) -> Result<(), String> {
        Err("in-app installation is unavailable for GitHub releases".to_owned())
    }

    fn relaunches(&self) -> bool {
        false
    }

    fn supports_install_on_quit(&self) -> bool {
        false
    }

    fn installs_on_quit(&self) -> bool {
        false
    }

    fn auto_install(&self) -> bool {
        false
    }

    fn external(&self) -> bool {
        true
    }

    fn external_install(&self, url: &str) -> Result<(), String> {
        if !is_allowed_external_url(url) {
            return Err(format!("refusing unsafe external download URL: {url}"));
        }
        if harness_log::record("openExternal", &[("url", url)]) {
            return Ok(());
        }
        self.external_install_system(url)
    }

    fn external_install_system(&self, url: &str) -> Result<(), String> {
        if !is_allowed_external_url(url) {
            return Err(format!("refusing unsafe external download URL: {url}"));
        }
        open_in_system_browser(url)
    }

    fn fallback_download_url(&self) -> Option<String> {
        Some(RELEASES_URL.to_owned())
    }

    fn has_staged(&self) -> bool {
        false
    }

    fn take_last_error(&self) -> Option<String> {
        None
    }

    fn peek_last_apply_failure(&self) -> Option<LastApplyFailure> {
        None
    }

    fn take_last_apply_failure(&self) -> Option<LastApplyFailure> {
        None
    }

    fn pending_version_digest(&self) -> Option<(String, Option<String>)> {
        None
    }

    fn staged_digest(&self) -> Option<String> {
        None
    }

    fn is_install_intact(&self) -> bool {
        true
    }

    fn stage_allows_external_fallback(&self) -> bool {
        false
    }
}

fn parse_latest_release(body: &str) -> Result<Option<Target>, String> {
    let doc: serde_json::Value = serde_json::from_str(body)
        .map_err(|err| format!("GitHub release response is not valid JSON: {err}"))?;
    if doc.get("draft").and_then(serde_json::Value::as_bool) == Some(true)
        || doc.get("prerelease").and_then(serde_json::Value::as_bool) == Some(true)
    {
        return Ok(None);
    }
    let tag = doc
        .get("tag_name")
        .and_then(serde_json::Value::as_str)
        .filter(|tag| !tag.is_empty())
        .ok_or_else(|| "GitHub release response is missing tag_name".to_owned())?;
    if !is_valid_tag(tag) {
        return Err(format!(
            "GitHub release tag_name is not an allowed tag: {tag:?}"
        ));
    }
    let remote = parse_version(tag)
        .ok_or_else(|| format!("GitHub release tag_name is not a valid version: {tag:?}"))?;
    let current_raw = crate::build_version();
    let current = parse_version(current_raw)
        .ok_or_else(|| format!("current build version is not a valid version: {current_raw:?}"))?;
    let canonical = format!("https://github.com/newbieQQ/opencode/releases/tag/{tag}");
    let url = match doc.get("html_url").and_then(serde_json::Value::as_str) {
        Some(html) if html == canonical || html == RELEASES_URL => html.to_owned(),
        _ => RELEASES_URL.to_owned(),
    };
    if compare_versions(&remote, &current) == Ordering::Greater {
        let version = strip_v_prefix(tag).to_owned();
        return Ok(Some(Target::External { version, url }));
    }
    Ok(None)
}

#[derive(Debug)]
struct ParsedVersion<'a> {
    core: Vec<u128>,
    prerelease: Option<&'a str>,
}

fn strip_v_prefix(raw: &str) -> &str {
    raw.strip_prefix('v')
        .or_else(|| raw.strip_prefix('V'))
        .unwrap_or(raw)
}

fn is_valid_identifier(part: &str) -> bool {
    !part.is_empty()
        && part
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-')
}

fn is_valid_dotted_identifiers(value: &str) -> bool {
    !value.is_empty() && value.split('.').all(is_valid_identifier)
}

fn parse_version(raw: &str) -> Option<ParsedVersion<'_>> {
    if raw.is_empty() || raw.bytes().any(|b| b <= b' ' || b == 0x7f) {
        return None;
    }
    let stripped = strip_v_prefix(raw);
    if stripped.is_empty() {
        return None;
    }
    let without_build = match stripped.split_once('+') {
        Some((core, build)) if is_valid_dotted_identifiers(build) => core,
        Some(_) => return None,
        None => stripped,
    };
    let (core_part, prerelease) = match without_build.split_once('-') {
        Some((core, pre)) if is_valid_dotted_identifiers(pre) => (core, Some(pre)),
        Some(_) => return None,
        None => (without_build, None),
    };
    let mut core = Vec::new();
    for part in core_part.split('.') {
        if part.is_empty() || !part.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        core.push(part.parse::<u128>().ok()?);
    }
    if core.is_empty() {
        return None;
    }
    Some(ParsedVersion { core, prerelease })
}

fn compare_versions(left: &ParsedVersion<'_>, right: &ParsedVersion<'_>) -> Ordering {
    let width = left.core.len().max(right.core.len());
    for index in 0..width {
        let a = left.core.get(index).copied().unwrap_or(0);
        let b = right.core.get(index).copied().unwrap_or(0);
        let ordering = a.cmp(&b);
        if ordering != Ordering::Equal {
            return ordering;
        }
    }
    match (left.prerelease, right.prerelease) {
        (None, None) => Ordering::Equal,
        (None, Some(_)) => Ordering::Greater,
        (Some(_), None) => Ordering::Less,
        (Some(a), Some(b)) => compare_prerelease(a, b),
    }
}

fn compare_prerelease(left: &str, right: &str) -> Ordering {
    let mut left = left.split('.');
    let mut right = right.split('.');
    loop {
        match (left.next(), right.next()) {
            (None, None) => return Ordering::Equal,
            (None, Some(_)) => return Ordering::Less,
            (Some(_), None) => return Ordering::Greater,
            (Some(a), Some(b)) => {
                let ordering = compare_prerelease_identifier(a, b);
                if ordering != Ordering::Equal {
                    return ordering;
                }
            }
        }
    }
}

fn compare_prerelease_identifier(a: &str, b: &str) -> Ordering {
    let numeric_a = a.bytes().all(|byte| byte.is_ascii_digit());
    let numeric_b = b.bytes().all(|byte| byte.is_ascii_digit());
    match (numeric_a, numeric_b) {
        (true, true) => {
            let digits_a = a.trim_start_matches('0');
            let digits_b = b.trim_start_matches('0');
            digits_a
                .len()
                .cmp(&digits_b.len())
                .then_with(|| digits_a.cmp(digits_b))
        }
        (true, false) => Ordering::Less,
        (false, true) => Ordering::Greater,
        (false, false) => a.cmp(b),
    }
}

fn open_in_system_browser(url: &str) -> Result<(), String> {
    let mut command = browser_command(url)?;
    let (sender, receiver) = std::sync::mpsc::sync_channel::<Result<(), String>>(1);
    std::thread::Builder::new()
        .name("myoc-open-browser".to_owned())
        .spawn(move || match command.spawn() {
            Ok(mut child) => {
                drop(sender.send(Ok(())));
                drop(child.wait());
            }
            Err(err) => {
                drop(sender.send(Err(format!("couldn't launch browser opener: {err}"))));
            }
        })
        .map_err(|err| format!("couldn't start browser opener thread: {err}"))?;
    receiver
        .recv()
        .map_err(|_| "browser opener thread stopped before reporting launch status".to_owned())?
}

#[cfg(windows)]
fn browser_command(url: &str) -> Result<std::process::Command, String> {
    use std::os::windows::process::CommandExt as _;
    use std::path::Path;

    let root = crate::config::env("SystemRoot")
        .ok_or_else(|| "SystemRoot is not set; refusing to launch the browser opener".to_owned())?;
    if !Path::new(&root).is_absolute() {
        return Err(format!("SystemRoot is not an absolute path: {root}"));
    }
    let opener = Path::new(&root).join("System32").join("rundll32.exe");
    if !opener.is_file() {
        return Err(format!("browser opener not found: {}", opener.display()));
    }
    let mut command = std::process::Command::new(opener);
    command
        .arg("url.dll,FileProtocolHandler")
        .arg(url)
        .creation_flags(0x0800_0000);
    Ok(command)
}

#[cfg(target_os = "macos")]
fn browser_command(url: &str) -> Result<std::process::Command, String> {
    let mut command = std::process::Command::new("/usr/bin/open");
    command.arg(url);
    Ok(command)
}

#[cfg(not(any(windows, target_os = "macos")))]
fn browser_command(url: &str) -> Result<std::process::Command, String> {
    let mut command = std::process::Command::new("xdg-open");
    command.arg(url);
    Ok(command)
}
