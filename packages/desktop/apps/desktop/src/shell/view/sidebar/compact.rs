use opencode_i18n::t;
use opencode_plugin_spec::RailAction;
use opencode_ui::focus::FocusExt;
use opencode_ui::scroller::{Bar, scroller};
use rune::{Color, El, Shadow, Tx, col, el, icon, row};

use super::super::titlebar;
use super::{COMPACT_RAIL_W, GAP_ROOM, chrome, contents_region, ic};
use crate::App;
use crate::palette::Pal;

/// Below 1200 pt the project tree folds into a 64 pt rail. The expand button and project
/// shortcuts open the tree in a floating panel.
pub(super) fn rail(s: &App, p: &Pal, aside: El) -> El {
    let open = s.compact_tree_open();
    let button = |item: El| item.size(40.0, 40.0).radius(11.0);
    let btn = |key: &str, label: String, child: El, pressed: bool| -> El {
        let mut b = button(row())
            .key(key.to_owned())
            .role("button")
            .label(label)
            .focus_inset(p)
            .center()
            .hover(if pressed { Color::TRANSPARENT } else { p.hover })
            .press_color(p.icon)
            .child(child);
        if pressed { b = b.fill(p.pressed); }
        b
    };
    let expand = btn(
        "compact-expand",
        t!("rune.a11y.sidebar").to_owned(),
        icon(&ic::SIDEBAR, 18.0).color(if open { p.icon } else { p.icon_muted }),
        open,
    )
    .help(t!("rune.a11y.sidebar"))
    .on_press(|s: &mut App, tx: &mut Tx| s.set_compact_tree(!s.compact_tree_open(), tx));
    let mut items = col().w_full().gap(5.0).items_center().child(expand);
    if chrome().layout != crate::layout_state::TabLayout::Horizontal {
        items = items.child(btn("compact-new", t!("command.session.new").to_owned(), icon(&ic::PLUS, 18.0).color(p.icon_muted), false)
            .help(t!("command.session.new"))
            .on_press(|s: &mut App, tx: &mut Tx| s.new_session(tx)));
    }
    for action in s.settings.new_navigation.rail() {
        let item = match action {
            RailAction::Home | RailAction::Automations => titlebar::rail_action(s, p, action),
            RailAction::Search => titlebar::rail_action(s, p, action).key("compact-search"),
            RailAction::Spacer | RailAction::Settings => continue,
        };
        items = items.child(button(item));
    }
    items = items.child(el().key("compact-sep").w(24.0).h(1.0).fill(p.border));
    let active_project = s.active_session_id().and_then(|id| s.session_untracked(id)).map(|info| info.project.clone()).unwrap_or_default();
    for project in s.projects.iter().filter(|p| !p.id.is_empty() && p.id != "global").take(4) {
        let label = project.name.clone();
        let badge = crate::icons::badge_at(s, p, Some(project), &label, 24.0);
        let pressed = active_project.as_str() == project.id.as_str();
        items = items.child(
            btn(&format!("compact-project-{}", project.id), label.clone(), badge, pressed)
                .help(label)
                .on_press(|s: &mut App, tx: &mut Tx| s.set_compact_tree(true, tx)),
        );
    }
    // Keep pairing and settings reachable even when the project shortcuts overflow.
    let scroll = scroller("compact-scroll").bar(Bar::ScrollView)
        .build::<App>(p, col().w_full().grow(1.0).shrink().min_h(0.0), items);
    let inner = col()
        .key("compact-rail")
        .w(COMPACT_RAIL_W - 5.0)
        .ml(5.0)
        .mt(chrome().top())
        .mb(5.0)
        .pt(5.0)
        .pb(8.0)
        .gap(5.0)
        .items_center()
        .radius(14.0)
        .fill(p.bg_base)
        .border(1.0, p.border_muted)
        .child(scroll)
        .children(titlebar::pairing_button(s, p).map(button))
        .child(button(titlebar::rail_action(s, p, &RailAction::Settings)).key("compact-settings"));
    aside.w(COMPACT_RAIL_W + GAP_ROOM).child(inner)
}

/// The floating panel reuses the project tree. Rune dismisses it on an outside click or Escape.
pub(in crate::shell::view) fn compact_tree_overlay(s: &App, p: &Pal) -> Vec<El> {
    if !s.compact_tree_open() {
        return Vec::new();
    }
    let top = chrome().top();
    let shade = el()
        .key("compact-tree-backdrop")
        .pin(Some(0.0), Some(top), Some(0.0), Some(0.0))
        .fill(p.shadow.alpha(0.25));
    let tree = col()
        .key("compact-tree")
        .label_static(t!("rune.a11y.sidebar"))
        // Start on the tree itself so Enter cannot trigger its first action or the covered editor.
        .focusable(true)
        .autofocus()
        .modal_tx(true, |s: &mut App, tx| s.set_compact_tree(false, tx))
        .pin(Some(COMPACT_RAIL_W + 5.0), Some(top), None, Some(5.0))
        .w(268.0)
        .fill(p.bg_base)
        .radius(14.0)
        .clip_rounded(14.0)
        .border(1.0, p.border_muted)
        .box_shadow(Shadow { blur: 24.0, color: p.shadow.alpha(0.35), ..Shadow::default() })
        .child(contents_region(s, p, 6.0, false));
    vec![shade, tree]
}
