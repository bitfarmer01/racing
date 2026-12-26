//! What stands close to the road: hedges, dense trees, fences, sponsor
//! boards, corner markers, houses, poles and landmarks, plus the grass on
//! the verges. All of it is dressing: nothing here can be hit, and anything
//! solid stands behind the barriers.
//!
//! `scenery` places the wider landscape (forests, rocks, lamps, stands);
//! this module fills the strip a rider actually looks at, because near
//! things rushing past are what make speed read as speed. Deterministic per
//! circuit, like `scenery`.

use glam::{Vec2, Vec3};
use sim::rng::XorShift64;

use crate::noise::{fbm, smoothstep};
use crate::scenery::{self, PropKind};
use crate::theme::{Landform, TreeStyle};
use crate::track::{Track, RUNOFF};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Dressing {
    /// A tree of the circuit's own woods, planted close.
    Tree(TreeStyle),
    /// Tall, narrow Mediterranean cypress.
    Cypress,
    /// Umbrella-crowned stone pine.
    StonePine,
    /// Broad, low shrub.
    Bush,
    /// Spiky rosette (agave, yucca).
    Agave,
    Boulder,
    /// Knee-high sponsor board on the back of the barrier.
    Board,
    /// Black and white arrow on the outside of a corner; `tint` < 0.5
    /// points left.
    Chevron,
    /// Braking board: `tint` 0, 1/3, 2/3 for 150, 100, 50 metres.
    Distance,
    /// Large hoarding on two legs, facing oncoming riders.
    Billboard,
    /// Detached house in the circuit's local style.
    House,
    /// Town building with a shop front, in rows.
    Shop,
    /// Utility pole; wires run to the next one with the same `scale` run.
    Pole,
    /// Sponsor arch over the road; `scale` is the road's half width.
    Arch,
    /// Spectators standing along the barrier, 6 m of them.
    Crowd,
    /// Painted tyre stacks in front of the barrier on corner exits.
    Tyres,
    /// Slim reflector post by the barrier.
    Marker,
    /// Wire catch fence above the barrier, one 4 m panel.
    Fence,
    /// Split-rail timber fence, one 4 m panel.
    Rail,
    /// One per circuit: lighthouse, church or water tower.
    Landmark,
    /// Sailing boat out on the water.
    Boat,
}

#[derive(Debug, Clone, Copy)]
pub struct Item {
    pub kind: Dressing,
    pub pos: Vec3,
    /// Local +x points along (cos yaw, sin yaw), as for scenery props.
    pub yaw: f32,
    pub scale: f32,
    pub tint: f32,
}

/// One clump of verge grass: position, size and a colour variation.
#[derive(Debug, Clone, Copy)]
pub struct Tuft {
    pub pos: Vec3,
    pub scale: f32,
    pub tint: f32,
}

/// Dusk Canyon's square corners run through a town; elsewhere there are
/// only hamlets. Returns true inside the built-up area.
fn in_town(track: &Track, p: Vec3) -> bool {
    track.def.theme.landform == Landform::Canyon
        && (205.0..470.0).contains(&p.x)
        && (-320.0..70.0).contains(&p.z)
}

struct Planner<'a> {
    track: &'a Track,
    rng: XorShift64,
    items: Vec<Item>,
    /// Footprints of anything big: centre and radius.
    taken: Vec<(Vec2, f32)>,
}

impl Planner<'_> {
    /// Metres from the road's edge to `p`, or a large number far away.
    fn edge(&self, p: Vec2) -> f32 {
        match self.track.nearest_index(p, 90.0) {
            Some(i) => {
                let tp = self.track.locate_near(p, i, 3);
                tp.lateral.abs().min(
                    // Nearest-sample distance too, so the inside of a tight
                    // hairpin does not read as far from the road.
                    p.distance(Vec2::new(
                        self.track.sample(i).pos.x,
                        self.track.sample(i).pos.z,
                    )),
                ) - self.track.half_width_at(tp.s)
            }
            None => 90.0,
        }
    }

    fn free(&self, p: Vec2, r: f32) -> bool {
        self.taken.iter().all(|(c, q)| c.distance(p) > r + q)
    }

    /// World point `out` metres outside the barrier on `side` at `s`.
    fn beside(&self, s: f32, side: f32, out: f32) -> Vec3 {
        let lat = side * (self.track.half_width_at(s) + RUNOFF + out);
        let p = self.track.point_at(s, lat);
        Vec3::new(p.x, self.track.ground_height(p.x, p.z), p.z)
    }

    /// True if a thing of radius `r` can stand at `p`: dry, not on another
    /// stretch of road and not inside something big.
    fn can_stand(&self, p: Vec3, r: f32) -> bool {
        let q = Vec2::new(p.x, p.z);
        p.y > self.track.def.theme.water_level + 1.2
            && self.edge(q) > RUNOFF + r
            && self.free(q, r)
    }

    fn push(&mut self, kind: Dressing, pos: Vec3, yaw: f32, scale: f32, tint: f32) {
        self.items.push(Item {
            kind,
            pos,
            yaw,
            scale,
            tint,
        });
    }

    fn slope(&self, p: Vec3, r: f32) -> f32 {
        let h = |dx: f32, dz: f32| self.track.ground_height(p.x + dx, p.z + dz);
        let (a, b, c, d) = (h(r, r), h(-r, r), h(r, -r), h(-r, -r));
        a.max(b).max(c).max(d) - a.min(b).min(c).min(d)
    }
}

/// Yaw that turns a prop's local -z towards the road on `side`.
fn facing_road(heading: f32, side: f32) -> f32 {
    heading + if side > 0.0 { 0.0 } else { std::f32::consts::PI }
}

pub fn generate(track: &Track) -> Vec<Item> {
    let theme = track.def.theme;
    let land = theme.landform;
    let mut pl = Planner {
        track,
        rng: XorShift64::new(theme.seed as u64 ^ 0x0a0d_51de),
        items: Vec::with_capacity(12_000),
        taken: Vec::new(),
    };
    // Keep clear of what `scenery` already stands by the road.
    for p in scenery::generate(track) {
        let r = match p.kind {
            PropKind::Grandstand => 18.0,
            PropKind::Marshal => 3.0,
            _ => continue,
        };
        pl.taken.push((Vec2::new(p.pos.x, p.pos.z), r));
    }
    landmarks(&mut pl, land);
    town(&mut pl);
    houses(&mut pl, land);
    arches(&mut pl);
    corners(&mut pl);
    boards(&mut pl);
    poles(&mut pl, land);
    markers(&mut pl, land);
    planting(&mut pl, land);
    pl.items
}

fn landmarks(pl: &mut Planner, land: Landform) {
    let track = pl.track;
    // The spot that shows from the longest stretch: beyond the middle of
    // the wide straight, on whichever side has room.
    let (start, len) = track.wide.unwrap_or((track.length * 0.3, 100.0));
    'search: for f in [0.85, 1.0, 0.7, 1.15, 0.5, 0.3] {
        for side in [-1.0f32, 1.0] {
            for out in [34.0, 52.0, 24.0, 75.0] {
                let s = start + len * f;
                let p = pl.beside(s, side, out);
                if pl.can_stand(p, 10.0) && pl.slope(p, 5.0) < 5.0 {
                    let yaw = facing_road(track.frame_at(s).heading(), side);
                    pl.push(Dressing::Landmark, p, yaw, 1.0, 0.5);
                    pl.taken.push((Vec2::new(p.x, p.z), 12.0));
                    break 'search;
                }
            }
        }
    }
    if land != Landform::Canyon {
        // Sails on the water.
        let theme = track.def.theme;
        let (lo, hi) = track.bounds();
        let c = (lo + hi) * 0.5;
        let mut n = 0;
        for _ in 0..600 {
            if n >= 14 {
                break;
            }
            let (x, z) = if land == Landform::Coast {
                (
                    pl.rng.next_f32_in(lo.x - 500.0, hi.x + 500.0),
                    pl.rng.next_f32_in(lo.y - 1100.0, lo.y - 180.0),
                )
            } else {
                (
                    c.x + pl.rng.next_f32_in(-190.0, 190.0),
                    pl.rng.next_f32_in(-190.0, 190.0),
                )
            };
            if track.ground_height(x, z) < theme.water_level - 3.0 {
                let yaw = pl.rng.next_f32() * std::f32::consts::TAU;
                let tint = pl.rng.next_f32();
                let scale = pl.rng.next_f32_in(0.8, 1.5);
                pl.push(
                    Dressing::Boat,
                    Vec3::new(x, theme.water_level, z),
                    yaw,
                    scale,
                    tint,
                );
                n += 1;
            }
        }
    }
}

/// Rows of shop fronts along both sides where the road runs through town.
fn town(pl: &mut Planner) {
    let track = pl.track;
    for side in [-1.0f32, 1.0] {
        let mut s = 0.0;
        while s < track.length {
            let width = 11.0;
            let f = track.frame_at(s);
            if !in_town(track, f.pos) {
                s += 6.0;
                continue;
            }
            let p = pl.beside(s, side, 7.5);
            let fits = pl.can_stand(p, 5.0)
                // The far corners as well: rows bend round the square turns.
                && pl.edge(Vec2::new(p.x, p.z)) > RUNOFF + 5.5;
            if fits {
                let yaw = facing_road(f.heading(), side);
                let tint = pl.rng.next_f32();
                pl.push(Dressing::Shop, p, yaw, 1.0, tint);
                pl.taken.push((Vec2::new(p.x, p.z), 5.2));
                s += width + if tint > 0.82 { 7.0 } else { 0.4 };
            } else {
                s += 3.0;
            }
        }
    }
}

fn houses(pl: &mut Planner, land: Landform) {
    let track = pl.track;
    // (metres between tries, chance) per landform: villas along the coast
    // road, scattered chalets, a few desert homesteads.
    let (step, chance) = match land {
        Landform::Coast => (24.0, 0.62),
        Landform::Alpine => (30.0, 0.5),
        Landform::Canyon => (46.0, 0.45),
    };
    for side in [-1.0f32, 1.0] {
        let mut s = 0.0;
        while s < track.length {
            s += step * pl.rng.next_f32_in(0.7, 1.3);
            // Hamlets: houses gather along some stretches and leave others.
            let hamlet = fbm(s * 0.006, side * 3.0, 2, track.def.theme.seed) * 0.5 + 0.5;
            if pl.rng.next_f32() > chance * (0.35 + 1.1 * smoothstep(0.35, 0.65, hamlet)) {
                continue;
            }
            let out = pl.rng.next_f32_in(11.0, 30.0);
            let p = pl.beside(s, side, out);
            if !pl.can_stand(p, 8.0) || pl.slope(p, 6.0) > 5.0 {
                continue;
            }
            let yaw = facing_road(track.frame_at(s).heading(), side)
                + pl.rng.next_f32_in(-0.35, 0.35);
            let tint = pl.rng.next_f32();
            let scale = pl.rng.next_f32_in(0.9, 1.2);
            pl.push(Dressing::House, p, yaw, scale, tint);
            pl.taken.push((Vec2::new(p.x, p.z), 8.5));
        }
    }
}

/// Sponsor arches over the road, clear of the start and the kickers.
fn arches(pl: &mut Planner) {
    let track = pl.track;
    let count = (track.length / 700.0).round().max(2.0) as usize;
    for k in 0..count {
        let base = (k as f32 + 0.5) / count as f32 * track.length;
        for off in [0.0, 60.0, -60.0, 120.0, -120.0, 180.0] {
            let s = track.wrap_s(base + off);
            let f = track.frame_at(s);
            let clear_start = s.min(track.length - s) > 160.0;
            let clear_ramps = track.ramps.iter().all(|r| {
                let d = track.delta_s(r.s, s);
                !(-40.0..160.0).contains(&d)
            });
            if f.curvature.abs() < 0.004 && clear_start && clear_ramps {
                pl.push(
                    Dressing::Arch,
                    f.pos,
                    f.heading(),
                    f.half_width,
                    (k as f32 + 0.5) / count as f32,
                );
                for side in [-1.0f32, 1.0] {
                    let p = pl.beside(s, side, 1.5);
                    pl.taken.push((Vec2::new(p.x, p.z), 2.0));
                }
                break;
            }
        }
    }
}

/// Everything that marks a corner: braking boards, arrows on the outside,
/// tyre stacks, a catch fence and people behind it.
fn corners(pl: &mut Planner) {
    let track = pl.track;
    let n = track.len();
    let tight = |i: usize| track.sample(i % n).curvature.abs() > 0.0105;
    let mut i = 0;
    while i < n {
        if !tight(i) || (i > 0 && tight(i - 1)) {
            i += 1;
            continue;
        }
        let mut j = i;
        while tight(j) && j < i + n {
            j += 1;
        }
        let entry = track.sample(i).dist;
        let turn = track.sample((i + j) / 2).curvature.signum();
        let outside = -turn;
        let len = (j - i) as f32 * track.spacing;
        if len > 14.0 {
            let mut s = entry - 4.0;
            let mut k = 0;
            while s < entry + len + 6.0 {
                let f = track.frame_at(s);
                let yaw = facing_road(f.heading(), outside);
                let p = pl.beside(s, outside, 0.45);
                if k % 2 == 0 && pl.can_stand(p, 0.1) {
                    pl.push(
                        Dressing::Chevron,
                        p,
                        yaw,
                        1.0,
                        if turn > 0.0 { 1.0 } else { 0.0 },
                    );
                }
                // Stacks stand just inside the rail.
                let t = pl.beside(s, outside, -0.55);
                pl.push(Dressing::Tyres, t, yaw, 1.0, (k % 2) as f32);
                s += 4.0;
                k += 1;
            }
            let mut s = entry - 24.0;
            while s < entry + len + 30.0 {
                let f = track.frame_at(s);
                let yaw = facing_road(f.heading(), outside);
                let p = pl.beside(s, outside, 0.9);
                if pl.can_stand(p, 0.4) {
                    pl.push(Dressing::Fence, p, yaw, 1.0, 0.0);
                }
                s += 4.0;
            }
            // People, in loose groups, further back than the fence.
            let mut s = entry - 18.0;
            while s < entry + len + 24.0 {
                let f = track.frame_at(s);
                let p = pl.beside(s, outside, 2.6);
                if pl.can_stand(p, 1.0) && pl.rng.next_f32() < 0.72 {
                    let yaw = facing_road(f.heading(), outside);
                    let tint = pl.rng.next_f32();
                    pl.push(Dressing::Crowd, p, yaw, 1.0, tint);
                    pl.taken.push((Vec2::new(p.x, p.z), 1.6));
                }
                s += 6.0;
            }
            for (m, tint) in [(150.0, 0.0), (100.0, 0.34), (50.0, 0.67)] {
                let s = entry - m;
                let f = track.frame_at(s);
                if f.curvature.abs() < 0.008 {
                    let p = pl.beside(s, outside, 0.5);
                    if pl.can_stand(p, 0.2) {
                        let yaw = facing_road(f.heading(), outside);
                        pl.push(Dressing::Distance, p, yaw, 1.0, tint);
                    }
                }
            }
        }
        i = j + 1;
    }
}

/// Sponsor boards in long runs along the straights, and hoardings.
fn boards(pl: &mut Planner) {
    let track = pl.track;
    for side in [-1.0f32, 1.0] {
        let mut s = 0.0;
        while s < track.length {
            let f = track.frame_at(s);
            let start = s.min(track.length - s) < 170.0;
            let run = fbm(s * 0.009, 7.0 + side * 2.0, 2, track.def.theme.seed ^ 0x51) * 0.5 + 0.5;
            if (start || run > 0.56) && f.curvature.abs() < 0.0105 {
                let p = pl.beside(s, side, 0.35);
                if pl.can_stand(p, 0.05) {
                    // Whole runs share a sponsor, changing every 24 m.
                    let brand = ((s / 24.0).floor() * 0.381 + side * 0.17).rem_euclid(1.0);
                    pl.push(
                        Dressing::Board,
                        p,
                        facing_road(f.heading(), side),
                        1.0,
                        brand,
                    );
                }
            }
            s += 6.0;
        }
        let mut s = 90.0 + side * 40.0;
        while s < track.length {
            let p = pl.beside(s, side, 7.0);
            let f = track.frame_at(s);
            if pl.can_stand(p, 4.5) && !in_town(track, f.pos) {
                // Turned a little back towards the riders coming at it.
                let yaw = facing_road(f.heading(), side) - side * 0.95;
                let tint = pl.rng.next_f32();
                pl.push(Dressing::Billboard, p, yaw, 1.0, tint);
                pl.taken.push((Vec2::new(p.x, p.z), 5.0));
                // Nothing tall between it and the road.
                let q = pl.beside(s - 5.0, side, 1.5);
                pl.taken.push((Vec2::new(q.x, q.z), 4.5));
                s += pl.rng.next_f32_in(150.0, 260.0);
            } else {
                s += 20.0;
            }
        }
    }
}

/// Utility poles down one side; the renderer strings wires between
/// neighbours that share a run (`scale` holds the run's number).
fn poles(pl: &mut Planner, land: Landform) {
    let track = pl.track;
    let side = if land == Landform::Coast { 1.0 } else { -1.0 };
    let mut run = 1.0;
    let mut s = 30.0;
    while s < track.length - 20.0 {
        let p = pl.beside(s, side, 4.6);
        if pl.can_stand(p, 0.6) {
            pl.push(
                Dressing::Pole,
                p,
                track.frame_at(s).heading(),
                run,
                pl.items.len() as f32 % 1.0,
            );
            pl.taken.push((Vec2::new(p.x, p.z), 0.8));
        } else {
            run += 1.0;
        }
        s += 34.0;
    }
}

/// Reflector posts all the way round, and timber rails in the mountains.
fn markers(pl: &mut Planner, land: Landform) {
    let track = pl.track;
    for side in [-1.0f32, 1.0] {
        let count = (track.length / 12.0) as usize;
        for k in 0..count {
            let s = k as f32 * track.length / count as f32;
            let p = pl.beside(s, side, -0.35);
            let yaw = facing_road(track.frame_at(s).heading(), side);
            pl.push(Dressing::Marker, p, yaw, 1.0, 0.0);
        }
        if land == Landform::Canyon {
            continue;
        }
        let mut s = 0.0;
        while s < track.length {
            let run = fbm(s * 0.007, 21.0 + side, 2, track.def.theme.seed ^ 0x99);
            let p = pl.beside(s, side, 3.4);
            if run > 0.0 && pl.can_stand(p, 0.6) {
                let yaw = track.frame_at(s).heading();
                pl.push(Dressing::Rail, p, yaw, 1.0, 0.0);
            }
            s += 4.0;
        }
    }
}

/// Hedges and trees packed along the outside of the barrier.
fn planting(pl: &mut Planner, land: Landform) {
    let track = pl.track;
    let theme = track.def.theme;
    let seed = theme.seed ^ 0x77;
    for side in [-1.0f32, 1.0] {
        let mut s = 0.0;
        while s < track.length {
            let grove = fbm(s * 0.008, 40.0 + side * 5.0, 3, seed) * 0.5 + 0.5;
            let grove = smoothstep(0.32, 0.6, grove);
            // Low growth right behind the barrier.
            for _ in 0..2 {
                let out = pl.rng.next_f32_in(0.9, 7.0);
                let at = s + pl.rng.next_f32_in(-1.2, 1.2);
                let p = pl.beside(at, side, out);
                let roll = pl.rng.next_f32();
                let keep = match land {
                    Landform::Coast => 0.45 + 0.4 * grove,
                    Landform::Alpine => 0.35 + 0.4 * grove,
                    Landform::Canyon => 0.34,
                };
                let r = 0.7;
                if roll < keep && pl.can_stand(p, r) {
                    let kind = match land {
                        Landform::Canyon if pl.rng.next_f32() < 0.55 => Dressing::Agave,
                        Landform::Coast if pl.rng.next_f32() < 0.16 => Dressing::Agave,
                        _ => Dressing::Bush,
                    };
                    let yaw = pl.rng.next_f32() * std::f32::consts::TAU;
                    let scale = pl.rng.next_f32_in(0.7, 1.35);
                    let tint = pl.rng.next_f32();
                    pl.push(kind, p - Vec3::Y * 0.08, yaw, scale, tint);
                }
            }
            // Trees, closest where the groves are.
            for _ in 0..2 {
                let out = 2.6 + pl.rng.next_f32().powf(1.5) * 26.0;
                let at = s + pl.rng.next_f32_in(-1.3, 1.3);
                let p = pl.beside(at, side, out);
                let chance = match land {
                    Landform::Coast => 0.05 + 0.26 * grove,
                    Landform::Alpine => 0.08 + 0.42 * grove,
                    Landform::Canyon => 0.03 + 0.07 * grove,
                };
                if pl.rng.next_f32() > chance
                    || !pl.can_stand(p, 1.7)
                    || p.y > theme.snow_line - 10.0
                    || pl.slope(p, 2.0) > 3.4
                {
                    continue;
                }
                let pick = pl.rng.next_f32();
                let kind = match land {
                    Landform::Coast if pick < 0.36 => Dressing::Tree(TreeStyle::Palm),
                    Landform::Coast if pick < 0.6 => Dressing::Cypress,
                    Landform::Coast if pick < 0.86 => Dressing::StonePine,
                    Landform::Alpine if pick < 0.74 => Dressing::Tree(TreeStyle::Pine),
                    Landform::Canyon if pick < 0.6 => Dressing::Tree(TreeStyle::Cactus),
                    _ => Dressing::Tree(TreeStyle::Broadleaf),
                };
                let yaw = pl.rng.next_f32() * std::f32::consts::TAU;
                let scale = match land {
                    Landform::Alpine => pl.rng.next_f32_in(0.9, 1.9),
                    _ => pl.rng.next_f32_in(0.85, 1.35),
                };
                let tint = pl.rng.next_f32();
                pl.push(kind, p - Vec3::Y * 0.15, yaw, scale, tint);
                pl.taken.push((Vec2::new(p.x, p.z), 1.1));
            }
            // Boulders where the land is stony.
            let stony = match land {
                Landform::Canyon => 0.1,
                Landform::Alpine => 0.045,
                Landform::Coast => 0.02,
            };
            if pl.rng.next_f32() < stony {
                let out = pl.rng.next_f32_in(3.0, 18.0);
                let p = pl.beside(s, side, out);
                if pl.can_stand(p, 2.4) {
                    let yaw = pl.rng.next_f32() * std::f32::consts::TAU;
                    let scale = pl.rng.next_f32_in(0.5, 1.9);
                    let tint = pl.rng.next_f32();
                    pl.push(Dressing::Boulder, p - Vec3::Y * 0.3, yaw, scale, tint);
                }
            }
            s += 2.4;
        }
    }
}

/// Grass clumps on the run-off and just behind the barriers, ordered by
/// lap distance so the renderer can cut them into stretches.
pub fn verge(track: &Track) -> Vec<Tuft> {
    let theme = track.def.theme;
    let mut rng = XorShift64::new(theme.seed as u64 ^ 0x6_7a55);
    let cover = match theme.landform {
        Landform::Coast => 0.8,
        Landform::Alpine => 1.0,
        Landform::Canyon => 0.34,
    };
    // Clumps per side per metre of road.
    let per_metre = 30.0 * cover;
    let mut out = Vec::with_capacity((track.length * per_metre * 2.0) as usize);
    let n = track.len();
    for i in 0..n {
        let f = track.sample(i);
        let curve = smoothstep(0.007, 0.016, f.curvature.abs());
        for side in [-1.0f32, 1.0] {
            let count = (per_metre * track.spacing) as usize;
            for _ in 0..count {
                let s = f.dist + rng.next_f32() * track.spacing;
                // Denser near the asphalt, where the camera sees it.
                let e = 0.35 + rng.next_f32().powf(1.35) * 13.0;
                let (a, b, c) = (rng.next_f32(), rng.next_f32(), rng.next_f32());
                // Not on the kerbs or the gravel traps.
                let outer = side * f.curvature < 0.0;
                if curve > 0.1 && (e < 1.7 || (outer && e < RUNOFF)) {
                    continue;
                }
                // Nothing grows through the rail itself.
                if (e - RUNOFF).abs() < 0.3 {
                    continue;
                }
                let lat = side * (track.half_width_at(s) + e);
                let p = track.point_at(s, lat);
                let patch = fbm(p.x * 0.09, p.z * 0.09, 2, theme.seed ^ 0x31) * 0.5 + 0.5;
                if a > 0.25 + patch {
                    continue;
                }
                if e > RUNOFF + 0.3 {
                    // Behind the rail another part of the lap may be close.
                    if let Some(j) = track.nearest_index(Vec2::new(p.x, p.z), 40.0) {
                        let q = track.sample(j);
                        let d = Vec2::new(q.pos.x, q.pos.z).distance(Vec2::new(p.x, p.z));
                        if d < q.half_width + 1.0 {
                            continue;
                        }
                    }
                }
                let y = track.ground_height(p.x, p.z);
                if y < theme.water_level + 0.6 {
                    continue;
                }
                // Mown short beside the road, longer by and behind the rail.
                let tall = 0.62 + 0.7 * smoothstep(1.5, RUNOFF, e);
                out.push(Tuft {
                    pos: Vec3::new(p.x, y - 0.03, p.z),
                    scale: tall * (0.7 + 0.6 * b),
                    tint: c,
                });
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tracks::catalog;

    #[test]
    fn roadsides_are_full_deterministic_and_off_the_road() {
        for def in catalog() {
            let t = Track::build(*def);
            let a = generate(&t);
            assert_eq!(a.len(), generate(&t).len());
            let per_100m = a.len() as f32 / t.length * 100.0;
            assert!(per_100m > 45.0, "{}: {per_100m} items/100 m", def.name);
            let mut kinds: Vec<Dressing> = Vec::new();
            for p in &a {
                assert!(p.pos.is_finite());
                if !kinds.contains(&p.kind) {
                    kinds.push(p.kind);
                }
                if matches!(p.kind, Dressing::Arch | Dressing::Boat) {
                    continue;
                }
                // Clear of every part of the road; only the soft markers
                // and tyre stacks stand inside the barrier.
                let q = Vec2::new(p.pos.x, p.pos.z);
                let i = t.nearest_index(q, 200.0);
                let Some(i) = i else { continue };
                let tp = t.locate_near(q, i, 3);
                let edge = tp.lateral.abs() - t.half_width_at(tp.s);
                let least = match p.kind {
                    Dressing::Marker | Dressing::Tyres => RUNOFF - 1.4,
                    _ => RUNOFF - 0.1,
                };
                assert!(edge > least, "{}: {:?} at {edge}", def.name, p.kind);
            }
            assert!(kinds.len() >= 14, "{}: {kinds:?}", def.name);
        }
    }

    #[test]
    fn arches_leave_room_to_fly() {
        for def in catalog() {
            let t = Track::build(*def);
            let items = generate(&t);
            let arches: Vec<_> = items
                .iter()
                .filter(|i| i.kind == Dressing::Arch)
                .collect();
            assert!(!arches.is_empty(), "{} has no arch", def.name);
            for a in arches {
                let s = t.locate(Vec2::new(a.pos.x, a.pos.z)).s;
                for r in &t.ramps {
                    let d = t.delta_s(r.s, s);
                    assert!(!(0.0..150.0).contains(&d), "{}: arch in a jump", def.name);
                }
            }
        }
    }

    #[test]
    fn the_verge_grows_beside_the_road_not_on_it() {
        for def in catalog() {
            let t = Track::build(*def);
            let v = verge(&t);
            assert!(v.len() > 15_000, "{}: {} tufts", def.name, v.len());
            assert!(v.len() < 200_000, "{}: {} tufts", def.name, v.len());
            for g in v.iter().step_by(37) {
                let tp = t.locate(Vec2::new(g.pos.x, g.pos.z));
                assert!(tp.lateral.abs() > t.half_width_at(tp.s) + 0.2);
            }
        }
    }
}
