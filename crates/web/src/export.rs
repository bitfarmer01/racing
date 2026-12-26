//! Flat, platform-free exports for the three.js renderer (`web/gfx/`).
//!
//! The race simulation, the chase camera and the world's geometry stay in
//! Rust; the browser draws them. Everything crosses the wasm boundary as
//! plain number arrays whose layouts are fixed here and mirrored in
//! `web/gfx/src/layout.js` (a test pins the strides).

use game::scenery::{self, PropKind};
use game::theme::{Landform, TreeStyle};
use game::track::{Track, RUNOFF};
use render::mesh::kind;
use render::world::WorldGeometry;
use render::{BikeDraw, Particle, ParticleKind};
use runtime::Session;

/// Floats in the frame header of [`pack_frame`].
pub const FRAME_HEADER: usize = 20;
/// Floats per bike in [`pack_frame`].
pub const BIKE_STRIDE: usize = 47;
/// Floats per particle in [`pack_frame`].
pub const PARTICLE_STRIDE: usize = 13;
/// Floats per fallen rider in [`falls`]: the bike's index, then x, y, z of
/// each joint in `runtime::ragdoll` order.
pub const FALL_STRIDE: usize = 1 + runtime::ragdoll::JOINTS * 3;
/// Floats per rival in [`heard`].
pub const HEARD_STRIDE: usize = 8;
/// Floats per vertex in [`World::vertices`]: position, normal, uv.
pub const VERTEX_STRIDE: usize = 8;
/// Floats per prop in [`props`].
pub const PROP_STRIDE: usize = 8;
/// Floats per centreline sample in [`track_samples`].
pub const SAMPLE_STRIDE: usize = 10;

/// Static world geometry split by what draws it.
pub struct World {
    /// `VERTEX_STRIDE` floats per vertex.
    pub vertices: Vec<f32>,
    /// Per vertex: colour rgba then material (kind, roughness, metalness,
    /// extra), 8 bytes.
    pub attrs: Vec<u8>,
    /// Triangles of the terrain, road dressing and water, in that order.
    pub indices: Vec<u32>,
    /// (first index, index count) for terrain, road, water.
    pub ranges: [u32; 6],
}

/// Builds the static world for `track` and keeps only the parts the
/// three.js renderer draws from Rust's meshes (props get their own models
/// on the JS side, placed from [`props`]).
pub fn world(track: &Track) -> World {
    let geo = WorldGeometry::build(track);
    let span = |chunks: &[render::world::Chunk]| -> (u32, u32) {
        match (chunks.first(), chunks.last()) {
            (Some(a), Some(b)) => (a.first, b.first + b.count - a.first),
            _ => (0, 0),
        }
    };
    let (tf, tc) = span(&geo.terrain);
    let (rf, rc) = span(&geo.road);
    let (wf, wc) = geo.water.map_or((0, 0), |w| (w.first, w.count));
    // Keep only the vertices these ranges touch, renumbered densely.
    let mut remap = vec![u32::MAX; geo.mesh.vertices.len()];
    let mut vertices = Vec::new();
    let mut attrs = Vec::new();
    let mut indices = Vec::new();
    let mut ranges = [0u32; 6];
    for (k, (first, count)) in [(tf, tc), (rf, rc), (wf, wc)].into_iter().enumerate() {
        ranges[k * 2] = indices.len() as u32;
        for &i in &geo.mesh.indices[first as usize..(first + count) as usize] {
            let slot = &mut remap[i as usize];
            if *slot == u32::MAX {
                *slot = (vertices.len() / VERTEX_STRIDE) as u32;
                let v = &geo.mesh.vertices[i as usize];
                vertices.extend_from_slice(&v.pos);
                vertices.extend_from_slice(&v.nrm);
                vertices.extend_from_slice(&v.uv);
                attrs.extend_from_slice(&v.color);
                attrs.extend_from_slice(&v.mat);
            }
            indices.push(*slot);
        }
        ranges[k * 2 + 1] = count;
    }
    World {
        vertices,
        attrs,
        indices,
        ranges,
    }
}

/// Material kinds carried in [`World::attrs`] (byte 4 of each vertex).
pub fn material_kinds() -> [(&'static str, u8); 5] {
    [
        ("terrain", kind::TERRAIN),
        ("road", kind::ROAD),
        ("kerb", kind::KERB),
        ("water", kind::WATER),
        ("barrier", kind::BARRIER),
    ]
}

/// Prop variant codes in [`props`].
pub fn prop_code(kind: PropKind) -> f32 {
    match kind {
        PropKind::Tree(TreeStyle::Pine) => 0.0,
        PropKind::Tree(TreeStyle::Broadleaf) => 1.0,
        PropKind::Tree(TreeStyle::Palm) => 2.0,
        PropKind::Tree(TreeStyle::Cactus) => 3.0,
        PropKind::Rock => 4.0,
        PropKind::Lamp => 5.0,
        PropKind::Grandstand => 6.0,
        PropKind::Gantry => 7.0,
        PropKind::Marshal => 8.0,
    }
}

/// Trackside dressing as `PROP_STRIDE` floats each: variant, x, y, z, yaw,
/// scale (the gantry's is the road's half width), tint, wind phase.
pub fn props(track: &Track) -> Vec<f32> {
    let mut out = Vec::new();
    for p in scenery::generate(track) {
        out.extend_from_slice(&[
            prop_code(p.kind),
            p.pos.x,
            p.pos.y,
            p.pos.z,
            p.yaw,
            p.scale,
            p.tint,
            (p.pos.x * 0.37 + p.pos.z * 0.21) % std::f32::consts::TAU,
        ]);
    }
    out
}

/// The centreline: x, y, z, right x, right z, half width, bank, distance,
/// curvature, barrier lateral offset (from the edge).
pub fn track_samples(track: &Track) -> Vec<f32> {
    track
        .samples
        .iter()
        .flat_map(|s| {
            [
                s.pos.x,
                s.pos.y,
                s.pos.z,
                s.right.x,
                s.right.y,
                s.half_width,
                s.bank,
                s.dist,
                s.curvature,
                RUNOFF,
            ]
        })
        .collect()
}

/// The circuit's environment for lighting, sky and materials. Layout
/// (mirrored in `web/gfx/src/layout.js` as `THEME`):
/// 0 landform (0 coast, 1 alpine, 2 canyon), 1 sun elevation, 2 sun azimuth,
/// 3..6 sun colour, 6..9 sky zenith, 9..12 sky horizon, 12..15 ground bounce,
/// 15 fog density, 16 cloud cover, 17 exposure, 18 water level,
/// 19..22 water colour, 22..25 grass, 25..28 dry grass, 28..31 rock,
/// 31..34 sand, 34 snow line (-1 for none), 35 tree density, 36 lamps,
/// 37..40 grade, 40 track length, 41 base half width, 42 lamp spacing,
/// 43 seed.
pub fn theme(track: &Track) -> Vec<f32> {
    let t = &track.def.theme;
    let mut v = vec![
        match t.landform {
            Landform::Coast => 0.0,
            Landform::Alpine => 1.0,
            Landform::Canyon => 2.0,
        },
        t.sun_elevation,
        t.sun_azimuth,
    ];
    v.extend_from_slice(&t.sun_color);
    v.extend_from_slice(&t.sky_zenith);
    v.extend_from_slice(&t.sky_horizon);
    v.extend_from_slice(&t.ground_bounce);
    v.extend_from_slice(&[t.fog_density, t.cloud_cover, t.exposure, t.water_level]);
    v.extend_from_slice(&t.water_color);
    v.extend_from_slice(&t.grass);
    v.extend_from_slice(&t.grass_dry);
    v.extend_from_slice(&t.rock);
    v.extend_from_slice(&t.sand);
    v.push(if t.snow_line.is_finite() && t.snow_line < 1e6 {
        t.snow_line
    } else {
        -1.0
    });
    v.push(t.tree_density);
    v.push(if t.lamps { 1.0 } else { 0.0 });
    v.extend_from_slice(&t.grade);
    let count = (track.length / 40.0) as usize;
    v.push(track.length);
    v.push(track.half_width);
    v.push(track.length / count.max(1) as f32);
    v.push(t.seed as f32);
    v
}

/// Packs one frame: the header, then every bike, then every particle.
///
/// Header: camera position, target, up (9), vertical fov, near, time,
/// impact frame, player boosting, start lights, depth-of-field focus (3),
/// bike count, particle count.
pub fn pack_frame(session: &Session, out: &mut Vec<f32>) {
    let bikes = session.bike_draws();
    let particles = session.particles();
    let input = session.frame_input(&bikes, &particles);
    let c = input.camera;
    out.clear();
    out.extend_from_slice(&c.pos.to_array());
    out.extend_from_slice(&c.target.to_array());
    out.extend_from_slice(&c.up.to_array());
    out.extend_from_slice(&[
        c.fov_y,
        c.near,
        input.time,
        input.impact,
        input.boost,
        input.start_lights,
    ]);
    out.extend_from_slice(&input.focus.to_array());
    out.push(bikes.len() as f32);
    out.push(particles.len() as f32);
    debug_assert_eq!(out.len(), FRAME_HEADER);
    for (i, b) in bikes.iter().enumerate() {
        // The ghost, if any, rides after the racers.
        let racer = session.race.bikes.get(i);
        pack_bike(b, racer, out);
    }
    for p in &particles {
        pack_particle(p, out);
    }
}

fn pack_bike(d: &BikeDraw, b: Option<&game::bike::Bike>, out: &mut Vec<f32>) {
    let start = out.len();
    out.extend_from_slice(&d.model.to_cols_array());
    out.extend_from_slice(&d.paint);
    out.extend_from_slice(&d.leathers);
    out.extend_from_slice(&[
        d.ghost,
        d.brake,
        d.front_spin,
        d.rear_spin,
        d.steer,
        d.punch,
    ]);
    out.extend_from_slice(&d.rider_offset.to_array());
    out.extend_from_slice(&[
        d.rider_spin,
        d.hang,
        d.tuck,
        d.susp_front,
        d.susp_rear,
        d.kick,
        d.block,
        d.weapon,
        d.weapon_hand,
        d.ground_y,
        d.contact,
        b.map_or(0.0, |b| b.speed()),
        if b.is_some_and(|b| b.boosting) {
            1.0
        } else {
            0.0
        },
        d.wind_punch,
        d.wind_kick,
        d.wear,
    ]);
    debug_assert_eq!(out.len() - start, BIKE_STRIDE);
}

/// Riders on the ground, `FALL_STRIDE` floats each.
pub fn falls(session: &Session) -> Vec<f32> {
    let mut out = Vec::new();
    for (i, joints) in session.falls() {
        out.push(i as f32);
        for j in joints {
            out.extend_from_slice(&j.to_array());
        }
    }
    out
}

/// Rivals within earshot, `HEARD_STRIDE` floats each: bike index, metres to
/// the player's right, metres ahead, closing speed, rpm, throttle,
/// boosting, riding.
pub fn heard(session: &Session) -> Vec<f32> {
    let flag = |v: bool| if v { 1.0 } else { 0.0 };
    session
        .heard()
        .iter()
        .flat_map(|h| {
            [
                h.bike as f32,
                h.right,
                h.ahead,
                h.closing,
                h.rpm,
                h.throttle,
                flag(h.boosting),
                flag(h.riding),
            ]
        })
        .collect()
}

fn pack_particle(p: &Particle, out: &mut Vec<f32>) {
    out.push(match p.kind {
        ParticleKind::Smoke => 0.0,
        ParticleKind::Glow => 1.0,
    });
    out.extend_from_slice(&p.pos.to_array());
    out.push(p.size);
    out.extend_from_slice(&p.color);
    out.extend_from_slice(&p.vel.to_array());
    out.push(p.stretch);
}

#[cfg(test)]
mod tests {
    use super::*;
    use game::ai::Rival;
    use game::tracks::catalog;
    use runtime::Input;

    #[test]
    fn world_export_is_dense_and_in_range() {
        for def in catalog() {
            let t = Track::build(*def);
            let w = world(&t);
            let nv = (w.vertices.len() / VERTEX_STRIDE) as u32;
            assert_eq!(w.vertices.len() % VERTEX_STRIDE, 0);
            assert_eq!(w.attrs.len() as u32, nv * 8);
            assert!(w.indices.iter().all(|&i| i < nv));
            assert!(w.ranges[1] > 0 && w.ranges[3] > 0, "terrain and road");
            assert_eq!(w.ranges[2], w.ranges[0] + w.ranges[1]);
            assert_eq!(
                (w.ranges[4] + w.ranges[5]) as usize,
                w.indices.len(),
                "ranges cover every index"
            );
            assert!(w.vertices.iter().all(|v| v.is_finite()));
            eprintln!("{}: {} verts, {} tris", def.name, nv, w.indices.len() / 3);
        }
    }

    #[test]
    fn frame_packs_to_the_published_strides() {
        let mut s = Session::new(catalog()[0], 5);
        s.autopilot = Some(Rival::new(0.0, 0.9, 0.0));
        let mut out = Vec::new();
        for _ in 0..240 {
            s.update(1.0 / 60.0, &Input::default());
        }
        pack_frame(&s, &mut out);
        let nb = out[18] as usize;
        let np = out[19] as usize;
        assert_eq!(nb, 8);
        assert_eq!(
            out.len(),
            FRAME_HEADER + nb * BIKE_STRIDE + np * PARTICLE_STRIDE
        );
        assert!(out.iter().all(|v| v.is_finite()));
        // The layout file the browser reads carries the same numbers.
        let js = include_str!("../../../web/gfx/src/layout.js");
        for (name, v) in [
            ("FRAME_HEADER", FRAME_HEADER),
            ("BIKE_STRIDE", BIKE_STRIDE),
            ("PARTICLE_STRIDE", PARTICLE_STRIDE),
            ("FALL_STRIDE", FALL_STRIDE),
            ("VERTEX_STRIDE", VERTEX_STRIDE),
            ("PROP_STRIDE", PROP_STRIDE),
            ("SAMPLE_STRIDE", SAMPLE_STRIDE),
        ] {
            assert!(
                js.contains(&format!("export const {name} = {v};")),
                "layout.js disagrees on {name}"
            );
        }
    }

    #[test]
    fn theme_and_props_have_their_shapes() {
        for def in catalog() {
            let t = Track::build(*def);
            assert_eq!(theme(&t).len(), 44);
            let p = props(&t);
            assert_eq!(p.len() % PROP_STRIDE, 0);
            assert!(p.len() / PROP_STRIDE > 300);
            assert_eq!(track_samples(&t).len(), t.len() * SAMPLE_STRIDE);
        }
    }
}
