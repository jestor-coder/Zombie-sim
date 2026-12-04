# Zombie Survival Sim v0.9 — AI Brain, 160×160 Town & Infection

## Modular Architecture (`src/` — 23 ES Modules)
- `src/config.js` — 160×160 world constants, `?seed=`, `?hour=`, `?day=`, `?days=`, `?debug=1`, `?q=high`, per-survivor `SURVIVOR_AI_MODELS`, `MODELS` map.
- `src/engine.js` — WebAudio SFX (including cough), Three.js scene, renderer, camera, soft `FogExp2`.
- `src/map.js` — 160×160 multi-district town layout: **Maple Suburb** (12 houses, starter base `Maple House`), **Police Station** (with lockable Armoury), **Downtown** (Grocery, Hotel, Pharmacy, Hardware, Gas Station, Small Mall), **St. Jude Hospital** (Antibiotics lab), **Edgewater Farm**, **Pine Forest Edge**, **Fort Echo Army Base** (fenced far NE corner), and blocked highway car pile-ups.
- `src/world.js` — Procedural textures, instanced terrain/walls/roofs, **District Chunk LOD culling** (`updateDistrictChunks`) for phone FPS, locked Armoury bars, gas canopy fade, farm water pump & Army Base perimeter fence/towers.
- `src/weapons.js` — Melee (`bat`, `pipe`, `axe`), `pistol`, `shotgun`, `rifle`, `grenade`; distance-based headshots, shotgun falloff, per-type limited ammo, rare gun jams, and noise values.
- `src/supplies.js` — District-authentic loot + dynamic Supply Airdrop spawning.
- `src/base.js` — Zero-GC typed-array A* pathfinding, Base Crate, 7 buildables, breakable 3-tier armour debris, `breakInDoor`, LOS raycasting, flares.
- `src/survivors.js` — Glossy pastel Jelly Blobs (or high-res `.glb` via `USE_BLOB_SURVIVORS = false`), melee/gun/grenade combat, break-ins, stranger spawning.
- `src/zombies.js` — 4 town variants + **+50% HP Soldier Zombies** guarding Fort Echo Army Base, Hospital & Police garrisons, scalable distance throttling, infection bites.
- `src/ai.js` — Full free-tier **Gemini API** brain for every survivor (neutral system prompt, provider adapter, retry + fallback model + rule-based fallback, interrupts, reflex layer, nightly diary summarization, status pill & call counter).
- `src/observe.js` — Plain-text observation report (<350 words; private infection info only for self).
- `src/actions.js` — 29 free verbs with physics-only validation (no moral blocks — stealing, lying, betrayals, inspecting, trading, breaking in all allowed).
- `src/memory.js` — Rolling events, long-term summaries, survivor opinions + overhead mood icons (`❤️`, `😠`, `😨`, `😐`), readable/copyable Diaries drawer.
- `src/bubbles.js` — 3D speech bubbles above survivor heads for `say` / `shout`.
- `src/infection.js` — Bite infection (30% unarmoured, less with armour), 12h symptoms (slow, cough, close-up green tint), 24h turning into a zombie, Antibiotics cure, `inspect(survivor)`.
- `src/noise.js` — Action noise radii (`walk 2`, `run 5`, `melee 6`, `break_in 20`, `scream 25`, `pistol 35`, `shotgun 45`, `rifle 50`, etc.) alerting zombies & interrupting AI.
- `src/overlay.js` — 30-day episode counter, Dawn cards (`SURVIVORS LEFT` + diary quote), End Screen summary + copyable diaries.
- `src/events.js` — Random world event every 2–4 days (Supply Airdrop, Radio Message, Stranger Arrives, Horde Migration).
- `src/environment.js`, `src/ui.js`, `src/modelLoader.js`, `src/cinematics.js`, `src/main.js`.

## Quick Testing URL Parameters
- `?hour=21` — start at night
- `?day=5` — start on Day 5
- `?days=5` — test Episode End Screen after 5 days
- `?debug=1` — open live AI prompt & reply debug panel
- `?q=high` — high-quality shadows & transmission
