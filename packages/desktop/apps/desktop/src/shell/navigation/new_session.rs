//! The project-sidebar New session action, carrying the active draft or the newest away draft
//! so the floating sidebar needs no separate Drafts row.

use opencode_i18n::t;
use opencode_ui::focus::FocusExt;
use opencode_ui::palette::Pal;
use rune::{Color, El, Tx, el, icon, row, text};
use rune_theme_opencode::icons as ic;

use super::drafts;
use crate::view::UI;
use crate::view::sidebar::section_head;
use crate::{App, Route};

const DRAFT_BADGE: rune::TextStyle = rune::TextStyle::new(11.0, 440.0).lh(14.0);

#[derive(Clone, PartialEq, Eq, Hash)]
pub(super) enum NewSessionButtonState {
    Idle,
    OnEmptyDraft,
    OnDraft {
        preview: String,
    },
    AwayWithDraft {
        draft_id: String,
        preview: String,
        count: usize,
    },
}

pub(super) fn state(s: &App) -> NewSessionButtonState {
    let route = rune::Tracked::untracked(&s.route);
    if !s.settings_open()
        && let Route::Draft(id) = &*route
    {
        if drafts::draft_has_content_untracked(s, id) {
            return NewSessionButtonState::OnDraft { preview: drafts::preview(s, id) };
        }
        return NewSessionButtonState::OnEmptyDraft;
    }
    let ids = drafts::content_draft_ids(s);
    let count = ids.len();
    let Some(draft_id) = ids.into_iter().next() else {
        return NewSessionButtonState::Idle;
    };
    let preview = drafts::preview(s, &draft_id);
    NewSessionButtonState::AwayWithDraft { draft_id, preview, count }
}

pub(super) fn button(s: &App, p: &Pal, state: &NewSessionButtonState) -> El {
    if matches!(state, NewSessionButtonState::OnDraft { .. }) {
        let route = rune::Tracked::untracked(&s.route);
        if let Route::Draft(id) = &*route {
            crate::view::note_draft_title_rendered(s, id);
        }
    }
    let active = matches!(state, NewSessionButtonState::OnEmptyDraft | NewSessionButtonState::OnDraft { .. });
    let ink = if active { p.text } else { p.faint };
    let label = match state {
        NewSessionButtonState::OnDraft { preview } => preview.clone(),
        _ => t!("command.session.new").to_owned(),
    };
    let mut b = row()
        .key("nav-new")
        .role("button")
        .label(label)
        .h(36.0)
        .w_full()
        .px(8.0)
        .gap(8.0)
        .center_y()
        .radius(9.0)
        .focus_inset(p)
        .hover_group_focus()
        .fill(if active { p.pressed } else { Color::TRANSPARENT })
        .hover(if active { Color::TRANSPARENT } else { p.hover })
        .press(if active { Color::TRANSPARENT } else { p.pressed })
        .child(icon(&ic::EDIT, 16.0).color(ink).group_color(p.text));
    match state {
        NewSessionButtonState::Idle => {
            b = b
                .child(section_head::fade(text(t!("command.session.new")).font(UI).color(ink).group_color(p.text), UI))
                .on_press(|s: &mut App, tx: &mut Tx| s.new_session(tx));
        }
        NewSessionButtonState::OnEmptyDraft => {
            b = b
                .child(section_head::fade(text(t!("command.session.new")).font(UI).color(ink).group_color(p.text), UI))
                .on_press(focus_or_new);
        }
        NewSessionButtonState::OnDraft { preview } => {
            let preview = preview.clone();
            b = b
                .child(
                    text(preview)
                        .font(UI)
                        .color(ink)
                        .group_color(p.text)
                        .grow(1.0)
                        .shrink()
                        .min_w(0.0)
                        .truncate()
                        .dir(rune::Direction::Auto),
                )
                .child(badge(p, t!("rune.search.draft").to_owned(), false))
                .on_press(focus_or_new);
        }
        NewSessionButtonState::AwayWithDraft { draft_id, preview, count } => {
            let id = draft_id.clone();
            let count = *count;
            let badge_label = if count > 1 {
                format!("{} · {count}", t!("rune.search.draft"))
            } else {
                t!("rune.search.draft").to_owned()
            };
            b = b
                .help(preview.clone())
                .child(
                    section_head::fade(text(t!("command.session.new")).font(UI).color(ink).group_color(p.text), UI)
                        .grow(1.0)
                        .shrink()
                        .min_w(0.0),
                )
                .child(badge(p, badge_label, true))
                .on_press(move |s: &mut App, tx: &mut Tx| s.select_tab(&id, tx));
        }
    }
    b
}

fn focus_or_new(s: &mut App, tx: &mut Tx) {
    if matches!(&*rune::Tracked::untracked(&s.route), Route::Draft(_)) && !s.settings_open() {
        let _ = s.focus_composer(tx);
        return;
    }
    s.new_session(tx);
}

fn badge(p: &Pal, label: String, dot: bool) -> El {
    let mut b = row().key("nav-new-draft-badge").gap(4.0).h(18.0).px(6.0).center_y().radius(9.0).fill(p.layer2);
    if dot {
        b = b.child(el().size(6.0, 6.0).radius(3.0).fill(p.bg_accent));
    }
    b.child(text(label).font(DRAFT_BADGE).color(p.muted))
}
