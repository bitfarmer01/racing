//! A thrown rider: fifteen joints joined by bones, falling and tumbling
//! down the road.
//!
//! Position-based (Verlet) physics. Each joint is a small ball with its own
//! momentum; bones, a stiff torso and simple joint limits hold them together,
//! and the ground and barriers push back with friction. Nothing is keyframed,
//! so no two falls look alike: a hand catches, the shoulders dig in and the
//! rest of the body goes over the top.
//!
//! It is only for the eye. The race knows a rider as fallen and nothing more,
//! so nothing here can change a result.
//!
//! The joints are named and in world space, so any rider model can be posed
//! from them. `web/gfx/src/fall.js` mirrors the order.

use game::track::{Track, RUNOFF};
use glam::{Mat4, Vec2, Vec3};
use sim::rng::XorShift64;

pub const JOINTS: usize = 15;

pub const PELVIS: usize = 0;
pub const NECK: usize = 1;
pub const HEAD: usize = 2;
/// Paired joints: the left one, with the right one straight after it.
pub const SHOULDER: usize = 3;
pub const ELBOW: usize = 5;
pub const HAND: usize = 7;
pub const HIP: usize = 9;
pub const KNEE: usize = 11;
pub const FOOT: usize = 13;

/// The riding pose the fall starts from, in bike space (x right, y up, -z
/// forward).
const RIDING: [[f32; 3]; JOINTS] = [
    [0.0, 1.0, 0.2],
    [0.0, 1.36, -0.27],
    [0.0, 1.46, -0.34],
    [-0.2, 1.3, -0.16],
    [0.2, 1.3, -0.16],
    [-0.373, 1.055, -0.146],
    [0.373, 1.055, -0.146],
    [-0.33, 0.94, -0.42],
    [0.33, 0.94, -0.42],
    [-0.13, 1.0, 0.2],
    [0.13, 1.0, 0.2],
    [-0.2, 0.745, -0.155],
    [0.2, 0.745, -0.155],
    [-0.215, 0.49, 0.2],
    [0.215, 0.49, 0.2],
];

/// How far each joint's centre rides off the ground.
const RADIUS: [f32; JOINTS] = [
    0.13, 0.1, 0.15, 0.1, 0.1, 0.06, 0.06, 0.05, 0.05, 0.11, 0.11, 0.07, 0.07, 0.06, 0.06,
];

const TORSO: [usize; 6] = [PELVIS, NECK, SHOULDER, SHOULDER + 1, HIP, HIP + 1];
const GRAVITY: f32 = 9.81;
/// Share of the landing speed a joint bounces back with.
const BOUNCE: f32 = 0.28;
/// Sliding friction: leather on tarmac, and grass, which grabs.
const FRICTION_ROAD: f32 = 0.55;
const FRICTION_GRASS: f32 = 0.85;
const ITERATIONS: usize = 6;

/// A length two joints keep between them: exactly (`min == max`) or within
/// a range.
#[derive(Debug, Clone, Copy)]
struct Link {
    a: usize,
    b: usize,
    min: f32,
    max: f32,
}

#[derive(Debug, Clone)]
pub struct Ragdoll {
    pos: [Vec3; JOINTS],
    prev: [Vec3; JOINTS],
    /// Where the joints were a tick ago, for drawing between ticks.
    last: [Vec3; JOINTS],
    links: Vec<Link>,
    /// Track sample nearest the pelvis.
    index: usize,
}

/// How a rider leaves the bike.
#[derive(Debug, Clone, Copy)]
pub struct Throw {
    /// The bike's velocity at the moment of the crash.
    pub vel: Vec3,
    /// Sideways shove, m/s, along the bike's right (negative = left).
    pub side: f32,
    /// 0..1 how violently.
    pub force: f32,
}

impl Ragdoll {
    /// Throws the rider of a bike placed by `model` (bike space to world).
    pub fn throw(model: Mat4, t: Throw, track_index: usize, dt: f32, rng: &mut XorShift64) -> Self {
        let pos = RIDING.map(|p| model.transform_point3(Vec3::from(p)));
        let right = model.transform_vector3(Vec3::X).normalize_or(Vec3::X);
        let fwd = model.transform_vector3(Vec3::NEG_Z).normalize_or(Vec3::Z);
        let f = t.force.clamp(0.0, 1.0);
        let base = t.vel * rng.next_f32_in(0.88, 0.98)
            + right * t.side
            + Vec3::Y * (2.4 + 2.2 * f + rng.next_f32_in(-0.4, 0.6));
        // Over the bars, with a twist and a roll towards the side it was
        // knocked to.
        let roll = if t.side >= 0.0 { 1.0 } else { -1.0 };
        let spin = -right * (2.5 + 4.0 * f + rng.next_f32_in(-1.0, 1.5))
            + fwd * roll * rng.next_f32_in(0.5, 3.0)
            + Vec3::Y * rng.next_f32_in(-2.5, 2.5);
        let centre = pos[PELVIS].lerp(pos[NECK], 0.4);
        let mut prev = pos;
        for (j, p) in prev.iter_mut().enumerate() {
            let mut v = base + spin.cross(pos[j] - centre);
            // Arms and legs fling loose.
            if j >= ELBOW && !(HIP..=HIP + 1).contains(&j) {
                v += Vec3::new(
                    rng.next_f32_in(-1.0, 1.0),
                    rng.next_f32_in(-0.5, 1.2),
                    rng.next_f32_in(-1.0, 1.0),
                ) * 1.8;
            }
            *p -= v * dt;
        }
        Self {
            pos,
            prev,
            last: pos,
            links: links(),
            index: track_index,
        }
    }

    /// The joints `alpha` (0..1) of the way through the current tick.
    pub fn joints(&self, alpha: f32) -> [Vec3; JOINTS] {
        std::array::from_fn(|j| self.last[j].lerp(self.pos[j], alpha))
    }

    pub fn step(&mut self, track: &Track, dt: f32) {
        self.last = self.pos;
        for j in 0..JOINTS {
            let v = self.pos[j] - self.prev[j];
            self.prev[j] = self.pos[j];
            self.pos[j] += v * 0.9995 - Vec3::Y * GRAVITY * dt * dt;
        }
        for _ in 0..ITERATIONS {
            for l in &self.links {
                hold(&mut self.pos, l);
            }
            self.limits();
        }
        self.collide(track);
        self.index = track
            .locate_near(flat(self.pos[PELVIS]), self.index, 6)
            .index;
    }

    /// Knees only bend one way and elbows the other, and the legs don't
    /// fold up the back.
    fn limits(&mut self) {
        let up = self.pos[NECK] - self.pos[PELVIS];
        let right = self.pos[SHOULDER + 1] - self.pos[SHOULDER];
        let front = up.cross(right).normalize_or_zero();
        for s in 0..2 {
            for (root, mid, end, dir) in [
                (HIP + s, KNEE + s, FOOT + s, front),
                (SHOULDER + s, ELBOW + s, HAND + s, -front),
            ] {
                let line = (self.pos[root] + self.pos[end]) * 0.5;
                let wrong = 0.02 - (self.pos[mid] - line).dot(dir);
                if wrong > 0.0 {
                    let fix = dir * wrong * 0.25;
                    self.pos[mid] += fix * 2.0;
                    self.pos[root] -= fix;
                    self.pos[end] -= fix;
                }
            }
            let back = -0.16 - (self.pos[KNEE + s] - self.pos[HIP + s]).dot(front);
            if back > 0.0 {
                self.pos[KNEE + s] += front * back * 0.6;
                self.pos[HIP + s] -= front * back * 0.2;
            }
        }
    }

    fn collide(&mut self, track: &Track) {
        for (j, &radius) in RADIUS.iter().enumerate() {
            let tp = track.locate_near(flat(self.pos[j]), self.index, 4);
            let hw = track.half_width_at(tp.s);
            // Barriers.
            let limit = hw + RUNOFF - 0.15 - radius;
            let over = tp.lateral.abs() - limit;
            if over > 0.0 {
                let r = track.frame_at(tp.s).right * tp.lateral.signum();
                let n = Vec3::new(r.x, 0.0, r.y);
                let v = self.pos[j] - self.prev[j];
                self.pos[j] -= n * over;
                self.prev[j] = self.pos[j] - (v - n * v.dot(n).max(0.0) * 1.3);
            }
            // Ground.
            let p = self.pos[j];
            let floor = track.ground_at(p.x, p.z, &tp) + radius;
            let depth = floor - p.y;
            if depth <= 0.0 {
                continue;
            }
            let v = p - self.prev[j];
            let mu = if tp.lateral.abs() <= hw {
                FRICTION_ROAD
            } else {
                FRICTION_GRASS
            };
            let slide = Vec3::new(v.x, 0.0, v.z);
            let len = slide.length();
            let kept = if len > 1e-7 {
                slide * (1.0 - (mu * depth / len).min(1.0))
            } else {
                Vec3::ZERO
            };
            let rise = if v.y < -0.004 { -v.y * BOUNCE } else { 0.0 };
            self.pos[j].y = floor;
            self.prev[j] = self.pos[j] - kept - Vec3::Y * rise;
        }
    }
}

fn flat(p: Vec3) -> Vec2 {
    Vec2::new(p.x, p.z)
}

/// Moves a linked pair back to a length the link allows.
fn hold(pos: &mut [Vec3; JOINTS], l: &Link) {
    let d = pos[l.b] - pos[l.a];
    let len = d.length().max(1e-6);
    let want = len.clamp(l.min, l.max);
    if (want - len).abs() < 1e-7 {
        return;
    }
    let fix = d * ((len - want) / len * 0.5);
    pos[l.a] += fix;
    pos[l.b] -= fix;
}

/// The skeleton: bones, a torso that holds its shape, and how far limbs
/// may fold.
fn links() -> Vec<Link> {
    let p = RIDING.map(Vec3::from);
    let len = |a: usize, b: usize| p[a].distance(p[b]);
    let mut out = Vec::new();
    let mut rod = |a: usize, b: usize, l: f32| {
        out.push(Link {
            a,
            b,
            min: l,
            max: l,
        })
    };
    for (i, &a) in TORSO.iter().enumerate() {
        for &b in &TORSO[i + 1..] {
            rod(a, b, len(a, b));
        }
    }
    rod(NECK, HEAD, len(NECK, HEAD));
    for s in 0..2 {
        rod(SHOULDER + s, ELBOW + s, 0.3);
        rod(ELBOW + s, HAND + s, 0.3);
        rod(HIP + s, KNEE + s, 0.44);
        rod(KNEE + s, FOOT + s, 0.45);
    }
    let mut range = |a: usize, b: usize, min: f32, max: f32| out.push(Link { a, b, min, max });
    // The neck gives a little, no more.
    for s in 0..2 {
        let l = len(HEAD, SHOULDER + s);
        range(HEAD, SHOULDER + s, l * 0.85, l * 1.15);
        range(SHOULDER + s, HAND + s, 0.2, 0.595);
        range(HIP + s, FOOT + s, 0.32, 0.885);
        // Limbs don't pass through the body.
        range(HAND + s, PELVIS, 0.22, 2.0);
        range(ELBOW + s, PELVIS, 0.24, 2.0);
        range(KNEE + s, NECK, 0.34, 2.0);
        range(FOOT + s, PELVIS, 0.26, 2.0);
    }
    range(HEAD, PELVIS, len(HEAD, PELVIS) * 0.92, 1.0);
    range(KNEE, KNEE + 1, 0.17, 0.95);
    range(FOOT, FOOT + 1, 0.14, 1.4);
    range(HAND, HAND + 1, 0.12, 2.0);
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use game::tracks::catalog;

    const DT: f32 = 1.0 / 120.0;

    fn fall(track: &Track, s: f32, lateral: f32, speed: f32, side: f32, seed: u64) -> Ragdoll {
        let f = track.frame_at(s);
        let p = track.point_at(s, lateral);
        let model = Mat4::from_cols(
            Vec3::new(f.right.x, 0.0, f.right.y).extend(0.0),
            Vec3::Y.extend(0.0),
            Vec3::new(-f.fwd.x, 0.0, -f.fwd.y).extend(0.0),
            p.extend(1.0),
        );
        let t = Throw {
            vel: Vec3::new(f.fwd.x, 0.0, f.fwd.y) * speed,
            side,
            force: 0.6,
        };
        let tp = track.locate(flat(p));
        Ragdoll::throw(model, t, tp.index, DT, &mut XorShift64::new(seed))
    }

    #[test]
    fn a_thrown_rider_stays_in_one_piece_and_above_ground() {
        for def in catalog() {
            let track = Track::build(*def);
            for seed in 1..=6u64 {
                let lateral = if seed % 2 == 0 { -3.0 } else { 6.0 };
                let s = track.length * seed as f32 / 7.0;
                let mut r = fall(&track, s, lateral, 12.0 * seed as f32, 2.5, seed);
                for k in 0..360 {
                    r.step(&track, DT);
                    let j = r.joints(1.0);
                    assert!(j.iter().all(|p| p.is_finite()));
                    for (a, b, l) in [
                        (HIP, KNEE, 0.44),
                        (KNEE, FOOT, 0.45),
                        (ELBOW + 1, HAND + 1, 0.3),
                        (NECK, HEAD, 0.122),
                    ] {
                        let d = j[a].distance(j[b]);
                        assert!(
                            (d - l).abs() < l * 0.35 + 0.02,
                            "{} seed {seed} tick {k}: bone {a}-{b} is {d:.3}, not {l}",
                            def.name
                        );
                    }
                    for (i, p) in j.iter().enumerate() {
                        let tp = track.locate_near(flat(*p), r.index, 6);
                        let g = track.ground_at(p.x, p.z, &tp);
                        assert!(p.y > g - 0.02, "{} joint {i} is underground", def.name);
                        let edge = track.half_width_at(tp.s) + RUNOFF;
                        assert!(tp.lateral.abs() < edge, "{} through the barrier", def.name);
                    }
                }
            }
        }
    }

    #[test]
    fn a_fall_tumbles_then_settles_and_each_one_differs() {
        let track = Track::build(catalog()[0]);
        let mut ends = Vec::new();
        for seed in 1..=5 {
            let mut r = fall(&track, 200.0, 0.0, 35.0, 2.0, seed);
            // How far the torso turns in all, and whether the limbs move
            // against it: a stiff body would only do the first.
            let axis = |r: &Ragdoll| (r.pos[NECK] - r.pos[PELVIS]).normalize();
            let reach = |r: &Ragdoll| r.pos[HAND].distance(r.pos[HIP]);
            let (mut turned, mut last) = (0.0, axis(&r));
            let (mut lo, mut hi) = (f32::MAX, f32::MIN);
            for _ in 0..288 {
                r.step(&track, DT);
                turned += axis(&r).angle_between(last);
                last = axis(&r);
                lo = lo.min(reach(&r));
                hi = hi.max(reach(&r));
            }
            assert!(turned > 2.0, "seed {seed}: torso turned {turned:.2} rad");
            assert!(hi - lo > 0.2, "seed {seed}: arm moved {:.2} m", hi - lo);
            for _ in 0..1200 {
                r.step(&track, DT);
            }
            let v = (r.pos[PELVIS] - r.prev[PELVIS]).length() / DT;
            assert!(v < 0.5, "seed {seed}: still sliding at {v:.2} m/s");
            ends.push(r.pos[HAND] - r.pos[PELVIS]);
        }
        for (i, a) in ends.iter().enumerate() {
            for b in &ends[i + 1..] {
                assert!(a.distance(*b) > 0.02, "two falls ended the same: {ends:?}");
            }
        }
    }
}
