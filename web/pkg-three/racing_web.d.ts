/* tslint:disable */
/* eslint-disable */

export class Sim {
    free(): void;
    [Symbol.dispose](): void;
    bike_points(): Float32Array;
    cycle_camera(): number;
    /**
     * Riders on the ground (layout in `export::falls`).
     */
    falls(): Float32Array;
    /**
     * Advances `dt` seconds of play. Returns cues (layout in [`pack_cues`]).
     */
    frame(dt: number, throttle: number, brake: number, steer: number, analog_steer: boolean, boost: boolean, attack: boolean, kick: boolean, block: boolean): Float32Array;
    /**
     * What to draw this frame (layout in `export::pack_frame`).
     */
    frame_state(): Float32Array;
    /**
     * The best lap on record, to store: 0 the opening lap, 1 a flying
     * one. Empty if there is none.
     */
    ghost(kind: number): Float32Array;
    /**
     * The ghost as an x,z pair for the minimap, or empty.
     */
    ghost_point(): Float32Array;
    /**
     * Rivals within earshot (layout in `export::heard`).
     */
    heard(): Float32Array;
    hud(): Float32Array;
    /**
     * Loads `slug` (or the first track) in attract mode.
     */
    constructor(slug: string);
    racer_name(i: number): string;
    /**
     * Loads a stored best lap for this circuit to race against, after
     * `start_race`. False if it is damaged or no longer fits.
     */
    set_ghost(data: Float32Array | number[]): boolean;
    set_paused(paused: boolean): void;
    show(slug: string): void;
    /**
     * Shows or hides the ghost and the time against it.
     */
    show_ghost(on: boolean): void;
    standings(): string;
    start_race(slug: string, difficulty: string, engine: number, handling: number, armour: number): void;
    track(): string;
    track_outline(): Float32Array;
    /**
     * The static world, in one go: call once per `world_version`.
     */
    world(): WorldData;
    world_version(): number;
}

/**
 * The static world for one circuit (see `export`).
 */
export class WorldData {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    get attrs(): Uint8Array;
    set attrs(value: Uint8Array | number[]);
    get indices(): Uint32Array;
    set indices(value: Uint32Array | number[]);
    get props(): Float32Array;
    set props(value: Float32Array | number[]);
    get ranges(): Uint32Array;
    set ranges(value: Uint32Array | number[]);
    get samples(): Float32Array;
    set samples(value: Float32Array | number[]);
    get theme(): Float32Array;
    set theme(value: Float32Array | number[]);
    get vertices(): Float32Array;
    set vertices(value: Float32Array | number[]);
}

/**
 * Which GPU backend this bundle was built for.
 */
export function backend_name(): string;

export function start(): void;

/**
 * The design system's CSS custom properties for a track (`--ink`, `--hot`,
 * `--accent` and the rest), so the HTML HUD wears the same palette as the
 * scene. Unknown slugs get the first track's.
 */
export function style_css(slug: string): string;

/**
 * The track list as `slug|name|laps|blurb` lines, for the track picker.
 */
export function track_list(): string;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_get_worlddata_attrs: (a: number) => [number, number];
    readonly __wbg_get_worlddata_indices: (a: number) => [number, number];
    readonly __wbg_get_worlddata_props: (a: number) => [number, number];
    readonly __wbg_get_worlddata_ranges: (a: number) => [number, number];
    readonly __wbg_get_worlddata_samples: (a: number) => [number, number];
    readonly __wbg_get_worlddata_theme: (a: number) => [number, number];
    readonly __wbg_get_worlddata_vertices: (a: number) => [number, number];
    readonly __wbg_set_worlddata_attrs: (a: number, b: number, c: number) => void;
    readonly __wbg_set_worlddata_indices: (a: number, b: number, c: number) => void;
    readonly __wbg_set_worlddata_props: (a: number, b: number, c: number) => void;
    readonly __wbg_set_worlddata_ranges: (a: number, b: number, c: number) => void;
    readonly __wbg_set_worlddata_samples: (a: number, b: number, c: number) => void;
    readonly __wbg_set_worlddata_theme: (a: number, b: number, c: number) => void;
    readonly __wbg_set_worlddata_vertices: (a: number, b: number, c: number) => void;
    readonly __wbg_sim_free: (a: number, b: number) => void;
    readonly __wbg_worlddata_free: (a: number, b: number) => void;
    readonly backend_name: () => [number, number];
    readonly sim_bike_points: (a: number) => [number, number];
    readonly sim_cycle_camera: (a: number) => number;
    readonly sim_falls: (a: number) => [number, number];
    readonly sim_frame: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number) => [number, number];
    readonly sim_frame_state: (a: number) => [number, number];
    readonly sim_ghost: (a: number, b: number) => [number, number];
    readonly sim_ghost_point: (a: number) => [number, number];
    readonly sim_heard: (a: number) => [number, number];
    readonly sim_hud: (a: number) => [number, number];
    readonly sim_new: (a: number, b: number) => number;
    readonly sim_racer_name: (a: number, b: number) => [number, number];
    readonly sim_set_ghost: (a: number, b: number, c: number) => number;
    readonly sim_set_paused: (a: number, b: number) => void;
    readonly sim_show: (a: number, b: number, c: number) => void;
    readonly sim_show_ghost: (a: number, b: number) => void;
    readonly sim_standings: (a: number) => [number, number];
    readonly sim_start_race: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => void;
    readonly sim_track: (a: number) => [number, number];
    readonly sim_track_outline: (a: number) => [number, number];
    readonly sim_world: (a: number) => number;
    readonly sim_world_version: (a: number) => number;
    readonly start: () => void;
    readonly style_css: (a: number, b: number) => [number, number];
    readonly track_list: () => [number, number];
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
