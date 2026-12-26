//! Ghost laps: the player's own best lap, recorded and ridden again.
//!
//! Two are kept for each circuit, because the two kinds of lap can't be
//! compared: the opening lap, from a standing start on the grid, and a
//! flying lap, crossing the line at speed. The page stores them as flat
//! float arrays.

use game::track::Track;
use glam::Vec3;

/// Simulation ticks between recorded frames: 15 a second at 120 Hz.
pub const TICKS_PER_FRAME: u32 = 8;
const FRAME_SECS: f32 = TICKS_PER_FRAME as f32 * game::race::DT;
/// Bumped when the stored layout changes; older laps are then dropped.
const VERSION: f32 = 1.0;
const HEADER: usize = 4;
const STRIDE: usize = 9;
/// Nothing sane is longer than this (20 minutes).
const MAX_FRAMES: usize = 18_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LapKind {
    /// From the grid.
    Opening,
    Flying,
}

impl LapKind {
    pub const ALL: [LapKind; 2] = [LapKind::Opening, LapKind::Flying];

    /// The kind of lap number `lap` (1-based).
    pub fn of(lap: u32) -> Self {
        if lap <= 1 {
            LapKind::Opening
        } else {
            LapKind::Flying
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct GhostFrame {
    pub pos: Vec3,
    pub heading: f32,
    pub lean: f32,
    pub pitch: f32,
    pub tuck: f32,
    /// Metres round this lap (negative on the grid).
    pub progress: f32,
    /// The rider was on the ground.
    pub down: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct GhostLap {
    pub time: f32,
    track_len: f32,
    frames: Vec<GhostFrame>,
    /// Furthest progress by each frame, so time at a place is a search.
    reach: Vec<f32>,
}

impl GhostLap {
    fn new(time: f32, track_len: f32, frames: Vec<GhostFrame>) -> Self {
        let mut far = f32::MIN;
        let reach = frames
            .iter()
            .map(|f| {
                far = far.max(f.progress);
                far
            })
            .collect();
        Self {
            time,
            track_len,
            frames,
            reach,
        }
    }

    /// It began behind the line, on the grid.
    pub fn from_grid(&self) -> bool {
        self.frames[0].progress < -5.0
    }

    /// Where the ghost is `t` seconds into its lap; `None` once it is over
    /// or while its rider is on the ground.
    pub fn at(&self, t: f32) -> Option<GhostFrame> {
        if !(0.0..self.time).contains(&t) {
            return None;
        }
        let x = t / FRAME_SECS;
        let i = (x as usize).min(self.frames.len() - 1);
        let a = self.frames[i];
        let b = self.frames[(i + 1).min(self.frames.len() - 1)];
        // Remounting jumps the bike back onto the road: don't sweep it.
        if a.down || b.down {
            return None;
        }
        let u = (x - i as f32).clamp(0.0, 1.0);
        let mix = |p: f32, q: f32| p + (q - p) * u;
        Some(GhostFrame {
            pos: a.pos.lerp(b.pos, u),
            heading: a.heading + game::bike::wrap_angle(b.heading - a.heading) * u,
            lean: mix(a.lean, b.lean),
            pitch: mix(a.pitch, b.pitch),
            tuck: mix(a.tuck, b.tuck),
            progress: mix(a.progress, b.progress),
            down: false,
        })
    }

    /// How long the ghost took to get `progress` metres round.
    pub fn time_at(&self, progress: f32) -> f32 {
        let i = self.reach.partition_point(|&r| r < progress);
        if i == 0 {
            return 0.0;
        }
        if i >= self.reach.len() {
            return self.time;
        }
        let (a, b) = (self.reach[i - 1], self.reach[i]);
        let u = ((progress - a) / (b - a).max(1e-6)).clamp(0.0, 1.0);
        ((i as f32 - 1.0 + u) * FRAME_SECS).min(self.time)
    }

    /// Version, circuit length, lap time, frame count, then `STRIDE` floats
    /// a frame.
    pub fn to_floats(&self) -> Vec<f32> {
        let mut out = Vec::with_capacity(HEADER + self.frames.len() * STRIDE);
        out.extend_from_slice(&[VERSION, self.track_len, self.time, self.frames.len() as f32]);
        for f in &self.frames {
            out.extend_from_slice(&f.pos.to_array());
            out.extend_from_slice(&[
                f.heading,
                f.lean,
                f.pitch,
                f.tuck,
                f.progress,
                if f.down { 1.0 } else { 0.0 },
            ]);
        }
        out
    }

    /// Reads a stored lap back. `None` if it is damaged, from another
    /// version, or from a circuit whose shape has since changed.
    pub fn from_floats(data: &[f32], track: &Track) -> Option<Self> {
        let [version, len, time, n] = *data.first_chunk::<HEADER>()?;
        let body = &data[HEADER..];
        let sound = version == VERSION
            && (len - track.length).abs() < 0.5
            && time.is_finite()
            && time > 5.0
            && (2.0..=MAX_FRAMES as f32).contains(&n)
            && body.len() == n as usize * STRIDE
            && body.iter().all(|v| v.is_finite())
            && (n * FRAME_SECS - time).abs() < 2.0 * FRAME_SECS;
        if !sound {
            return None;
        }
        let frames = body
            .as_chunks::<STRIDE>()
            .0
            .iter()
            .map(|c| GhostFrame {
                pos: Vec3::new(c[0], c[1], c[2]),
                heading: c[3],
                lean: c[4],
                pitch: c[5],
                tuck: c[6],
                progress: c[7],
                down: c[8] > 0.5,
            })
            .collect();
        Some(Self::new(time, len, frames))
    }
}

/// Records the lap being ridden.
#[derive(Debug, Clone, Default)]
pub struct Recorder {
    frames: Vec<GhostFrame>,
    ticks: u32,
}

impl Recorder {
    /// Call once a tick with the bike as it is.
    pub fn tick(&mut self, frame: GhostFrame) {
        if self.ticks.is_multiple_of(TICKS_PER_FRAME) && self.frames.len() < MAX_FRAMES {
            self.frames.push(frame);
        }
        self.ticks += 1;
    }

    /// Ends the lap and starts afresh for the next one.
    pub fn finish(&mut self, time: f32, track_len: f32) -> Option<GhostLap> {
        self.ticks = 0;
        let frames = std::mem::take(&mut self.frames);
        (frames.len() >= 2 && frames.len() < MAX_FRAMES)
            .then(|| GhostLap::new(time, track_len, frames))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use game::tracks::catalog;

    fn lap(track: &Track, secs: f32, speed: f32) -> GhostLap {
        let mut rec = Recorder::default();
        for k in 0..(secs / game::race::DT) as u32 {
            let d = k as f32 * game::race::DT * speed;
            rec.tick(GhostFrame {
                pos: Vec3::new(d, 1.0, 0.0),
                heading: 0.1,
                lean: 0.2,
                pitch: 0.0,
                tuck: 1.0,
                progress: d,
                down: false,
            });
        }
        rec.finish(secs, track.length).unwrap()
    }

    #[test]
    fn a_ghost_rides_where_the_lap_was_ridden() {
        let track = Track::build(catalog()[0]);
        let g = lap(&track, 20.0, 50.0);
        for t in [0.0, 0.33, 7.77, 19.5] {
            let f = g.at(t).unwrap();
            assert!((f.pos.x - t * 50.0).abs() < 0.05, "{t}: {}", f.pos.x);
            assert!((g.time_at(t * 50.0) - t).abs() < 0.01);
        }
        assert!(g.at(20.0).is_none() && g.at(-0.1).is_none());
        assert_eq!(g.time_at(-5.0), 0.0);
        assert_eq!(g.time_at(1e6), 20.0);
    }

    #[test]
    fn stored_laps_come_back_whole_and_bad_ones_are_refused() {
        let track = Track::build(catalog()[0]);
        let other = Track::build(catalog()[1]);
        let g = lap(&track, 12.0, 40.0);
        let data = g.to_floats();
        assert_eq!(GhostLap::from_floats(&data, &track), Some(g));
        assert_eq!(GhostLap::from_floats(&data, &other), None, "other circuit");
        assert_eq!(GhostLap::from_floats(&[], &track), None);
        assert_eq!(GhostLap::from_floats(&data[..data.len() - 1], &track), None);
        for (i, v) in [(0, 9.0), (2, f32::NAN), (3, 1e9), (3, -1.0), (7, f32::NAN)] {
            let mut bad = data.clone();
            bad[i] = v;
            assert_eq!(GhostLap::from_floats(&bad, &track), None, "slot {i} = {v}");
        }
    }
}
