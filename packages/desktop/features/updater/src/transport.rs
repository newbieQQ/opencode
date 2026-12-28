//! The feed names immutable GitHub assets. Only GitHub itself may redirect a request
//! to a short-lived download URL. Never include that URL in an error or in the store.

use std::io::Read;
use std::time::Duration;

use rune_update::feed::{MAX_MANIFEST_BYTES, is_loopback_http};
use rune_update::model::UpdateError;
use rune_update::transport::{HttpRequest, HttpResponse, Transport, TransportError};
use url::Url;

pub const MANIFEST: &str = "MYOC-Windows-x64.json";
const REPO: &str = "/newbieQQ/opencode/releases";

pub struct ReleaseTransport {
    pub manifest: String,
    pub downloads: String,
    agent: ureq::Agent,
    local: bool,
}

impl ReleaseTransport {
    pub fn new() -> Option<Self> {
        let debug = crate::config::debug_feed();
        let local = debug.is_some();
        let (manifest, origin) = match debug {
            Some(raw) if is_loopback_http(&raw) => {
                let parsed = Url::parse(&raw).ok()?;
                if !matches!(parsed.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"))
                    || !raw.starts_with(&format!("{}/", parsed.origin().ascii_serialization()))
                    || parsed.query().is_some()
                    || parsed.fragment().is_some()
                {
                    return None;
                }
                (raw, parsed.origin().ascii_serialization())
            }
            None if !cfg!(debug_assertions) && !crate::rooted() => (
                format!("https://github.com{REPO}/latest/download/{MANIFEST}"),
                "https://github.com".to_owned(),
            ),
            _ => return None,
        };
        let config = net_trust::agent_config()
            .http_status_as_error(false)
            .https_only(!local)
            .max_redirects(0)
            .timeout_connect(Some(Duration::from_secs(10)))
            // ureq's body timeout covers the entire transfer, including patch application.
            // Bound header waits here and keep Rune's download budget for large releases.
            .timeout_recv_response(Some(Duration::from_secs(30)))
            .build();
        Some(Self {
            manifest,
            downloads: format!("{origin}{REPO}/download/"),
            agent: net_trust::build_agent(config),
            local,
        })
    }

    pub fn fetch_manifest(&self) -> Result<(String, Option<String>), UpdateError> {
        let (response, tag) = self.fetch(&self.manifest, Duration::from_secs(30))?;
        if response.status != 200 {
            return Err(UpdateError::io(format!(
                "MYOC release manifest HTTP {}",
                response.status
            )));
        }
        let mut body = String::new();
        response
            .body
            .take(MAX_MANIFEST_BYTES as u64 + 1)
            .read_to_string(&mut body)
            .map_err(|_| UpdateError::io("Could not read MYOC release manifest"))?;
        if body.len() > MAX_MANIFEST_BYTES {
            return Err(UpdateError::format("MYOC release manifest too large"));
        }
        Ok((body, tag))
    }

    fn fetch(
        &self,
        original: &str,
        timeout: Duration,
    ) -> Result<(HttpResponse, Option<String>), TransportError> {
        let refused = || TransportError::RedirectRefused("Unexpected MYOC release redirect".into());
        let mut url = original.to_owned();
        let mut tag = None;
        // latest/download -> download/<tag> -> signed asset. No further redirects.
        for _ in 0..3 {
            let response = self
                .agent
                .get(&url)
                .header("User-Agent", format!("MYOC/{}", crate::build_version()))
                .header("Accept-Encoding", "identity")
                .config()
                .timeout_global(Some(timeout))
                .build()
                .call()
                .map_err(|_| {
                    TransportError::Network("Could not reach the MYOC release server".into())
                })?;
            if !response.status().is_redirection() {
                return Ok((
                    HttpResponse {
                        status: response.status().as_u16(),
                        headers: Vec::new(),
                        body: Box::new(response.into_body().into_reader()),
                    },
                    tag,
                ));
            }
            let location = response
                .headers()
                .get("location")
                .and_then(|v| v.to_str().ok())
                .ok_or_else(refused)?;
            if url == self.manifest {
                let version = location
                    .strip_prefix(&self.downloads)
                    .and_then(|path| path.strip_suffix(&format!("/{MANIFEST}")))
                    .ok_or_else(refused)?;
                if version
                    .strip_prefix(['v', 'V'])
                    .and_then(crate::release::sequence)
                    .is_none()
                {
                    return Err(refused());
                }
                tag = Some(version.to_owned());
            } else if self.local
                || !url.starts_with(&self.downloads)
                || !location.starts_with("https://release-assets.githubusercontent.com/")
                || location.contains(['\\', '#'])
            {
                return Err(refused());
            }
            url = location.to_owned();
        }
        Err(refused())
    }
}

impl Transport for ReleaseTransport {
    fn get(&self, req: &HttpRequest) -> Result<HttpResponse, TransportError> {
        // ReleaseFeed checks the exact filename, tag and version before handing a URL to Rune.
        if !req.url.starts_with(&self.downloads) || req.url.contains(['?', '#', '\\']) {
            return Err(TransportError::Policy("Unexpected MYOC asset URL".into()));
        }
        crate::myoc::record_download();
        self.fetch(&req.url, req.timeout.unwrap_or(Duration::from_secs(3600)))
            .map(|pair| pair.0)
    }
}
