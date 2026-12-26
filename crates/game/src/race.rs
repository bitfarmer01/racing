//! The race: grid, countdown, laps, positions, bike contact, combat, results.

use glam::Vec2;
use sim::rng::XorShift64;

use crate::ai::{FightView, Foe, Rival, Style};
use crate::bike::{wrap_angle, Bike, Controls, Tuning};
use crate::difficulty::Difficulty;
use crate::track::{Track, TrackDef};

pub const DT: f32 = 1.0 / 120.0;
pub const COUNTDOWN_SECS: f32 = 3.0;
pub const PLAYER: usize = 0;
pub const RIVAL_COUNT: usize = 7;
/// Two contact circles per bike (front and rear), this far either side of centre.
const CONTACT_OFFSET: f32 = 0.55;
const CONTACT_RADIUS: f32 = 0.48;
/// Swing timing: the blow lands this far into the swing. Quick enough to
/// read as a strike at racing speed, not a shove.
pub const SWING_SECS: f32 = 0.28;
const SWING_HIT_AT: f32 = 0.1;
const ATTACK_COOLDOWN: f32 = 0.55;
const HIT_DAMAGE: f32 = 36.0;
/// Kick: a longer wind-up you can see coming, more reach, more damage.
pub const KICK_SECS: f32 = 0.42;
const KICK_HIT_AT: f32 = 0.2;
const KICK_COOLDOWN: f32 = 1.1;
const KICK_DAMAGE: f32 = 52.0;
const BALANCE_REGEN: f32 = 9.0;
/// Sideways shove of a clean punch and kick (m/s), and the share of speed
/// each knocks off.
const PUNCH_SHOVE: f32 = 4.6;
const KICK_SHOVE: f32 = 7.5;
const PUNCH_SLOW: f32 = 0.04;
const KICK_SLOW: f32 = 0.09;
/// A kick into a raised guard smashes through: this much of it still lands,
/// and the guard comes down.
const GUARD_BREAK_SOAK: f32 = 0.6;
/// A feint is pulled this far into its wind-up, and leaves this recovery.
const FEINT_PULL: f32 = 0.7;
const FEINT_RECOVER: f32 = 0.18;
/// A rival's tell: how long it holds a cocked fist, boot or weapon before
/// the strike itself. Long enough to see and answer; the strike is as quick
/// as ever once it goes, and the player's own strikes have no tell at all.
const TELL_PUNCH: f32 = 0.30;
const TELL_KICK: f32 = 0.38;
/// How long a rider rocks after a clean blow.
pub const FLINCH_SECS: f32 = 0.45;
/// Guard: how fast it comes up, how much of a hit it soaks, and how soon
/// after raising it a hit is parried instead.
// It snaps up as quickly as a strike lands, so a parry stays in reach.
const GUARD_RISE: f32 = 14.0;
const GUARD_SOAK: f32 = 0.25;
pub const PARRY_WINDOW: f32 = 0.22;
const PARRY_PUNISH: f32 = 34.0;
const PARRY_STUN: f32 = 1.0;
/// While the guard is up the rider sits up: less drive, no boost.
const GUARD_THROTTLE: f32 = 0.82;
/// Throttle on the line that gives a perfect start (revs in the green).
pub const LAUNCH_SWEET: (f32, f32) = (0.55, 0.82);
/// Above this the rear tyre lights up at the green.
pub const LAUNCH_SPIN: f32 = 0.92;
/// Boost for gaining a place.
const OVERTAKE_BOOST: f32 = 0.05;
/// Strikes a weapon survives.
pub const WEAPON_USES: u8 = 6;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WeaponKind {
    /// Short and heavy.
    Club,
    /// Long reach, a little lighter.
    Chain,
}

impl WeaponKind {
    /// Lateral reach of a swing, metres from the bike's centreline.
    fn reach(self) -> std::ops::Range<f32> {
        match self {
            WeaponKind::Club => 0.3..3.3,
            WeaponKind::Chain => 0.3..3.9,
        }
    }

    fn damage(self) -> f32 {
        match self {
            WeaponKind::Club => 56.0,
            WeaponKind::Chain => 46.0,
        }
    }

    fn shove(self) -> f32 {
        match self {
            WeaponKind::Club => 7.0,
            WeaponKind::Chain => 5.6,
        }
    }

    /// Swing length and when in it the blow lands: a club is slow and
    /// heavy to bring round, a chain quicker.
    fn timing(self) -> (f32, f32) {
        match self {
            WeaponKind::Club => (0.42, 0.18),
            WeaponKind::Chain => (0.34, 0.13),
        }
    }

    /// How long a rival winds one up before swinging it: the heavier, the
    /// longer.
    fn tell(self) -> f32 {
        match self {
            WeaponKind::Club => 0.42,
            WeaponKind::Chain => 0.34,
        }
    }

    /// How far fore and aft a swing still connects.
    fn sweep(self) -> f32 {
        match self {
            WeaponKind::Club => 1.9,
            WeaponKind::Chain => 2.6,
        }
    }

    /// Share of the victim's speed a clean blow knocks off.
    fn slow(self) -> f32 {
        match self {
            WeaponKind::Club => 0.12,
            WeaponKind::Chain => 0.08,
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            WeaponKind::Club => "Club",
            WeaponKind::Chain => "Chain",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Weapon {
    pub kind: WeaponKind,
    /// Strikes left before it breaks.
    pub uses: u8,
}

impl Weapon {
    pub fn new(kind: WeaponKind) -> Self {
        Self {
            kind,
            uses: WEAPON_USES,
        }
    }
}

/// What the player brings to a race from the garage.
#[derive(Debug, Clone, Copy)]
pub struct Loadout {
    pub tuning: Tuning,
    /// Scales balance damage the player takes (1 = stock leathers).
    pub armour: f32,
}

/// Highest level of each garage upgrade.
pub const MAX_UPGRADE: u32 = 3;

impl Loadout {
    /// Garage upgrades, each 0 (stock) to [`MAX_UPGRADE`]: engine adds pull
    /// and top speed, handling adds grip, armour soaks hits.
    pub fn from_levels(engine: u32, handling: u32, armour: u32) -> Self {
        let e = engine.min(MAX_UPGRADE) as f32;
        let h = handling.min(MAX_UPGRADE) as f32;
        let a = armour.min(MAX_UPGRADE) as f32;
        Self {
            tuning: Tuning {
                power: 1.0 + 0.045 * e,
                grip: 1.0 + 0.04 * h,
                top_speed: 1.0 + 0.025 * e,
            },
            armour: 1.0 - 0.13 * a,
        }
    }
}

impl Default for Loadout {
    fn default() -> Self {
        Self {
            tuning: Tuning::default(),
            armour: 1.0,
        }
    }
}

pub const RIVAL_NAMES: [&str; RIVAL_COUNT] =
    ["Vex", "Kato", "Marlow", "Juno", "Brask", "Silva", "Reyes"];

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Phase {
    Countdown {
        t: f32,
    },
    Racing,
    /// The player has finished; the field rides on.
    Finished {
        t: f32,
    },
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum EventKind {
    WallHit {
        speed: f32,
    },
    BikeContact {
        speed: f32,
    },
    /// A strike landed clean on this bike.
    Hit {
        attacker: usize,
        kick: bool,
        /// What it was struck with, if not bare hands.
        weapon: Option<WeaponKind>,
        /// 0..1 how heavy the blow was.
        weight: f32,
    },
    /// This bike's rider cocked a strike and will let it go in `secs`.
    /// `at_player` when the player is the one it is squaring up to.
    WindUp {
        kick: bool,
        weapon: Option<WeaponKind>,
        /// Which side of its own bike it is aimed at: -1 left, 1 right.
        side: f32,
        secs: f32,
        at_player: bool,
    },
    /// This bike's strike left its hands, whether or not it connects.
    Swung {
        kick: bool,
        weapon: Option<WeaponKind>,
    },
    /// A kick smashed through this bike's raised guard.
    GuardBroken {
        attacker: usize,
    },
    /// This bike's guard soaked a strike.
    Blocked {
        attacker: usize,
    },
    /// This bike's guard went up just in time and turned the strike back.
    Parried {
        attacker: usize,
    },
    /// This bike's rider put `victim` on the ground.
    KnockOff {
        victim: usize,
    },
    /// This bike's rider picked up a weapon, taking it off `from`.
    Armed {
        kind: WeaponKind,
        from: usize,
    },
    /// This bike's weapon broke on its last strike.
    WeaponBroke,
    /// This bike left the line: perfectly, or in a cloud of wheelspin.
    Launch {
        perfect: bool,
    },
    Crash,
    Landed {
        speed: f32,
    },
    LapComplete {
        lap: u32,
        time: f32,
    },
    Finished {
        position: usize,
    },
    Overtake {
        gained: bool,
    },
    CountdownBeep {
        n: u32,
    },
    Go,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Event {
    pub bike: usize,
    pub kind: EventKind,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Strike {
    Punch,
    Kick,
}

impl Strike {
    /// Bare timing: swing length and when the blow lands.
    pub fn secs(self) -> f32 {
        match self {
            Strike::Punch => SWING_SECS,
            Strike::Kick => KICK_SECS,
        }
    }

    pub fn hit_at(self) -> f32 {
        match self {
            Strike::Punch => SWING_HIT_AT,
            Strike::Kick => KICK_HIT_AT,
        }
    }
}

/// A strike a rival has cocked but not yet thrown.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Tell {
    pub kind: Strike,
    pub feint: bool,
    /// Which side it will go: -1 left, 1 right.
    pub side: f32,
    /// Seconds until the swing starts, and how long the tell is in all.
    pub left: f32,
    pub total: f32,
}

#[derive(Debug, Clone)]
pub struct Racer {
    pub name: &'static str,
    /// Metres covered since the start line (negative on the grid).
    pub progress: f32,
    pub lap_times: Vec<f32>,
    pub lap_started: f32,
    pub finish_time: Option<f32>,
    pub balance: f32,
    pub since_hit: f32,
    pub swing: f32,
    pub swing_side: f32,
    pub swing_landed: bool,
    pub swing_kind: Strike,
    /// This swing's length and the moment in it the blow lands (weapons
    /// change both), and whether it is a feint to be pulled.
    pub swing_total: f32,
    pub swing_hit_at: f32,
    pub swing_feint: bool,
    /// The strike it is winding up, if any (rivals only).
    pub tell: Option<Tell>,
    /// Strikes started, so a watcher can tell one wind-up from the next.
    pub swing_no: u32,
    /// Rocked by a blow: seconds left of the flinch, and which way.
    pub flinch: f32,
    pub flinch_side: f32,
    pub attack_cooldown: f32,
    /// 0..1 guard; `guard_held` counts seconds since it went up.
    pub guard: f32,
    pub guard_held: f32,
    pub wrong_way: f32,
    pub hits_landed: u32,
    pub knockdowns: u32,
    pub knockoffs: u32,
    pub parries: u32,
    pub weapon: Option<Weapon>,
    /// Who struck this rider last, and is still to blame for a fall.
    pub last_hit_by: Option<usize>,
}

impl Racer {
    fn new(name: &'static str, progress: f32) -> Self {
        Self {
            name,
            progress,
            lap_times: Vec::new(),
            lap_started: 0.0,
            finish_time: None,
            balance: 100.0,
            since_hit: 10.0,
            swing: 0.0,
            swing_side: 1.0,
            swing_landed: false,
            swing_kind: Strike::Punch,
            swing_total: SWING_SECS,
            swing_hit_at: SWING_HIT_AT,
            swing_feint: false,
            tell: None,
            swing_no: 0,
            flinch: 0.0,
            flinch_side: 1.0,
            attack_cooldown: 0.0,
            guard: 0.0,
            guard_held: 0.0,
            wrong_way: 0.0,
            hits_landed: 0,
            knockdowns: 0,
            knockoffs: 0,
            parries: 0,
            weapon: None,
            last_hit_by: None,
        }
    }

    /// Lap the racer is on (1-based), clamped to the race length.
    pub fn lap(&self, track_len: f32, laps: u32) -> u32 {
        ((self.progress / track_len).floor() as i64 + 1).clamp(1, laps as i64) as u32
    }

    pub fn swinging(&self) -> bool {
        self.swing > 0.0
    }

    /// 0..1 through the current strike, if any.
    pub fn swing_phase(&self) -> Option<f32> {
        (self.swing > 0.0).then(|| 1.0 - self.swing / self.swing_total)
    }

    /// 0..1 how far the coming strike is cocked: up in a beat, then held
    /// until it goes.
    pub fn cocked(&self) -> f32 {
        const RAISE: f32 = 0.11;
        self.tell.map_or(0.0, |t| {
            let x = ((t.total - t.left) / RAISE.min(t.total * 0.6)).clamp(0.0, 1.0);
            1.0 - (1.0 - x) * (1.0 - x)
        })
    }

    pub fn guarding(&self) -> bool {
        self.guard > 0.5
    }

    /// 0..1 how hard the rider is rocking from a blow.
    pub fn flinching(&self) -> f32 {
        (self.flinch / FLINCH_SECS).clamp(0.0, 1.0)
    }

    /// Timing of a strike of `kind` with what it carries: (length, lands at).
    fn timing(&self, kind: Strike) -> (f32, f32) {
        match (kind, self.weapon) {
            (Strike::Punch, Some(w)) => w.kind.timing(),
            _ => (kind.secs(), kind.hit_at()),
        }
    }

    /// How long a rival winds this strike up before it goes.
    fn tell_secs(&self, kind: Strike) -> f32 {
        match (kind, self.weapon) {
            (Strike::Kick, _) => TELL_KICK,
            (Strike::Punch, Some(w)) => w.kind.tell(),
            (Strike::Punch, None) => TELL_PUNCH,
        }
    }

    /// Reach, damage and shove of the next swing.
    fn strike_stats(&self, kind: Strike) -> (std::ops::Range<f32>, f32, f32) {
        match (kind, self.weapon) {
            (Strike::Kick, _) => (0.3..3.1, KICK_DAMAGE, KICK_SHOVE),
            (Strike::Punch, Some(w)) => (w.kind.reach(), w.kind.damage(), w.kind.shove()),
            (Strike::Punch, None) => (0.3..2.7, HIT_DAMAGE, PUNCH_SHOVE),
        }
    }
}

pub struct Race {
    pub track: Track,
    pub bikes: Vec<Bike>,
    pub racers: Vec<Racer>,
    pub rivals: Vec<Option<Rival>>,
    pub phase: Phase,
    /// Race clock, seconds since the green light.
    pub clock: f32,
    pub laps: u32,
    /// Bike indices by race position (leader first).
    pub order: Vec<usize>,
    pub events: Vec<Event>,
    pub difficulty: Difficulty,
    /// Chance a rival raises its guard against a strike it sees coming.
    pub guard_chance: f32,
    /// Scales balance damage the player takes, from the garage.
    pub player_armour: f32,
    /// Engine power each bike started with, before catch-up.
    base_power: Vec<f32>,
    rng: XorShift64,
    last_player_place: usize,
    beeps: u32,
}

impl Race {
    pub fn new(def: TrackDef, seed: u64) -> Self {
        Self::with_difficulty(def, seed, Difficulty::Normal)
    }

    pub fn with_difficulty(def: TrackDef, seed: u64, difficulty: Difficulty) -> Self {
        Self::with_track_and_difficulty(Track::build(def), seed, difficulty)
    }

    pub fn with_track(track: Track, seed: u64) -> Self {
        Self::with_track_and_difficulty(track, seed, Difficulty::Normal)
    }

    pub fn with_track_and_difficulty(track: Track, seed: u64, difficulty: Difficulty) -> Self {
        Self::with_loadout(track, seed, difficulty, Loadout::default())
    }

    pub fn with_loadout(track: Track, seed: u64, difficulty: Difficulty, loadout: Loadout) -> Self {
        let mut rng = XorShift64::new(seed);
        let n = RIVAL_COUNT + 1;
        let mut bikes = Vec::with_capacity(n);
        let mut racers = Vec::with_capacity(n);
        let mut rivals = Vec::with_capacity(n);
        // Player starts at the back of the grid: something to fight through.
        for slot in 0..n {
            let row = (n - 1 - slot) as f32;
            let back = 12.0 + row * 7.0;
            let lateral = if slot % 2 == 0 { -2.6 } else { 2.6 };
            let s = track.length - back;
            let (tuning, rival) = if slot == PLAYER {
                (loadout.tuning, None)
            } else {
                // Speed is drawn fresh each race and only loosely follows
                // the grid, so quick riders often start behind slow ones
                // and have to come through.
                let quality = 0.3 * (1.0 - row / n as f32) + 0.7 * rng.next_f32();
                let pace = difficulty.rival_pace();
                let tuning = Tuning {
                    // Lasting differences stay small; most of the gap between
                    // riders comes from form, pushes and mistakes on the day.
                    power: (0.955 + 0.045 * quality + rng.next_f32_in(-0.02, 0.02)) * pace,
                    grip: 0.96 + 0.04 * quality,
                    top_speed: (0.965 + 0.035 * quality + rng.next_f32_in(-0.02, 0.02)) * pace,
                };
                let lane = rng.next_f32_in(-0.9, 0.9);
                let commitment = (0.83
                    + 0.1 * quality
                    + rng.next_f32_in(-0.02, 0.02)
                    + difficulty.rival_nerve())
                .clamp(0.7, 0.97);
                let aggression =
                    (rng.next_f32_in(0.25, 0.95) * difficulty.rival_aggression()).min(1.0);
                let mut r = Rival::new(lane, commitment, aggression);
                // Faster riders are usually tidier, but not always.
                r.skill = (0.4 + 0.45 * quality + rng.next_f32_in(-0.18, 0.18)).clamp(0.15, 0.97);
                (tuning, Some(r))
            };
            bikes.push(Bike::new(&track, s, lateral, tuning));
            let name = if slot == PLAYER {
                "You"
            } else {
                RIVAL_NAMES[slot - 1]
            };
            racers.push(Racer::new(name, -back));
            rivals.push(rival);
        }
        // Hot-heads and weapons are drawn at random, the angrier riders
        // more likely.
        let anger: Vec<f32> = (0..n)
            .map(|i| {
                rivals[i]
                    .as_ref()
                    .map_or(0.0, |r: &Rival| 0.1 + r.aggression)
            })
            .collect();
        for i in pick_weighted(&anger, difficulty.brawlers(), &mut rng) {
            if let Some(r) = rivals[i].as_mut() {
                r.brawler = true;
            }
        }
        for i in pick_weighted(&anger, difficulty.armed_rivals(), &mut rng) {
            let kind = if rng.next_f32() < 0.5 {
                WeaponKind::Club
            } else {
                WeaponKind::Chain
            };
            racers[i].weapon = Some(Weapon::new(kind));
        }
        // Fighting styles: drawn, leaning on what each rider is like.
        for i in 1..n {
            let armed = racers[i].weapon.is_some();
            if let Some(r) = rivals[i].as_mut() {
                let w = Style::ALL.map(|st| match st {
                    Style::Bruiser => 1.0 + if r.brawler { 0.8 } else { 0.0 },
                    Style::Counter => 0.6 + 1.4 * (1.0 - r.aggression) + 0.6 * r.skill,
                    Style::Rammer => 0.8 + if r.brawler { 0.8 } else { 0.0 },
                    Style::Slasher => 0.4 + if armed { 3.0 } else { 0.0 },
                });
                r.style = Style::ALL[pick_weighted(&w, 1, &mut rng)[0]];
            }
        }
        // Every rival rolls its own dice from the race seed.
        for r in rivals.iter_mut().flatten() {
            r.seed(rng.next_u64());
        }
        let laps = track.def.laps;
        let base_power = bikes.iter().map(|b| b.tuning.power).collect();
        let mut race = Self {
            track,
            bikes,
            racers,
            rivals,
            phase: Phase::Countdown { t: 0.0 },
            clock: 0.0,
            laps,
            order: (0..n).collect(),
            events: Vec::with_capacity(32),
            difficulty,
            guard_chance: difficulty.rival_guard(),
            player_armour: loadout.armour,
            base_power,
            rng,
            last_player_place: n,
            beeps: 0,
        };
        race.rank();
        race.last_player_place = race.place_of(PLAYER);
        race
    }

    pub fn player(&self) -> &Bike {
        &self.bikes[PLAYER]
    }

    /// 1-based race position of a bike.
    pub fn place_of(&self, bike: usize) -> usize {
        self.order.iter().position(|&b| b == bike).unwrap_or(0) + 1
    }

    pub fn race_distance(&self) -> f32 {
        self.laps as f32 * self.track.length
    }

    /// Advances the race one fixed tick. Events are cleared first.
    pub fn tick(&mut self, player_input: &Controls) {
        self.events.clear();
        match self.phase {
            Phase::Countdown { t } => {
                let t = t + DT;
                // Three beeps a second apart, then GO.
                if self.beeps < 3 && t >= self.beeps as f32 {
                    let n = 3 - self.beeps;
                    self.beeps += 1;
                    self.push(PLAYER, EventKind::CountdownBeep { n });
                }
                if t >= COUNTDOWN_SECS {
                    self.phase = Phase::Racing;
                    self.push(PLAYER, EventKind::Go);
                    self.launch(player_input.throttle);
                } else {
                    self.phase = Phase::Countdown { t };
                    // Revving on the line: wheels held.
                    for b in &mut self.bikes {
                        b.throttle = 0.6;
                        b.rpm += (6_500.0 - b.rpm) * 0.05;
                    }
                    self.bikes[PLAYER].throttle = player_input.throttle;
                    self.bikes[PLAYER].rpm = 2_000.0 + player_input.throttle * 9_000.0;
                    return;
                }
            }
            Phase::Racing => {}
            Phase::Finished { t } => self.phase = Phase::Finished { t: t + DT },
        }
        self.clock += DT;
        self.mood();
        self.step_bikes(player_input);
        self.contacts();
        self.combat();
        self.progress();
        self.rank();
    }

    /// Sets what the race asks of each rival's temper. Nothing here is on a
    /// timer or a trigger: fights start and stop inside each rival, by chance.
    fn mood(&mut self) {
        let n = self.bikes.len();
        let final_lap = |p: f32| p > self.track.length * (self.laps as f32 - 1.0);
        let me_place = self.place_of(PLAYER);
        for i in 1..n {
            let place = self.place_of(i);
            let prog = self.racers[i].progress;
            let Some(r) = self.rivals[i].as_mut() else {
                continue;
            };
            // A position battle with the player, and the last lap, stoke it.
            let mut urgency = 1.0;
            if place.abs_diff(me_place) == 1 {
                urgency += 0.4;
            }
            if final_lap(prog) {
                urgency += 0.5;
            }
            r.urgency = urgency;
            r.heat_scale = self.difficulty.temper_scale();
        }
    }

    /// The green light: a throttle held in the sweet spot fires the bike off
    /// the line; a pinned throttle spins the rear tyre. Rivals launch well
    /// more often on harder levels.
    fn launch(&mut self, player_throttle: f32) {
        let good_odds = match self.difficulty {
            Difficulty::Easy => 0.2,
            Difficulty::Normal => 0.35,
            Difficulty::Hard => 0.55,
        };
        for i in 0..self.bikes.len() {
            let perfect = if i == PLAYER {
                let t = player_throttle;
                if t > LAUNCH_SPIN {
                    Some(false)
                } else if (LAUNCH_SWEET.0..=LAUNCH_SWEET.1).contains(&t) {
                    Some(true)
                } else {
                    None
                }
            } else {
                let roll = self.rng.next_f32();
                if roll < good_odds {
                    Some(true)
                } else if roll > 0.93 {
                    Some(false)
                } else {
                    None
                }
            };
            let b = &mut self.bikes[i];
            match perfect {
                Some(true) => {
                    b.vel = b.fwd() * 7.0;
                    b.boost = (b.boost + 0.2).min(1.0);
                }
                Some(false) => b.wheelspin = 0.9,
                None => {}
            }
            if let (true, Some(p)) = (i == PLAYER, perfect) {
                self.push(PLAYER, EventKind::Launch { perfect: p });
            }
        }
    }

    fn push(&mut self, bike: usize, kind: EventKind) {
        self.events.push(Event { bike, kind });
    }

    fn step_bikes(&mut self, player_input: &Controls) {
        let n = self.bikes.len();
        let player_finished = self.racers[PLAYER].finish_time.is_some();
        for i in 0..n {
            let controls = if i == PLAYER && !player_finished {
                *player_input
            } else {
                let roll = self.rng.next_f32();
                let view = self.fight_view(i);
                let guard_skill = self.guard_chance / Difficulty::Normal.rival_guard();
                let others: Vec<&Bike> =
                    (0..n).filter(|&j| j != i).map(|j| &self.bikes[j]).collect();
                let prey = (i != PLAYER && !player_finished).then(|| &self.bikes[PLAYER]);
                let rival = self.rivals[i].get_or_insert_with(|| Rival::new(0.0, 0.88, 0.0));
                rival.view = view;
                rival.guard_skill = guard_skill;
                let mut c = rival.drive(&self.bikes[i], &others, prey, &self.track, DT, roll);
                // Catch-up, set by the difficulty: never decisive.
                let gap = self.racers[PLAYER].progress - self.racers[i].progress;
                if i != PLAYER {
                    self.bikes[i].tuning.power = self.base_power[i] * self.difficulty.catch_up(gap);
                }
                if self.racers[i].finish_time.is_some() {
                    c.throttle *= 0.55;
                    c.attack = false;
                    c.kick = false;
                    c.feint = false;
                    c.boost = false;
                }
                c
            };
            // Guard: comes up fast, and while it's up the rider sits up.
            let mut controls = controls;
            let r = &mut self.racers[i];
            let want_guard = controls.block && self.bikes[i].is_riding();
            if want_guard {
                if r.guard <= 0.0 {
                    r.guard_held = 0.0;
                }
                r.guard = (r.guard + GUARD_RISE * DT).min(1.0);
                r.guard_held += DT;
            } else {
                r.guard = (r.guard - GUARD_RISE * DT).max(0.0);
            }
            if r.guarding() {
                controls.throttle *= GUARD_THROTTLE;
                controls.boost = false;
                controls.attack = false;
                controls.kick = false;
                controls.feint = false;
            }
            // A rider rocked by a blow wobbles and sheds speed for a moment.
            let fl = r.flinching();
            if fl > 0.0 {
                // A decaying wobble, not a steady pull.
                let wob = ((FLINCH_SECS - r.flinch) * 22.0).cos();
                controls.steer += r.flinch_side * 0.4 * fl * wob;
                controls.throttle *= 1.0 - 0.5 * fl;
                controls.attack = false;
                controls.kick = false;
                controls.feint = false;
            }
            r.flinch = (r.flinch - DT).max(0.0);
            // Slipstream: tucked in behind another bike.
            let me = &self.bikes[i];
            let mut drafting = false;
            if me.forward_speed() > 25.0 {
                for j in 0..n {
                    if j == i || !self.bikes[j].is_riding() {
                        continue;
                    }
                    let d = self
                        .track
                        .delta_s(me.track_pos.s, self.bikes[j].track_pos.s);
                    let lat = (self.bikes[j].track_pos.lateral - me.track_pos.lateral).abs();
                    if (3.0..22.0).contains(&d) && lat < 1.3 {
                        drafting = true;
                    }
                }
            }
            let bike = &mut self.bikes[i];
            bike.drafting = drafting;
            if drafting {
                bike.boost = (bike.boost + 0.06 * DT).min(1.0);
            }
            let wanted = if !bike.is_riding() {
                None
            } else if controls.kick {
                Some((Strike::Kick, false))
            } else if controls.attack {
                Some((Strike::Punch, false))
            } else if controls.feint {
                Some((Strike::Punch, true))
            } else {
                None
            };
            match wanted {
                // The player's strikes go the moment they are asked for.
                Some((kind, feint)) if i == PLAYER => self.start_swing(i, kind, feint),
                Some((kind, feint)) => self.wind_up(i, kind, feint),
                None => {}
            }
            self.step_tell(i);
            let bike = &mut self.bikes[i];
            let fx = bike.step(&self.track, &controls, DT);
            if fx.wall_hit > 2.0 {
                self.push(i, EventKind::WallHit { speed: fx.wall_hit });
            }
            if fx.crashed {
                self.racers[i].knockdowns += 1;
                self.racers[i].weapon = None;
                self.push(i, EventKind::Crash);
            }
            if fx.landed > 0.0 {
                self.push(i, EventKind::Landed { speed: fx.landed });
            }
        }
    }

    /// What rival `i` can see of the fight around it.
    fn fight_view(&self, i: usize) -> FightView {
        let r = &self.racers[i];
        let me = &self.bikes[i];
        let mut view = FightView {
            foe: None,
            balance: r.balance,
            can_strike: r.swing <= 0.0
                && r.tell.is_none()
                && r.attack_cooldown <= 0.0
                && r.flinch <= 0.0,
            punch_reach: r.strike_stats(Strike::Punch).0.end,
            kick_reach: r.strike_stats(Strike::Kick).0.end,
            armed: r.weapon.is_some(),
            since_hit: r.since_hit,
        };
        let mut best = f32::MAX;
        for (j, o) in self.bikes.iter().enumerate() {
            if j == i || !o.is_solid() {
                continue;
            }
            let rel = o.pos2() - me.pos2();
            let along = rel.dot(me.fwd());
            let across = rel.dot(me.right());
            let d = rel.length();
            if along.abs() > 4.0 || across.abs() > 4.5 || d >= best {
                continue;
            }
            best = d;
            let t = &self.racers[j];
            // Its wind-up, if aimed this way: a feint looks the same.
            let toward = (-rel).dot(o.right()) * t.swing_side > 0.0;
            let incoming = (t.swing > 0.0 && !t.swing_landed && toward)
                .then_some(t.swing_hit_at - (t.swing_total - t.swing))
                .filter(|&left| left > -0.02);
            view.foe = Some(Foe {
                is_player: j == PLAYER,
                along,
                across,
                swing_no: t.swing_no,
                incoming,
                guarding: t.guarding(),
                open: (t.swing <= 0.0 && t.attack_cooldown > 0.2) || t.flinch > 0.0,
                balance: t.balance,
            });
        }
        view
    }

    /// Rival `i` cocks a strike: everyone gets to see it coming. It commits
    /// to a side now, so riding clear before it goes makes it miss.
    fn wind_up(&mut self, i: usize, kind: Strike, feint: bool) {
        let r = &self.racers[i];
        if r.swing > 0.0 || r.tell.is_some() || r.attack_cooldown > 0.0 || r.flinch > 0.0 {
            return;
        }
        let (side, target) = self.swing_target(i);
        let r = &mut self.racers[i];
        // Slightly uneven, so it can't be answered on a beat.
        let secs =
            r.tell_secs(kind) * self.difficulty.tell_scale() * self.rng.next_f32_in(0.9, 1.15);
        r.tell = Some(Tell {
            kind,
            feint,
            side,
            left: secs,
            total: secs,
        });
        let weapon = match kind {
            Strike::Punch => r.weapon.map(|w| w.kind),
            Strike::Kick => None,
        };
        self.push(
            i,
            EventKind::WindUp {
                kick: kind == Strike::Kick,
                weapon,
                side,
                secs,
                at_player: target == Some(PLAYER),
            },
        );
    }

    /// Runs rival `i`'s tell down and lets the strike go at the end of it.
    /// Being knocked off or rocked by a blow on the way spoils it.
    fn step_tell(&mut self, i: usize) {
        let riding = self.bikes[i].is_riding();
        let r = &mut self.racers[i];
        let Some(t) = r.tell.as_mut() else { return };
        if !riding || r.flinch > 0.0 {
            r.tell = None;
            r.attack_cooldown = r.attack_cooldown.max(0.4);
            return;
        }
        t.left -= DT;
        if t.left > 0.0 {
            return;
        }
        let t = *t;
        r.tell = None;
        self.start_swing(i, t.kind, t.feint);
        let r = &mut self.racers[i];
        r.swing_side = t.side;
        // The wind-up came out of its own time: rivals strike as often as
        // they would without one.
        r.attack_cooldown = (r.attack_cooldown - t.total).max(r.swing_total);
    }

    /// Which way a swing from `i` goes (-1 left, 1 right) and at whom: the
    /// nearest bike alongside, or the right if there is none.
    fn swing_target(&self, i: usize) -> (f32, Option<usize>) {
        let me = &self.bikes[i];
        let mut side = 1.0;
        let mut target = None;
        let mut best = f32::MAX;
        for (j, o) in self.bikes.iter().enumerate() {
            if j == i || !o.is_solid() {
                continue;
            }
            let rel = o.pos2() - me.pos2();
            let d = rel.length();
            if d < best && d < 4.0 {
                best = d;
                target = Some(j);
                side = if rel.dot(me.right()) >= 0.0 {
                    1.0
                } else {
                    -1.0
                };
            }
        }
        (side, target)
    }

    fn start_swing(&mut self, i: usize, kind: Strike, feint: bool) {
        let r = &self.racers[i];
        if r.swing > 0.0 || r.attack_cooldown > 0.0 {
            return;
        }
        let (side, _) = self.swing_target(i);
        let r = &mut self.racers[i];
        let (total, hit_at) = r.timing(kind);
        r.swing = total;
        r.swing_total = total;
        r.swing_hit_at = hit_at;
        r.swing_kind = kind;
        r.swing_side = side;
        r.swing_landed = false;
        r.swing_feint = feint;
        r.swing_no = r.swing_no.wrapping_add(1);
        r.attack_cooldown = total
            + match kind {
                Strike::Punch => ATTACK_COOLDOWN,
                Strike::Kick => KICK_COOLDOWN,
            };
        if !feint {
            let weapon = match kind {
                Strike::Punch => r.weapon.map(|w| w.kind),
                Strike::Kick => None,
            };
            self.push(
                i,
                EventKind::Swung {
                    kick: kind == Strike::Kick,
                    weapon,
                },
            );
        }
    }

    fn combat(&mut self) {
        let n = self.bikes.len();
        for i in 0..n {
            let r = &mut self.racers[i];
            r.attack_cooldown = (r.attack_cooldown - DT).max(0.0);
            r.since_hit += DT;
            if r.since_hit > 1.2 {
                r.balance = (r.balance + BALANCE_REGEN * DT).min(100.0);
            }
            if r.swing <= 0.0 {
                continue;
            }
            let kind = r.swing_kind;
            let before = r.swing;
            r.swing = (r.swing - DT).max(0.0);
            let (total, hit_at) = (r.swing_total, r.swing_hit_at);
            // A feint is pulled before it lands, leaving a short recovery.
            if r.swing_feint && total - r.swing >= hit_at * FEINT_PULL {
                r.swing = 0.0;
                r.swing_feint = false;
                r.attack_cooldown = FEINT_RECOVER;
                continue;
            }
            let crossed = total - before < hit_at && total - r.swing >= hit_at;
            if !crossed || r.swing_landed || !self.bikes[i].is_riding() {
                continue;
            }
            let side = r.swing_side;
            let reach = r.strike_stats(kind).0;
            let sweep = match (kind, r.weapon) {
                (Strike::Punch, Some(w)) => w.kind.sweep(),
                _ => 1.9,
            };
            let me = self.bikes[i].clone();
            for j in 0..n {
                if j == i || !self.bikes[j].is_solid() {
                    continue;
                }
                let rel = self.bikes[j].pos2() - me.pos2();
                let along = rel.dot(me.fwd());
                let across = rel.dot(me.right()) * side;
                if along.abs() < sweep && reach.contains(&across) {
                    self.strike(i, j, kind, side);
                    break;
                }
            }
        }
    }

    /// Strike `i` reaches bike `j`: parried, blocked, or clean.
    fn strike(&mut self, i: usize, j: usize, kind: Strike, side: f32) {
        self.racers[i].swing_landed = true;
        let (guard, held) = (self.racers[j].guarding(), self.racers[j].guard_held);
        if guard && held <= PARRY_WINDOW {
            // Parry: the strike bounces back on the attacker.
            self.racers[j].parries += 1;
            self.bikes[j].boost = (self.bikes[j].boost + 0.1).min(1.0);
            let a = &mut self.racers[i];
            a.attack_cooldown = a.attack_cooldown.max(PARRY_STUN);
            a.swing = 0.0;
            self.push(j, EventKind::Parried { attacker: i });
            let back = -self.bikes[i].right() * side * 1.6;
            self.bikes[i].vel += back;
            // Turning a weapon back takes it off them.
            if kind == Strike::Punch && self.racers[j].weapon.is_none() {
                if let Some(w) = self.racers[i].weapon.take() {
                    self.racers[j].weapon = Some(w);
                    self.push(
                        j,
                        EventKind::Armed {
                            kind: w.kind,
                            from: i,
                        },
                    );
                }
            }
            self.damage(i, PARRY_PUNISH, j);
            return;
        }
        let (_, damage, shove) = self.racers[i].strike_stats(kind);
        let weapon = match kind {
            Strike::Punch => self.racers[i].weapon.map(|w| w.kind),
            Strike::Kick => None,
        };
        // Each clean or blocked weapon blow wears it down.
        if weapon.is_some() {
            if let Some(w) = self.racers[i].weapon.as_mut() {
                w.uses = w.uses.saturating_sub(1);
                if w.uses == 0 {
                    self.racers[i].weapon = None;
                    self.push(i, EventKind::WeaponBroke);
                }
            }
        }
        // A kick smashes a guard aside; anything else is mostly soaked.
        let broke = guard && kind == Strike::Kick;
        let soak = match (guard, broke) {
            (false, _) => 1.0,
            (true, true) => GUARD_BREAK_SOAK,
            (true, false) => GUARD_SOAK,
        };
        // Each blow lands a little differently.
        let jolt = self.rng.next_f32_in(0.8, 1.2);
        let right = self.bikes[i].right();
        let target = &mut self.bikes[j];
        target.vel += right * side * shove * soak.max(0.4) * jolt;
        target.yaw_rate += side * (0.5 + 0.9 * soak) * jolt;
        if guard && !broke {
            self.push(j, EventKind::Blocked { attacker: i });
            self.damage(j, damage * soak, i);
            return;
        }
        if broke {
            let t = &mut self.racers[j];
            t.guard = 0.0;
            t.guard_held = 0.0;
            self.push(j, EventKind::GuardBroken { attacker: i });
        }
        // A clean blow knocks speed off and rocks the rider.
        let slow = match (kind, weapon) {
            (Strike::Kick, _) => KICK_SLOW,
            (Strike::Punch, Some(w)) => w.slow(),
            (Strike::Punch, None) => PUNCH_SLOW,
        } * soak
            * jolt;
        self.bikes[j].vel *= 1.0 - slow;
        let pushed = (right * side).dot(self.bikes[j].right());
        let t = &mut self.racers[j];
        t.flinch = (FLINCH_SECS * soak * jolt).min(FLINCH_SECS);
        t.flinch_side = if pushed >= 0.0 { 1.0 } else { -1.0 };
        // Caught mid wind-up: the swing is knocked out of them.
        if t.swing > 0.0 && !t.swing_landed {
            t.swing = 0.0;
            t.swing_feint = false;
            t.attack_cooldown = t.attack_cooldown.max(0.5);
        }
        self.racers[i].hits_landed += 1;
        // Hit a rival and it remembers.
        if i == PLAYER {
            if let Some(r) = self.rivals[j].as_mut() {
                // How much, and whether it turns on you now, is a roll.
                let chance = 0.3 + 0.5 * r.aggression;
                r.provoke(if kind == Strike::Kick { 0.45 } else { 0.35 }, chance);
            }
        } else if let Some(r) = self.rivals[j].as_mut() {
            // Rival on rival: it gets wound up all the same.
            r.provoke(0.2, 0.0);
        }
        self.bikes[i].boost = (self.bikes[i].boost + 0.12).min(1.0);
        let weight = (damage * soak * jolt / 60.0).clamp(0.2, 1.0);
        self.push(
            j,
            EventKind::Hit {
                attacker: i,
                kick: kind == Strike::Kick,
                weapon,
                weight,
            },
        );
        self.damage(j, damage * soak, i);
    }

    /// Takes balance off `j`; at zero the rider goes down and `by` gets the
    /// knock-off: a full boost meter.
    fn damage(&mut self, j: usize, amount: f32, by: usize) {
        let scale = if j == PLAYER {
            self.difficulty.damage_to_player() * self.player_armour
        } else {
            1.0
        };
        let tr = &mut self.racers[j];
        tr.balance -= amount * scale;
        tr.since_hit = 0.0;
        tr.last_hit_by = Some(by);
        if tr.balance <= 0.0 {
            tr.balance = 100.0;
            tr.guard = 0.0;
            self.bikes[j].crash();
            self.knocked_off(j, by);
        }
    }

    /// `j` is on the ground and `by` put it there: the knock-off scores,
    /// fills `by`'s boost, and a weapon changes hands.
    fn knocked_off(&mut self, j: usize, by: usize) {
        self.racers[j].knockdowns += 1;
        self.push(j, EventKind::Crash);
        self.racers[by].knockoffs += 1;
        self.bikes[by].boost = 1.0;
        self.push(by, EventKind::KnockOff { victim: j });
        if let Some(w) = self.racers[j].weapon.take() {
            if self.racers[by].weapon.is_none() {
                self.racers[by].weapon = Some(Weapon::new(w.kind));
                self.push(
                    by,
                    EventKind::Armed {
                        kind: w.kind,
                        from: j,
                    },
                );
            }
        }
    }

    fn contacts(&mut self) {
        let n = self.bikes.len();
        for i in 0..n {
            for j in (i + 1)..n {
                if !self.bikes[i].is_solid() || !self.bikes[j].is_solid() {
                    continue;
                }
                let (a, b) = (&self.bikes[i], &self.bikes[j]);
                if a.pos2().distance_squared(b.pos2()) > 9.0 || (a.pos.y - b.pos.y).abs() > 1.5 {
                    continue;
                }
                // Deepest overlap between the two bikes' contact circles.
                let mut deepest: Option<(Vec2, f32)> = None;
                for sa in [-1.0, 1.0] {
                    for sb in [-1.0, 1.0] {
                        let pa = a.pos2() + a.fwd() * CONTACT_OFFSET * sa;
                        let pb = b.pos2() + b.fwd() * CONTACT_OFFSET * sb;
                        let d = pb - pa;
                        let dist = d.length();
                        let pen = CONTACT_RADIUS * 2.0 - dist;
                        if pen > 0.0 && deepest.is_none_or(|(_, p)| pen > p) {
                            let nrm = if dist > 1e-4 { d / dist } else { a.right() };
                            deepest = Some((nrm, pen));
                        }
                    }
                }
                let Some((nrm, pen)) = deepest else { continue };
                let rel = (b.vel - a.vel).dot(nrm);
                let (a, b) = split_two(&mut self.bikes, i, j);
                a.pos.x -= nrm.x * pen * 0.5;
                a.pos.z -= nrm.y * pen * 0.5;
                b.pos.x += nrm.x * pen * 0.5;
                b.pos.z += nrm.y * pen * 0.5;
                if rel < 0.0 {
                    let impulse = -rel * 0.6;
                    a.vel -= nrm * impulse;
                    b.vel += nrm * impulse;
                    // Side swipes knock the bikes off line a touch.
                    a.yaw_rate -= nrm.dot(a.right()) * 0.25;
                    b.yaw_rate += nrm.dot(b.right()) * 0.25;
                    if -rel > 1.0 {
                        // Being bumped winds a rider up, more so the harder.
                        let k = (-rel / 4.0).min(1.5);
                        for (who, other) in [(i, j), (j, i)] {
                            if let Some(r) = self.rivals[who].as_mut() {
                                let chance = if other == PLAYER { 0.03 * k } else { 0.0 };
                                r.provoke(0.1 * k, chance);
                            }
                        }
                        self.events.push(Event {
                            bike: i,
                            kind: EventKind::BikeContact { speed: -rel },
                        });
                        self.events.push(Event {
                            bike: j,
                            kind: EventKind::BikeContact { speed: -rel },
                        });
                    }
                }
            }
        }
    }

    fn progress(&mut self) {
        let len = self.track.length;
        let total = self.race_distance();
        for i in 0..self.bikes.len() {
            let bike = &self.bikes[i];
            let racer = &self.racers[i];
            let current_s = self.track.wrap_s(racer.progress);
            let ds = self
                .track
                .delta_s(current_s, bike.track_pos.s)
                .clamp(-6.0, 6.0);
            let before = racer.progress;
            let after = before + ds;
            // Facing against the track direction while moving.
            let along = bike.fwd().dot(self.track.frame_at(bike.track_pos.s).fwd);
            let wrong = bike.is_riding() && along < -0.3 && bike.speed() > 3.0;
            let racer = &mut self.racers[i];
            racer.wrong_way = if wrong { racer.wrong_way + DT } else { 0.0 };
            if racer.finish_time.is_some() {
                racer.progress = after.max(total);
                continue;
            }
            racer.progress = after;
            let lap_before = (before / len).floor();
            let lap_after = (after / len).floor();
            if lap_after > lap_before && after > 0.0 && lap_after >= 1.0 {
                let best_done = racer.lap_times.len() as f32;
                // Count each lap once, the first time it is crossed.
                if lap_after > best_done {
                    let time = self.clock - racer.lap_started;
                    racer.lap_times.push(time);
                    racer.lap_started = self.clock;
                    let lap = racer.lap_times.len() as u32;
                    self.events.push(Event {
                        bike: i,
                        kind: EventKind::LapComplete { lap, time },
                    });
                    if after >= total {
                        racer.finish_time = Some(self.clock);
                        racer.progress = total;
                        let position = 1 + self
                            .racers
                            .iter()
                            .enumerate()
                            .filter(|(k, r)| *k != i && r.finish_time.is_some())
                            .count();
                        self.events.push(Event {
                            bike: i,
                            kind: EventKind::Finished { position },
                        });
                        if i == PLAYER {
                            self.phase = Phase::Finished { t: 0.0 };
                        }
                    }
                }
            }
        }
    }

    fn rank(&mut self) {
        let racers = &self.racers;
        self.order.sort_by(|&a, &b| {
            let (ra, rb) = (&racers[a], &racers[b]);
            match (ra.finish_time, rb.finish_time) {
                (Some(x), Some(y)) => x.total_cmp(&y),
                (Some(_), None) => std::cmp::Ordering::Less,
                (None, Some(_)) => std::cmp::Ordering::Greater,
                (None, None) => rb.progress.total_cmp(&ra.progress),
            }
        });
        let place = self.place_of(PLAYER);
        if matches!(self.phase, Phase::Racing) && place != self.last_player_place {
            let gained = place < self.last_player_place;
            if gained {
                let b = &mut self.bikes[PLAYER];
                b.boost = (b.boost + OVERTAKE_BOOST).min(1.0);
                // The rider you just passed may take it personally.
                if let Some(&passed) = self.order.get(place) {
                    if let Some(r) = self.rivals[passed].as_mut() {
                        r.provoke(0.15, 0.04);
                    }
                }
            }
            self.push(PLAYER, EventKind::Overtake { gained });
        }
        self.last_player_place = place;
    }

    /// Final standings once the player is home: finished riders by time,
    /// the rest projected from their current pace.
    pub fn standings(&self) -> Vec<(usize, f32, bool)> {
        let total = self.race_distance();
        let mut rows: Vec<(usize, f32, bool)> = (0..self.bikes.len())
            .map(|i| {
                let r = &self.racers[i];
                match r.finish_time {
                    Some(t) => (i, t, true),
                    None => {
                        let pace = (r.progress.max(1.0) / self.clock.max(1.0)).max(5.0);
                        (i, self.clock + (total - r.progress).max(0.0) / pace, false)
                    }
                }
            })
            .collect();
        rows.sort_by(|a, b| a.1.total_cmp(&b.1));
        rows
    }

    pub fn is_counting_down(&self) -> bool {
        matches!(self.phase, Phase::Countdown { .. })
    }

    pub fn countdown_remaining(&self) -> f32 {
        match self.phase {
            Phase::Countdown { t } => (COUNTDOWN_SECS - t).max(0.0),
            _ => 0.0,
        }
    }

    /// Heading error of the player relative to the circuit, radians.
    pub fn player_heading_error(&self) -> f32 {
        let b = self.player();
        wrap_angle(b.heading - self.track.frame_at(b.track_pos.s).heading())
    }
}

fn split_two<T>(v: &mut [T], i: usize, j: usize) -> (&mut T, &mut T) {
    debug_assert!(i < j);
    let (lo, hi) = v.split_at_mut(j);
    (&mut lo[i], &mut hi[0])
}

/// Draws `count` distinct indices, each with probability in proportion to
/// its weight (zero weights are never drawn).
fn pick_weighted(weights: &[f32], count: usize, rng: &mut XorShift64) -> Vec<usize> {
    let mut w = weights.to_vec();
    let mut out = Vec::new();
    for _ in 0..count {
        let total: f32 = w.iter().sum();
        if total <= 0.0 {
            break;
        }
        let mut r = rng.next_f32() * total;
        let mut chosen = w.len() - 1;
        for (i, &x) in w.iter().enumerate() {
            if x > 0.0 && r < x {
                chosen = i;
                break;
            }
            r -= x;
        }
        while w[chosen] <= 0.0 {
            chosen -= 1;
        }
        w[chosen] = 0.0;
        out.push(chosen);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tracks::catalog;

    fn throttle() -> Controls {
        Controls {
            throttle: 1.0,
            ..Controls::default()
        }
    }

    #[test]
    fn garage_upgrades_make_the_bike_quicker_and_tougher() {
        let stock = Loadout::from_levels(0, 0, 0);
        let maxed = Loadout::from_levels(MAX_UPGRADE, MAX_UPGRADE, 9);
        assert_eq!(stock.tuning.power, 1.0);
        assert_eq!(stock.armour, 1.0);
        assert!(maxed.tuning.power > 1.1 && maxed.tuning.top_speed > 1.05);
        assert!(maxed.tuning.grip > 1.1);
        assert!(maxed.armour > 0.5 && maxed.armour < 0.7, "{}", maxed.armour);
        let race = Race::with_loadout(Track::build(catalog()[0]), 1, Difficulty::Normal, maxed);
        assert_eq!(race.player_armour, maxed.armour);
    }

    #[test]
    fn countdown_holds_the_grid_then_goes() {
        let mut race = Race::new(catalog()[0], 1);
        let start = race.player().pos;
        for _ in 0..((COUNTDOWN_SECS / DT) as usize - 5) {
            race.tick(&throttle());
            assert_eq!(race.player().pos, start);
        }
        let mut went = false;
        for _ in 0..20 {
            race.tick(&throttle());
            went |= race.events.iter().any(|e| e.kind == EventKind::Go);
        }
        assert!(went);
        assert!(matches!(race.phase, Phase::Racing));
    }

    /// The AI field gets round every circuit cleanly and at a sensible pace.
    #[test]
    fn rivals_complete_laps_without_chaos() {
        for def in catalog() {
            let mut race = Race::new(*def, 7);
            let mut crashes = 0;
            let ticks = (200.0 / DT) as usize;
            for _ in 0..ticks {
                // Player idles on the grid out of the way.
                race.tick(&Controls::default());
                crashes += race
                    .events
                    .iter()
                    .filter(|e| e.kind == EventKind::Crash && e.bike != PLAYER)
                    .count();
            }
            let leader = race.order.iter().find(|&&b| b != PLAYER).copied().unwrap();
            let r = &race.racers[leader];
            assert!(
                r.lap_times.len() >= 2,
                "{}: leader only did {} laps",
                def.name,
                r.lap_times.len()
            );
            let lap = r.lap_times[1];
            let avg_kmh = race.track.length / lap * 3.6;
            assert!(
                (110.0..220.0).contains(&avg_kmh),
                "{}: lap {lap:.1}s = {avg_kmh:.0} km/h",
                def.name
            );
            // Misjudged corners and rival-on-rival fights put a few
            // down; not a pile-up.
            assert!(crashes <= 14, "{}: {crashes} rival crashes", def.name);
            for (i, b) in race.bikes.iter().enumerate().skip(1) {
                assert!(
                    b.track_pos.lateral.abs() < race.track.half_width_at(b.track_pos.s) + 6.0,
                    "{} rider {i} is off in the weeds",
                    def.name
                );
            }
        }
    }

    #[test]
    fn punch_lands_on_a_bike_alongside() {
        let mut race = Race::new(catalog()[0], 3);
        race.phase = Phase::Racing;
        let s = 40.0;
        let track = race.track.clone();
        race.bikes[PLAYER] = Bike::new(&track, s, 0.0, Tuning::default());
        race.bikes[1] = Bike::new(&track, s, 1.4, Tuning::default());
        for k in 2..race.bikes.len() {
            race.bikes[k] = Bike::new(&track, s + 200.0 + k as f32 * 10.0, 0.0, Tuning::default());
        }
        let before = race.racers[1].balance;
        let punch = Controls {
            attack: true,
            ..Controls::default()
        };
        race.tick(&punch);
        for _ in 0..40 {
            race.tick(&Controls::default());
        }
        assert!(race.racers[1].balance < before, "rival took the hit");
        assert_eq!(race.racers[PLAYER].hits_landed, 1);
    }

    /// Player at `s` on the centre line, rival 1 alongside on the right, the
    /// rest of the field far up the road; racing, no rival guards.
    fn duel() -> Race {
        let mut race = Race::new(catalog()[0], 3);
        race.phase = Phase::Racing;
        race.guard_chance = 0.0;
        if let Some(r) = race.rivals[1].as_mut() {
            r.passive = true;
        }
        let s = 40.0;
        let track = race.track.clone();
        race.bikes[PLAYER] = Bike::new(&track, s, 0.0, Tuning::default());
        race.bikes[1] = Bike::new(&track, s, 1.4, Tuning::default());
        for k in 2..race.bikes.len() {
            race.bikes[k] = Bike::new(&track, s + 200.0 + k as f32 * 10.0, 0.0, Tuning::default());
        }
        race
    }

    fn run(race: &mut Race, first: Controls, ticks: usize) -> Vec<Event> {
        let mut seen = Vec::new();
        race.tick(&first);
        seen.extend(race.events.iter().copied());
        for _ in 0..ticks {
            race.tick(&Controls::default());
            seen.extend(race.events.iter().copied());
        }
        seen
    }

    #[test]
    fn kick_hits_harder_than_a_punch() {
        let mut a = duel();
        let mut b = duel();
        let punch = Controls {
            attack: true,
            ..Controls::default()
        };
        let kick = Controls {
            kick: true,
            ..Controls::default()
        };
        run(&mut a, punch, 90);
        let seen = run(&mut b, kick, 90);
        assert!(seen.iter().any(|e| matches!(
            e.kind,
            EventKind::Hit {
                attacker: PLAYER,
                kick: true,
                ..
            }
        )));
        assert!(b.racers[1].balance < a.racers[1].balance);
    }

    #[test]
    fn guard_soaks_a_strike_and_an_early_guard_parries() {
        // Rival 1 swings at the player.
        let mut race = duel();
        race.racers[PLAYER].guard = 1.0;
        race.racers[PLAYER].guard_held = 1.0; // up for a while: block, not parry
        race.start_swing(1, Strike::Punch, false);
        let block = Controls {
            block: true,
            ..Controls::default()
        };
        let mut seen = Vec::new();
        for _ in 0..80 {
            race.tick(&block);
            seen.extend(race.events.iter().copied());
        }
        assert!(seen
            .iter()
            .any(|e| e.kind == EventKind::Blocked { attacker: 1 }));
        let soaked = 100.0 - race.racers[PLAYER].balance;
        assert!(soaked > 0.0 && soaked < HIT_DAMAGE * 0.5, "{soaked}");

        // Guard raised just before the blow lands: parried, attacker hurt.
        let mut race = duel();
        race.start_swing(1, Strike::Punch, false);
        let lands = (SWING_HIT_AT / DT).round() as usize;
        let mut seen = Vec::new();
        for k in 0..80 {
            let c = if k + 8 >= lands {
                block
            } else {
                Controls::default()
            };
            race.tick(&c);
            seen.extend(race.events.iter().copied());
        }
        assert!(
            seen.iter()
                .any(|e| e.kind == EventKind::Parried { attacker: 1 }),
            "{seen:?}"
        );
        assert_eq!(race.racers[PLAYER].balance, 100.0);
        assert!(race.racers[1].balance < 100.0);
    }

    /// Rival 1 winds up a strike at the player; runs until it is over.
    /// Returns events with the tick each came on.
    fn threatened(
        race: &mut Race,
        kind: Strike,
        feint: bool,
        mut act: impl FnMut(&mut Race, usize) -> Controls,
    ) -> Vec<(usize, EventKind)> {
        race.wind_up(1, kind, feint);
        let mut seen: Vec<_> = race.events.iter().map(|e| (0, e.kind)).collect();
        for k in 0..150 {
            let c = act(race, k);
            race.tick(&c);
            seen.extend(race.events.iter().map(|e| (k + 1, e.kind)));
        }
        seen
    }

    fn tick_of(seen: &[(usize, EventKind)], f: impl Fn(&EventKind) -> bool) -> Option<usize> {
        seen.iter().find(|(_, e)| f(e)).map(|(k, _)| *k)
    }

    #[test]
    fn a_rival_shows_its_strike_before_it_goes() {
        for kind in [Strike::Punch, Strike::Kick] {
            let mut race = duel();
            // Neither bike rides off: this is about the timing.
            let (me, it) = (race.bikes[PLAYER].clone(), race.bikes[1].clone());
            let seen = threatened(&mut race, kind, false, |race, _| {
                race.bikes[PLAYER] = me.clone();
                race.bikes[1] = it.clone();
                Controls::default()
            });
            let shown = seen.iter().find_map(|(_, e)| match e {
                EventKind::WindUp {
                    side,
                    secs,
                    at_player,
                    ..
                } => Some((*side, *secs, *at_player)),
                _ => None,
            });
            let (side, secs, at_player) = shown.expect("wind-up");
            assert_eq!(side, -1.0, "the player is on its left");
            assert!(at_player);
            let hit = tick_of(&seen, |e| matches!(e, EventKind::Hit { attacker: 1, .. }))
                .expect("it lands on a player who does nothing");
            let warned = hit as f32 * DT;
            // Time to see it and answer, without dragging.
            assert!(warned > 0.33 && warned < 0.7, "{kind:?}: {warned}");
            // The strike itself is as quick as the player's own.
            assert!((warned - secs - kind.hit_at()).abs() < 3.0 * DT, "{warned}");
        }
    }

    #[test]
    fn the_players_own_strikes_have_no_wind_up() {
        let mut race = duel();
        let seen = run(
            &mut race,
            Controls {
                attack: true,
                ..Controls::default()
            },
            0,
        );
        assert!(race.racers[PLAYER].swinging());
        assert!(seen
            .iter()
            .any(|e| matches!(e.kind, EventKind::Swung { kick: false, .. })));
        assert!(!seen
            .iter()
            .any(|e| matches!(e.kind, EventKind::WindUp { .. })));
    }

    #[test]
    fn a_wind_up_can_be_parried_dodged_or_knocked_out_of_them() {
        // A guard raised a human moment (0.28 s) after it cocks: parried.
        let mut race = duel();
        let seen = threatened(&mut race, Strike::Punch, false, |_, k| Controls {
            block: k as f32 * DT > 0.28,
            ..Controls::default()
        });
        assert!(
            tick_of(&seen, |e| *e == EventKind::Parried { attacker: 1 }).is_some(),
            "{seen:?}"
        );
        // Ridden clear of before it goes: it cuts air.
        let mut race = duel();
        let seen = threatened(&mut race, Strike::Kick, false, |race, k| {
            if k == 20 {
                let right = race.bikes[PLAYER].right();
                race.bikes[PLAYER].pos.x -= right.x * 3.0;
                race.bikes[PLAYER].pos.z -= right.y * 3.0;
            }
            Controls::default()
        });
        assert!(tick_of(&seen, |e| matches!(e, EventKind::Swung { .. })).is_some());
        assert!(tick_of(&seen, |e| matches!(e, EventKind::Hit { .. })).is_none());
        // Beaten to it: the player's punch lands first and it never goes.
        let mut race = duel();
        let seen = threatened(&mut race, Strike::Kick, false, |_, k| Controls {
            attack: k == 5,
            ..Controls::default()
        });
        assert!(tick_of(&seen, |e| matches!(
            e,
            EventKind::Hit {
                attacker: PLAYER,
                ..
            }
        ))
        .is_some());
        assert!(tick_of(&seen, |e| matches!(
            e,
            EventKind::Hit { attacker: 1, .. } | EventKind::Swung { kick: true, .. }
        ))
        .is_none());
        assert!(race.racers[1].tell.is_none());
    }

    #[test]
    fn a_feint_looks_like_a_punch_until_it_is_pulled() {
        let mut race = duel();
        let mut cocked = 0.0f32;
        let seen = threatened(&mut race, Strike::Punch, true, |race, _| {
            cocked = cocked.max(race.racers[1].cocked());
            Controls::default()
        });
        assert_eq!(cocked, 1.0);
        assert!(tick_of(&seen, |e| matches!(e, EventKind::WindUp { .. })).is_some());
        assert!(tick_of(&seen, |e| matches!(
            e,
            EventKind::Hit { .. } | EventKind::Swung { .. }
        ))
        .is_none());
    }

    #[test]
    fn harder_rivals_give_less_warning() {
        let [e, n, h] = Difficulty::ALL.map(Difficulty::tell_scale);
        assert!(e > n && n > h && h > 0.6, "{e} {n} {h}");
    }

    #[test]
    fn knocking_a_rider_off_fills_the_boost() {
        let mut race = duel();
        race.racers[1].balance = 10.0;
        race.bikes[PLAYER].boost = 0.1;
        let seen = run(
            &mut race,
            Controls {
                attack: true,
                ..Controls::default()
            },
            60,
        );
        assert!(seen
            .iter()
            .any(|e| e.kind == EventKind::KnockOff { victim: 1 }));
        assert!(!race.bikes[1].is_riding());
        assert!(race.bikes[PLAYER].boost > 0.95);
        assert_eq!(race.racers[PLAYER].knockoffs, 1);
    }

    fn launch_with(throttle: f32) -> (Race, Vec<Event>) {
        let mut race = Race::new(catalog()[0], 1);
        let c = Controls {
            throttle,
            ..Controls::default()
        };
        let mut seen = Vec::new();
        for _ in 0..((COUNTDOWN_SECS / DT) as usize + 3) {
            race.tick(&c);
            seen.extend(race.events.iter().copied());
        }
        (race, seen)
    }

    #[test]
    fn launch_rewards_revs_in_the_sweet_spot() {
        let (good, seen) = launch_with(0.7);
        assert!(seen
            .iter()
            .any(|e| e.kind == EventKind::Launch { perfect: true }));
        let (spun, seen) = launch_with(1.0);
        assert!(seen
            .iter()
            .any(|e| e.kind == EventKind::Launch { perfect: false }));
        assert!(spun.player().wheelspin > 0.0);
        assert!(good.player().speed() > spun.player().speed() + 3.0);
    }

    #[test]
    fn harder_levels_field_quicker_rivals() {
        let lap_pace = |d: Difficulty| {
            let race = Race::with_difficulty(catalog()[0], 7, d);
            let n = race.bikes.len() as f32 - 1.0;
            race.bikes
                .iter()
                .skip(1)
                .map(|b| b.tuning.power)
                .sum::<f32>()
                / n
        };
        let [e, n, h] = Difficulty::ALL.map(lap_pace);
        assert!(e < n && n < h, "{e} {n} {h}");
        assert_eq!(Race::new(catalog()[0], 7).difficulty, Difficulty::Normal);
    }
}

/// How much the running order changes: lasting passes (held 5 s) per
/// minute after the first, over 36 races with a bot in the player's seat.
/// Slow, so ignored; run with `cargo test --release -p game probe -- --ignored --nocapture`.
#[cfg(test)]
mod shuffle_probe {
    use super::*;
    use crate::ai::Rival;
    use crate::tracks::catalog;

    #[test]
    #[ignore]
    fn probe_order_changes() {
        let mut all = 0.0;
        let mut near_all = 0.0;
        for def in catalog() {
            for seed in [3u64, 7, 11, 19, 23, 31, 41, 53, 61, 77, 89, 97] {
                let mut race = Race::new(*def, seed);
                let mut bot = Rival::new(0.0, 0.9, 0.0);
                bot.seed(seed ^ 99);
                let n = race.bikes.len();
                // Settled order of each pair, the pending order and since when.
                let mut settled = vec![vec![0i8; n]; n];
                let mut pending = vec![vec![(0i8, 0.0f32); n]; n];
                let (mut passes, mut near) = (0, 0);
                let mut t = 0.0;
                while t < 300.0 {
                    let others: Vec<&Bike> = race.bikes.iter().skip(1).collect();
                    let c = bot.drive(&race.bikes[PLAYER], &others, None, &race.track, DT, 0.5);
                    race.tick(&c);
                    t += DT;
                    for a in 1..n {
                        for b in (a + 1)..n {
                            let d = race.racers[a].progress - race.racers[b].progress;
                            let sg = if d > 0.0 { 1 } else { -1 };
                            if pending[a][b].0 != sg {
                                pending[a][b] = (sg, t);
                            }
                            if t - pending[a][b].1 > 5.0 && settled[a][b] != sg {
                                if settled[a][b] != 0 && t > 60.0 {
                                    passes += 1;
                                    let pp = race.racers[PLAYER].progress;
                                    if (race.racers[a].progress - pp).abs() < 250.0 {
                                        near += 1;
                                    }
                                }
                                settled[a][b] = sg;
                            }
                        }
                    }
                }
                let ps: Vec<f32> = (1..n).map(|i| race.racers[i].progress).collect();
                let spread = ps.iter().cloned().fold(f32::MIN, f32::max)
                    - ps.iter().cloned().fold(f32::MAX, f32::min);
                eprintln!("spread {spread:.0}");
                let per_min = passes as f32 / 4.0;
                all += per_min;
                near_all += near as f32 / 4.0;
                eprintln!(
                    "{} seed {seed}: {per_min:.1} lasting passes/min ({:.1} near the player)",
                    def.name,
                    near as f32 / 4.0
                );
            }
        }
        eprintln!(
            "mean {:.2} passes/min, {:.2} near the player",
            all / 36.0,
            near_all / 36.0
        );
    }

    /// How often fights flare up and what rivals do in them, with a bot
    /// in the player's seat that never fights back.
    #[test]
    #[ignore]
    fn probe_fights() {
        for def in catalog() {
            for seed in [3u64, 7, 11] {
                let mut race = Race::new(*def, seed);
                let mut bot = Rival::new(0.0, 0.9, 0.0);
                bot.seed(seed);
                let mut hits_on_me = 0;
                let mut rr = 0;
                let mut blocked = 0;
                let mut broken = 0;
                let mut feints = 0;
                let mut first = None;
                let mut t = 0.0;
                let mut last_no = vec![0u32; race.bikes.len()];
                let mut fight_secs = 0.0;
                while t < 300.0 {
                    let others: Vec<&Bike> = race.bikes.iter().skip(1).collect();
                    let c = bot.drive(&race.bikes[PLAYER], &others, None, &race.track, DT, 0.5);
                    race.tick(&c);
                    t += DT;
                    if race.rivals.iter().flatten().any(|r| r.fighting()) {
                        fight_secs += DT;
                    }
                    for (i, r) in race.racers.iter().enumerate() {
                        if r.swing_no != last_no[i] {
                            last_no[i] = r.swing_no;
                            if r.swing_feint {
                                feints += 1;
                            }
                        }
                    }
                    for e in &race.events {
                        match e.kind {
                            EventKind::Hit { attacker, .. } => {
                                if e.bike == PLAYER {
                                    hits_on_me += 1;
                                    first.get_or_insert(t);
                                } else if attacker != PLAYER {
                                    rr += 1;
                                }
                            }
                            EventKind::Blocked { .. } | EventKind::Parried { .. } => blocked += 1,
                            EventKind::GuardBroken { .. } => broken += 1,
                            _ => {}
                        }
                    }
                }
                eprintln!("{} {seed}: hits on player {hits_on_me} (first at {first:?}), rival-on-rival hits {rr}, blocks {blocked}, guard breaks {broken}, feints {feints}, some fight on {fight_secs:.0}s of 300", def.name);
            }
        }
    }
}
