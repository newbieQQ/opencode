//! Shared sidebar row pieces: the scroll top anchor.

use super::*;

/// Compact rows have a 3 pt gap in both the project tree and pinned stack.
pub(crate) fn compact_height(project_sidebar: bool) -> f32 {
    if project_sidebar { 31.0 } else { 28.0 }
}

/// Explicit top-proximity state for a virtualized sidebar scroll viewport.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) enum TopAnchor {
    #[default]
    PinnedTop,
    Free,
}

impl TopAnchor {
    pub(crate) fn step(&mut self, near_top: bool) -> bool {
        let next = if near_top { Self::PinnedTop } else { Self::Free };
        if *self == next {
            return false;
        }
        *self = next;
        true
    }
}

#[derive(Default)]
pub(crate) struct SidebarTopAnchors {
    pub nav_sessions: TopAnchor,
}

pub(crate) static SIDEBAR_TOP_ANCHORS: opencode_kernel::Slot<SidebarTopAnchors> =
    opencode_kernel::Slot::new();

/// A new draft and its first send replace rows above the viewport. Pin before layout
/// so Rune doesn't restore the old visible row or follow it when the list reorders.
pub(crate) fn start_at_top(s: &mut App, tx: &mut Tx) {
    use crate::tabs::actions::NavSurface;
    use crate::shell::navigation;
    // A keyboard reveal can still be waiting for its virtual row to mount.
    if s.nav_surface() != NavSurface::Sessions {
        return;
    }
    *navigation::state(s).deferred_focus.borrow_mut() = navigation::DeferredFocus::Idle;
    s.kernel.slots.get_mut(&SIDEBAR_TOP_ANCHORS).nav_sessions.step(true);
    tx.scroll_to_instant(navigation::list::SCROLL_KEY, 0.0, 0.0);
}
