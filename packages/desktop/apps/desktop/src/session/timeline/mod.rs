pub mod agent_rows;
pub mod auto_accept;
pub mod diagram;
pub mod find;
pub mod fork;
pub mod genui;
pub mod message_nav;
pub mod permission;
pub mod question;
pub mod rewind;
#[cfg(not(target_arch = "wasm32"))]
pub mod shell_fold;
#[cfg(not(target_arch = "wasm32"))]
pub mod short_group;
pub mod subagents;
pub mod todos;
pub mod tool_open;

use crate::App;
use rune::Tx;

/// Find and explicit message jumps need the conversation's scrollport mounted.
fn reveal_timeline(s: &mut App, session: &str, tx: &mut Tx) {
    if s.compact_tree_open() {
        s.set_compact_tree(false, tx);
    }
    if !s.panels_folded() {
        return;
    }
    if s.layout.narrow.tabs.is_open() {
        s.tabs_drawer(crate::narrow::TabsEvent::Changed { open: false }, tx);
    }
    if s.layout.narrow.more.is_open() {
        s.more_drawer(crate::narrow::MoreEvent::Close, tx);
    }
    if s.narrow_view() != crate::narrow::CONVERSATION {
        s.select_narrow_view(session, crate::narrow::CONVERSATION, tx);
    }
}

impl App {
    pub(crate) fn forget_timeline_place(&mut self, session: &str) {
        self.layout.narrow.forget_reading(session);
        self.timeline_fx.ends.forget(session);
    }
}
