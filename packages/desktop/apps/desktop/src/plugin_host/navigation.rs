//! Project a navigation manifest into the window only while its owner is available.
//! Dormant plugins retain their layout without running JavaScript for persistent chrome.

use opencode_feature_settings::new_navigation::{Layout, Provider};
use opencode_kernel::Slot;
use rune::{Tracked, Tx};
use std::sync::Arc;

use super::Tier;
use crate::App;

pub(super) static STAMP: Slot<Option<(u64, u64, u64)>> = Slot::new();

/// Boot planning sees manifests before the window owns any plugin instances.
pub(super) fn preferred<'a>(app: &'a App, default: Option<&'a str>) -> Option<&'a str> {
    match &Tracked::untracked(&app.settings).new_navigation.provider {
        Provider::Native => None,
        Provider::Automatic => default,
        Provider::Plugin(id) => Some(id),
    }
}

/// The splash can reserve the bundled layout's space before its window plugin starts.
#[cfg(not(target_arch = "wasm32"))]
pub(crate) fn launch_navigation(app: &App) -> Option<&opencode_plugin_spec::ManifestNavigation> {
    if let Some(spec) = app.settings.new_navigation.contribution() {
        return Some(spec);
    }
    let plugins = Tracked::untracked(&app.plugins);
    let queued = plugins.boot.later();
    let default = queued.iter().find(|f| f.tier == Tier::Bundled && f.manifest.navigation.is_some());
    let id = preferred(app, default.map(|f| f.manifest.id.as_str()))?;
    if !plugins.plugin_available(id) { return None; }
    queued.iter().find(|f| f.tier == Tier::Bundled && f.manifest.id == id)?.manifest.navigation.as_deref()
}

pub(super) fn poll(app: &mut App, tx: &mut Tx) -> bool {
    let stamp = (Tracked::version(&app.plugins), super::contrib::epoch(), Tracked::version(&app.settings));
    if app.kernel.slots.untracked(&STAMP) == &Some(stamp) { return false; }
    *app.kernel.slots.get_mut(&STAMP) = Some(stamp);
    if !apply(app) { return false; }
    app.sync_tab_layout(tx);
    // A wider tab can leave the viewport without changing the route or the strip's bounds.
    crate::view::tab_strip::reveal_current(app, tx);
    true
}

pub(super) fn apply(app: &mut App) -> bool {
    let current = Tracked::untracked(&app.settings).new_navigation.layout.as_deref();
    let list = &Tracked::untracked(&app.plugins).list;
    let default = list.iter().find(|p| p.tier == Tier::Bundled && p.manifest.navigation.is_some());
    let next = preferred(app, default.map(|p| p.manifest.id.as_str()))
        .and_then(|id| list.iter().find(|p| p.manifest.id == id && p.life.listed()))
        .and_then(|p| p.manifest.navigation.as_deref().map(|spec| (p, spec)));
    if current.map(|c| (&*c.id, &*c.title, &c.spec)) == next.map(|(p, spec)| (p.manifest.id.as_str(), p.manifest.name.as_str(), spec)) {
        return false;
    }
    let layout = next.map(|(p, spec)| {
        Arc::new(Layout { id: p.manifest.id.as_str().into(), title: p.manifest.name.as_str().into(), spec: spec.clone() })
    });
    app.settings.new_navigation.layout = layout;
    true
}

pub(super) fn select(app: &mut App, id: &str, tx: &mut Tx) {
    app.change_settings(|s| s.new_navigation.provider = Provider::Plugin(id.into()));
    poll(app, tx);
}
