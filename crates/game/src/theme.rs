//! Per-circuit environment: landform, light, sky and palette.
//!
//! Pure data. The game uses the landform to shape terrain and the road's
//! elevation; the renderer reads the light/sky/palette fields. Colours are
//! linear RGB; light intensities are HDR (values above 1 bloom).

use crate::noise::{fbm, ridged, smoothstep};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Landform {
    /// Sea to the south, rolling headlands, mountains far to the north.
    Coast,
    /// A ring of snow-capped peaks around a high lake.
    Alpine,
    /// Red mesas and dry washes under a dusk sky.
    Canyon,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TreeStyle {
    Pine,
    Broadleaf,
    Palm,
    Cactus,
}

#[derive(Debug, Clone, Copy)]
pub struct Theme {
    pub landform: Landform,
    pub seed: u32,
    /// Sun direction as (elevation, azimuth) in radians; azimuth 0 = +x.
    pub sun_elevation: f32,
    pub sun_azimuth: f32,
    pub sun_color: [f32; 3],
    pub sky_zenith: [f32; 3],
    pub sky_horizon: [f32; 3],
    /// Bounce light from the ground for the hemisphere ambient term.
    pub ground_bounce: [f32; 3],
    pub fog_density: f32,
    pub cloud_cover: f32,
    pub exposure: f32,
    pub water_level: f32,
    pub water_color: [f32; 3],
    pub grass: [f32; 3],
    pub grass_dry: [f32; 3],
    pub rock: [f32; 3],
    pub sand: [f32; 3],
    /// Height above which snow settles on gentle slopes (f32::MAX for none).
    pub snow_line: f32,
    pub trees: [TreeStyle; 2],
    /// Tree density multiplier (1 = forested).
    pub tree_density: f32,
    /// Street lamps along the circuit (they glow at dusk).
    pub lamps: bool,
    /// Grade: warm/cool tint applied in post (linear multipliers).
    pub grade: [f32; 3],
}

impl Theme {
    /// The landform's natural height at (x, z), before the road carves it.
    pub fn natural_height(&self, x: f32, z: f32) -> f32 {
        let s = self.seed;
        match self.landform {
            Landform::Coast => {
                // Sea south of z≈-330, headland plateau, mountains north.
                let shore = smoothstep(-560.0, -230.0, z + fbm(x * 0.004, z * 0.004, 2, s) * 90.0);
                let base = -22.0 + 34.0 * shore;
                let hills = fbm(x * 0.0045, z * 0.0045, 5, s) * 18.0 * shore;
                let far = smoothstep(500.0, 1700.0, z) + 0.6 * smoothstep(900.0, 2200.0, x.abs());
                let mountains = ridged(x * 0.0016, z * 0.0016, 5, s ^ 0xa5) * 330.0 * far;
                base + hills + mountains
            }
            Landform::Alpine => {
                let r = (x * x + z * z).sqrt();
                let bowl = -26.0 * (-(r / 210.0).powi(2)).exp();
                let rise = smoothstep(450.0, 1500.0, r);
                let hills = fbm(x * 0.005, z * 0.005, 5, s) * 22.0;
                let peaks = ridged(x * 0.0013, z * 0.0013, 6, s ^ 0x5c) * 620.0 * rise;
                18.0 + bowl + hills + peaks
            }
            Landform::Canyon => {
                // Flat washes broken by terraced mesas.
                let n = fbm(x * 0.0022, z * 0.0022, 4, s);
                let mesa = smoothstep(0.08, 0.22, n);
                let terrace = (mesa * 4.0).floor() / 4.0 * 0.5 + mesa * 0.5;
                let r = (x * x + z * z).sqrt();
                let rim = smoothstep(700.0, 1600.0, r);
                let cliffs = terrace * (60.0 + 140.0 * rim);
                let wash = fbm(x * 0.01, z * 0.01, 3, s ^ 3) * 3.0;
                8.0 + cliffs + wash + rim * 40.0
            }
        }
    }

    /// Extra relief laid over [`Theme::natural_height`] well away from the
    /// road: gullies and arêtes on the Alpine peaks, headlands and islands
    /// off the coast, fluted buttes round the canyon. The road's own line
    /// never sees it (see `Track::ground_height`), so it is scenery only.
    pub fn relief(&self, x: f32, z: f32) -> f32 {
        let s = self.seed;
        let r = (x * x + z * z).sqrt();
        match self.landform {
            Landform::Coast => {
                let far = smoothstep(500.0, 1500.0, z) + 0.6 * smoothstep(800.0, 2000.0, x.abs());
                let land = smoothstep(-420.0, -150.0, z);
                let mut h =
                    (ridged(x * 0.0052, z * 0.0052, 4, s ^ 0x21) - 0.35) * 80.0 * far * land;
                h += (ridged(x * 0.017, z * 0.017, 3, s ^ 0x22) - 0.4) * 12.0 * far * land;
                // Steep islands well out to sea.
                for (cx, cz, rad, top) in [
                    (-1150.0, -1500.0, 330.0, 190.0),
                    (-560.0, -2250.0, 420.0, 230.0),
                    (420.0, -1750.0, 260.0, 135.0),
                    (1350.0, -1350.0, 380.0, 240.0),
                    (2050.0, -900.0, 420.0, 210.0),
                    (-2100.0, -950.0, 460.0, 260.0),
                ] {
                    let (dx, dz) = (x - cx, z - cz);
                    let d = (dx * dx + dz * dz).sqrt() / rad;
                    if d < 1.5 {
                        let edge = d + (fbm(x * 0.006, z * 0.006, 4, s ^ 0x23)) * 0.34;
                        let k = 1.0 - smoothstep(0.12, 0.95, edge);
                        let crag = 0.55 + 0.6 * ridged(x * 0.0065, z * 0.0065, 4, s ^ 0x24);
                        h += k * (top * crag + 24.0);
                    }
                }
                h
            }
            Landform::Alpine => {
                // The far range is shaped afresh: take the plain ridges off
                // again and put weathered mountains in their place.
                let old = ridged(x * 0.0013, z * 0.0013, 6, s ^ 0x5c)
                    * 620.0
                    * smoothstep(450.0, 1500.0, r);
                let rise = smoothstep(470.0, 1250.0, r);
                // Warp the lookup so ridges bend instead of running straight.
                let wx = x + fbm(x * 0.0019, z * 0.0019, 3, s ^ 0x41) * 230.0;
                let wz = z + fbm(x * 0.0019 + 9.0, z * 0.0019, 3, s ^ 0x42) * 230.0;
                // A crest with a rounded top. (A plain ridged sum stacks its
                // octaves into needles where ridges cross.)
                let crest = |f: f32, oct: u32, k: u32| {
                    let n = fbm(wx * f, wz * f, oct, s ^ k);
                    1.0 - ((n * n * 5.0 + 0.01).sqrt() - 0.1).min(1.0)
                };
                let massif = fbm(x * 0.0009, z * 0.0009, 2, s ^ 0x47) * 0.5 + 0.5;
                let major = crest(0.00125, 2, 0x43);
                let spur = crest(0.0036, 2, 0x44);
                let gully = crest(0.0105, 2, 0x45);
                let grit = crest(0.031, 2, 0x46);
                // Detail grows with height: smooth lower slopes, broken tops.
                let up = 0.25 + 0.75 * major * massif;
                let new = 60.0
                    + massif * 130.0
                    + major * (130.0 + 420.0 * massif)
                    + (spur - 0.4) * 190.0 * up
                    + (gully - 0.45) * 70.0 * up
                    + (grit - 0.45) * 15.0 * up;
                // A few great horns stand over the range.
                let mut horns = 0.0f32;
                for (cx, cz, rad, top, turn) in [
                    (-1500.0f32, 900.0f32, 900.0f32, 860.0f32, 0.4f32),
                    (420.0, 1850.0, 1000.0, 900.0, 1.3),
                    (1750.0, 380.0, 860.0, 800.0, 2.2),
                    (900.0, -1650.0, 950.0, 840.0, 0.9),
                    (-1250.0, -1350.0, 880.0, 780.0, 1.9),
                ] {
                    let (dx, dz) = (wx - cx, wz - cz);
                    let d = (dx * dx + dz * dz).sqrt() / rad;
                    if d < 1.0 {
                        // Four faces meeting in sharp ridges.
                        let a = dz.atan2(dx) + turn;
                        let face = (a * 2.0).cos().abs();
                        let lean = 1.0 + 0.34 * (1.0 - face) + (gully - 0.5) * 0.2;
                        horns = horns.max(top * (1.0 - (d * lean).powf(0.92)).max(0.0));
                    }
                }
                rise * (new.max(horns + spur * 40.0 + (gully - 0.45) * 46.0)) - old
            }
            Landform::Canyon => {
                let rim = smoothstep(560.0, 1500.0, r);
                let mut h = (ridged(x * 0.006, z * 0.006, 4, s ^ 0x61) - 0.4) * 46.0 * rim;
                // Freestanding buttes: a talus skirt under a sheer, fluted cap.
                for (k, (cx, cz, rad, top)) in [
                    (-760.0f32, 330.0f32, 95.0f32, 205.0f32),
                    (-330.0, 760.0, 120.0, 240.0),
                    (150.0, 900.0, 62.0, 225.0),
                    (640.0, 640.0, 130.0, 210.0),
                    (900.0, 130.0, 74.0, 235.0),
                    (860.0, -560.0, 125.0, 215.0),
                    (260.0, -980.0, 105.0, 240.0),
                    (-420.0, -950.0, 70.0, 225.0),
                    (-980.0, -420.0, 130.0, 230.0),
                    (-1250.0, 40.0, 80.0, 260.0),
                ]
                .into_iter()
                .enumerate()
                {
                    let (dx, dz) = (x - cx, z - cz);
                    let d = (dx * dx + dz * dz).sqrt();
                    if d < rad * 3.0 {
                        let a = dz.atan2(dx);
                        let flute =
                            fbm(a.cos() * 3.2 + k as f32, a.sin() * 3.2, 4, s ^ 0x62) * 0.42;
                        let u = d / (rad * (1.0 + flute));
                        let cap = 1.0 - smoothstep(0.93, 1.06, u);
                        let shelf = 1.0 - smoothstep(1.12, 1.24, u);
                        let talus = (1.0 - (u - 1.0).max(0.0) / 1.5).max(0.0).powi(2);
                        let crown = 1.0 + 0.1 * fbm(x * 0.03, z * 0.03, 3, s ^ 0x63);
                        h += top * (0.62 * cap * crown + 0.1 * shelf + 0.28 * talus);
                    }
                }
                h
            }
        }
    }

    pub fn sun_direction(&self) -> [f32; 3] {
        let (e, a) = (self.sun_elevation, self.sun_azimuth);
        [e.cos() * a.cos(), e.sin(), e.cos() * a.sin()]
    }
}

pub const GOLDEN_COAST: Theme = Theme {
    landform: Landform::Coast,
    seed: 0x00c0_a571,
    sun_elevation: 0.16,
    sun_azimuth: -1.95,
    sun_color: [9.5, 6.2, 3.4],
    sky_zenith: [0.16, 0.26, 0.52],
    sky_horizon: [1.25, 0.78, 0.48],
    ground_bounce: [0.30, 0.22, 0.14],
    fog_density: 0.00085,
    cloud_cover: 0.42,
    exposure: 0.95,
    water_level: 0.0,
    water_color: [0.02, 0.09, 0.13],
    grass: [0.16, 0.24, 0.06],
    grass_dry: [0.42, 0.34, 0.14],
    rock: [0.36, 0.30, 0.25],
    sand: [0.72, 0.60, 0.42],
    snow_line: 260.0,
    trees: [TreeStyle::Pine, TreeStyle::Palm],
    tree_density: 0.85,
    lamps: true,
    grade: [1.06, 1.0, 0.92],
};

pub const ALPINE_LAKE: Theme = Theme {
    landform: Landform::Alpine,
    seed: 0x0a1b_e55e,
    sun_elevation: 0.62,
    sun_azimuth: 0.9,
    sun_color: [8.2, 7.7, 6.9],
    sky_zenith: [0.10, 0.26, 0.66],
    sky_horizon: [0.62, 0.78, 0.98],
    ground_bounce: [0.16, 0.20, 0.12],
    fog_density: 0.00055,
    cloud_cover: 0.36,
    exposure: 0.82,
    water_level: 0.0,
    water_color: [0.01, 0.07, 0.10],
    grass: [0.11, 0.22, 0.06],
    grass_dry: [0.27, 0.31, 0.11],
    rock: [0.32, 0.31, 0.30],
    sand: [0.50, 0.46, 0.38],
    snow_line: 150.0,
    trees: [TreeStyle::Pine, TreeStyle::Broadleaf],
    tree_density: 1.0,
    lamps: false,
    grade: [0.98, 1.0, 1.04],
};

pub const DUSK_CANYON: Theme = Theme {
    landform: Landform::Canyon,
    seed: 0x0d05_c4a7,
    sun_elevation: 0.05,
    sun_azimuth: 2.6,
    sun_color: [8.0, 3.6, 1.6],
    sky_zenith: [0.07, 0.07, 0.22],
    sky_horizon: [1.05, 0.46, 0.30],
    ground_bounce: [0.26, 0.12, 0.08],
    fog_density: 0.0011,
    cloud_cover: 0.30,
    exposure: 1.15,
    water_level: -50.0,
    water_color: [0.02, 0.05, 0.08],
    grass: [0.30, 0.22, 0.10],
    grass_dry: [0.52, 0.30, 0.16],
    rock: [0.55, 0.24, 0.13],
    sand: [0.70, 0.43, 0.25],
    snow_line: f32::MAX,
    trees: [TreeStyle::Cactus, TreeStyle::Broadleaf],
    tree_density: 0.22,
    lamps: true,
    grade: [1.08, 0.97, 0.95],
};
