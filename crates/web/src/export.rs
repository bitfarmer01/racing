//! Flat, platform-free exports for the three.js renderer (`web/gfx/`).
//!
//! The race simulation, the chase camera and the world's geometry stay in
//! Rust; the browser draws them. Everything crosses the wasm boundary as
//! plain number arrays whose layouts are fixed here and mirrored in
//! `web/gfx/src/layout.js` (a test pins the strides).

use game::roadside::{self, Dressing};
use game::scenery::{self, PropKind};
use game::theme::{Landform, TreeStyle};
use game::track::{Track, RUNOFF};
use glam::{Vec2, Vec3};
use render::mesh::kind;
use render::world::{WorldGeometry, TERRAIN_EXTENT, TERRAIN_MARGIN, TERRAIN_STEP};
use render::{BikeDraw, Particle, ParticleKind};
use runtime::Session;

/// Floats in the frame header of [`pack_frame`].
pub const FRAME_HEADER: usize = 20;
/// Floats per bike in [`pack_frame`].
pub const BIKE_STRIDE: usize = 44;
/// Floats per particle in [`pack_frame`].
pub const PARTICLE_STRIDE: usize = 13;
/// Floats per vertex in [`World::vertices`]: position, normal, uv.
pub const VERTEX_STRIDE: usize = 8;
/// Floats per prop in [`props`].
pub const PROP_STRIDE: usize = 8;
/// Floats per grass clump in [`verge`].
pub const TUFT_STRIDE: usize = 5;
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
    /// (first index, index count) for terrain, road, water, backdrop.
    pub ranges: [u32; 8],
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
    let mut ranges = [0u32; 8];
    // Beyond the fine-grained core the land comes from [`backdrop`], so
    // drop the core mesh's stretched outer cells.
    let (lo, hi) = core_bounds(track);
    let inside = |i: u32| {
        let p = geo.mesh.vertices[i as usize].pos;
        let e = 0.01;
        p[0] >= lo.x - e && p[0] <= hi.x + e && p[2] >= lo.y - e && p[2] <= hi.y + e
    };
    for (k, (first, count)) in [(tf, tc), (rf, rc), (wf, wc)].into_iter().enumerate() {
        ranges[k * 2] = indices.len() as u32;
        for tri in geo.mesh.indices[first as usize..(first + count) as usize].chunks_exact(3) {
            if k == 0 && !tri.iter().all(|&i| inside(i)) {
                continue;
            }
            for &i in tri {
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
        }
        ranges[k * 2 + 1] = indices.len() as u32 - ranges[k * 2];
    }
    ranges[6] = indices.len() as u32;
    backdrop(track, &mut vertices, &mut attrs, &mut indices);
    ranges[7] = indices.len() as u32 - ranges[6];
    World {
        vertices,
        attrs,
        indices,
        ranges,
    }
}

/// Bounds of the terrain mesh's fine-grained core in (x, z).
fn core_bounds(track: &Track) -> (Vec2, Vec2) {
    let (lo, hi) = track.bounds();
    let m = Vec2::splat(TERRAIN_MARGIN);
    (lo - m, hi + m)
}

/// The land from the edge of the core out to the horizon: rings of the
/// core's own boundary scaled outwards, so the seam matches vertex for
/// vertex and the mesh stays evenly fine in angle however far out it is.
/// Mountains and cliffs keep their shape instead of melting into the few
/// long cells the classic renderer's grid has out there.
fn backdrop(track: &Track, vertices: &mut Vec<f32>, attrs: &mut Vec<u8>, indices: &mut Vec<u32>) {
    let theme = track.def.theme;
    let (lo, hi) = core_bounds(track);
    let c = (lo + hi) * 0.5;
    // The same subdivision as the core mesh's edges, walked round once.
    let steps = |a: f32, b: f32| ((b - a) / TERRAIN_STEP).ceil() as usize;
    let (nx, nz) = (steps(lo.x, hi.x), steps(lo.y, hi.y));
    let (sx, sz) = ((hi.x - lo.x) / nx as f32, (hi.y - lo.y) / nz as f32);
    let mut rim: Vec<Vec2> = Vec::with_capacity(2 * (nx + nz));
    rim.extend((0..nx).map(|i| Vec2::new(lo.x + i as f32 * sx, lo.y)));
    rim.extend((0..nz).map(|i| Vec2::new(hi.x, lo.y + i as f32 * sz)));
    rim.extend((0..nx).map(|i| Vec2::new(hi.x - i as f32 * sx, hi.y)));
    rim.extend((0..nz).map(|i| Vec2::new(lo.x, hi.y - i as f32 * sz)));
    let n = rim.len();
    // Ring distances: fine at first, never coarser than 52 m.
    let half = (hi - lo).min_element() * 0.5;
    let mut rings = vec![0.0f32];
    let (mut d, mut step) = (0.0, 6.0f32);
    while d < TERRAIN_EXTENT {
        d += step;
        rings.push(d);
        step = (step * 1.07).min(52.0);
    }
    let base = (vertices.len() / VERTEX_STRIDE) as u32;
    let pos: Vec<Vec3> = rings
        .iter()
        .flat_map(|d| {
            let k = 1.0 + d / half;
            rim.iter().map(move |p| c + (*p - c) * k)
        })
        .map(|p| {
            Vec3::new(
                p.x,
                theme.natural_height(p.x, p.y) + theme.relief(p.x, p.y),
                p.y,
            )
        })
        .collect();
    let mut nrm = vec![Vec3::ZERO; pos.len()];
    for r in 0..rings.len() - 1 {
        for i in 0..n {
            let j = (i + 1) % n;
            let (a, b) = (r * n + i, r * n + j);
            let (d, e) = (a + n, b + n);
            for t in [[a, b, e], [a, e, d]] {
                let f = (pos[t[1]] - pos[t[0]]).cross(pos[t[2]] - pos[t[0]]);
                let f = if f.y < 0.0 { -f } else { f };
                for v in t {
                    nrm[v] += f;
                    indices.push(base + v as u32);
                }
            }
        }
    }
    for (p, q) in pos.iter().zip(&nrm) {
        let q = q.normalize_or(Vec3::Y);
        vertices.extend_from_slice(&[p.x, p.y, p.z, q.x, q.y, q.z, p.x, p.z]);
        attrs.extend_from_slice(&[0, 0, 0, 255, kind::TERRAIN, 235, 0, 0]);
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

/// Prop variant codes for the roadside dressing, after [`prop_code`]'s.
pub fn dressing_code(kind: Dressing) -> f32 {
    match kind {
        Dressing::Tree(t) => prop_code(PropKind::Tree(t)),
        Dressing::Boulder => prop_code(PropKind::Rock),
        Dressing::Cypress => 9.0,
        Dressing::StonePine => 10.0,
        Dressing::Bush => 11.0,
        Dressing::Agave => 12.0,
        Dressing::Board => 13.0,
        Dressing::Chevron => 14.0,
        Dressing::Distance => 15.0,
        Dressing::Billboard => 16.0,
        Dressing::House => 17.0,
        Dressing::Shop => 18.0,
        Dressing::Pole => 19.0,
        Dressing::Arch => 20.0,
        Dressing::Crowd => 21.0,
        Dressing::Tyres => 22.0,
        Dressing::Marker => 23.0,
        Dressing::Fence => 24.0,
        Dressing::Rail => 25.0,
        Dressing::Landmark => 26.0,
        Dressing::Boat => 27.0,
    }
}

/// Verge grass as [`TUFT_STRIDE`] floats a clump: x, y, z, scale, tint.
pub fn verge(track: &Track) -> Vec<f32> {
    roadside::verge(track)
        .iter()
        .flat_map(|t| [t.pos.x, t.pos.y, t.pos.z, t.scale, t.tint])
        .collect()
}

/// Trackside dressing as `PROP_STRIDE` floats each: variant, x, y, z, yaw,
/// scale (the gantry's is the road's half width), tint, wind phase.
pub fn props(track: &Track) -> Vec<f32> {
    let mut out = Vec::new();
    let mut put = |code: f32, pos: Vec3, yaw: f32, scale: f32, tint: f32| {
        out.extend_from_slice(&[
            code,
            pos.x,
            pos.y,
            pos.z,
            yaw,
            scale,
            tint,
            (pos.x * 0.37 + pos.z * 0.21) % std::f32::consts::TAU,
        ]);
    };
    for p in scenery::generate(track) {
        put(prop_code(p.kind), p.pos, p.yaw, p.scale, p.tint);
    }
    for p in roadside::generate(track) {
        put(dressing_code(p.kind), p.pos, p.yaw, p.scale, p.tint);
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
        pack_bike(b, &session.race.bikes[i], out);
    }
    for p in &particles {
        pack_particle(p, out);
    }
}

fn pack_bike(d: &BikeDraw, b: &game::bike::Bike, out: &mut Vec<f32>) {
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
        b.speed(),
        if b.boosting { 1.0 } else { 0.0 },
    ]);
    debug_assert_eq!(out.len() - start, BIKE_STRIDE);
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
            assert_eq!(w.ranges[6], w.ranges[4] + w.ranges[5]);
            assert!(w.ranges[7] > 0, "backdrop");
            assert_eq!(
                (w.ranges[6] + w.ranges[7]) as usize,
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
            ("VERTEX_STRIDE", VERTEX_STRIDE),
            ("PROP_STRIDE", PROP_STRIDE),
            ("TUFT_STRIDE", TUFT_STRIDE),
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
