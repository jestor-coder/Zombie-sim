// Set USE_BLOB_SURVIVORS = false & add high-res .glb files to models/ to swap jelly blobs for 3D characters!
const USE_BLOB_SURVIVORS = true;

// === MULTI_AI_PROVIDERS === (Zero keys stored here — all keys live strictly in phone localStorage!)
const AI_PROVIDERS = {
  gemini: {
    id: 'gemini',
    label: 'Google Gemini (Free tier)',
    short: 'GEM',
    defaultModel: 'gemini-flash-lite-latest',
    fallbackModels: ['gemini-flash-lite-latest', 'gemini-3.5-flash-lite', 'gemini-flash-latest']
  },
  groq: {
    id: 'groq',
    label: 'Groq (Free & Fast gpt-oss)',
    short: 'GRQ',
    defaultModel: 'openai/gpt-oss-120b',
    endpoint: 'https://api.groq.com/openai/v1/chat/completions',
    fallbackModels: ['openai/gpt-oss-120b', 'openai/gpt-oss-20b']
  },
  openrouter: {
    id: 'openrouter',
    label: 'OpenRouter (Claude/Grok/DeepSeek/Free)',
    short: 'OR',
    defaultModel: 'meta-llama/llama-3.3-70b-instruct:free',
    endpoint: 'https://openrouter.ai/api/v1/chat/completions',
    fallbackModels: ['meta-llama/llama-3.3-70b-instruct:free', 'google/gemini-2.5-flash']
  },
  openai: {
    id: 'openai',
    label: 'OpenAI (GPT)',
    short: 'GPT',
    defaultModel: 'gpt-4o-mini',
    endpoint: 'https://api.openai.com/v1/chat/completions',
    fallbackModels: ['gpt-4o-mini']
  },
  xai: {
    id: 'xai',
    label: 'xAI (Grok)',
    short: 'GRK',
    defaultModel: 'grok-3-mini',
    endpoint: 'https://api.x.ai/v1/chat/completions',
    fallbackModels: ['grok-3-mini']
  },
  deepseek: {
    id: 'deepseek',
    label: 'DeepSeek',
    short: 'DSK',
    defaultModel: 'deepseek-chat',
    endpoint: 'https://api.deepseek.com/v1/chat/completions',
    fallbackModels: ['deepseek-chat']
  }
};

// === AI_RATE_LIMITER_CONFIG === (Applied per provider so mixing Gemini + Groq + OpenRouter multiplies speed!)
const AI_MAX_CALLS_PER_MIN = 8;
const AI_MIN_GAP_MS = 6000;
const AI_DEFAULT_COOLDOWN_SEC = 20;
const AI_INTERRUPT_COOLDOWN_MS = 10000;

// Default per-survivor model hints (overridden anytime in the 🔑 AI modal!)
const SURVIVOR_AI_MODELS = {
  Rex:  'gemini-flash-lite-latest',
  Maya: 'gemini-flash-lite-latest',
  Cole: 'gemini-flash-lite-latest'
};
const FALLBACK_AI_MODELS = ['gemini-flash-lite-latest', 'gemini-3.5-flash-lite', 'gemini-flash-latest'];

// === MODELS_CLEANUP ===
const MODELS = {
  survivor1:    '',
  survivor2:    '',
  survivor3:    '',
  zombie1:      'models/zombie_shambler.glb',
  zombie2:      'models/zombie_crawler.glb',
  zombie3:      'models/zombie_brute.glb',
  zombie4:      'models/zombie_fast.glb',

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
const _hourParam = params.has('hour') ? parseFloat(params.get('hour')) : NaN;
const START_HOUR = Number.isFinite(_hourParam) ? Math.max(0, Math.min(23.99, _hourParam)) : 8;
const _dayParam = params.has('day') ? parseInt(params.get('day'), 10) : NaN;
const START_DAY = Number.isFinite(_dayParam) && _dayParam >= 1 ? Math.min(365, _dayParam) : 1;

const MAP_SIZE = 160;
const HALF_MAP = MAP_SIZE / 2;
const FIXED_DT = 1 / 30;
const GAME_SECONDS_PER_REAL_SEC = 360;
const MAX_ZOMBIES = HIGH_QUALITY ? 90 : 68;

// === FIX_V0910_1_SPAWN_AND_DAWN_CLEANUP === (Tunable spawn pressure, RAID cadence & dawn cleanup knobs!)
const DAWN_HOUR = 6.0;
const RAID_EVERY_N_NIGHTS = 4;
const RAID_WARNING_HOUR = 14.5;
const DAWN_CLEANUP_MAX_ROAMERS = 3;
const NIGHT_WAVE_BASE = 2;
const NIGHT_WAVE_PER_DAY = 0.65;
const NIGHT_WAVE_CAP = 10;
const RAID_WAVE_BONUS = 5;
const RAID_HEAVY_CHANCE = 0.30;
const MIDNIGHT_TRICKLE_SIZE = 2;
// === FIX_V0911_1_MIGRATION_GATE === (Horde Migration & daytime horde events only from Day 6+!)
const MIGRATION_MIN_DAY = 6;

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
  AI_PROVIDERS, DEBUG_MODE, FALLBACK_AI_MODELS, FIXED_DT, GAME_SECONDS_PER_REAL_SEC,
  DAWN_CLEANUP_MAX_ROAMERS, DAWN_HOUR, HALF_MAP, HIGH_QUALITY, MAP_SIZE, MAX_ZOMBIES, MIDNIGHT_TRICKLE_SIZE, MIGRATION_MIN_DAY, MODELS,
  NIGHT_WAVE_BASE, NIGHT_WAVE_CAP, NIGHT_WAVE_PER_DAY, OUTLINES_ON, RAID_EVERY_N_NIGHTS, RAID_HEAVY_CHANCE, RAID_WARNING_HOUR, RAID_WAVE_BONUS,
  SEED, START_DAY, START_HOUR, SURVIVOR_AI_MODELS, USE_BLOB_SURVIVORS,
  clamp, pick, randInt, rng, tileToWorld, worldToTile
};
