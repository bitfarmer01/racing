// Layout of the number arrays the wasm simulation hands the renderer.
// Pinned against crates/web/src/export.rs by a Rust test.

export const FRAME_HEADER = 20;
export const BIKE_STRIDE = 44;
export const PARTICLE_STRIDE = 13;
export const VERTEX_STRIDE = 8;
export const PROP_STRIDE = 8;
export const TUFT_STRIDE = 5;
export const SAMPLE_STRIDE = 10;

// Frame header slots.
export const F = {
  CAM_POS: 0, CAM_TARGET: 3, CAM_UP: 6, FOV: 9, NEAR: 10, TIME: 11, IMPACT: 12, BOOST: 13,
  START_LIGHTS: 14, FOCUS: 15, N_BIKES: 18, N_PARTICLES: 19,
};

// Offsets inside one bike's block.
export const B = {
  MODEL: 0, PAINT: 16, LEATHERS: 19, GHOST: 22, BRAKE: 23, FRONT_SPIN: 24, REAR_SPIN: 25,
  STEER: 26, PUNCH: 27, RIDER_OFFSET: 28, RIDER_SPIN: 31, HANG: 32, TUCK: 33, SUSP_FRONT: 34,
  SUSP_REAR: 35, KICK: 36, BLOCK: 37, WEAPON: 38, WEAPON_HAND: 39, GROUND_Y: 40, CONTACT: 41,
  SPEED: 42, BOOSTING: 43,
};

// Theme slots (export::theme).
export const T = {
  LANDFORM: 0, SUN_ELEVATION: 1, SUN_AZIMUTH: 2, SUN_COLOR: 3, SKY_ZENITH: 6, SKY_HORIZON: 9,
  GROUND_BOUNCE: 12, FOG: 15, CLOUDS: 16, EXPOSURE: 17, WATER_LEVEL: 18, WATER_COLOR: 19,
  GRASS: 22, GRASS_DRY: 25, ROCK: 28, SAND: 31, SNOW_LINE: 34, TREE_DENSITY: 35, LAMPS: 36,
  GRADE: 37, LENGTH: 40, HALF_WIDTH: 41, LAMP_SPACING: 42, SEED: 43,
};

// Prop variants (export::prop_code).
export const PROP = {
  PINE: 0, BROADLEAF: 1, PALM: 2, CACTUS: 3, ROCK: 4, LAMP: 5, GRANDSTAND: 6, GANTRY: 7, MARSHAL: 8,
  CYPRESS: 9, STONE_PINE: 10, BUSH: 11, AGAVE: 12, BOARD: 13, CHEVRON: 14, DISTANCE: 15, BILLBOARD: 16,
  HOUSE: 17, SHOP: 18, POLE: 19, ARCH: 20, CROWD: 21, TYRES: 22, MARKER: 23, FENCE: 24, RAIL: 25,
  LANDMARK: 26, BOAT: 27,
};

// World material kinds (render::mesh::kind).
export const KIND = {
  PLAIN: 0, TERRAIN: 1, ROAD: 2, KERB: 3, FOLIAGE: 4, WATER: 5, EMISSIVE: 6, BARRIER: 10,
};
