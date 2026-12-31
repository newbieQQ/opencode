//! MYOC lettering for the draft, first launch, connection screen and About page.

use std::sync::OnceLock;

use rune::shape::FillRule;
use rune::{Color, Direction, El, Path, Shape, canvas};

use crate::palette::Pal;

pub const WIDTH: f32 = 1432.0;
pub const HEIGHT: f32 = 236.0;
pub const DRAFT_HEIGHT: f32 = 320.0;
pub const MYOC: [u8; 4] = [0, 1, 2, 3];
const CENTERS: [f32; 4] = [161.0, 562.0, 894.0, 1291.0];

/// The last contour is the blue square at the end of the C.
pub fn paths() -> &'static [Path; 5] {
    static PATHS: OnceLock<[Path; 5]> = OnceLock::new();
    PATHS.get_or_init(|| {
        [
            "M0 234V18Q0 2 16 2H54L161 109L268 2H306Q322 2 322 18V234H274V65L161 178L48 65V234Z",
            "M406 2H472L562 92L652 2H718L586 134V234H538V134Z",
            concat!(
                "M840 0H1022Q1038 0 1038 16V146C1038 206 1008 236 948 236H766Q750 236 750 220V90C750 30 780 0 840 0Z",
                "M844 44C812 44 798 58 798 90V192H944C976 192 990 178 990 146V44Z",
            ),
            "M1240 0H1360V44H1244C1212 44 1198 58 1198 90V192H1432V236H1166Q1150 236 1150 220V90C1150 30 1180 0 1240 0Z",
            "M1396 0H1424Q1432 0 1432 8V36Q1432 44 1424 44H1396Q1388 44 1388 36V8Q1388 0 1396 0Z",
        ]
        .map(Path::from_svg)
    })
}

pub fn blue(dark: bool) -> Color {
    rune::color::hex(if dark { "#60A5FA" } else { "#2563EB" }).unwrap_or(Color::BLACK)
}

// Inset the white fill by 12 units on light surfaces. The outside of the O and C
// stays on the same contours as the splash and the solid letters in dark mode.
fn insets() -> &'static [Path; 2] {
    static INSETS: OnceLock<[Path; 2]> = OnceLock::new();
    INSETS.get_or_init(|| {
        [
            concat!(
                "M840 12H1022Q1026 12 1026 16V146C1026 199 1001 224 948 224H766Q762 224 762 220V90C762 37 787 12 840 12Z",
                "M844 32C805 32 786 51 786 90V204H944C983 204 1002 185 1002 146V32Z",
            ),
            "M1240 12H1348V32H1244C1205 32 1186 51 1186 90V204H1420V224H1166Q1162 224 1162 220V90C1162 37 1187 12 1240 12Z",
        ]
        .map(Path::from_svg)
    })
}

fn lettering(letters: [u8; 4], dark: bool, blue: Color) -> Shape {
    let mut shape = Shape::with_capacity(if dark { 5 } else { 7 });
    for (slot, letter) in letters.into_iter().enumerate() {
        let i = usize::from(letter);
        let dx = CENTERS[slot] - CENTERS[i];
        // About shuffles the letters. The white inset and square move with their letter.
        let fill = |shape: Shape, path: &Path, color| {
            if dx == 0.0 {
                return shape.fill_path_with(path, FillRule::EvenOdd, color);
            }
            let mut moved = path.clone();
            for subpath in &mut moved.subpaths {
                for point in &mut subpath.points {
                    point[0] += dx;
                }
            }
            shape.fill_path_with(&moved, FillRule::EvenOdd, color)
        };
        let color = if dark && i >= 2 { Color::WHITE } else { blue };
        shape = fill(shape, &paths()[i], color);
        if !dark && i >= 2 {
            shape = fill(shape, &insets()[i - 2], Color::WHITE);
        }
        if i == 3 {
            shape = fill(shape, &paths()[4], blue);
        }
    }
    shape
}

pub fn compact(p: &Pal, width: f32, letters: [u8; 4]) -> El {
    canvas(lettering(letters, p.dark, blue(p.dark)).view_box(WIDTH, HEIGHT))
        .size(width, width * HEIGHT / WIDTH)
        .dir(Direction::Ltr)
        .unmirrored()
}

/// Occupied columns of the reflected silhouette, from the baseline down.
const REFLECTION: [(f32, &[(u8, u8)]); 6] = [
    (0.35, &[(0, 4), (24, 28), (47, 51), (65, 86), (100, 124)]),
    (0.28, &[(0, 4), (24, 28), (47, 51), (65, 88), (100, 124)]),
    (0.21, &[(0, 4), (24, 28), (47, 51), (65, 89), (100, 124)]),
    (
        0.14,
        &[(0, 4), (24, 28), (47, 51), (65, 69), (85, 90), (100, 104)],
    ),
    (
        0.085,
        &[
            (0, 4),
            (12, 16),
            (24, 28),
            (47, 51),
            (65, 69),
            (86, 90),
            (100, 104),
        ],
    ),
    (
        0.035,
        &[
            (0, 4),
            (11, 17),
            (24, 28),
            (47, 51),
            (65, 69),
            (86, 90),
            (100, 104),
        ],
    ),
];

#[derive(Clone, Copy)]
pub enum DraftMark {
    Reflected(f32),
    Plain(f32),
}

impl DraftMark {
    pub fn size(self) -> [f32; 2] {
        match self {
            Self::Reflected(w) => [w, w * DRAFT_HEIGHT / WIDTH],
            Self::Plain(w) => [w, w * HEIGHT / WIDTH],
        }
    }

    pub fn view(self, p: &Pal) -> El {
        match self {
            Self::Reflected(w) => reflected(p, w),
            Self::Plain(w) => compact(p, w, MYOC),
        }
        .key("wordmark")
        .role("img")
        .label("MYOC")
    }
}

fn reflected(p: &Pal, width: f32) -> El {
    let blue = blue(p.dark);
    let mut shape = lettering(MYOC, p.dark, blue).view_box(WIDTH, DRAFT_HEIGHT);
    let pitch = WIDTH / 124.0;
    for (row, (alpha, spans)) in REFLECTION.into_iter().enumerate() {
        let side = pitch * (0.9 - 0.093 * row as f32);
        let inset = (pitch - side) / 2.0;
        let y = HEIGHT + 10.0 + row as f32 * pitch + inset;
        for &(start, end) in spans {
            let ink = if p.dark && start >= 65 {
                Color::WHITE
            } else {
                blue
            };
            for col in start..end {
                let x = f32::from(col) * pitch + inset;
                shape = shape.rounded_rect([x, y, side, side], side * 0.16, ink.alpha(alpha));
            }
        }
    }
    canvas(shape)
        .size(width, width * DRAFT_HEIGHT / WIDTH)
        .dir(Direction::Ltr)
        .unmirrored()
}
