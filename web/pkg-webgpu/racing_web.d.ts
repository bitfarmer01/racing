/* tslint:disable */
/* eslint-disable */

export class Game {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    adapter(): string;
    /**
     * Background demo: the player bike drives itself.
     */
    attract(): void;
    backend(): string;
    /**
     * Every bike as x,z pairs, player first.
     */
    bike_points(): Float32Array;
    /**
     * Creates the GPU context on `canvas` (sized by the caller) and
     * loads `slug` in attract mode.
     */
    static boot(canvas: HTMLCanvasElement, slug: string): Promise<Game>;
    cycle_camera(): number;
    /**
     * Advances `dt` seconds of play and draws. Returns the cues raised
     * (layout in [`pack_cues`]).
     */
    frame(dt: number, throttle: number, brake: number, steer: number, analog_steer: boolean, boost: boolean, attack: boolean, kick: boolean, block: boolean): Float32Array;
    /**
     * The best lap on record, to store: 0 the opening lap, 1 a flying
     * one. Empty if there is none.
     */
    ghost(kind: number): Float32Array;
    /**
     * The ghost as an x,z pair for the minimap, or empty.
     */
    ghost_point(): Float32Array;
    hdr_format(): string;
    /**
     * Rivals within earshot (layout in `export::heard`).
     */
    heard(): Float32Array;
    /**
     * HUD snapshot; layout in `pack_hud`.
     */
    hud(): Float32Array;
    /**
     * A racer's name by bike index (cues carry indices).
     */
    racer_name(i: number): string;
    /**
     * The canvas backing store changed size.
     */
    resize(w: number, h: number): void;
    /**
     * Ink outlines and impact frames on or off (impact frames are off
     * for players who ask for reduced motion).
     */
    set_effects(ink: boolean, flashes: boolean): void;
    /**
     * Loads a stored best lap for this circuit to race against, after
     * `start_race`. False if it is damaged or no longer fits.
     */
    set_ghost(data: Float32Array | number[]): boolean;
    set_paused(paused: boolean): void;
    /**
     * Internal render resolution as a fraction of the canvas (0.35..1).
     */
    set_render_scale(s: number): void;
    /**
     * Loads `slug` (if different) as an attract-mode demo.
     */
    show(slug: string): void;
    /**
     * Shows or hides the ghost and the time against it.
     */
    show_ghost(on: boolean): void;
    /**
     * Standings as `name|time|finished` lines, leader first.
     */
    standings(): string;
    /**
     * Starts a race the player drives, on `slug`, at `difficulty`
     * (`easy`, `normal` or `hard`; anything else is normal), on a bike
     * with garage upgrades `engine`, `handling` and `armour` (0..=3).
     */
    start_race(slug: string, difficulty: string, engine: number, handling: number, armour: number): void;
    /**
     * Draw calls, triangles and visible props in the last frame.
     */
    stats(): Float32Array;
    /**
     * Current track's slug.
     */
    track(): string;
    /**
     * Centreline as x,z pairs for the minimap.
     */
    track_outline(): Float32Array;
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
    readonly __wbg_game_free: (a: number, b: number) => void;
    readonly backend_name: () => [number, number];
    readonly game_adapter: (a: number) => [number, number];
    readonly game_attract: (a: number) => void;
    readonly game_backend: (a: number) => [number, number];
    readonly game_bike_points: (a: number) => [number, number];
    readonly game_boot: (a: any, b: number, c: number) => any;
    readonly game_cycle_camera: (a: number) => number;
    readonly game_frame: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number, i: number, j: number) => [number, number];
    readonly game_ghost: (a: number, b: number) => [number, number];
    readonly game_ghost_point: (a: number) => [number, number];
    readonly game_hdr_format: (a: number) => [number, number];
    readonly game_heard: (a: number) => [number, number];
    readonly game_hud: (a: number) => [number, number];
    readonly game_racer_name: (a: number, b: number) => [number, number];
    readonly game_resize: (a: number, b: number, c: number) => void;
    readonly game_set_effects: (a: number, b: number, c: number) => void;
    readonly game_set_ghost: (a: number, b: number, c: number) => number;
    readonly game_set_paused: (a: number, b: number) => void;
    readonly game_set_render_scale: (a: number, b: number) => void;
    readonly game_show: (a: number, b: number, c: number) => void;
    readonly game_show_ghost: (a: number, b: number) => void;
    readonly game_standings: (a: number) => [number, number];
    readonly game_start_race: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => void;
    readonly game_stats: (a: number) => [number, number];
    readonly game_track: (a: number) => [number, number];
    readonly game_track_outline: (a: number) => [number, number];
    readonly start: () => void;
    readonly style_css: (a: number, b: number) => [number, number];
    readonly track_list: () => [number, number];
    readonly wasm_bindgen_c56e9cce34d01716___convert__closures_____invoke___js_sys_c0f345517363ad9c___Function_fn_wasm_bindgen_c56e9cce34d01716___JsValue_____wasm_bindgen_c56e9cce34d01716___sys__Undefined___js_sys_c0f345517363ad9c___Function_fn_wasm_bindgen_c56e9cce34d01716___JsValue_____wasm_bindgen_c56e9cce34d01716___sys__Undefined_______true_: (a: number, b: number, c: any, d: any) => void;
    readonly wasm_bindgen_c56e9cce34d01716___convert__closures_____invoke___wasm_bindgen_c56e9cce34d01716___JsValue__core_6a51abefd5362b2___result__Result_____wasm_bindgen_c56e9cce34d01716___JsError___true_: (a: number, b: number, c: any) => [number, number];
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __wbindgen_exn_store: (a: number) => void;
    readonly __externref_table_alloc: () => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_destroy_closure: (a: number, b: number) => void;
    readonly __externref_table_dealloc: (a: number) => void;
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
