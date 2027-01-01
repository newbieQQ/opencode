//! Settings › Plugins: each plugin with where it runs from, its state, Reload and its switch,
//! then the settings rows each running plugin registered, under its name.

use opencode_ui::virtual_key::with_prefixed_key;
use rune::{El, Tx, col, row, text};

use crate::App;
use crate::palette::Pal;
use crate::plugin_host::icons::intern;
use crate::plugin_host::{Life, Plugin, Tier, dormant, reload_plugin, toggle};
use crate::view::UI_MED;

const STABLE: bool = match option_env!("OPENCODE_RUNE_BUILD_CHANNEL") {
    Some(channel) => matches!(channel.as_bytes(), b"stable"),
    None => false,
};

fn show_dev_untracked(app: &App) -> bool {
    !STABLE || (cfg!(feature = "knobs") && rune::Tracked::untracked(&app.diag.knobs).open)
}

fn show_dev(app: &App) -> bool {
    !STABLE || (cfg!(feature = "knobs") && app.diag.knobs.open)
}

fn can_toggle(lp: &Plugin, dev: bool) -> bool {
    dev || lp.tier != Tier::Bundled || lp.manifest.navigation.is_some()
        || lp.manifest.id == crate::plugin_host::MYOC_REMOTE || matches!(lp.life, Life::Disabled)
}

fn listed_in_settings(lp: &Plugin, dev: bool) -> bool {
    // Keep broken built-ins visible for recovery even when their switch is protected.
    can_toggle(lp, dev) || matches!(lp.life, Life::Errored { .. } | Life::Refused(_))
}

/// Scoped plugin surface version for the inline Settings `rune::region_with` boundary.
/// Tracks plugin lifecycle, settings pages/rows/tooltips, server auth actions on `Page::Servers`,
/// and rounded VM memory / console counts only while `Page::Plugins` is open.
pub(crate) fn settings_surfaces_version(app: &App) -> u64 {
    use std::hash::{Hash, Hasher};
    use crate::settings::pages::Page;

    let plugins = rune::Tracked::untracked(&app.plugins);
    let pages = app.kernel.slots.untracked(&crate::settings::SETTINGS_PAGES);
    let page = &pages.page;
    let on_plugins = matches!(page, Page::Plugins);
    let on_servers = matches!(page, Page::Servers);
    let on_local_server = pages.server.key.is_sidecar();
    let on_active_server = crate::servers::runtime::same_peer_key(&pages.server.key, crate::servers::runtime::active(app));
    let dev = show_dev_untracked(app);
    let mut h = std::hash::DefaultHasher::new();
    (
        crate::plugin_host::epoch(),
        *app.appearance_state.reduced_motion,
        rune::Tracked::version(&app.plugins),
        super::tooltip::slot_version_any(app, &["page:", "page-actions:", "setting:", "server:"]),
        crate::plugin_host::server_sources::version(),
        on_plugins.then(crate::plugin_host::console::version),
        on_local_server,
        on_active_server,
        dev,
    )
        .hash(&mut h);
    for pl in &plugins.list {
        let c = pl.half.contribs.borrow();
        let has_settings = !c.settings_pages.is_empty() || !c.settings.is_empty() || !c.menu_items.is_empty();
        drop(c);
        (pl.half.id.as_ref(), pl.life.listed(), pl.running(), pl.life.label(), pl.life.why()).hash(&mut h);
        if on_plugins && dev {
            pl.memory_bytes_split().hash(&mut h);
        }
        if has_settings || on_plugins || on_servers {
            pl.half.surface_version(pl.script()).hash(&mut h);
            for (key, deps) in pl.half.reads.borrow().iter() {
                if key.starts_with("page:")
                    || key.starts_with("page-actions:")
                    || key.starts_with("setting:")
                    || key.starts_with("server:")
                {
                    key.hash(&mut h);
                    for dep in deps {
                        super::surfaces::hash_dep_scoped(app, plugins, dep, &mut h);
                        // Settings › Updates says how far a check someone waits on is.
                        if matches!(dep, crate::plugin_host::cx::Dep::Updater) {
                            crate::updater::progress_revision_untracked(app).hash(&mut h);
                        }
                    }
                }
            }
        }
    }
    if on_servers {
        for c in crate::plugin_host::contributed_servers(app) {
            (
                c.key.as_str(),
                c.rec.state.as_str(),
                crate::plugin_host::servers::authenticating(c.key.as_str()),
                crate::plugin_host::servers::can_authenticate(c.key.as_str()),
            )
                .hash(&mut h);
        }
    }
    h.finish()
}

/// Client-wide management. A selected server on the Extensions page never hides desktop plugins.
/// Stable builds keep core services protected and expose optional desktop plugins.
pub fn settings_section(s: &App, p: &Pal) -> Option<El> {
    let plugins = &rune::Tracked::untracked(&s.plugins).list;
    let dev = show_dev(s);
    let visible: Vec<&Plugin> = plugins.iter().filter(|lp| listed_in_settings(lp, dev)).collect();
    let own: Vec<El> = (0..plugins.len()).filter_map(|i| plugin_rows(s, p, i)).collect();
    if visible.is_empty() && own.is_empty() {
        return None;
    }
    let mut root = col().key("plugins-settings").w_full().gap(32.0);
    let selected = s.settings.new_navigation.layout.as_deref().map(|x| x.id.as_ref());
    for (layouts, key, label) in [
        (true, "plugins-layouts", opencode_i18n::t!("navigation.setting.mode.title")),
        (false, "plugins-list", opencode_i18n::t!("settings.extensions.tab.plugins")),
    ] {
        let group: Vec<_> = visible.iter().copied().filter(|lp| lp.manifest.navigation.is_some() == layouts).collect();
        if group.is_empty() { continue; }
        let rows = group.into_iter().map(|lp| {
            let active = selected == Some(lp.manifest.id.as_str());
            let title = format!("{} {}", lp.manifest.name, lp.manifest.version);
            let about = crate::settings::about(p, &status(p, lp, dev)).wrap_anywhere();
            crate::settings::setting_with(p, &format!("plugin-{}", lp.manifest.id), &title, about, controls(p, lp, dev, active), true)
        }).collect();
        root = root.child(crate::settings::section(p, label, crate::settings::list(p, key, rows)));
    }
    Some(root.children(own))
}

fn status(p: &Pal, lp: &Plugin, dev: bool) -> String {
    let tier = match lp.tier {
        Tier::Bundled => opencode_i18n::t!("settings.plugins.builtin"),
        tier => tier.label(),
    };
    let state = super::inspector::status_meta(p, &lp.life).1;
    let source = match lp.half.provenance.borrow().as_deref().filter(|s| !s.is_empty()) {
        Some(prov) => format!("{tier} ({prov})"),
        None => tier.to_owned(),
    };
    let mut meta = if dev {
        format!("{source} · JS {} · {state}", lp.manifest.contract)
    } else {
        format!("{source} · {state}")
    };
    if dev {
        let mem = lp.memory_bytes();
        if mem > 0 {
            meta.push_str(" · ");
            meta.push_str(&format_memory(mem));
        }
    }
    let mut parts = vec![meta];
    // A layout can be off or dormant when the user browses the available choices.
    let description = lp.manifest.navigation.as_ref().and_then(|_| {
        let catalogs = if lp.running() { lp.half.catalogs.borrow().clone() } else { lp.origin.own_catalogs() };
        catalogs.get(opencode_i18n::locale().id(), "manifest.description").map(|s| s.into_owned())
    });
    parts.extend(description.or_else(|| lp.manifest.description.clone()).filter(|d| !d.is_empty()));
    if !opencode_plugin_runtime::capabilities::is_privileged_tier(lp.tier) {
        let declared = opencode_plugin_runtime::capabilities::CapabilitySet::declared(&lp.manifest);
        if declared.is_empty() {
            parts.push(opencode_i18n::t!("rune.plugins.capabilities.readOnly").to_owned());
        } else {
            let list = opencode_plugin_runtime::capabilities::summary(declared);
            parts.push(opencode_i18n::t!("rune.plugins.capabilities.list", list = &list));
        }
    }
    parts.extend(lp.life.why().map(str::to_owned));
    // The inspector shows bundled sources. Only external plugins need their path in the list.
    if lp.tier != Tier::Bundled {
        parts.push(format!("\u{2066}{}\u{2069}", lp.origin.describe()));
    }
    parts.join("\n")
}

fn format_memory(bytes: usize) -> String {
    let kb = (bytes as f64 / 1024.0).round() as u64;
    if kb >= 1024 {
        format!("{:.1} MB", bytes as f64 / (1024.0 * 1024.0))
    } else {
        format!("{} KB", kb.max(1))
    }
}

fn controls(p: &Pal, lp: &Plugin, dev: bool, active: bool) -> El {
    let id = lp.manifest.id.clone();
    let layout = lp.manifest.navigation.is_some();
    let switchable = can_toggle(lp, dev)
        && matches!(lp.life, Life::Running(_) | Life::Reloading(_) | Life::Disabled | Life::Errored { .. } | Life::AwaitingTrust | Life::Dormant);
    let toggle = switchable.then(|| {
        let id = id.clone();
        // Enabled-but-failed plugins show ON so the switch disables them while Reload retries.
        let on = lp.life.listed() || matches!(lp.life, Life::Errored { .. });
        crate::settings::switch(p, &format!("plugin-switch-{id}"), on).on_press(move |app: &mut App, tx: &mut Tx| {
            toggle(app, &id, tx);
            if layout && !on && app.plugins.listed().any(|(_, p)| p.manifest.id == id) {
                crate::plugin_host::navigation::select(app, &id, tx);
            }
        })
    });
    let select = (layout && lp.life.listed()).then(|| {
        if active {
            return rune::icon(&rune_theme_opencode::icons::CHECK_SMALL, 16.0).color(p.text);
        }
        let id = id.clone();
        let label = opencode_i18n::t!("dialog.model.hint.select");
        row().key(format!("plugin-select-{id}")).role("button").label(label)
            .h(28.0).px(10.0).center().radius(6.0).border(0.5, p.border).hover(p.hover).press(p.pressed)
            .on_press(move |app: &mut App, tx: &mut Tx| crate::plugin_host::navigation::select(app, &id, tx))
            .child(text(label).font(UI_MED).color(p.text))
    });
    let inspect = dev.then(|| {
        let id = id.clone();
        let label = opencode_i18n::t!("rune.plugins.inspect");
        with_prefixed_key("plugin-inspect-", &id, |k| row().key(k))
            .role("button")
            .label(label)
            .h(28.0)
            .px(10.0)
            .center()
            .radius(6.0)
            .border(0.5, p.border)
            .hover(p.hover)
            .press(p.pressed)
            .on_press(move |app: &mut App, tx: &mut Tx| {
                super::inspector::open(app, id.clone(), tx);
            })
            .child(text(label).font(UI_MED).color(p.text))
    });
    let reload = matches!(lp.life, Life::Running(_) | Life::Errored { .. } | Life::Dormant).then(|| {
        let label = opencode_i18n::t!("rune.plugins.reload");
        with_prefixed_key("plugin-reload-", &id, |k| row().key(k))
            .role("button")
            .label(label)
            .h(28.0)
            .px(10.0)
            .center()
            .radius(6.0)
            .border(0.5, p.border)
            .hover(p.hover)
            .press(p.pressed)
            .on_press(move |app: &mut App, tx: &mut Tx| {
                tx.instant();
                // A dormant one starts: what Reload gives a running one, its files' current setup.
                if app.plugins.find(&id).is_some_and(|i| matches!(app.plugins.list[i].life, Life::Dormant)) {
                    app.plugins.clear_model_badges(&id, None);
                }
                if dormant::wake(app, &id, dormant::Why::Use) {
                    return;
                }
                if let Some(i) = app.plugins.find(&id) {
                    reload_plugin(app, i);
                }
            })
            .child(text(label).font(UI_MED).color(p.text))
    });
    row().gap(8.0).center_y().children(select).children(inspect).children(reload).children(toggle)
}

/// The settings rows plugin `i` registered, under its name.
fn plugin_rows(s: &App, p: &Pal, i: usize) -> Option<El> {
    let lp = &rune::Tracked::untracked(&s.plugins).list[i];
    if !lp.running() {
        if !lp.half.contribs.borrow().settings.is_empty() {
            dormant::want_now(s, &lp.manifest.id);
        }
        return None;
    }
    let rows = super::surfaces::setting_rows(s, p, i);
    if rows.is_empty() {
        return None;
    }
    let card = crate::settings::settings_card(p, &format!("plugin-{}-settings", lp.manifest.id), rows.iter().map(|(k, t, d, c)| (k.clone(), t.as_str(), d.clone(), c.clone())));
    Some(crate::settings::section(p, intern(&lp.manifest.name), card))
}
