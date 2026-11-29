//! Rival riders.
//!
//! Each rival follows a lookahead point on its own lane (cutting to the
//! inside of corners), plans its speed from the curvature ahead against its
//! grip budget, swings out to pass slower bikes, threads round road traffic,
//! and picks fights (punches and kicks) when a bike rides alongside.
//!
//! Fights are not on a timer. Each rival carries a temper that rises with
//! what is happening around it (riding close to the player or another bike,
//! a battle for position, open road to fight on, the final lap, being hit,
//! shoved or passed) and cools when it is left alone, with a slow random
//! drift of its own on top. Every tick the rival rolls against a chance to
//! pick a fight with the player that grows steeply with its temper, so the
//! same situation sometimes boils over and sometimes doesn't. A fight lasts
//! a randomly drawn time, then the rival cools off for another random spell
//! before it is likely to start again. While fighting it hunts the player
//! down, rides up alongside and matches speed to swing. Guarding is decided
//! by the race, which sees strikes coming.
//!
//! No two rivals hold the same pace: each drifts between pushing and
//! cruising every few seconds, and now and then brakes too early.

use glam::Vec2;
use sim::rng::XorShift64;

use crate::bike::{wrap_angle, Bike, Controls, BRAKE_DECEL, GRIP_ROAD, TOP_SPEED};
use crate::track::Track;
use crate::traffic::Car;

/// Temper gained per second at full closeness on ordinary road, before
/// the rider's nature, the track and the race scale it.
const TEMPER_RISE: f32 = 0.035;
/// Share of temper lost per second when nothing is going on.
const TEMPER_FALL: f32 = 0.05;
/// Chance per second of starting a fight at full temper; it falls off as
/// temper^FIGHT_CURVE, so a mild rival only rarely starts one.
const FIGHT_HAZARD: f32 = 0.25;
const FIGHT_CURVE: f32 = 2.5;
/// A rival's pace drifts between these shares of its top speed (the
/// least consistent riders use all of it).
const PACE_MIN: f32 = 0.84;
const PACE_MAX: f32 = 1.03;

/// How a rival fights. Each weighs its options differently every time it
/// thinks, so none of them throws the same thing on a beat.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Style {
    /// Rides in close and throws a lot, punches and kicks, and trades.
    Bruiser,
    /// Hangs just out of reach, guards well, waits for you to swing and
    /// miss, then punishes.
    Counter,
    /// Would rather bang bars than punch: steers into you, kicks you
    /// toward the barrier or the traffic.
    Rammer,
    /// Fights at the end of a long reach, especially with a weapon; sways
    /// out of the way rather than blocking.
    Slasher,
}

/// One style's habits: (lateral gap it rides at, patience, think time
/// range in seconds, chance to guard / sway when it sees a swing coming,
/// weights for punch, kick, feint and ram, and how hard it punishes an
/// opening).
struct Habits {
    gap: f32,
    patience: f32,
    think: (f32, f32),
    guard: f32,
    sway: f32,
    punch: f32,
    kick: f32,
    feint: f32,
    ram: f32,
    punish: f32,
}

impl Style {
    pub const ALL: [Style; 4] = [
        Style::Bruiser,
        Style::Counter,
        Style::Rammer,
        Style::Slasher,
    ];

    pub fn name(self) -> &'static str {
        match self {
            Style::Bruiser => "Bruiser",
            Style::Counter => "Counter",
            Style::Rammer => "Rammer",
            Style::Slasher => "Slasher",
        }
    }

    fn habits(self) -> Habits {
        match self {
            Style::Bruiser => Habits {
                gap: 1.5,
                patience: 0.8,
                think: (0.12, 0.38),
                guard: 0.3,
                sway: 0.1,
                punch: 1.0,
                kick: 0.55,
                feint: 0.2,
                ram: 0.25,
                punish: 2.0,
            },
            Style::Counter => Habits {
                gap: 2.95,
                patience: 2.6,
                think: (0.2, 0.6),
                guard: 0.7,
                sway: 0.15,
                punch: 0.9,
                kick: 0.5,
                feint: 0.35,
                ram: 0.05,
                punish: 6.0,
            },
            Style::Rammer => Habits {
                gap: 1.2,
                patience: 1.2,
                think: (0.18, 0.5),
                guard: 0.2,
                sway: 0.05,
                punch: 0.45,
                kick: 0.9,
                feint: 0.05,
                ram: 1.7,
                punish: 1.5,
            },
            Style::Slasher => Habits {
                gap: 2.4,
                patience: 1.5,
                think: (0.22, 0.55),
                guard: 0.25,
                sway: 0.5,
                punch: 1.3,
                kick: 0.25,
                feint: 0.25,
                ram: 0.1,
                punish: 2.5,
            },
        }
    }
}

/// What a rival can see of the fight around it, filled in by the race each
/// tick.
#[derive(Debug, Clone, Copy)]
pub struct FightView {
    /// The nearest bike it could fight.
    pub foe: Option<Foe>,
    /// Its own balance, 0..100.
    pub balance: f32,
    /// Free to start a strike now.
    pub can_strike: bool,
    /// Outer lateral reach of its punch (weapon included) and kick.
    pub punch_reach: f32,
    pub kick_reach: f32,
    pub armed: bool,
    /// Seconds since it was last hit.
    pub since_hit: f32,
}

impl Default for FightView {
    fn default() -> Self {
        Self {
            foe: None,
            balance: 100.0,
            can_strike: true,
            punch_reach: 2.7,
            kick_reach: 3.1,
            armed: false,
            since_hit: 10.0,
        }
    }
}

/// The bike it is squaring up to.
#[derive(Debug, Clone, Copy)]
pub struct Foe {
    pub is_player: bool,
    /// Metres ahead (+) and to the right (+) in its own frame.
    pub along: f32,
    pub across: f32,
    /// Counts the foe's strikes, so a new wind-up can be told apart.
    pub swing_no: u32,
    /// Seconds until the foe's strike lands, if one is coming its way.
    pub incoming: Option<f32>,
    pub guarding: bool,
    /// Just swung or was stunned: open to a counter.
    pub open: bool,
    pub balance: f32,
}

#[derive(Debug, Clone)]
pub struct Rival {
    /// Preferred lane, -1 (left) .. 1 (right).
    pub lane: f32,
    /// How close to its grip limit it dares to corner (0.8..0.97).
    pub commitment: f32,
    /// Likelihood of swinging at a bike alongside (0..1).
    pub aggression: f32,
    /// How it fights, and how good a rider it is (0..1): skill sets how
    /// tidy its lines, braking and traffic reading are.
    pub style: Style,
    pub skill: f32,
    /// Chance scale on getting its guard up, from the difficulty.
    pub guard_skill: f32,
    /// What it can see of the fight, set by the race each tick.
    pub view: FightView,
    think_t: f32,
    /// Its guard: seconds until it goes up, then seconds to hold it.
    guard_in: f32,
    guard_hold: f32,
    /// Seconds left of swaying out of reach, and of ramming.
    sway_t: f32,
    ram_t: f32,
    /// The foe's last wind-up it has reacted to.
    seen_swing: u32,
    /// Slow random drift in the gap it holds while fighting.
    gap_err: f32,
    /// Imperfection: drift off its line (m), wobble in its steering, how
    /// far ahead it is reading the traffic (share), its misjudgement of
    /// the corner it is in (share of the speed it could carry), and
    /// whether it is in one.
    line_err: f32,
    steer_err: f32,
    attention: f32,
    corner_err: f32,
    in_corner: bool,
    /// Temporary lane shift while passing.
    pub dodge: f32,
    pub dodge_timer: f32,
    pub boost_timer: f32,
    /// Hot-headed: its temper rises faster.
    pub brawler: bool,
    /// How wound up it is, 0..1.
    pub temper: f32,
    /// Seconds left of the fight it has picked with the player.
    pub fight_t: f32,
    /// Seconds left of cooling off after a fight.
    pub cool_t: f32,
    /// Its own slow random swing of mood (about -1..1).
    mood: f32,
    /// Set by the race each tick: how much the race situation stokes it
    /// (a position battle with the player, the final lap), and the
    /// difficulty's scale on temper.
    pub urgency: f32,
    pub heat_scale: f32,
    rng: XorShift64,
    /// Tests: never fights back.
    #[cfg(test)]
    pub(crate) passive: bool,
    /// True while riding to fight the player this tick.
    pub hunting: bool,
    /// Steering round a car this tick.
    pub avoiding: bool,
    /// The car being avoided (index into the traffic) and the side chosen.
    avoid: Option<(usize, f32)>,
    /// Lateral it is steering for this tick.
    pub target_lat: f32,
    /// Share of its top speed it is riding at now, drifting toward a goal.
    pub pace: f32,
    pace_goal: f32,
    pace_t: f32,
    /// Seconds left of a braking mistake.
    fumble_t: f32,
    /// Slow drift in how well it's going today (about ±0.08 of pace):
    /// a rider can find a lap or two of speed, then fade.
    form: f32,
    /// Seconds left of a push: hunting down the bike ahead or holding off
    /// the one behind, quicker and riskier.
    push_t: f32,
}

impl Rival {
    pub fn new(lane: f32, commitment: f32, aggression: f32) -> Self {
        Self {
            lane,
            commitment,
            aggression,
            style: Style::Bruiser,
            skill: 0.8,
            guard_skill: 1.0,
            view: FightView::default(),
            think_t: 0.5,
            guard_in: -1.0,
            guard_hold: 0.0,
            sway_t: 0.0,
            ram_t: 0.0,
            seen_swing: 0,
            gap_err: 0.0,
            line_err: 0.0,
            steer_err: 0.0,
            attention: 1.0,
            corner_err: 0.0,
            in_corner: false,
            dodge: 0.0,
            dodge_timer: 0.0,
            boost_timer: 0.0,
            brawler: false,
            temper: 0.0,
            fight_t: 0.0,
            cool_t: 0.0,
            mood: 0.0,
            urgency: 1.0,
            heat_scale: 1.0,
            rng: XorShift64::new(
                0x9e37_79b9_7f4a_7c15 ^ (lane.to_bits() as u64) << 32 ^ aggression.to_bits() as u64,
            ),
            hunting: false,
            avoiding: false,
            avoid: None,
            target_lat: 0.0,
            pace: 1.0,
            pace_goal: 1.0,
            pace_t: 0.0,
            fumble_t: 0.0,
            form: 0.0,
            push_t: 0.0,
            #[cfg(test)]
            passive: false,
        }
    }

    fn uniform(&mut self, lo: f32, hi: f32) -> f32 {
        lo + (hi - lo) * self.rng.next_f32()
    }

    /// Roughly normal noise, mean 0, deviation 1.
    fn gauss(&mut self) -> f32 {
        (self.rng.next_f32() + self.rng.next_f32() + self.rng.next_f32() + self.rng.next_f32()
            - 2.0)
            * 1.73
    }

    /// Steps a mean-reverting random drift `x` towards 0 with time
    /// constant `tau` and long-run spread `sd`.
    fn drift(&mut self, x: f32, tau: f32, sd: f32, dt: f32) -> f32 {
        let g = self.gauss();
        x - x / tau * dt + sd * (2.0 * dt / tau).sqrt() * g
    }

    /// Reseeds the rival's own dice, so each race plays out differently.
    pub fn seed(&mut self, seed: u64) {
        self.rng = XorShift64::new(seed);
    }

    /// True while it is out to fight the player.
    pub fn fighting(&self) -> bool {
        self.fight_t > 0.0
    }

    /// Something happened to wind it up: adds `amount` of temper (give or
    /// take), and with `chance` it turns on the player there and then,
    /// unless it is still cooling off.
    pub fn provoke(&mut self, amount: f32, chance: f32) {
        let k = 0.6 + 0.8 * self.rng.next_f32();
        self.temper = (self.temper + amount * k).min(1.0);
        if !self.fighting() && self.cool_t <= 0.0 && self.rng.next_f32() < chance {
            self.start_fight();
        }
    }

    /// Picks a fight with the player for a randomly drawn time: a few
    /// seconds at least, longer the angrier it is, now and then much longer.
    fn start_fight(&mut self) {
        let e = -(self.rng.next_f32().max(1e-6)).ln() - (self.rng.next_f32().max(1e-6)).ln();
        self.fight_t = (4.0 + e * (2.5 + 4.0 * self.temper)).min(40.0);
    }

    /// Ends a fight and draws how long it cools off before it is likely to
    /// start another.
    fn end_fight(&mut self) {
        self.fight_t = 0.0;
        let e = -(self.rng.next_f32().max(1e-6)).ln();
        self.cool_t = 3.0 + e * 10.0 / self.heat_scale.max(0.1);
        self.temper *= 0.25 + 0.4 * self.rng.next_f32();
    }

    /// Moves temper for one tick and rolls for a fight. `closeness` (0..1)
    /// is how close the action is, `section` how much the road ahead
    /// invites a fight, `prey_near` whether the player is in reach.
    fn stew(&mut self, closeness: f32, section: f32, prey_near: bool, dt: f32) {
        self.cool_t = (self.cool_t - dt).max(0.0);
        // Its own mood wanders: mean-reverting noise, a few seconds' memory.
        let n = self.rng.next_f32() + self.rng.next_f32() + self.rng.next_f32() - 1.5;
        self.mood += -self.mood * 0.25 * dt + n * 1.4 * dt.sqrt();
        self.mood = self.mood.clamp(-1.5, 1.5);
        let nature = (0.5 + self.aggression) * if self.brawler { 1.6 } else { 1.0 };
        let cooling = if self.cool_t > 0.0 { 0.25 } else { 1.0 };
        let rise = TEMPER_RISE
            * closeness
            * section
            * nature
            * self.urgency
            * self.heat_scale
            * (0.6 * self.mood).exp()
            * cooling;
        let fall = TEMPER_FALL * (1.0 - 0.6 * closeness);
        self.temper =
            (self.temper + (rise * (1.0 - self.temper) - fall * self.temper) * dt).clamp(0.0, 1.0);

        if self.fighting() {
            // Left far behind, or ahead of, the player: the fight fizzles.
            self.fight_t -= dt * if prey_near { 1.0 } else { 3.0 };
            if self.fight_t <= 0.0 {
                self.end_fight();
            }
        } else if prey_near {
            let hazard = FIGHT_HAZARD
                * self.temper.powf(FIGHT_CURVE)
                * section.min(1.3)
                * self.heat_scale
                * if self.cool_t > 0.0 { 0.1 } else { 1.0 };
            if self.rng.next_f32() < 1.0 - (-hazard * dt).exp() {
                self.start_fight();
            }
        }
    }

    /// Decides this tick's controls. `others` are every other bike, `cars`
    /// the road traffic, `prey` the player's bike; `roll` is a fresh uniform
    /// random number.
    #[allow(clippy::too_many_arguments)]
    pub fn drive(
        &mut self,
        me: &Bike,
        others: &[&Bike],
        cars: &[Car],
        prey: Option<&Bike>,
        track: &Track,
        dt: f32,
        roll: f32,
    ) -> Controls {
        // Human error: everything drifts, more for a scrappier rider and
        // for a while after a blow.
        let sloppy = 1.0 - self.skill;
        let shaken = (1.0 - self.view.since_hit / 2.5).clamp(0.0, 1.0);
        self.line_err = self.drift(self.line_err, 3.0, 0.25 + 1.4 * sloppy, dt);
        self.steer_err = self.drift(
            self.steer_err,
            0.5,
            0.02 + 0.07 * sloppy + 0.18 * shaken,
            dt,
        );
        let a = self.drift(self.attention - 1.0, 4.0, 0.08 + 0.25 * sloppy, dt);
        self.attention = (1.0 + a).clamp(0.4, 1.1);
        self.gap_err = self.drift(self.gap_err, 1.5, 0.35, dt);
        self.dodge_timer = (self.dodge_timer - dt).max(0.0);
        self.fumble_t = (self.fumble_t - dt).max(0.0);
        // Pace: every few seconds pick a new mood between cruising and
        // pushing, and ease toward it.
        // A new mood comes along at random (about every 6 s on average);
        // steadier riders swing less far.
        let _ = self.pace_t;
        if self.rng.next_f32() < dt / 6.0 {
            let lo = PACE_MIN + (1.0 - PACE_MIN) * 0.5 * self.skill;
            self.pace_goal = self.uniform(lo, PACE_MAX);
        }
        // Form wanders slowly; a scrappier rider's more.
        self.form = self
            .drift(self.form, 25.0, 0.05 + 0.03 * sloppy, dt)
            .clamp(-0.09, 0.09);
        // A bike in sight ahead, or one right behind, may spark a push.
        let me_s = me.track_pos.s;
        let (mut ahead, mut behind) = (f32::MAX, f32::MAX);
        for o in others.iter().filter(|o| o.is_riding()) {
            let d = track.delta_s(me_s, o.track_pos.s);
            if d > 0.0 {
                ahead = ahead.min(d);
            } else {
                behind = behind.min(-d);
            }
        }
        self.push_t = (self.push_t - dt).max(0.0);
        if self.push_t <= 0.0 {
            let sight = if (6.0..140.0).contains(&ahead) {
                1.0 - ahead / 140.0
            } else {
                0.0
            };
            let pressure = if behind < 25.0 {
                1.0 - behind / 25.0
            } else {
                0.0
            };
            let rate = 0.03 + (0.2 + 0.35 * self.aggression) * sight + 0.2 * pressure;
            if self.rng.next_f32() < rate * self.urgency * dt {
                // Pushes last a few seconds to most of a lap.
                self.push_t = (2.0 - 7.0 * self.rng.next_f32().max(1e-4).ln()).min(25.0);
            }
        }
        let pushing = self.push_t > 0.0;
        if pushing {
            self.pace_goal = self.pace_goal.max(PACE_MAX + 0.02);
        }
        let ease = self.uniform(0.3, 0.9);
        self.pace += (self.pace_goal - self.pace) * (ease * dt).min(1.0);
        if shaken > 0.0 {
            self.pace = self.pace.min(1.0 - 0.08 * shaken);
        }
        if self.dodge_timer <= 0.0 {
            self.dodge *= 1.0 - (2.0 * dt).min(1.0);
        }
        let v = me.forward_speed().max(0.0);
        let s = me.track_pos.s;
        let hw = track.half_width_at(s);

        // Traffic: swing out around a slower bike ahead in our lane.
        let fwd = me.fwd();
        let mut alongside = None;
        let mut ahead_slow = false;
        for o in others.iter().filter(|o| o.is_solid()) {
            let d = track.delta_s(s, o.track_pos.s);
            let lat = o.track_pos.lateral - me.track_pos.lateral;
            if (2.0..28.0).contains(&d) && lat.abs() < 1.8 && o.forward_speed() < v + 2.0 {
                ahead_slow = true;
                if self.dodge_timer <= 0.0 {
                    let room_left = o.track_pos.lateral + hw;
                    let room_right = hw - o.track_pos.lateral;
                    self.dodge = if room_right > room_left { 2.6 } else { -2.6 };
                    self.dodge_timer = 1.6;
                }
            }
            if d.abs() < 1.6 && (0.4..2.6).contains(&lat.abs()) {
                alongside = Some(o.pos2());
            }
        }

        // Line: lane + inside of the corner ahead.
        let look = 9.0 + v * 0.55;
        let curv_ahead = track.frame_at(s + look * 1.4).curvature;
        let inside = (curv_ahead * 500.0).clamp(-1.0, 1.0) * hw * 0.55;
        // Keep right of centre where the oncoming traffic isn't.
        let mut target_lat = self.lane * hw * 0.4 + inside + self.dodge + 1.0 + self.line_err;

        // Temper: how close the action is, and how much the road invites it.
        let mut closeness: f32 = 0.0;
        for o in others.iter().filter(|o| o.is_solid()) {
            let d = track.delta_s(s, o.track_pos.s).abs();
            if d < 15.0 {
                closeness = closeness.max(0.4 * (1.0 - d / 15.0));
            }
        }
        let mut prey_near = false;
        let mut prey_d = 0.0;
        if let Some(p) = prey.filter(|p| p.is_solid() && me.is_riding()) {
            prey_d = track.delta_s(s, p.track_pos.s);
            closeness = closeness.max((1.0 - prey_d.abs() / 35.0).max(0.0));
            prey_near = (-30.0..45.0).contains(&prey_d) && p.forward_speed() > 12.0;
        }
        let curv_here = track.frame_at(s + 20.0).curvature.abs();
        let section = if hw > track.half_width + 1.0 {
            1.6 // the wide straight: room to fight
        } else if curv_here < 0.003 {
            1.25
        } else if curv_here > 0.012 {
            0.3 // a tight bend takes all its attention
        } else {
            1.0
        };
        self.stew(closeness, section, prey_near, dt);

        // Fighting: ride up alongside the player and hold station there.
        let hunt = prey
            .filter(|_| self.fighting() && prey_near)
            .map(|p| (prey_d, p));
        self.hunting = hunt.is_some();
        if let Some((_, p)) = hunt {
            let pl = p.track_pos.lateral;
            let mut side = (me.track_pos.lateral - pl).signum();
            if side == 0.0 {
                side = 1.0;
            }
            let gap = self.fight_gap();
            if (pl + side * gap).abs() > hw - 1.0 {
                side = -side;
            }
            target_lat = pl + side * gap;
        }
        // Swaying away from a blow, or barging into the foe.
        if let Some(f) = self.view.foe {
            let away = if f.across >= 0.0 { -1.0 } else { 1.0 };
            let right_lat = me.right().dot(track.frame_at(s).right).signum();
            if self.sway_t > 0.0 {
                target_lat = me.track_pos.lateral + away * right_lat * 1.6;
            } else if self.ram_t > 0.0 && f.along.abs() < 3.0 {
                target_lat = me.track_pos.lateral - away * right_lat * (f.across.abs() + 0.6);
            }
        }

        if me.track_pos.lateral.abs() > hw {
            target_lat = 0.0;
        }
        target_lat = target_lat.clamp(-hw + 1.2, hw - 1.2);

        // Road traffic: find the nearest car in our path and go round it on
        // the side we picked when we first saw it, or sit behind it.
        let mut follow_car: Option<f32> = None;
        self.avoiding = false;
        // A rider not reading the road far enough ahead reacts late.
        let horizon_car = (20.0 + v * 3.0) * (0.6 + 0.4 * self.attention);
        let lat_now = me.track_pos.lateral;
        let mut nearest = f32::MAX;
        let mut soonest = f32::MAX;
        let mut threat = None;
        for (ci, c) in cars.iter().enumerate() {
            let d = track.delta_s(s, c.s);
            let he = c.half_extents();
            if d < -he.y || d > horizon_car {
                continue;
            }
            // Already alongside and clear of it: we're getting past.
            if d < he.y + 1.0 && (c.lateral - lat_now).abs() > he.x + 0.5 {
                continue;
            }
            let closing = v - c.speed * c.dir;
            // Only what we'll reach within a few seconds matters.
            let ttc = if closing > 0.5 {
                (d - he.y - 1.0).max(0.0) / closing
            } else {
                f32::MAX
            };
            if ttc > 3.2 && d > he.y + 3.0 {
                continue;
            }
            // Where we'll be laterally when we get there.
            let then = lat_now + (target_lat - lat_now) * (d / look).clamp(0.0, 1.0);
            let reach = he.x + 1.5;
            let in_path = (c.lateral - then).abs() < reach
                || (c.lateral - lat_now).abs() < reach
                || (c.lateral - target_lat).abs() < reach;
            // The one we'll reach first, not the one nearest now.
            if in_path && ttc.min(d / v.max(5.0)) < soonest {
                soonest = ttc.min(d / v.max(5.0));
                nearest = d;
                threat = Some((ci, c));
            }
        }
        if let Some((ci, c)) = threat {
            let he = c.half_extents();
            let left = c.lateral - he.x - 1.3;
            let right = c.lateral + he.x + 1.3;
            // Open if nothing else will be there when we arrive.
            let t_arrive = nearest / v.max(5.0);
            let clear = |lat: f32| {
                lat.abs() < hw - 0.6
                    && !cars.iter().enumerate().any(|(oi, o)| {
                        let od = track.delta_s(s, o.s) + o.speed * o.dir * t_arrive;
                        oi != ci
                            && (od - nearest).abs() < o.half_extents().y + 10.0
                            && (o.lateral - lat).abs() < o.half_extents().x + 1.1
                    })
            };
            let lat_of = |sd: f32| if sd < 0.0 { left } else { right };
            // Our side of it needs no crossing in front; the far side only if
            // there's time to get across.
            let near_side = if lat_now < c.lateral { -1.0 } else { 1.0 };
            let ttc = (nearest - he.y).max(0.0) / (v - c.speed * c.dir).max(1.0);
            let side = match self.avoid {
                Some((i, sd)) if i == ci && clear(lat_of(sd)) => Some(sd),
                _ => {
                    if clear(lat_of(near_side)) {
                        Some(near_side)
                    } else if ttc > 1.6 && clear(lat_of(-near_side)) {
                        Some(-near_side)
                    } else if c.dir < 0.0 && lat_of(near_side).abs() < hw - 0.6 {
                        // Head-on: squeeze past on our side whatever's there.
                        Some(near_side)
                    } else {
                        None
                    }
                }
            };
            match side {
                Some(sd) => {
                    self.avoid = Some((ci, sd));
                    target_lat = if sd < 0.0 { left } else { right };
                    self.avoiding = true;
                    // Still lined up with it close in: slow while we get round.
                    let overlap = (c.lateral - lat_now).abs() < he.x + 0.7;
                    if overlap && nearest < 6.0 + v * 0.5 {
                        follow_car = Some(c.speed * c.dir + 6.0);
                    }
                }
                None => {
                    self.avoid = None;
                    follow_car = Some(c.speed * c.dir - 2.0);
                }
            }
        } else {
            self.avoid = None;
        }
        self.target_lat = target_lat;
        let max_yaw = (GRIP_ROAD * me.tuning.grip / v.max(1.0)).min(2.4);
        let want_yaw = if self.avoiding || self.hunting {
            // Close quarters: hold an exact lateral on the road. Follow the
            // road's own turn and close the lateral gap at a set rate.
            let f = track.frame_at(s + v * 0.15);
            let lat_vel = me.vel.dot(f.right);
            let err = target_lat - me.track_pos.lateral;
            let want_lat_vel = (err * 2.2).clamp(-8.0, 8.0);
            let offset = ((want_lat_vel + (want_lat_vel - lat_vel) * 0.6) / v.max(6.0))
                .clamp(-0.45, 0.45)
                .asin();
            let yaw_err = wrap_angle(f.heading() + offset - me.heading);
            v * f.curvature + yaw_err * 4.0
        } else {
            let tp = track.point_at(s + look, target_lat);
            let to = (Vec2::new(tp.x, tp.z) - me.pos2()).normalize_or_zero();
            // Full angle, so a rider spun round knows which way to turn back.
            let alpha = fwd
                .perp_dot(to)
                .atan2(fwd.dot(to))
                .clamp(-std::f32::consts::FRAC_PI_2, std::f32::consts::FRAC_PI_2);
            2.0 * alpha.sin() * v.max(6.0) / look
        };
        let steer = (want_yaw / max_yaw + self.steer_err).clamp(-1.0, 1.0);

        // Speed: the slowest of the corner limits ahead, reachable by braking.
        let nerve = if self.hunting {
            1.0
        } else {
            (0.93 + 0.07 * self.pace.min(1.0)) * (1.0 + 0.4 * self.form)
                + 0.03 * pushing as u8 as f32
        };
        let grip = GRIP_ROAD * me.tuning.grip * self.commitment * nerve;
        let horizon = (v * v / (2.0 * BRAKE_DECEL * 0.6) + 40.0).min(220.0);
        let mut target_v = f32::MAX;
        // Each corner it sizes up afresh, and sometimes gets wrong: too
        // hot (it brakes late and runs wide) or too timid.
        let sloppy = 1.0 - self.skill;
        if !self.in_corner && curv_ahead.abs() > 0.006 {
            self.in_corner = true;
            self.corner_err = self.gauss() * (0.015 + 0.05 * sloppy);
            let risk = if self.push_t > 0.0 { 2.0 } else { 1.0 };
            if self.rng.next_f32() < (0.02 + 0.16 * sloppy) * risk {
                self.corner_err += self.uniform(0.04, 0.12);
            }
        } else if self.in_corner && curv_ahead.abs() < 0.003 {
            self.in_corner = false;
            self.corner_err = 0.0;
        }
        let judge = if self.hunting { 0.0 } else { self.corner_err };
        let mut d = 0.0;
        while d <= horizon {
            let k = track.frame_at(s + d).curvature.abs().max(1e-4);
            let v_corner = (grip / k).sqrt() * (1.0 + judge);
            let v_here = (v_corner * v_corner + 2.0 * BRAKE_DECEL * 0.6 * d).sqrt();
            target_v = target_v.min(v_here);
            d += 6.0;
        }
        // Cruising rivals hold off their top speed; hunters never do.
        if !self.hunting {
            target_v =
                target_v.min(TOP_SPEED * me.tuning.top_speed * self.pace * (1.0 + self.form));
        }
        // Now and then a rival brakes too early into a corner.
        if self.fumble_t <= 0.0
            && !self.hunting
            && curv_ahead.abs() > 0.012
            && v > 25.0
            && self.rng.next_f32() < 0.0002 + 0.0008 * sloppy
        {
            self.fumble_t = 0.7;
        }
        if self.fumble_t > 0.0 {
            target_v = target_v.min(v * 0.8);
        }
        if let Some(fv) = follow_car {
            target_v = target_v.min(fv.max(0.0));
        }
        // Facing the wrong way after a spin: slow right down and turn back.
        let road = track.frame_at(s);
        if fwd.dot(road.fwd) < 0.4 {
            target_v = target_v.min(10.0);
        }
        // Hunting: match the player's speed alongside.
        let mut chase = false;
        if let Some((d, p)) = hunt {
            let pv = p.forward_speed();
            if d < 3.0 {
                target_v = target_v.min((pv + d * 1.2).max(pv - 5.0));
            } else if d > 6.0 {
                chase = true;
            }
        }
        // Running out of grip on the current line: scrub speed now.
        let overload = want_yaw.abs() / max_yaw;
        if overload > 0.92 && v > 14.0 {
            target_v = target_v.min(v - 4.0 * (overload - 0.9).min(1.0) * 10.0);
        }
        let (throttle, brake) = if v > target_v + 1.5 {
            (0.0, ((v - target_v) / 6.0).clamp(0.3, 1.0))
        } else if v > target_v {
            (0.2, 0.0)
        } else {
            (1.0, 0.0)
        };

        // Boost on straights when the meter is healthy.
        self.boost_timer = (self.boost_timer - dt).max(0.0);
        if self.boost_timer <= 0.0
            && me.boost > 0.6
            && curv_ahead.abs() < 0.004
            && target_v > v + 15.0
            && roll < 0.02
        {
            self.boost_timer = 2.5;
        }
        // Pushing up behind a bike on a straight: slingshot past it.
        if self.boost_timer <= 0.0
            && pushing
            && (3.0..40.0).contains(&ahead)
            && me.boost > 0.3
            && curv_ahead.abs() < 0.004
            && self.rng.next_f32() < 1.5 * dt
        {
            self.boost_timer = self.uniform(1.2, 3.0);
        }
        // Chasing the player down: burn the boost to close the gap.
        let boost = (self.boost_timer > 0.0 || (chase && me.boost > 0.15)) && throttle > 0.9;

        let (attack, kick, feint, block) = self.fight(alongside.is_some() && !ahead_slow, dt);

        Controls {
            throttle,
            brake,
            steer,
            boost,
            attack,
            kick,
            feint,
            block,
        }
    }

    /// The lateral gap it holds beside the player while fighting: its
    /// style's, give or take, a weapon's reach, and further off when hurt.
    fn fight_gap(&self) -> f32 {
        let h = self.style.habits();
        let mut gap = if self.style == Style::Slasher || self.view.armed {
            h.gap.max(self.view.punch_reach - 0.55)
        } else {
            h.gap
        };
        if self.view.balance < 35.0 {
            gap += 1.6;
        }
        (gap + self.gap_err * 0.5).clamp(1.0, 4.2)
    }

    /// One tick of close-quarters fighting: react to what's coming, and
    /// now and then (not every tick) weigh up what to throw.
    /// Returns (punch, kick, feint, guard).
    fn fight(&mut self, beside: bool, dt: f32) -> (bool, bool, bool, bool) {
        #[cfg(test)]
        if self.passive {
            return (false, false, false, false);
        }
        self.think_t -= dt;
        self.sway_t = (self.sway_t - dt).max(0.0);
        self.ram_t = (self.ram_t - dt).max(0.0);
        if self.guard_in >= 0.0 {
            self.guard_in -= dt;
            if self.guard_in < 0.0 {
                self.guard_hold = self.uniform(0.35, 0.8);
            }
        }
        self.guard_hold = (self.guard_hold - dt).max(0.0);
        let view = self.view;
        let h = self.style.habits();
        // Hurt: it backs off, and may give up the fight altogether.
        if view.balance < 35.0 && self.fighting() && self.rng.next_f32() < 0.3 * dt {
            self.end_fight();
        }
        let Some(foe) = view.foe else {
            return (false, false, false, self.guard_hold > 0.0);
        };

        // A wind-up coming its way: guard (with a hand-timed delay, so it
        // sometimes parries and sometimes is late), sway out of reach, or
        // take it and swing back. Decided once per swing.
        if let Some(t_land) = foe.incoming {
            if foe.swing_no != self.seen_swing {
                self.seen_swing = foe.swing_no;
                let p_guard = (h.guard * self.guard_skill).min(0.95);
                let r = self.rng.next_f32();
                if r < p_guard {
                    // Better riders time it tighter.
                    let early = self.uniform(0.02, 0.5 - 0.25 * self.skill);
                    // It can't move before it has seen the wind-up: a quick
                    // jab often beats its hands, a slow club rarely does.
                    let react = self.uniform(0.07, 0.3 - 0.13 * self.skill);
                    self.guard_in = (t_land - early).max(react);
                } else if r < p_guard + h.sway {
                    self.sway_t = self.uniform(0.35, 0.7);
                }
            }
        }

        if self.think_t > 0.0 || !beside || !view.can_strike || self.guard_hold > 0.0 {
            return (false, false, false, self.guard_hold > 0.0);
        }
        self.think_t = self.uniform(h.think.0, h.think.1);

        // How much it wants to fight at all right now.
        let want = if self.hunting {
            1.0
        } else {
            0.006 * self.aggression + self.temper * self.temper
        };
        let lat = foe.across.abs();
        let along_ok = foe.along.abs() < 1.6;
        let punch_ok = along_ok && (0.3..view.punch_reach).contains(&lat);
        let kick_ok = along_ok && (0.3..view.kick_reach).contains(&lat);
        let mut w_punch = if punch_ok { h.punch } else { 0.0 };
        let mut w_kick = if kick_ok { h.kick } else { 0.0 };
        let mut w_feint = if punch_ok { h.feint } else { 0.0 };
        let mut w_ram = if foe.along.abs() < 2.5 && lat < 3.5 {
            h.ram
        } else {
            0.0
        };
        // A guard up: punches bounce, a kick breaks it, a feint baits it.
        if foe.guarding {
            w_punch *= 0.15;
            w_kick *= 2.5;
            w_feint *= 2.0;
            w_ram *= 1.5;
        }
        // Wide open after a swing: go for it.
        if foe.open {
            w_punch *= h.punish;
            w_kick *= h.punish * 0.7;
            w_feint = 0.0;
        }
        // Nearly down: finish it.
        if foe.balance < 30.0 {
            w_punch *= 1.6;
            w_kick *= 1.6;
        }
        // Hurt itself: cagey.
        if view.balance < 35.0 {
            w_punch *= 0.4;
            w_kick *= 0.3;
            w_ram *= 0.3;
        }
        let total_attack = (w_punch + w_kick + w_feint + w_ram) * want;
        let total = total_attack + h.patience;
        let mut r = self.rng.next_f32() * total;
        let mut pick = |w: f32| {
            let hit = r < w * want;
            r -= w * want;
            hit
        };
        if pick(w_punch) {
            self.temper = (self.temper - 0.03).max(0.0);
            return (true, false, false, false);
        }
        if pick(w_kick) {
            self.temper = (self.temper - 0.04).max(0.0);
            return (false, true, false, false);
        }
        if pick(w_feint) {
            return (false, false, true, false);
        }
        if pick(w_ram) {
            self.ram_t = self.uniform(0.35, 0.8);
        }
        (false, false, false, false)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bike::Tuning;
    use crate::tracks::catalog;

    const DT: f32 = 1.0 / 120.0;

    fn roll(k: usize) -> f32 {
        (k as f32 * 0.618_034).fract()
    }

    /// Strikes a rival with its temper held at `temper` throws in `secs`
    /// at a bike riding alongside it (not the player).
    fn strikes(temper: f32, secs: f32) -> usize {
        let track = Track::build(catalog()[0]);
        let me = Bike::new(&track, 60.0, 1.0, Tuning::default());
        let other = Bike::new(&track, 60.0, -0.4, Tuning::default());
        let mut r = Rival::new(0.0, 0.9, 0.8);
        let mut n = 0;
        for k in 0..(secs / DT) as usize {
            r.temper = temper;
            r.view.foe = Some(Foe {
                is_player: false,
                along: 0.0,
                across: -1.4,
                swing_no: 0,
                incoming: None,
                guarding: false,
                open: false,
                balance: 100.0,
            });
            let c = r.drive(&me, &[&other], &[], None, &track, DT, roll(k));
            n += (c.attack || c.kick) as usize;
        }
        n
    }

    #[test]
    fn a_cool_rival_rarely_swings_and_a_hot_one_often_does() {
        let cool = strikes(0.0, 100.0);
        let hot = strikes(1.0, 100.0);
        assert!(cool <= 6, "cool: {cool} strikes");
        assert!(hot >= 20, "hot: {hot} strikes");
    }

    /// A rival riding beside a moving player on Golden Coast's start
    /// straight for `secs`: the times (s) each fight started and ended.
    fn fights(seed: u64, secs: f32) -> Vec<(f32, f32)> {
        let track = Track::build(catalog()[0]);
        let mut me = Bike::new(&track, 300.0, 3.0, Tuning::default());
        let mut player = Bike::new(&track, 304.0, 0.0, Tuning::default());
        me.vel = me.fwd() * 30.0;
        player.vel = player.fwd() * 30.0;
        let mut r = Rival::new(0.0, 0.9, 0.6);
        r.seed(seed);
        let mut out = Vec::new();
        let mut start = None;
        for k in 0..(secs / DT) as usize {
            r.drive(&me, &[&player], &[], Some(&player), &track, DT, roll(k));
            let t = k as f32 * DT;
            match (r.fighting(), start) {
                (true, None) => start = Some(t),
                (false, Some(t0)) => {
                    out.push((t0, t));
                    start = None;
                }
                _ => {}
            }
        }
        out
    }

    #[test]
    fn fights_flare_up_and_die_down_differently_each_time() {
        let runs: Vec<_> = (1..=6).map(|seed| fights(seed, 400.0)).collect();
        for f in &runs {
            assert!(f.len() >= 2, "only {} fights in 400 s: {f:?}", f.len());
        }
        // Nothing on a timer: when the first fight starts, how long fights
        // last and how long the calm between them runs all vary.
        let first: Vec<f32> = runs.iter().map(|f| f[0].0).collect();
        let spread = |v: &[f32]| {
            v.iter().cloned().fold(f32::MIN, f32::max) - v.iter().cloned().fold(f32::MAX, f32::min)
        };
        assert!(spread(&first) > 5.0, "first fights at {first:?}");
        let lengths: Vec<f32> = runs.iter().flatten().map(|(a, b)| b - a).collect();
        assert!(spread(&lengths) > 5.0, "fight lengths {lengths:?}");
        let gaps: Vec<f32> = runs
            .iter()
            .flat_map(|f| f.windows(2).map(|w| w[1].0 - w[0].1))
            .collect();
        assert!(spread(&gaps) > 5.0, "calm spells {gaps:?}");
    }

    #[test]
    fn a_rival_left_alone_stays_cool() {
        let track = Track::build(catalog()[0]);
        let me = Bike::new(&track, 60.0, 1.0, Tuning::default());
        let mut r = Rival::new(0.0, 0.9, 1.0);
        r.brawler = true;
        for k in 0..(120.0 / DT) as usize {
            r.drive(&me, &[], &[], None, &track, DT, roll(k));
            assert!(!r.fighting());
        }
        assert!(r.temper < 0.05, "temper {}", r.temper);
    }

    #[test]
    fn provoking_a_rival_winds_it_up() {
        let mut r = Rival::new(0.0, 0.9, 0.5);
        r.provoke(0.4, 0.0);
        assert!(r.temper > 0.2 && !r.fighting());
        r.provoke(0.1, 1.0);
        assert!(r.fighting());
        // Still cooling off from a fight: it won't turn on you straight away.
        r.end_fight();
        r.provoke(0.1, 1.0);
        assert!(!r.fighting() && r.cool_t > 0.0);
    }

    #[test]
    fn rivals_drift_between_cruising_and_pushing() {
        let track = Track::build(catalog()[0]);
        let me = Bike::new(&track, 60.0, 1.0, Tuning::default());
        let mut r = Rival::new(0.0, 0.9, 0.5);
        let (mut lo, mut hi) = (f32::MAX, f32::MIN);
        for k in 0..(90.0 / DT) as usize {
            r.drive(&me, &[], &[], None, &track, DT, roll(k));
            lo = lo.min(r.pace);
            hi = hi.max(r.pace);
        }
        assert!(lo >= PACE_MIN - 1e-3 && hi <= PACE_MAX + 1e-3);
        assert!(hi - lo > 0.06, "pace only ranged {lo:.3}..{hi:.3}");
    }
}
