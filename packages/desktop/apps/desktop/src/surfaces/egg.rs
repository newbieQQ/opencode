//! Desktop host adapter for `opencode-feature-egg` (`features/egg`).
//!
//! On `wasm32`, the 3D `wgpu` pin board, Brick Breaker game, and Web Audio synth are omitted to
//! keep `app_bg.wasm` lean; only the static new-session wordmark and a zero-sized `EGG` slot
//! remain so `view::draft` and `view::mod` work identically without `opencode-feature-egg`.

use opencode_kernel::Slot;

pub(crate) static EGG: Slot<Egg> = Slot::new();

#[cfg(not(target_arch = "wasm32"))]
mod native {
    pub use opencode_feature_egg::*;

    use opencode_kernel::{CommandEntry, Feature, KernelBuilder};

    use super::EGG;
    use crate::{App, Route};

    impl opencode_feature_egg::EggHost for App {
        fn egg(&self) -> &Egg {
            // Untracked: egg frames step and draw without the view running; `egg::poll` says when
            // the view must rebuild.
            self.kernel.slots.untracked(&EGG)
        }

        fn egg_mut(&mut self) -> &mut Egg {
            self.kernel.slots.get_mut(&EGG)
        }

        fn is_draft_route(&self) -> bool {
            matches!(&*self.route, Route::Draft(_))
        }

        fn interface_sounds(&self) -> bool {
            self.settings.sounds.interface
        }

        fn focus_composer(&mut self) {
            self.composer.focused = true;
        }

        fn is_gpu_renderer(&self) -> bool {
            self.active_renderer().is_gpu()
        }
    }

    /// Kernel feature registration for the new-session Easter egg.
    pub struct EggFeature;

    impl Feature<App> for EggFeature {
        fn id(&self) -> &'static str {
            "feature.egg"
        }

        fn register(&self, builder: &mut KernelBuilder<App>) {
            builder.register_slot(&EGG);
            builder.add_command(
                CommandEntry::from_key(
                    "egg.play",
                    opencode_i18n::key!("rune.egg.play"),
                    crate::commands::order::EGG_PLAY,
                    |s, tx| run_play_command(s, tx),
                )
                .when(|s| can_play_command(s)),
            );
            builder.schedule(crate::tick::stage::INGEST_LOCAL, "egg.poll", |s, now, tx| {
                poll(s, now, tx)
            });
            builder.add_visibility("egg.visibility", |s, shown, tx| visibility(s, shown, tx));
        }
    }
}

#[cfg(not(target_arch = "wasm32"))]
pub use native::*;

#[cfg(target_arch = "wasm32")]
mod web {
    use opencode_kernel::{Feature, KernelBuilder};

    use super::EGG;
    use crate::App;

    #[derive(Default)]
    pub struct Egg;

    /// Kernel feature registration for the no-op browser wordmark slot.
    pub struct EggFeature;

    impl Feature<App> for EggFeature {
        fn id(&self) -> &'static str {
            "feature.egg"
        }

        fn register(&self, builder: &mut KernelBuilder<App>) {
            builder.register_slot(&EGG);
        }
    }

    pub mod view {
        use opencode_ui::palette::Pal;
        use opencode_ui::wordmark::DraftMark;
        use rune::{El, row};

        use crate::App;

        /// Fit the visible MYOC bounds to the draft column as in `features/egg/src/view.rs`.
        pub fn wordmark(_s: &App, p: &Pal, _panel_width: f32, mark: DraftMark, _top: f32) -> El {
            row().key("wordmark-row").w_full().justify_center().child(mark.view(p).instant_changes())
        }
    }
}

#[cfg(target_arch = "wasm32")]
pub use web::*;
