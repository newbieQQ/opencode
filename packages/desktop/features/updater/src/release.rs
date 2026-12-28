//! MYOC's schema-1 release and its separately signed program-file catalog.

use std::sync::{Arc, Mutex};

use rune_update::feed::{CheckCtx, Feed, FeedOutcome, StaticJsonFeed};
use rune_update::model::{Checksum, PatchFormat, UpdateError};
use rune_update::trust::{TargetSigningMeta, TrustPolicy};

use crate::transport::ReleaseTransport;

pub const TARGET: &str = "windows-x64-zst";
const FILES: &str = "windows-x64-files";

#[derive(Clone)]
pub struct Release {
    pub version: String,
    pub archive: String,
    pub catalog: String,
}

pub struct ReleaseFeed {
    pub source: Arc<ReleaseTransport>,
    pub trust: TrustPolicy,
    pub candidate: Mutex<Option<Release>>,
}

// Same six-digit fields and safe-integer limit as scripts/myoc-manifest.mjs.
pub fn sequence(version: &str) -> Option<u64> {
    let mut parts = version.split('.');
    let mut value = 0u64;
    for _ in 0..3 {
        let part = parts.next()?;
        if part.len() > 6
            || (part.len() > 1 && part.starts_with('0'))
            || !part.bytes().all(|b| b.is_ascii_digit())
        {
            return None;
        }
        value = value * 1_000_000 + part.parse::<u64>().ok()?;
    }
    (parts.next().is_none() && (1..=9_007_199_254_740_991).contains(&value)).then_some(value)
}

impl Feed for ReleaseFeed {
    fn id(&self) -> &str {
        "myoc-windows"
    }

    fn check(&self, ctx: &CheckCtx<'_>) -> Result<FeedOutcome, UpdateError> {
        let invalid = || UpdateError::verification("Invalid MYOC Windows release");
        let (body, redirected) = self.source.fetch_manifest()?;
        let doc: serde_json::Value = serde_json::from_str(&body).map_err(|_| invalid())?;
        let release = &doc["release"];
        let version = release["version"].as_str().ok_or_else(invalid)?;
        let seq = sequence(version).ok_or_else(invalid)?;
        if doc["schema"] != 1
            || doc["sequence"] != seq
            || doc["app"] != "myoc"
            || doc["artifact"] != "desktop"
            || doc["channel"] != "stable"
            || release["rollout_percent"] != 100
            || release["required"] == true
        {
            return Err(invalid());
        }
        let targets = &release["targets"];
        let archive = &targets[TARGET];
        let files = &targets[FILES];
        let stem = format!("MYOC-V{version}-Windows-x64");
        let prefix = ['v', 'V']
            .into_iter()
            .find_map(|v| {
                let tag = format!("{v}{version}");
                let prefix = format!("{}{tag}/{stem}", self.source.downloads);
                (redirected.as_ref().is_none_or(|r| r == &tag)
                    && archive["url"] == format!("{prefix}.tar.zst")
                    && files["url"] == format!("{prefix}.files.json"))
                .then_some(prefix)
            })
            .ok_or_else(invalid)?;
        let checksum = Checksum::from_hex_sha256(files["sha256"].as_str().ok_or_else(invalid)?)?;
        let meta = TargetSigningMeta {
            app: "myoc",
            artifact: "desktop",
            channel: "stable",
            sequence: seq,
            version,
            target_key: FILES,
            size: files["size"]
                .as_u64()
                .filter(|n| (1..=1048576).contains(n))
                .ok_or_else(invalid)?,
            checksum,
        };
        self.trust
            .verify_target(meta, files["signature"].as_str(), None)?;
        let parser = StaticJsonFeed::new(&self.source.manifest)
            .with_expected_identity("myoc", "desktop", "stable")
            .with_preferred_targets(vec![TARGET.to_owned()]);
        // Serialize the parsed document once so both parsers agree even on duplicate keys.
        let mut outcome = parser
            .parse_body(&doc.to_string(), ctx, false)
            .map_err(|_| invalid())?;
        if let FeedOutcome::Available(candidate) = &mut outcome {
            let payload = candidate.offer.payload.as_mut().ok_or_else(invalid)?;
            if !matches!(payload.checksum, Checksum::Sha256(_))
                || archive["sha256"] != payload.checksum.to_hex()
            {
                return Err(invalid());
            }
            // Rune allows a version fallback even after a known digest mismatch. Exclude those
            // patches here. Rune checks each selected patch's signature before any download.
            payload.deltas.retain(|p| {
                p.format == PatchFormat::OcPatchV1
                    && matches!(p.checksum, Checksum::Sha256(_))
                    && p.from_version.as_deref() == Some(ctx.current_version)
                    && ctx
                        .installed_sha256
                        .is_none_or(|sha| sha.eq_ignore_ascii_case(&p.from_sha256))
                    && p.url
                        == format!(
                            "{prefix}.from-{}-{}.ocpatch",
                            ctx.current_version, p.from_sha256
                        )
            });
            *self.candidate.lock().map_err(|_| invalid())? = Some(Release {
                version: version.to_owned(),
                archive: payload.checksum.to_hex(),
                catalog: checksum.to_hex(),
            });
        }
        // The engine verifies the archive signature and advances the sequence before check returns.
        Ok(outcome)
    }
}
