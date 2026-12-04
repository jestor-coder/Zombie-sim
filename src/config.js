// Set USE_BLOB_SURVIVORS = false & add high-res .glb files to models/ to swap jelly blobs for 3D characters!
const USE_BLOB_SURVIVORS = true;

// === AI_RATE_LIMITER_CONFIG ===
const AI_MAX_CALLS_PER_MIN = 8;
const AI_MIN_GAP_MS = 6000;
const AI_DEFAULT_COOLDOWN_SEC = 20;
const AI_INTERRUPT_COOLDOWN_MS = 10000;

// Per-survivor AI model map (keys are NEVER stored here — always read from localStorage!)
const SURVIVOR_AI_MODELS = {
  Rex:  'gemini-flash-lite-latest',
  Maya: 'gemini-flash-lite-latest',
  Cole: 'gemini-flash-lite-latest'
};
const FALLBACK_AI_MODELS = ['gemini-flash-lite-latest', 'gemini-3.5-flash-lite', 'gemini-flash-latest'];

// === MODELS_CLEANUP === (Removed missing weapon_rifle & building_* entries to eliminate console 404s)
const MODELS = {
  // Optional high-res survivor models (used when USE_BLOB_SURVIVORS = false)
  survivor1:    '',
  survivor2:    '',
  survivor3:    '',
  // Quaternius "Zombie Apocalypse Kit" (glTF/GLB — zombies only; survivors are procedural jelly blobs)
  zombie1:      'models/zombie_shambler.glb',
  zombie2:      'models/zombie_crawler.glb',
  zombie3:      'models/zombie_brute.glb',
  zombie4:      'models/zombie_fast.glb',

  // KayKit "City Builder Bits" (glTF/GLB)
  car1:         'models/car_sedan.glb',
  car2:         'models/car_hatchback.glb',
  car3:         'models/car_taxi.glb',
  car4:         'models/car_pickup.glb',
  dumpster:     'models/prop_dumpster.glb',
  trashcan:     'models/prop_trashcan.glb',
  barrier:      'models/prop_barrier.glb',
  bench:        'models/prop_bench.glb',
  streetlamp:   'models/prop_streetlamp.glb',
  watertank:    'models/prop_watertank.glb',

  // Kenney "City Kit" trees & fences (glTF/GLB)
  tree1:        'models/tree_round.glb',
  tree2:        'models/tree_pine.glb',
  fence:        'models/prop_fence.glb'
};

// === CONFIG & RNG ===
const params = new URLSearchParams(window.location.search);
const SEED = Math.max(1, parseInt(params.get('seed') || '1', 10) || 1);
const HIGH_QUALITY = (params.get('q') || '').toLowerCase() === 'high';
const OUTLINES_ON = (params.get('outlines') || '1') !== '0';
const DEBUG_MODE = (params.get('debug') || '') === '1';
// === FIX_11_START_HOUR_PARAM ===
const _hourParam = params.has('hour') ? parseFloat(params.get('hour')) : NaN;
const START_HOUR = Number.isFinite(_hourParam) ? Math.max(0, Math.min(23.99, _hourParam)) : 8;
const _dayParam = params.has('day') ? parseInt(params.get('day'), 10) : NaN;
const START_DAY = Number.isFinite(_dayParam) && _dayParam >= 1 ? Math.min(365, _dayParam) : 1;

const MAP_SIZE = 160;
const HALF_MAP = MAP_SIZE / 2;
const FIXED_DT = 1 / 30;
// 1 game day = 240 real seconds (4 minutes) -> 360 game seconds per real second
const GAME_SECONDS_PER_REAL_SEC = 360;
const MAX_ZOMBIES = HIGH_QUALITY ? 74 : 56;

function createRng(seedValue) {
  let a = seedValue >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rng = createRng(SEED);
const randInt = (min, max) => Math.floor(rng() * (max - min + 1)) + min;
const pick = (arr) => arr[Math.floor(rng() * arr.length)];
const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

function tileToWorld(tx, tz) {
  return { x: tx - HALF_MAP + 0.5, z: tz - HALF_MAP + 0.5 };
}
function worldToTile(x, z) {
  return {
    tx: Math.max(0, Math.min(MAP_SIZE - 1, Math.floor(x + HALF_MAP))),
    tz: Math.max(0, Math.min(MAP_SIZE - 1, Math.floor(z + HALF_MAP)))
  };
}

export {
  AI_DEFAULT_COOLDOWN_SEC, AI_INTERRUPT_COOLDOWN_MS, AI_MAX_CALLS_PER_MIN, AI_MIN_GAP_MS,
  DEBUG_MODE, FALLBACK_AI_MODELS, FIXED_DT, GAME_SECONDS_PER_REAL_SEC,
  HALF_MAP, HIGH_QUALITY, MAP_SIZE, MAX_ZOMBIES, MODELS, OUTLINES_ON,
  SEED, START_DAY, START_HOUR, SURVIVOR_AI_MODELS, USE_BLOB_SURVIVORS,
  clamp, pick, randInt, rng, tileToWorld, worldToTile
};
