import { hasLineOfSight } from './base.js';
import { survivors } from './survivors.js';
import { alertZombiesToNoise } from './zombies.js';

// === NOISE_SYSTEM ===
const NOISE_RADII = {
  walk:      2,
  run:       5,
  melee:     6,
  break_in:  20,
  shout:     22,
  scream:    25,
  generator: 30,
  pistol:    35,
  car:       40,
  flare:     40,
  shotgun:   45,
  rifle:     50,
  airdrop:   55,
  grenade:   65
};

const recentNoises = []; // { x, z, type, label, radius, timeMs, sourceId }
const noiseListeners = [];

function onNoiseEmitted(fn) {
  noiseListeners.push(fn);
}

function compassDirection(fromX, fromZ, toX, toZ) {
  const dx = toX - fromX;
  const dz = toZ - fromZ;
  if (Math.hypot(dx, dz) < 2) return 'right here';
  const ang = Math.atan2(dx, -dz) * (180 / Math.PI); // 0=N, 90=E, 180=S, -90=W
  const dirs = ['north', 'northeast', 'east', 'southeast', 'south', 'southwest', 'west', 'northwest'];
  const idx = Math.round(((ang + 360) % 360) / 45) % 8;
  return dirs[idx];
}

// === NOISE_SOURCE_FILTER === (Tracks sourceId so survivors never hear themselves or visible teammates)
function emitNoise(x, z, type = 'pistol', radiusOverride = null, label = null, isFlare = false, sourceId = -1) {
  const radius = radiusOverride !== null ? radiusOverride : (NOISE_RADII[type] || 15);
  const now = performance.now();
  const entry = {
    x, z,
    type,
    label: label || type.replace('_', ' '),
    radius,
    timeMs: now,
    sourceId
  };
  recentNoises.push(entry);
  if (recentNoises.length > 28) recentNoises.shift();

  // Alert zombies within radius to walk toward the noise source
  alertZombiesToNoise(x, z, radius, isFlare);

  // Notify AI interrupt listeners
  for (const fn of noiseListeners) {
    try { fn(entry); } catch { /* ignore listener errors */ }
  }
  return entry;
}

function getHeardNoisesFor(observer, maxAgeMs = 18000) {
  const obsX = typeof observer === 'object' ? observer.x : observer;
  const obsZ = typeof observer === 'object' ? observer.z : maxAgeMs;
  const obsId = typeof observer === 'object' ? observer.id : -1;
  const ageLimit = typeof observer === 'object' ? maxAgeMs : 18000;

  const now = performance.now();
  const heard = [];
  for (let i = recentNoises.length - 1; i >= 0; i--) {
    const n = recentNoises[i];
    if (now - n.timeMs > ageLimit) continue;

    // Never report noises made by the survivor themselves
    if (obsId >= 0 && n.sourceId === obsId) continue;

    // Never report noises made by another survivor who is currently visible to the observer
    if (n.sourceId >= 0) {
      const maker = survivors.find((x) => x.id === n.sourceId && !x.dead);
      if (maker) {
        const makerDist = Math.hypot(maker.x - obsX, maker.z - obsZ);
        if (makerDist <= 26 && hasLineOfSight(obsX, obsZ, maker.x, maker.z, false)) {
          continue;
        }
      }
    }

    const dist = Math.hypot(n.x - obsX, n.z - obsZ);
    if (dist <= n.radius + 6) {
      const dir = compassDirection(obsX, obsZ, n.x, n.z);
      heard.push(`${n.label} to the ${dir} (${Math.round(dist)}m)`);
      if (heard.length >= 4) break;
    }
  }
  return heard;
}

export { NOISE_RADII, compassDirection, emitNoise, getHeardNoisesFor, onNoiseEmitted };
