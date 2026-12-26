//! Game session glue between the deterministic race and the renderer:
//! fixed-step simulation with render interpolation, the chase camera,
//! particle effects and the HUD snapshot. Platform-free; the web crate and
//! the native tools drive it.

use glam::{Mat4, Quat, Vec2, Vec3};

use game::ai::Rival;
use game::bike::{Bike, Controls, RiderState, Surface, BOOST_TOP_SPEED};
use game::difficulty::Difficulty;
use game::race::{EventKind, Loadout, Phase, Race, Strike, WeaponKind, DT, PLAYER, RIVAL_NAMES};
use game::track::{Track, TrackDef};
use render::style::palette;
use render::{BikeDraw, Camera, FrameInput, Particle, ParticleKind};
use sim::rng::XorShift64;

pub mod ghost;
pub mod ragdoll;

use ghost::{GhostFrame, GhostLap, LapKind, Recorder};
use ragdoll::{Ragdoll, Throw};

/// Raw player input for one frame.
#[derive(Debug, Clone, Copy, Default)]
pub struct Input {
    pub throttle: f32,
    pub brake: f32,
    /// -1..1; digital keys are eased here, analog sticks pass through.
    pub steer: f32,
    pub analog_steer: bool,
    pub boost: bool,
    /// Punch.
    pub attack: bool,
    pub kick: bool,
    /// Guard, held.
    pub block: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CamMode {
    Chase,
    Far,
    Hood,
}

/// Sound and HUD cues raised since the last frame.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Cue {
    Beep(u32),
    Go,
    WallHit(f32),
    Contact(f32),
    /// The player's strike landed, with what and how hard (0..1).
    HitLanded(Blow, f32),
    /// The player was struck, with what and how hard (0..1).
    GotHit(Blow, f32),
    /// A kick smashed a guard: true when it was the player's.
    GuardBroken(bool),
    /// The player's guard soaked a strike.
    Guarded,
    /// The player parried a strike.
    Parried,
    /// The player's strike was parried.
    WasParried,
    /// The player put a rider on the ground: full boost.
    KnockOff,
    /// The player's start: perfect, or wheelspin.
    Launch(bool),
    Crash,
    /// The player picked up a weapon.
    Armed(WeaponKind),
    /// The player's weapon was taken or broke.
    Disarmed,
    /// A rival (bike index) has come looking for the player.
    Hunted(usize),
    Lap(u32, f32),
    Finished(usize),
    Overtake(bool),
    /// A rival beside the player cocked a strike that goes in this many
    /// seconds.
    Threat(Blow, f32),
    /// A strike cut the air nearby, whoever threw it.
    Swoosh(Blow),
    /// Rivals nearby: one struck another, one went down, two banged bars.
    RivalHit(Blow, f32),
    RivalCrash,
    RivalContact(f32),
    /// The player set a new best lap of this kind; the page should store it.
    GhostSaved(LapKind, f32),
}

/// A cue and where it came from, as the player hears it.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Raised {
    pub cue: Cue,
    /// -1 hard left .. 1 hard right.
    pub pan: f32,
    /// Metres away (0 = the player's own).
    pub dist: f32,
}

/// How far off a rival's knocks and crashes can still be heard.
pub const EARSHOT: f32 = 60.0;

/// One rival as the player hears it.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Heard {
    pub bike: usize,
    /// Metres to the player's right and ahead.
    pub right: f32,
    pub ahead: f32,
    /// Closing speed, m/s: positive while it comes nearer.
    pub closing: f32,
    pub rpm: f32,
    pub throttle: f32,
    pub boosting: bool,
    pub riding: bool,
}

/// What a blow was struck with.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Blow {
    Fist,
    Kick,
    Club,
    Chain,
}

impl Blow {
    fn of(kick: bool, weapon: Option<WeaponKind>) -> Self {
        match (kick, weapon) {
            (true, _) => Blow::Kick,
            (false, Some(WeaponKind::Club)) => Blow::Club,
            (false, Some(WeaponKind::Chain)) => Blow::Chain,
            (false, None) => Blow::Fist,
        }
    }
}

#[derive(Debug, Clone, Copy)]
struct Snap {
    pos: Vec3,
    heading: f32,
    lean: f32,
    pitch: f32,
    wheel: f32,
    steer: f32,
    rider: Vec3,
    spin: f32,
    susp: [f32; 2],
    tuck: f32,
}

impl Snap {
    fn of(b: &Bike) -> Self {
        Self {
            pos: b.pos,
            heading: b.heading,
            lean: b.lean,
            pitch: b.pitch,
            wheel: b.wheel_angle,
            steer: b.steer,
            rider: b.rider_offset,
            spin: b.rider_spin,
            susp: b.susp,
            tuck: b.tuck,
        }
    }

    fn lerp(a: &Snap, b: &Snap, t: f32) -> Snap {
        let ang = |x: f32, y: f32| x + game::bike::wrap_angle(y - x) * t;
        Snap {
            pos: a.pos.lerp(b.pos, t),
            heading: ang(a.heading, b.heading),
            lean: a.lean + (b.lean - a.lean) * t,
            pitch: a.pitch + (b.pitch - a.pitch) * t,
            wheel: ang(a.wheel, b.wheel),
            steer: a.steer + (b.steer - a.steer) * t,
            rider: a.rider.lerp(b.rider, t),
            spin: a.spin + (b.spin - a.spin) * t,
            susp: [
                a.susp[0] + (b.susp[0] - a.susp[0]) * t,
                a.susp[1] + (b.susp[1] - a.susp[1]) * t,
            ],
            tuck: a.tuck + (b.tuck - a.tuck) * t,
        }
    }
}

#[derive(Debug, Clone, Copy)]
struct Live {
    p: Particle,
    life: f32,
    age: f32,
    grow: f32,
    gravity: f32,
    drag: f32,
    alpha0: f32,
}

/// HDR colour of boost flames: the palette's boost blue, pushed bright.
fn boost_flame() -> [f32; 4] {
    let [r, g, b] = palette::BOOST.linear();
    [r * 9.0 + 0.6, g * 9.0, b * 9.0, 1.0]
}

pub const PAINTS: [([f32; 3], [f32; 3]); 8] = [
    ([0.80, 0.04, 0.03], [0.85, 0.85, 0.86]),
    ([0.03, 0.18, 0.75], [0.05, 0.05, 0.08]),
    ([0.95, 0.62, 0.02], [0.08, 0.08, 0.08]),
    ([0.06, 0.55, 0.18], [0.80, 0.80, 0.78]),
    ([0.92, 0.30, 0.02], [0.05, 0.05, 0.06]),
    ([0.42, 0.06, 0.62], [0.75, 0.70, 0.30]),
    ([0.02, 0.55, 0.60], [0.90, 0.90, 0.90]),
    ([0.85, 0.85, 0.88], [0.60, 0.04, 0.04]),
];

pub struct Session {
    pub race: Race,
    prev: Vec<Snap>,
    cur: Vec<Snap>,
    acc: f32,
    pub time: f32,
    steer: f32,
    pub cam_mode: CamMode,
    cam_pos: Vec3,
    cam_yaw: f32,
    cam_fov: f32,
    cam_roll: f32,
    trauma: f32,
    cam_ready: bool,
    particles: Vec<Live>,
    rng: XorShift64,
    pub cues: Vec<Raised>,
    /// Drives the player with the rival AI (attract mode, screenshots).
    pub autopilot: Option<Rival>,
    pub paused: bool,
    best_lap: Option<f32>,
    /// Seconds left on the current impact frame (see `IMPACT_SECS`).
    impact: f32,
    /// Seconds the simulation holds still so a big hit lands (see `HIT_STOP_SECS`).
    hit_stop: f32,
    /// Which rivals were hunting the player last frame.
    hunted: Vec<bool>,
    /// Riders on the ground, by bike.
    falls: Vec<Option<Ragdoll>>,
    /// 0..1 how knocked about each bike is: scuffs, then smoke. It stays
    /// for the race, and only shows; it never slows the bike.
    wear: Vec<f32>,
    /// When each rival last touched a barrier.
    last_scrape: Vec<f32>,
    /// The player's best laps here (see [`LapKind`]), and the one under way.
    ghosts: [Option<GhostLap>; 2],
    recorder: Recorder,
    /// Draw the ghost and time against it.
    pub show_ghost: bool,
}

/// A beat of frozen time when a blow lands, so it reads as heavy.
pub const HIT_STOP_SECS: f32 = 0.07;

/// Wear at which a bike starts to smoke.
pub const SMOKE_FROM: f32 = 0.3;

/// Length of an impact-frame sequence: a held three-tone frame, a beat of
/// normal picture, then a second held frame, like an anime hit.
pub const IMPACT_SECS: f32 = 0.15;

impl Session {
    pub fn new(def: TrackDef, seed: u64) -> Self {
        Self::with_difficulty(def, seed, Difficulty::Normal)
    }

    pub fn with_difficulty(def: TrackDef, seed: u64, difficulty: Difficulty) -> Self {
        Self::with_loadout(def, seed, difficulty, Loadout::default())
    }

    /// A race with the player's garage upgrades fitted.
    pub fn with_loadout(
        def: TrackDef,
        seed: u64,
        difficulty: Difficulty,
        loadout: Loadout,
    ) -> Self {
        let race = Race::with_loadout(Track::build(def), seed, difficulty, loadout);
        let n = race.bikes.len();
        let snaps: Vec<Snap> = race.bikes.iter().map(Snap::of).collect();
        Self {
            race,
            prev: snaps.clone(),
            cur: snaps,
            acc: 0.0,
            time: 0.0,
            steer: 0.0,
            cam_mode: CamMode::Chase,
            cam_pos: Vec3::ZERO,
            cam_yaw: 0.0,
            cam_fov: 1.05,
            cam_roll: 0.0,
            trauma: 0.0,
            cam_ready: false,
            particles: Vec::with_capacity(2048),
            rng: XorShift64::new(seed ^ 0xfeed),
            cues: Vec::new(),
            autopilot: None,
            paused: false,
            best_lap: None,
            impact: 0.0,
            hit_stop: 0.0,
            hunted: vec![false; n],
            falls: vec![None; n],
            wear: vec![0.0; n],
            last_scrape: vec![-1.0; n],
            ghosts: [None, None],
            recorder: Recorder::default(),
            show_ghost: true,
        }
    }

    pub fn cycle_camera(&mut self) {
        self.cam_mode = match self.cam_mode {
            CamMode::Chase => CamMode::Far,
            CamMode::Far => CamMode::Hood,
            CamMode::Hood => CamMode::Chase,
        };
    }

    /// Advances real time `dt` seconds: fixed ticks, effects and camera.
    pub fn update(&mut self, dt: f32, input: &Input) {
        self.cues.clear();
        let dt = dt.clamp(0.0, 0.1);
        if self.paused {
            return;
        }
        self.time += dt;
        self.impact = (self.impact - dt).max(0.0);
        // Keyboard steering eases in and snaps back; sticks are direct.
        let target = input.steer.clamp(-1.0, 1.0);
        if input.analog_steer {
            self.steer = target;
        } else {
            let rate = if target.abs() < 0.01 || target.signum() != self.steer.signum() {
                9.0
            } else {
                5.5
            };
            let step = rate * dt;
            self.steer += (target - self.steer).clamp(-step, step);
        }
        let mut controls = Controls {
            throttle: input.throttle.clamp(0.0, 1.0),
            brake: input.brake.clamp(0.0, 1.0),
            steer: self.steer,
            boost: input.boost,
            attack: input.attack,
            kick: input.kick,
            feint: false,
            block: input.block,
        };
        // Hit-stop: the world holds for a beat; the camera and sparks don't.
        if self.hit_stop > 0.0 {
            self.hit_stop -= dt;
        } else {
            self.acc += dt;
        }
        while self.acc >= DT {
            self.acc -= DT;
            if let Some(ai) = self.autopilot.as_mut() {
                let me = &self.race.bikes[PLAYER];
                let others: Vec<&Bike> = self.race.bikes.iter().skip(1).collect();
                let roll = self.rng.next_f32();
                controls = ai.drive(me, &others, None, &self.race.track, DT, roll);
                if self.race.is_counting_down() {
                    controls.throttle = 0.7;
                }
            }
            self.prev.clone_from(&self.cur);
            self.race.tick(&controls);
            for (s, b) in self.cur.iter_mut().zip(&self.race.bikes) {
                *s = Snap::of(b);
            }
            self.handle_events();
            self.record_lap();
            self.step_falls();
            self.tick_effects();
            if self.hit_stop > 0.0 {
                // Freeze from this tick: drop the rest of the frame's time.
                self.acc = self.acc.min(DT * 0.5);
                break;
            }
        }
        self.watch_hunters();
        self.step_particles(dt);
        self.update_camera(dt);
    }

    fn handle_events(&mut self) {
        let events = std::mem::take(&mut self.race.events);
        for e in &events {
            let b = self.race.bikes[e.bike].clone();
            let b = &b;
            let mine = e.bike == PLAYER;
            let here = b.pos;
            match e.kind {
                EventKind::CountdownBeep { n } => self.raise(Cue::Beep(n)),
                EventKind::Go => self.raise(Cue::Go),
                EventKind::WallHit { speed } => {
                    let p = b.pos
                        + Vec3::new(b.right().x, 0.0, b.right().y)
                            * b.track_pos.lateral.signum()
                            * 0.6;
                    self.burst_sparks(p + Vec3::Y * 0.5, b, 18 + (speed * 2.0) as usize);
                    // Raised every tick of a scrape, so only real knocks count.
                    self.add_wear(e.bike, (speed - 4.0).max(0.0) * 0.005);
                    if !mine {
                        // One knock per scrape, not one a tick.
                        if self.time - self.last_scrape[e.bike] > 0.35 {
                            self.raise_near(Cue::RivalContact(speed), p);
                        }
                        self.last_scrape[e.bike] = self.time;
                    } else {
                        self.trauma = (self.trauma + speed * 0.05).min(1.0);
                        if speed > 9.0 {
                            self.impact = IMPACT_SECS;
                        }
                        self.raise_at(Cue::WallHit(speed), p);
                    }
                }
                EventKind::BikeContact { speed } => {
                    self.burst_sparks(b.pos + Vec3::Y * 0.6, b, 10);
                    self.add_wear(e.bike, 0.01 + speed * 0.004);
                    if mine {
                        self.trauma = (self.trauma + 0.25).min(1.0);
                        // The bike it banged into is the one alongside.
                        let other = self.nearest_rival().unwrap_or(here);
                        self.raise_at(Cue::Contact(speed), other);
                    }
                }
                EventKind::Hit {
                    attacker,
                    kick,
                    weapon,
                    weight,
                } => {
                    let blow = Blow::of(kick, weapon);
                    self.add_wear(e.bike, 0.03 + 0.05 * weight);
                    self.burst_dust(
                        b.pos + Vec3::Y * 1.2,
                        4 + (weight * 10.0) as usize,
                        [0.5, 0.48, 0.45],
                    );
                    if weapon.is_some() {
                        self.burst_sparks(b.pos + Vec3::Y * 1.25, b, 4 + (weight * 10.0) as usize);
                    }
                    // Heavier blows hold the frame longer and shake harder;
                    // only the big ones get the impact frame.
                    let heavy = weight > 0.6;
                    if mine {
                        self.trauma = (self.trauma + 0.25 + 0.45 * weight).min(1.0);
                        self.hit_stop = self.hit_stop.max(HIT_STOP_SECS * (0.3 + 0.9 * weight));
                        if heavy {
                            self.impact = IMPACT_SECS;
                        }
                        let from = self.race.bikes[attacker].pos;
                        self.raise_at(Cue::GotHit(blow, weight), from);
                    } else if attacker == PLAYER {
                        self.hit_stop = self.hit_stop.max(HIT_STOP_SECS * (0.5 + 1.1 * weight));
                        self.trauma = (self.trauma + 0.1 + 0.3 * weight).min(1.0);
                        if heavy {
                            self.impact = IMPACT_SECS;
                        }
                        self.raise_at(Cue::HitLanded(blow, weight), here);
                    } else {
                        self.raise_near(Cue::RivalHit(blow, weight), here);
                    }
                }
                EventKind::GuardBroken { attacker } => {
                    self.burst_sparks(b.pos + Vec3::Y * 1.2, b, 12);
                    if mine {
                        self.trauma = (self.trauma + 0.35).min(1.0);
                        let from = self.race.bikes[attacker].pos;
                        self.raise_at(Cue::GuardBroken(true), from);
                    } else if attacker == PLAYER {
                        self.raise_at(Cue::GuardBroken(false), here);
                    }
                }
                EventKind::Blocked { attacker } => {
                    self.burst_sparks(b.pos + Vec3::Y * 1.2, b, 6);
                    if mine {
                        self.trauma = (self.trauma + 0.15).min(1.0);
                        let from = self.race.bikes[attacker].pos;
                        self.raise_at(Cue::Guarded, from);
                    } else if attacker == PLAYER {
                        self.raise_at(Cue::Contact(0.0), here);
                    }
                }
                EventKind::Parried { attacker } => {
                    self.burst_sparks(b.pos + Vec3::Y * 1.25, b, 16);
                    if mine {
                        self.impact = IMPACT_SECS;
                        let from = self.race.bikes[attacker].pos;
                        self.raise_at(Cue::Parried, from);
                    } else if attacker == PLAYER {
                        self.trauma = (self.trauma + 0.4).min(1.0);
                        self.raise_at(Cue::WasParried, here);
                    }
                }
                EventKind::KnockOff { .. } => {
                    if mine {
                        self.impact = IMPACT_SECS;
                        self.hit_stop = HIT_STOP_SECS * 1.6;
                        self.raise(Cue::KnockOff);
                    }
                }
                EventKind::Armed { kind, from } => {
                    if mine {
                        self.raise(Cue::Armed(kind));
                    } else if from == PLAYER {
                        self.raise(Cue::Disarmed);
                    }
                }
                EventKind::WeaponBroke => {
                    self.burst_dust(b.pos + Vec3::Y * 1.3, 6, [0.45, 0.35, 0.25]);
                    if mine {
                        self.raise(Cue::Disarmed);
                    }
                }
                EventKind::Launch { perfect } => {
                    if mine {
                        if !perfect {
                            self.burst_dust(b.pos + Vec3::Y * 0.3, 18, [0.62, 0.6, 0.58]);
                        }
                        self.raise(Cue::Launch(perfect));
                    }
                }
                EventKind::WindUp {
                    kick,
                    weapon,
                    side,
                    secs,
                    at_player,
                } => {
                    let blow = Blow::of(kick, weapon);
                    // A glint on the fist or boot as it cocks.
                    let right = Vec3::new(b.right().x, 0.0, b.right().y);
                    let fwd = Vec3::new(b.fwd().x, 0.0, b.fwd().y);
                    let (out, up, back) = if kick {
                        (0.42, 0.95, 0.0)
                    } else {
                        (0.5, 1.5, 0.12)
                    };
                    self.glint(
                        here + right * side * out + Vec3::Y * up - fwd * back,
                        b,
                        kick,
                    );
                    let me = self.race.bikes[PLAYER].pos;
                    if at_player && me.distance(here) < 4.6 {
                        self.raise_at(Cue::Threat(blow, secs), here);
                    }
                }
                EventKind::Swung { kick, weapon } => {
                    let blow = Blow::of(kick, weapon);
                    if mine {
                        // Its own swing is heard on the side it goes.
                        let r = &self.race.racers[PLAYER];
                        self.cues.push(Raised {
                            cue: Cue::Swoosh(blow),
                            pan: 0.7 * r.swing_side,
                            dist: 0.0,
                        });
                    } else if self.race.bikes[PLAYER].pos.distance(here) < 14.0 {
                        self.raise_at(Cue::Swoosh(blow), here);
                    }
                }
                EventKind::Crash => {
                    self.throw_rider(e.bike);
                    self.add_wear(e.bike, 0.25);
                    self.burst_sparks(b.pos + Vec3::Y * 0.4, b, 40);
                    self.burst_dust(b.pos + Vec3::Y * 0.4, 14, [0.42, 0.4, 0.38]);
                    if mine {
                        self.trauma = 1.0;
                        self.impact = IMPACT_SECS;
                        self.raise(Cue::Crash);
                    } else {
                        self.raise_near(Cue::RivalCrash, here);
                    }
                }
                EventKind::Landed { speed } => {
                    if mine {
                        self.trauma = (self.trauma + speed * 0.04).min(0.6);
                    }
                }
                EventKind::LapComplete { lap, time } => {
                    if mine {
                        self.best_lap = Some(self.best_lap.map_or(time, |b| b.min(time)));
                        self.raise(Cue::Lap(lap, time));
                        self.keep_lap(lap, time);
                    }
                }
                EventKind::Finished { position } => {
                    if mine {
                        self.raise(Cue::Finished(position));
                    }
                }
                EventKind::Overtake { gained } => {
                    if mine {
                        self.raise(Cue::Overtake(gained));
                    }
                }
            }
        }
        self.race.events = events;
    }

    fn spawn(&mut self, p: Particle, life: f32, grow: f32, gravity: f32, drag: f32) {
        if self.particles.len() >= 2400 {
            self.particles.swap_remove(0);
        }
        let alpha0 = p.color[3];
        self.particles.push(Live {
            p,
            life,
            age: 0.0,
            grow,
            gravity,
            drag,
            alpha0,
        });
    }

    fn burst_sparks(&mut self, at: Vec3, b: &Bike, n: usize) {
        let v = Vec3::new(b.vel.x, 0.0, b.vel.y);
        for _ in 0..n {
            let r = Vec3::new(
                self.rng.next_f32_in(-1.0, 1.0),
                self.rng.next_f32_in(0.2, 1.4),
                self.rng.next_f32_in(-1.0, 1.0),
            );
            let heat = self.rng.next_f32_in(0.6, 1.0);
            let life = self.rng.next_f32_in(0.25, 0.7);
            self.spawn(
                Particle {
                    kind: ParticleKind::Glow,
                    pos: at,
                    size: 0.018,
                    color: [9.0 * heat, 3.2 * heat, 0.8 * heat, 1.0],
                    vel: v * 0.85 + r * 5.0,
                    stretch: 0.018,
                },
                life,
                0.0,
                9.0,
                1.2,
            );
        }
    }

    /// A short flash where a strike is being cocked: white-gold for a fist
    /// or weapon, red for a kick.
    fn glint(&mut self, at: Vec3, b: &Bike, kick: bool) {
        let color = if kick {
            [14.0, 2.4, 1.0, 1.0]
        } else {
            [12.0, 9.0, 4.5, 1.0]
        };
        for (size, life) in [(0.2, 0.16), (0.07, 0.3)] {
            self.spawn(
                Particle {
                    kind: ParticleKind::Glow,
                    pos: at,
                    size,
                    color,
                    vel: Vec3::new(b.vel.x, 0.0, b.vel.y),
                    stretch: 0.0,
                },
                life,
                -0.2,
                0.0,
                0.0,
            );
        }
    }

    fn raise(&mut self, cue: Cue) {
        self.cues.push(Raised {
            cue,
            pan: 0.0,
            dist: 0.0,
        });
    }

    /// A cue heard from where it happened.
    fn raise_at(&mut self, cue: Cue, at: Vec3) {
        let (right, ahead) = self.bearing(at);
        let dist = right.hypot(ahead);
        self.cues.push(Raised {
            cue,
            // Close alongside is hard over; dead ahead or behind is centred.
            pan: (right / dist.max(1.2)).clamp(-1.0, 1.0),
            dist,
        });
    }

    /// A rival's own business: only cued within earshot.
    fn raise_near(&mut self, cue: Cue, at: Vec3) {
        if self.race.bikes[PLAYER].pos.distance(at) < EARSHOT {
            self.raise_at(cue, at);
        }
    }

    /// Metres to the right and ahead of the player, the way the camera faces.
    fn bearing(&self, at: Vec3) -> (f32, f32) {
        let me = self.race.bikes[PLAYER].pos;
        let d = Vec2::new(at.x - me.x, at.z - me.z);
        let yaw = if self.cam_ready {
            self.cam_yaw
        } else {
            self.race.bikes[PLAYER].heading
        };
        let fwd = Vec2::new(yaw.cos(), yaw.sin());
        (d.dot(Vec2::new(-fwd.y, fwd.x)), d.dot(fwd))
    }

    fn nearest_rival(&self) -> Option<Vec3> {
        let me = self.race.bikes[PLAYER].pos;
        self.race
            .bikes
            .iter()
            .skip(1)
            .map(|b| b.pos)
            .min_by(|a, b| a.distance_squared(me).total_cmp(&b.distance_squared(me)))
    }

    /// Every rival within earshot, for the engines around the player.
    pub fn heard(&self) -> Vec<Heard> {
        let me = &self.race.bikes[PLAYER];
        (1..self.race.bikes.len())
            .filter_map(|i| {
                let b = &self.race.bikes[i];
                let d = Vec2::new(b.pos.x - me.pos.x, b.pos.z - me.pos.z);
                let dist = d.length();
                if dist > EARSHOT * 1.5 {
                    return None;
                }
                let (right, ahead) = self.bearing(b.pos);
                Some(Heard {
                    bike: i,
                    right,
                    ahead,
                    closing: -(b.vel - me.vel).dot(d / dist.max(0.5)),
                    rpm: b.rpm,
                    throttle: b.throttle,
                    boosting: b.boosting,
                    riding: b.is_riding(),
                })
            })
            .collect()
    }

    fn add_wear(&mut self, i: usize, amount: f32) {
        self.wear[i] = (self.wear[i] + amount).min(1.0);
    }

    /// Bike `i`'s rider comes off: away from the blow or the barrier.
    fn throw_rider(&mut self, i: usize) {
        let b = &self.race.bikes[i];
        let r = &self.race.racers[i];
        let struck = r.since_hit < 0.05;
        let away = if struck {
            r.flinch_side
        } else {
            -b.track_pos.lateral.signum()
        };
        let speed = b.speed();
        let throw = Throw {
            vel: Vec3::new(b.vel.x, 0.0, b.vel.y),
            side: away * if struck { 3.0 } else { 1.6 },
            force: (speed / 55.0).clamp(0.15, 1.0),
        };
        let model = bike_matrix(&Snap::of(b));
        let index = b.track_pos.index;
        self.falls[i] = Some(Ragdoll::throw(model, throw, index, DT, &mut self.rng));
    }

    fn step_falls(&mut self) {
        for (f, b) in self.falls.iter_mut().zip(&self.race.bikes) {
            if b.is_riding() {
                *f = None;
            } else if let Some(r) = f {
                r.step(&self.race.track, DT);
            }
        }
    }

    /// Every rider on the ground: bike index and joints in world space.
    pub fn falls(&self) -> Vec<(usize, [Vec3; ragdoll::JOINTS])> {
        let a = self.alpha();
        self.falls
            .iter()
            .enumerate()
            .filter_map(|(i, f)| f.as_ref().map(|f| (i, f.joints(a))))
            .collect()
    }

    /// The player's lap so far: seconds and metres into it, and its kind.
    /// `None` before the start, after the finish, and in demos.
    fn my_lap(&self) -> Option<(f32, f32, LapKind)> {
        let r = &self.race.racers[PLAYER];
        if self.autopilot.is_some() || self.race.is_counting_down() || r.finish_time.is_some() {
            return None;
        }
        let done = r.lap_times.len();
        Some((
            self.race.clock - r.lap_started,
            r.progress - done as f32 * self.race.track.length,
            LapKind::of(done as u32 + 1),
        ))
    }

    fn record_lap(&mut self) {
        let Some((_, progress, _)) = self.my_lap() else {
            return;
        };
        let b = &self.race.bikes[PLAYER];
        self.recorder.tick(GhostFrame {
            pos: b.pos,
            heading: b.heading,
            lean: b.lean,
            pitch: b.pitch,
            tuck: b.tuck,
            progress,
            down: !b.is_riding(),
        });
    }

    /// The player finished a lap: keep it if it beats the one on record.
    fn keep_lap(&mut self, lap: u32, time: f32) {
        if self.autopilot.is_some() {
            return;
        }
        let kind = LapKind::of(lap);
        let ridden = self.recorder.finish(time, self.race.track.length);
        let slot = &mut self.ghosts[kind as usize];
        if slot.as_ref().is_none_or(|g| time < g.time) {
            if let Some(g) = ridden {
                *slot = Some(g);
                self.raise(Cue::GhostSaved(kind, time));
            }
        }
    }

    /// Loads a stored best lap to race against (see [`GhostLap::to_floats`]).
    /// False if the data is no use here.
    pub fn set_ghost(&mut self, data: &[f32]) -> bool {
        // A lap that starts behind the line started on the grid.
        let Some(g) = GhostLap::from_floats(data, &self.race.track) else {
            return false;
        };
        let kind = if g.from_grid() {
            LapKind::Opening
        } else {
            LapKind::Flying
        };
        self.ghosts[kind as usize] = Some(g);
        true
    }

    pub fn ghost(&self, kind: LapKind) -> Option<&GhostLap> {
        self.ghosts[kind as usize].as_ref()
    }

    /// Seconds the player is behind (+) or ahead of (-) the ghost at this
    /// point of the lap.
    pub fn ghost_gap(&self) -> Option<f32> {
        let (t, progress, kind) = self.my_lap().filter(|_| self.show_ghost)?;
        Some(t - self.ghost(kind)?.time_at(progress))
    }

    /// Where the ghost is now, and how solid it looks (0..1): it fades out
    /// close to the player, so it never hides the road or the fight.
    fn ghost_now(&self) -> Option<(GhostFrame, f32)> {
        let (t, _, kind) = self.my_lap().filter(|_| self.show_ghost)?;
        let f = self.ghost(kind)?.at(t - (1.0 - self.alpha()) * DT)?;
        let d = f.pos.distance(self.snap(PLAYER).pos);
        let x = ((d - 3.5) / 6.0).clamp(0.0, 1.0);
        Some((f, x * x * (3.0 - 2.0 * x)))
    }

    /// The ghost on the minimap (x, z).
    pub fn ghost_position(&self) -> Option<Vec2> {
        self.ghost_now().map(|(f, _)| Vec2::new(f.pos.x, f.pos.z))
    }

    fn ghost_draw(&self) -> Option<BikeDraw> {
        let (f, seen) = self.ghost_now()?;
        if seen < 0.03 {
            return None;
        }
        let s = Snap {
            pos: f.pos,
            heading: f.heading,
            lean: f.lean,
            pitch: f.pitch,
            wheel: 0.0,
            steer: 0.0,
            rider: Vec3::ZERO,
            spin: 0.0,
            susp: [game::bike::SUSP_SAG; 2],
            tuck: f.tuck,
        };
        let spin = (f.progress / game::bike::WHEEL_RADIUS) % std::f32::consts::TAU;
        Some(BikeDraw {
            model: bike_matrix(&s),
            paint: [0.25, 0.75, 1.0],
            leathers: [0.7, 0.92, 1.0],
            // Half its pixels far off; past 1.4 it has thinned to nothing.
            ghost: 1.4 - 0.7 * seen,
            brake: 0.0,
            front_spin: spin,
            rear_spin: spin,
            steer: 0.0,
            punch: 0.0,
            rider_offset: Vec3::ZERO,
            rider_spin: 0.0,
            hang: (f.lean / 0.75).clamp(-1.0, 1.0),
            tuck: f.tuck,
            susp_front: s.susp[0],
            susp_rear: s.susp[1],
            kick: 0.0,
            block: 0.0,
            weapon: 0.0,
            weapon_hand: 1.0,
            ground_y: f.pos.y,
            contact: 0.0,
            wind_punch: 0.0,
            wind_kick: 0.0,
            wear: 0.0,
        })
    }

    /// Tells the player when a rival starts riding them down.
    fn watch_hunters(&mut self) {
        let me = self.race.bikes[PLAYER].track_pos.s;
        for i in 1..self.race.bikes.len() {
            let hunting = self.race.rivals[i].as_ref().is_some_and(|r| r.hunting);
            let close = self
                .race
                .track
                .delta_s(self.race.bikes[i].track_pos.s, me)
                .abs()
                < 25.0;
            if hunting && close && !self.hunted[i] {
                self.raise_at(Cue::Hunted(i), self.race.bikes[i].pos);
            }
            self.hunted[i] = hunting && (close || self.hunted[i]);
        }
    }

    fn burst_dust(&mut self, at: Vec3, n: usize, color: [f32; 3]) {
        for _ in 0..n {
            let r = Vec3::new(
                self.rng.next_f32_in(-1.0, 1.0),
                self.rng.next_f32_in(0.0, 1.0),
                self.rng.next_f32_in(-1.0, 1.0),
            );
            let life = self.rng.next_f32_in(0.8, 1.6);
            self.spawn(
                Particle {
                    kind: ParticleKind::Smoke,
                    pos: at + r * 0.4,
                    size: 0.5,
                    color: [color[0], color[1], color[2], 0.5],
                    vel: r * 2.5,
                    stretch: 0.0,
                },
                life,
                1.6,
                -0.3,
                1.5,
            );
        }
    }

    /// Continuous emitters, once per fixed tick.
    fn tick_effects(&mut self) {
        for i in 0..self.race.bikes.len() {
            let b = self.race.bikes[i].clone();
            let v = b.speed();
            let fwd = Vec3::new(b.fwd().x, 0.0, b.fwd().y);
            let right = Vec3::new(b.right().x, 0.0, b.right().y);
            let rear = b.pos - fwd * 0.72;
            let near = b.pos.distance(self.cam_pos) < 260.0 || !self.cam_ready;
            if !near {
                continue;
            }
            let chance = |s: &mut Self, p: f32| s.rng.next_f32() < p;
            if b.is_riding() && b.on_ground {
                if b.surface == Surface::Road
                    && b.slip > 0.3
                    && v > 6.0
                    && chance(self, b.slip * 0.8)
                {
                    self.spawn(
                        Particle {
                            kind: ParticleKind::Smoke,
                            pos: rear + Vec3::Y * 0.2,
                            size: 0.35,
                            color: [0.75, 0.75, 0.76, 0.42 * b.slip.min(1.0)],
                            vel: fwd * v * 0.15 + Vec3::Y * 0.8,
                            stretch: 0.0,
                        },
                        1.6,
                        2.2,
                        -0.4,
                        1.8,
                    );
                }
                if b.surface == Surface::Grass && v > 4.0 && chance(self, (v / 30.0).min(0.9)) {
                    let side = self.rng.next_f32_in(-0.4, 0.4);
                    self.spawn(
                        Particle {
                            kind: ParticleKind::Smoke,
                            pos: rear + right * side + Vec3::Y * 0.15,
                            size: 0.4,
                            color: [0.46, 0.38, 0.26, 0.45],
                            vel: -fwd * v * 0.12 + Vec3::Y * 1.4 + right * side * 3.0,
                            stretch: 0.0,
                        },
                        1.2,
                        2.0,
                        0.6,
                        1.6,
                    );
                }
            }
            if b.boosting {
                let exhaust = b.pos - fwd * 0.75 + right * 0.2 + Vec3::Y * 0.62;
                for _ in 0..2 {
                    let j = Vec3::new(
                        self.rng.next_f32_in(-0.3, 0.3),
                        self.rng.next_f32_in(-0.3, 0.3),
                        self.rng.next_f32_in(-0.3, 0.3),
                    );
                    self.spawn(
                        Particle {
                            kind: ParticleKind::Glow,
                            pos: exhaust,
                            size: 0.09,
                            color: boost_flame(),
                            vel: Vec3::new(b.vel.x, 0.0, b.vel.y) - fwd * 9.0 + j,
                            stretch: 0.02,
                        },
                        0.12,
                        0.0,
                        0.0,
                        0.0,
                    );
                }
            }
            self.tick_damage(i, &b, fwd, right);
            if matches!(b.state, RiderState::Crashed { .. }) && v > 4.0 && chance(self, 0.6) {
                let j = Vec3::new(
                    self.rng.next_f32_in(-2.0, 2.0),
                    self.rng.next_f32_in(0.5, 3.0),
                    self.rng.next_f32_in(-2.0, 2.0),
                );
                self.spawn(
                    Particle {
                        kind: ParticleKind::Glow,
                        pos: b.pos + Vec3::Y * 0.15,
                        size: 0.016,
                        color: [8.0, 3.0, 0.7, 1.0],
                        vel: Vec3::new(b.vel.x, 0.0, b.vel.y) * 0.8 + j,
                        stretch: 0.02,
                    },
                    0.4,
                    0.0,
                    9.0,
                    1.0,
                );
            }
        }
    }

    /// Smoke off a battered bike, thicker the worse it is, and the scrape
    /// of one sliding down the road on its side.
    fn tick_damage(&mut self, i: usize, b: &Bike, fwd: Vec3, right: Vec3) {
        let v = b.speed();
        let down = !b.is_riding();
        let ill = ((self.wear[i] - SMOKE_FROM) / (1.0 - SMOKE_FROM)).clamp(0.0, 1.0);
        let puffs = if down {
            0.16 + 0.12 * ill
        } else {
            if ill > 0.0 {
                0.14 + 0.4 * ill
            } else {
                0.0
            }
        };
        if self.rng.next_f32() < puffs {
            let engine = b.pos + Vec3::Y * if down { 0.35 } else { 0.55 } - fwd * 0.1;
            // Pale at first, sooty when it is nearly done for. The player's
            // is thinner: it trails right past the camera.
            let shade = 0.34 - 0.27 * ill;
            let a = if i == PLAYER && !down { 0.34 } else { 0.62 };
            let side = self.rng.next_f32_in(-0.25, 0.25);
            let rise = self.rng.next_f32_in(0.7, 1.5);
            self.spawn(
                Particle {
                    kind: ParticleKind::Smoke,
                    pos: engine + right * side,
                    size: 0.22,
                    color: [shade, shade, shade * 1.03, a * (0.6 + 0.4 * ill)],
                    vel: fwd * v * 0.72 + Vec3::Y * rise,
                    stretch: 0.0,
                },
                if down { 2.2 } else { 1.3 },
                if down { 1.1 } else { 0.95 },
                -0.5,
                1.2,
            );
        }
        if down && v > 6.0 && self.rng.next_f32() < 0.35 {
            // Where the bars and pegs dig in: dust, dirtier off the road.
            let color = match b.surface {
                Surface::Road => [0.5, 0.5, 0.5, 0.32],
                Surface::Grass => [0.42, 0.33, 0.22, 0.5],
            };
            let side = b.lean.signum() * self.rng.next_f32_in(0.3, 0.9);
            self.spawn(
                Particle {
                    kind: ParticleKind::Smoke,
                    pos: b.pos + right * side + Vec3::Y * 0.1,
                    size: 0.25,
                    color,
                    vel: fwd * v * 0.2 + Vec3::Y * 0.7,
                    stretch: 0.0,
                },
                1.1,
                1.5,
                -0.1,
                1.6,
            );
        }
    }

    fn step_particles(&mut self, dt: f32) {
        self.particles.retain_mut(|l| {
            l.age += dt;
            if l.age >= l.life {
                return false;
            }
            let t = l.age / l.life;
            l.p.vel.y -= l.gravity * dt;
            l.p.vel *= (1.0 - l.drag * dt).max(0.0);
            l.p.pos += l.p.vel * dt;
            l.p.size = (l.p.size + l.grow * dt).max(0.0);
            l.p.color[3] = l.alpha0 * (1.0 - t) * (1.0 - t).sqrt();
            true
        });
    }

    fn alpha(&self) -> f32 {
        (self.acc / DT).clamp(0.0, 1.0)
    }

    fn snap(&self, i: usize) -> Snap {
        Snap::lerp(&self.prev[i], &self.cur[i], self.alpha())
    }

    fn update_camera(&mut self, dt: f32) {
        let s = self.snap(PLAYER);
        let b = &self.race.bikes[PLAYER];
        let fwd = Vec3::new(s.heading.cos(), 0.0, s.heading.sin());
        let speed = b.speed();
        if !self.cam_ready {
            self.cam_yaw = s.heading;
            self.cam_ready = true;
        }
        // Roughly where the camera is: effects are only made near it.
        self.cam_pos = s.pos - fwd * 6.0 + Vec3::Y * 2.0;
        let k = 1.0 - (-(5.0 + speed * 0.05) * dt).exp();
        self.cam_yaw += game::bike::wrap_angle(s.heading - self.cam_yaw) * k;
        let boost = if b.boosting { 1.0 } else { 0.0 };
        let fov_target = 1.0 + (speed / BOOST_TOP_SPEED).min(1.2) * 0.2 + boost * 0.1;
        self.cam_fov += (fov_target - self.cam_fov) * (1.0 - (-3.0 * dt).exp());
        let roll_target = s.lean * 0.22;
        self.cam_roll += (roll_target - self.cam_roll) * (1.0 - (-6.0 * dt).exp());
        self.trauma = (self.trauma - dt * 1.4).max(0.0);
    }

    /// The camera for this frame.
    pub fn camera(&self) -> Camera {
        let s = self.snap(PLAYER);
        let b = &self.race.bikes[PLAYER];
        let track = &self.race.track;
        let yaw_fwd = Vec3::new(self.cam_yaw.cos(), 0.0, self.cam_yaw.sin());
        let speed = b.speed();
        let mut cam = Camera {
            fov_y: self.cam_fov,
            ..Default::default()
        };
        // Pre-race orbit swings in behind the bike; post-race it circles.
        let orbit = match self.race.phase {
            Phase::Countdown { t } => Some(((t / 2.6).min(1.0), 0.0)),
            Phase::Finished { t } => Some((1.0, t)),
            _ => None,
        };
        match self.cam_mode {
            CamMode::Hood if orbit.is_none() => {
                let m = bike_matrix(&s);
                cam.pos = m.transform_point3(Vec3::new(0.0, 1.38, -0.15));
                cam.target = m.transform_point3(Vec3::new(0.0, 1.2, -20.0));
                cam.up = m.transform_vector3(Vec3::Y);
                cam.fov_y = self.cam_fov * 1.08;
                cam.near = 0.1;
            }
            _ => {
                let far = self.cam_mode == CamMode::Far;
                let dist = if far { 8.8 } else { 5.0 } + speed * 0.022;
                let height = if far { 3.0 } else { 1.75 };
                let mut pos = s.pos - yaw_fwd * dist + Vec3::Y * height;
                let mut target = s.pos + Vec3::Y * 1.0 + yaw_fwd * 4.0;
                if let Some((u, spin)) = orbit {
                    let e = u * u * (3.0 - 2.0 * u);
                    let a = s.heading + (1.0 - e) * 2.6 + spin * 0.25;
                    let d = 7.5 - e * (7.5 - dist) + spin.min(8.0) * 0.4;
                    let dir = Vec3::new(a.cos(), 0.0, a.sin());
                    pos = s.pos - dir * d + Vec3::Y * (2.6 - e * (2.6 - height));
                    target = s.pos + Vec3::Y * 0.9 + yaw_fwd * (4.0 * e);
                }
                let ground = track.ground_height(pos.x, pos.z) + 0.6;
                pos.y = pos.y.max(ground);
                // Shake.
                let tr = self.trauma * self.trauma;
                let t = self.time * 31.0;
                let shake = Vec3::new(
                    (t * 1.3).sin(),
                    (t * 1.7 + 1.0).sin(),
                    (t * 1.1 + 2.0).sin(),
                ) * tr
                    * 0.12;
                let buzz = if b.boosting { 0.012 } else { 0.0 } + (speed / 80.0).powi(2) * 0.006;
                let jitter = Vec3::new((t * 3.1).sin(), (t * 2.7).cos(), 0.0) * buzz;
                cam.pos = pos + shake + jitter;
                cam.target = target + shake * 0.5;
                let roll = if orbit.is_some() { 0.0 } else { self.cam_roll };
                cam.up = Quat::from_axis_angle(yaw_fwd, roll) * Vec3::Y;
            }
        }
        cam
    }

    /// Every racer in order, then the ghost if one is in sight.
    pub fn bike_draws(&self) -> Vec<BikeDraw> {
        (0..self.race.bikes.len())
            .map(|i| {
                let s = self.snap(i);
                let b = &self.race.bikes[i];
                let r = &self.race.racers[i];
                let mut model = bike_matrix(&s);
                if !b.is_riding() {
                    // On its side it rests on the bars and pegs, not on the
                    // line between its tyres.
                    model = Mat4::from_translation(Vec3::Y * 0.24 * s.lean.abs().sin()) * model;
                }
                // Strikes: a snap out that lands with the blow, then back.
                let swing = r.swing_phase().map_or(0.0, |ph| {
                    strike_pose(ph, r.swing_hit_at / r.swing_total.max(1e-3)) * r.swing_side
                });
                let (punch, kick) = match r.swing_kind {
                    Strike::Punch => (swing, 0.0),
                    Strike::Kick => (0.0, swing),
                };
                // A rival's wind-up: cocked and held, then let go as the
                // strike snaps out.
                let cocked = match r.tell {
                    Some(t) => Some((t.kind, t.side * r.cocked())),
                    None if i != PLAYER && !r.swing_landed => r.swing_phase().map(|ph| {
                        let gone = ph / (r.swing_hit_at / r.swing_total.max(1e-3));
                        (r.swing_kind, r.swing_side * (1.0 - gone).max(0.0))
                    }),
                    None => None,
                };
                let (wind_punch, wind_kick) = match cocked {
                    Some((Strike::Punch, w)) => (w, 0.0),
                    Some((Strike::Kick, w)) => (0.0, w),
                    None => (0.0, 0.0),
                };
                let riding = b.is_riding();
                let (rider_offset, rider_spin) = if matches!(b.state, RiderState::Crashed { .. }) {
                    let hip = Vec3::new(0.0, 1.0, 0.1);
                    let world = s.pos + s.rider + Vec3::Y * 0.1;
                    (model.inverse().transform_point3(world) - hip, s.spin)
                } else {
                    // Rocked by a blow: knocked sideways and back, the head
                    // snapping first, then settling.
                    let f = r.flinching();
                    let snap = f * f * (3.0 - 2.0 * f);
                    (
                        Vec3::new(r.flinch_side * 0.24 * snap, -0.06 * snap, -0.08 * snap),
                        -0.32 * snap,
                    )
                };
                let ground_y = self.race.track.ground_at(s.pos.x, s.pos.z, &b.track_pos);
                // Full contact on the road, fading over the first metre of air.
                let contact = (1.0 - (s.pos.y - ground_y).max(0.0)).clamp(0.0, 1.0);
                let (mut paint, leathers) = PAINTS[i % PAINTS.len()];
                if i == PLAYER {
                    // The player wears the design system's hot colour.
                    paint = palette::HOT.linear();
                }
                BikeDraw {
                    model,
                    paint,
                    leathers,
                    ghost: (b.ghost / 2.0).min(1.0),
                    brake: b.brake,
                    front_spin: s.wheel,
                    rear_spin: s.wheel * 0.98,
                    steer: s.steer * 0.35,
                    punch,
                    rider_offset,
                    rider_spin,
                    // Knee out on the inside of the corner (not when thrown off).
                    hang: if riding {
                        (s.lean / 0.75).clamp(-1.0, 1.0)
                    } else {
                        0.0
                    },
                    tuck: s.tuck * (1.0 - r.guard),
                    susp_front: s.susp[0],
                    susp_rear: s.susp[1],
                    kick,
                    block: r.guard,
                    weapon: match r.weapon.map(|w| w.kind) {
                        None => 0.0,
                        Some(WeaponKind::Club) => 1.0,
                        Some(WeaponKind::Chain) => 2.0,
                    },
                    // The weapon is in whichever hand is swinging.
                    weapon_hand: match (r.tell, r.swinging()) {
                        (Some(t), _) if t.kind == Strike::Punch => t.side,
                        (None, true) if r.swing_kind == Strike::Punch => r.swing_side,
                        _ => 1.0,
                    },
                    ground_y,
                    contact,
                    wind_punch,
                    wind_kick,
                    wear: self.wear[i],
                }
            })
            .chain(self.ghost_draw())
            .collect()
    }

    pub fn particles(&self) -> Vec<Particle> {
        self.particles.iter().map(|l| l.p).collect()
    }

    pub fn start_lights(&self) -> f32 {
        match self.race.phase {
            Phase::Countdown { t } => {
                // Lights come on one by one over the countdown.
                (t / game::race::COUNTDOWN_SECS * 5.0)
                    .floor()
                    .clamp(0.0, 5.0)
            }
            _ if self.race.clock < 2.0 => 6.0,
            _ => 0.0,
        }
    }

    /// Everything the renderer needs this frame. `bikes`/`particles` are
    /// caller-owned scratch so the frame borrows them.
    pub fn frame_input<'a>(
        &self,
        bikes: &'a [BikeDraw],
        particles: &'a [Particle],
    ) -> FrameInput<'a> {
        let b = &self.race.bikes[PLAYER];
        let s = self.snap(PLAYER);
        let fwd = Vec3::new(s.heading.cos(), 0.0, s.heading.sin());
        FrameInput {
            camera: self.camera(),
            time: self.time,
            bikes,
            particles,
            start_lights: self.start_lights(),
            boost: if b.boosting { 1.0 } else { 0.0 },
            focus: s.pos + fwd * 30.0,
            impact: self.impact_frame(),
        }
    }

    /// 1 while an impact frame is held, else 0.
    pub fn impact_frame(&self) -> f32 {
        if self.impact <= 0.0 {
            return 0.0;
        }
        let t = IMPACT_SECS - self.impact;
        if t < 0.05 || (0.08..0.11).contains(&t) {
            1.0
        } else {
            0.0
        }
    }

    pub fn hud(&self) -> Hud {
        let race = &self.race;
        let b = &race.bikes[PLAYER];
        let r = &race.racers[PLAYER];
        let lap = r.lap(race.track.length, race.laps).min(race.laps).max(1);
        let lap_time = if race.is_counting_down() {
            0.0
        } else {
            race.clock - r.lap_started
        };
        Hud {
            position: race.place_of(PLAYER) as u32,
            racers: race.bikes.len() as u32,
            lap,
            laps: race.laps,
            lap_time,
            last_lap: r.lap_times.last().copied(),
            best_lap: self.best_lap,
            race_time: race.clock,
            speed_kmh: b.forward_speed().max(0.0) * 3.6,
            gear: b.gear as u32,
            rpm: b.rpm,
            boost: b.boost,
            boosting: b.boosting,
            countdown: race.countdown_remaining(),
            wrong_way: r.wrong_way > 1.0,
            crashed: !b.is_riding(),
            finished: r.finish_time,
            balance: r.balance,
            progress: (r.progress / race.race_distance()).clamp(0.0, 1.0),
            drafting: b.drafting,
            guard: r.guard,
            strike_ready: r.attack_cooldown <= 0.0 && r.swing <= 0.0 && b.is_riding(),
            weapon: r.weapon.map(|w| w.kind),
            weapon_uses: r.weapon.map_or(0, |w| w.uses as u32),
            knockoffs: r.knockoffs,
            hits_landed: r.hits_landed,
            ghost_gap: self.ghost_gap(),
        }
    }

    /// Minimap points (x, z) for every bike, player first.
    pub fn bike_positions(&self) -> Vec<Vec2> {
        (0..self.race.bikes.len())
            .map(|i| {
                let s = self.snap(i);
                Vec2::new(s.pos.x, s.pos.z)
            })
            .collect()
    }

    pub fn standings_names(&self) -> Vec<(String, f32, bool)> {
        self.race
            .standings()
            .into_iter()
            .map(|(i, t, done)| (racer_name(i).to_string(), t, done))
            .collect()
    }
}

pub fn racer_name(i: usize) -> &'static str {
    if i == PLAYER {
        "You"
    } else {
        RIVAL_NAMES[(i - 1) % RIVAL_NAMES.len()]
    }
}

#[derive(Debug, Clone, Copy, Default)]
pub struct Hud {
    pub position: u32,
    pub racers: u32,
    pub lap: u32,
    pub laps: u32,
    pub lap_time: f32,
    pub last_lap: Option<f32>,
    pub best_lap: Option<f32>,
    pub race_time: f32,
    pub speed_kmh: f32,
    pub gear: u32,
    pub rpm: f32,
    pub boost: f32,
    pub boosting: bool,
    pub countdown: f32,
    pub wrong_way: bool,
    pub crashed: bool,
    pub finished: Option<f32>,
    pub balance: f32,
    pub progress: f32,
    pub drafting: bool,
    /// How far the player's guard is up (0..1).
    pub guard: f32,
    /// A punch or kick can be thrown now.
    pub strike_ready: bool,
    pub weapon: Option<WeaponKind>,
    pub weapon_uses: u32,
    pub knockoffs: u32,
    pub hits_landed: u32,
    /// Seconds behind (+) or ahead of (-) the ghost here, if there is one.
    pub ghost_gap: Option<f32>,
}

/// How far out a punch or kick is (0 rest, 1 full reach) at `phase` (0..1)
/// of the swing, when the blow lands at `hit` (0..1). A beat to cock, then
/// a fast snap that reaches full extension the moment the blow lands, a
/// short hold on the target and an easier pull back. A strike that eased
/// out and back on a sine peaked after the hit and read as a slow shove.
pub fn strike_pose(phase: f32, hit: f32) -> f32 {
    const COCK: f32 = 0.25;
    const HOLD: f32 = 0.15;
    let h = hit.clamp(0.1, 0.9);
    let ph = phase.clamp(0.0, 1.0);
    if ph < h {
        let s = ((ph / h - COCK) / (1.0 - COCK)).clamp(0.0, 1.0);
        (s * std::f32::consts::FRAC_PI_2).sin().powf(0.8)
    } else {
        let q = (((ph - h) / (1.0 - h) - HOLD) / (1.0 - HOLD)).clamp(0.0, 1.0);
        1.0 - q * q * (3.0 - 2.0 * q)
    }
}

fn bike_matrix(s: &Snap) -> Mat4 {
    let f = Vec3::new(s.heading.cos(), 0.0, s.heading.sin());
    let r = Vec3::new(-s.heading.sin(), 0.0, s.heading.cos());
    let basis = Mat4::from_cols(
        r.extend(0.0),
        Vec3::Y.extend(0.0),
        (-f).extend(0.0),
        s.pos.extend(1.0),
    );
    basis * Mat4::from_rotation_x(s.pitch) * Mat4::from_rotation_z(-s.lean)
}

#[cfg(test)]
mod tests {
    #[test]
    fn strikes_snap_out_to_land_with_the_blow() {
        use super::strike_pose;
        use game::race::{Strike, KICK_SECS, SWING_SECS};
        for (kind, total) in [(Strike::Punch, SWING_SECS), (Strike::Kick, KICK_SECS)] {
            let hit = kind.hit_at() / total;
            // Rest at both ends, full reach exactly when the blow lands.
            assert_eq!(strike_pose(0.0, hit), 0.0);
            assert!(strike_pose(1.0, hit).abs() < 1e-6);
            assert!((strike_pose(hit, hit) - 1.0).abs() < 1e-3);
            // Never past full reach, never negative (a negative value would
            // swing the other arm).
            for i in 0..=100 {
                let v = strike_pose(i as f32 / 100.0, hit);
                assert!((0.0..=1.0).contains(&v), "{kind:?} {i}: {v}");
            }
            // Most of the way out within the first two thirds of the reach
            // time: it reads as a snap, not a shove.
            let early = hit * (0.25 + 0.75 * 0.4);
            assert!(
                strike_pose(early, hit) > 0.6,
                "{kind:?}: {}",
                strike_pose(early, hit)
            );
        }
    }

    use super::*;
    use game::tracks::catalog;

    #[test]
    fn impact_frames_hold_twice_then_clear() {
        let mut s = Session::new(catalog()[0], 1);
        assert_eq!(s.impact_frame(), 0.0);
        s.impact = IMPACT_SECS;
        let mut seen = Vec::new();
        for _ in 0..20 {
            seen.push(s.impact_frame());
            s.update(1.0 / 120.0, &Input::default());
        }
        // on, off, on again, then the normal picture.
        let edges = seen.windows(2).filter(|w| w[0] != w[1]).count();
        assert_eq!(seen[0], 1.0);
        assert_eq!(edges, 3, "{seen:?}");
        assert_eq!(*seen.last().unwrap(), 0.0);
    }

    #[test]
    fn session_runs_a_race_start_with_autopilot() {
        let mut s = Session::new(catalog()[0], 3);
        s.autopilot = Some(Rival::new(0.0, 0.9, 0.0));
        let input = Input::default();
        let mut cues = Vec::new();
        for _ in 0..(12.0 * 60.0) as usize {
            s.update(1.0 / 60.0, &input);
            cues.extend(s.cues.iter().copied());
        }
        assert!(cues.iter().any(|c| c.cue == Cue::Go));
        assert!(
            s.race.racers[PLAYER].progress > 150.0,
            "{}",
            s.race.racers[PLAYER].progress
        );
        let cam = s.camera();
        assert!(cam.pos.is_finite() && cam.target.is_finite());
        assert_eq!(s.bike_draws().len(), 8);
    }

    /// A race under way with rival 1 beside the player (`side` metres to
    /// the right) and everyone else far up the road.
    fn beside(side: f32) -> Session {
        let mut s = Session::new(catalog()[0], 11);
        for _ in 0..200 {
            s.update(1.0 / 60.0, &Input::default());
        }
        let track = s.race.track.clone();
        let tune = Default::default();
        s.race.bikes[PLAYER] = Bike::new(&track, 300.0, 0.0, tune);
        s.race.bikes[1] = Bike::new(&track, 300.0, side, tune);
        for k in 2..s.race.bikes.len() {
            s.race.bikes[k] = Bike::new(&track, 700.0 + 12.0 * k as f32, 0.0, tune);
        }
        s.cam_ready = false;
        s.update(1.0 / 60.0, &Input::default());
        s
    }

    #[test]
    fn a_crash_throws_the_rider_scuffs_the_bike_and_ends_with_them_back_on() {
        let mut s = beside(20.0);
        s.race.bikes[1].vel = s.race.bikes[1].fwd() * 30.0;
        assert!(s.falls().is_empty());
        let e = game::race::Event {
            bike: 1,
            kind: EventKind::Crash,
        };
        s.race.bikes[1].crash();
        s.race.events = vec![e];
        s.handle_events();
        let down = s.falls();
        assert_eq!(down.len(), 1);
        assert_eq!(down[0].0, 1);
        // It starts from the seat, not from thin air.
        let hips = down[0].1[ragdoll::PELVIS] - s.race.bikes[1].pos;
        assert!((hips.y - 1.0).abs() < 0.2, "{hips}");
        let draws = s.bike_draws();
        assert!(draws[1].wear > 0.2 && draws[PLAYER].wear == 0.0);
        assert!(s.cues.iter().any(|c| c.cue == Cue::RivalCrash));
        let mut smoke = 0;
        for _ in 0..(2.6 * 60.0) as usize {
            s.update(1.0 / 60.0, &Input::default());
            smoke = smoke.max(s.particles().len());
        }
        assert!(smoke > 5, "a fallen bike smokes");
        assert!(s.race.bikes[1].is_riding() && s.falls().is_empty());
        assert!(s.bike_draws()[1].wear > 0.2, "the scuffs stay");
    }

    #[test]
    fn effects_follow_the_player_round_the_circuit() {
        // Half a lap from the grid, a badly worn bike still smokes.
        let mut s = beside(1.5);
        let track = s.race.track.clone();
        let far = track.length * 0.5;
        for i in [PLAYER, 1] {
            s.race.bikes[i] = Bike::new(&track, far, 1.5 * i as f32, Default::default());
        }
        s.wear[1] = 1.0;
        s.particles.clear();
        for _ in 0..60 {
            s.update(1.0 / 60.0, &Input::default());
        }
        assert!(s.particles().len() > 10, "{}", s.particles().len());
    }

    #[test]
    fn cues_come_from_the_side_they_happened_on() {
        for side in [-1.5, 1.5] {
            let mut s = beside(side);
            let at = s.race.bikes[1].pos;
            s.cues.clear();
            s.raise_at(Cue::RivalCrash, at);
            assert!(s.cues[0].pan * side.signum() > 0.9, "{:?}", s.cues[0]);
            assert!((s.cues[0].dist - 1.5).abs() < 0.3);
            let h = s.heard();
            assert_eq!(h[0].bike, 1);
            assert!((h[0].right - side).abs() < 0.3 && h[0].ahead.abs() < 0.5);
        }
        // Far-off scraps aren't cued at all.
        let mut s = beside(1.5);
        s.cues.clear();
        s.raise_near(Cue::RivalCrash, s.race.bikes[5].pos);
        assert!(s.cues.is_empty());
    }

    #[test]
    fn a_wind_up_beside_the_player_shows_and_warns() {
        let mut s = beside(1.5);
        s.race.racers[1].tell = Some(game::race::Tell {
            kind: Strike::Kick,
            feint: false,
            side: -1.0,
            left: 0.2,
            total: 0.4,
        });
        let d = &s.bike_draws()[1];
        assert_eq!((d.wind_punch, d.wind_kick), (0.0, -1.0));
        s.race.events = vec![game::race::Event {
            bike: 1,
            kind: EventKind::WindUp {
                kick: true,
                weapon: None,
                side: -1.0,
                secs: 0.4,
                at_player: true,
            },
        }];
        s.cues.clear();
        s.handle_events();
        let c = s.cues[0];
        assert_eq!(c.cue, Cue::Threat(Blow::Kick, 0.4));
        assert!(c.pan > 0.9);
    }

    #[test]
    fn a_rival_scraping_a_barrier_knocks_once() {
        let mut s = beside(1.5);
        let mut knocks = 0;
        for _ in 0..30 {
            s.race.events = vec![game::race::Event {
                bike: 1,
                kind: EventKind::WallHit { speed: 6.0 },
            }];
            s.time += DT;
            s.cues.clear();
            s.handle_events();
            knocks += s.cues.len();
        }
        assert_eq!(knocks, 1);
    }

    /// Rides laps with the AI's hands on the player's controls (so the race
    /// counts as the player's own) until `laps` are done.
    fn ride(s: &mut Session, laps: usize) -> Vec<Cue> {
        let mut bot = Rival::new(0.0, 0.9, 0.0);
        let mut cues = Vec::new();
        for _ in 0..(400.0 * 120.0) as usize {
            let c = {
                let others: Vec<&Bike> = s.race.bikes.iter().skip(1).collect();
                bot.drive(&s.race.bikes[PLAYER], &others, None, &s.race.track, DT, 0.5)
            };
            s.update(
                DT,
                &Input {
                    throttle: c.throttle,
                    brake: c.brake,
                    steer: c.steer,
                    analog_steer: true,
                    ..Input::default()
                },
            );
            cues.extend(s.cues.iter().map(|c| c.cue));
            if s.race.racers[PLAYER].lap_times.len() >= laps {
                break;
            }
        }
        cues
    }

    #[test]
    fn best_laps_are_saved_and_raced_again() {
        let mut s = Session::new(catalog()[0], 21);
        assert!(s.ghost_gap().is_none(), "nothing on record yet");
        let cues = ride(&mut s, 2);
        let times = s.race.racers[PLAYER].lap_times.clone();
        assert_eq!(times.len(), 2, "two laps ridden");
        assert!(cues.contains(&Cue::GhostSaved(LapKind::Opening, times[0])));
        assert!(cues.contains(&Cue::GhostSaved(LapKind::Flying, times[1])));

        // A new race against what was stored.
        let stored = LapKind::ALL.map(|k| s.ghost(k).unwrap().to_floats());
        let mut again = Session::new(catalog()[0], 22);
        assert!(stored.iter().all(|d| again.set_ghost(d)));
        assert_eq!(again.ghost(LapKind::Opening).unwrap().time, times[0]);
        assert_eq!(again.ghost(LapKind::Flying).unwrap().time, times[1]);
        // Sit still at the green: the ghost leaves and the gap grows.
        for _ in 0..(3.0 * 60.0) as usize {
            again.update(1.0 / 60.0, &Input::default());
        }
        assert!(again.bike_draws().len() == 8, "it starts inside the player");
        for _ in 0..(5.0 * 60.0) as usize {
            again.update(1.0 / 60.0, &Input::default());
        }
        assert_eq!(again.bike_draws().len(), 9);
        let gap = again.ghost_gap().unwrap();
        assert!(gap > 3.0, "{gap}");
        again.show_ghost = false;
        assert_eq!(again.bike_draws().len(), 8);
        assert!(again.ghost_gap().is_none());
        // Another circuit won't take it, and demos never record.
        assert!(!Session::new(catalog()[1], 1).set_ghost(&stored[1]));
    }

    #[test]
    fn a_slower_lap_does_not_replace_the_ghost() {
        let mut s = Session::new(catalog()[0], 21);
        ride(&mut s, 1);
        let best = s.ghost(LapKind::Opening).unwrap().clone();
        let mut again = Session::new(catalog()[0], 21);
        let mut quick = best.to_floats();
        // The same lap, called a little quicker than it was.
        quick[2] -= 0.05;
        assert!(again.set_ghost(&quick));
        let cues = ride(&mut again, 1);
        assert!(!cues.iter().any(|c| matches!(c, Cue::GhostSaved(..))));
    }

    #[test]
    fn bike_matrix_points_forward_and_leans_right() {
        let s = Snap {
            pos: Vec3::ZERO,
            heading: 0.0,
            lean: 0.5,
            pitch: 0.0,
            wheel: 0.0,
            steer: 0.0,
            rider: Vec3::ZERO,
            spin: 0.0,
            susp: [0.03; 2],
            tuck: 0.0,
        };
        let m = bike_matrix(&s);
        let nose = m.transform_point3(Vec3::new(0.0, 0.0, -1.0));
        assert!((nose - Vec3::X).length() < 1e-4);
        // Positive lean tilts the top towards the right (+z for heading 0).
        let top = m.transform_point3(Vec3::Y);
        assert!(top.z > 0.3);
    }
}
