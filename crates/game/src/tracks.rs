//! The circuit catalogue. Each circuit has its own shape: a long, thin
//! coast road, a loop round a lake with a switchback climb, and a canyon
//! arrowhead with a diagonal straight and square town corners.

use crate::theme::{ALPINE_LAKE, DUSK_CANYON, GOLDEN_COAST};
use crate::track::TrackDef;

const GOLDEN_COAST_POINTS: &[[f32; 2]] = &[
    // Over a kilometre of cliff-top straight along the sea.
    [-430.0, -214.0],
    [-200.0, -222.0],
    [200.0, -222.0],
    [470.0, -212.0],
    // Hairpin at its far end.
    [565.0, -196.0],
    [598.0, -158.0],
    [572.0, -120.0],
    [505.0, -112.0],
    // The road home runs inland: a string of sweepers and kinks.
    [425.0, -78.0],
    [335.0, -30.0],
    [250.0, -62.0],
    [160.0, -18.0],
    [60.0, 38.0],
    [-40.0, 12.0],
    [-140.0, 58.0],
    [-260.0, 40.0],
    [-370.0, 78.0],
    [-480.0, 48.0],
    // A long, fast loop back round to the cliffs.
    [-590.0, 2.0],
    [-648.0, -62.0],
    [-642.0, -132.0],
    [-612.0, -180.0],
];

const ALPINE_LAKE_POINTS: &[[f32; 2]] = &[
    // Lakeshore bends round the south and east of the water.
    [0.0, -276.0],
    [175.0, -247.0],
    [276.0, -156.0],
    [304.0, -37.0],
    // A left-right flick by the shore.
    [267.0, 46.0],
    [317.0, 129.0],
    [285.0, 221.0],
    [230.0, 304.0],
    [110.0, 336.0],
    // Switchbacks up the north slope: three hairpins, stacked.
    [-28.0, 339.0],
    [-72.0, 363.0],
    [-75.0, 405.0],
    [-37.0, 425.0],
    [110.0, 425.0],
    [198.0, 440.0],
    [219.0, 480.0],
    [189.0, 512.0],
    [55.0, 515.0],
    // Down off the mountain to the wide straight along the west shore.
    [-129.0, 504.0],
    [-248.0, 432.0],
    [-296.0, 304.0],
    [-304.0, 110.0],
    [-304.0, -92.0],
    // And round the south-west corner of the lake.
    [-267.0, -212.0],
    [-156.0, -269.0],
];

const DUSK_CANYON_POINTS: &[[f32; 2]] = &[
    // The canyon straight cuts diagonally across the floor.
    [-334.0, -218.0],
    [-161.0, -83.0],
    [126.0, 145.0],
    // Hairpin at its end.
    [193.0, 193.0],
    [251.0, 184.0],
    [264.0, 129.0],
    // Square corners through the old town.
    [244.0, 46.0],
    [242.0, -80.0],
    [267.0, -117.0],
    [345.0, -122.0],
    [416.0, -126.0],
    [443.0, -161.0],
    [444.0, -253.0],
    [416.0, -290.0],
    // Out along the canyon's south wall.
    [288.0, -301.0],
    [161.0, -345.0],
    [104.0, -402.0],
    [-69.0, -428.0],
    [-345.0, -423.0],
    // A second hairpin, back onto the straight.
    [-472.0, -414.0],
    [-518.0, -370.0],
    [-494.0, -324.0],
];

pub const CATALOG: [TrackDef; 3] = [
    TrackDef {
        slug: "golden-coast",
        name: "Golden Coast",
        blurb: "Sunset run along the sea cliffs. A long, narrow coast road: a kilometre of wide cliff-top straight with kickers, a hairpin, then a twisting run home inland.",
        points: GOLDEN_COAST_POINTS,
        half_width: 7.0,
        laps: 3,
        theme: GOLDEN_COAST,
    },
    TrackDef {
        slug: "alpine-lake",
        name: "Alpine Lake",
        blurb: "Clear afternoon around a mountain lake. Sweeping lakeshore bends, a switchback climb with three hairpins and a wide straight down the west shore.",
        points: ALPINE_LAKE_POINTS,
        half_width: 6.5,
        laps: 3,
        theme: ALPINE_LAKE,
    },
    TrackDef {
        slug: "dusk-canyon",
        name: "Dusk Canyon",
        blurb: "Red rock and street lamps at last light. A wide diagonal canyon straight, two hairpins and square town corners. Unforgiving.",
        points: DUSK_CANYON_POINTS,
        half_width: 6.5,
        laps: 3,
        theme: DUSK_CANYON,
    },
];

pub fn catalog() -> &'static [TrackDef] {
    &CATALOG
}

pub fn by_slug(slug: &str) -> Option<TrackDef> {
    CATALOG.iter().copied().find(|d| d.slug == slug)
}
