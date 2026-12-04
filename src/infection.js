import * as THREE from 'three';
import { GAME_SECONDS_PER_REAL_SEC, clamp, rng } from './config.js';
import { camera, playSound } from './engine.js';
import { hasLineOfSight } from './base.js';
import { logEvent } from './ui.js';
import { reportDirectorEvent, triggerSlowMo } from './cinematics.js';
import { emitNoise } from './noise.js';

// === INFECTION_SYSTEM ===
// Bite infection chance: 30% no armour, reduced by armour tier.
// Symptoms begin at 12 in-game hours; turns into a zombie at 24 in-game hours unless cured with antibiotics!
const SYMPTOM_HOURS = 12;
const TURN_HOURS = 24;
const _greenTintColor = new THREE.Color(0x63c75a);
const _origColor = new THREE.Color();

function initInfectionState(s) {
  s.infected = false;
  s.infectionGameSec = 0;
  s.infectionHours = 0;
  s.hasSymptoms = false;
  s.coughTimer = 8 + rng() * 10;
  s.witnessedBiteBy = new Set(); // survivor IDs who directly saw the bite happen
  s.knownInfectedBy = new Set(); // survivor IDs who know (via inspect or confession)
}

function tryInfectFromBite(victim, allSurvivors) {
  if (!victim || victim.dead || victim.infected) return false;
  // Armour reduces bite infection risk
  let chance = 0.30;
  if (victim.armor > 0 && victim.armorTier === 1) chance = 0.18;
  else if (victim.armor > 0 && victim.armorTier === 2) chance = 0.10;
  else if (victim.armor > 0 && victim.armorTier >= 3) chance = 0.04;

  // Nearby survivors with clear line of sight witness the bite!
  for (const other of allSurvivors) {
    if (other.dead || other.id === victim.id) continue;
    const d = Math.hypot(other.x - victim.x, other.z - victim.z);
    if (d < 14 && hasLineOfSight(other.x, other.z, victim.x, victim.z, false)) {
      if (!victim.witnessedBiteBy) victim.witnessedBiteBy = new Set();
      victim.witnessedBiteBy.add(other.id);
    }
  }

  if (rng() < chance) {
    victim.infected = true;
    victim.infectionGameSec = 0;
    victim.infectionHours = 0;
    victim.hasSymptoms = false;
    victim.coughTimer = 6;
    // Notice: we DO NOT broadcast to all survivors! Only victim knows (and debug/event log hints subtly).
    logEvent(`${victim.name} was bitten badly... (secretly infected!)`, 'warn');
    return true;
  }
  return false;
}

function cureInfectionWithAntibiotics(s) {
  if (!s || s.dead) return false;
  if ((s.inventory.antibiotics || 0) <= 0) return false;
  s.inventory.antibiotics--;
  if (s.infected) {
    s.infected = false;
    s.infectionGameSec = 0;
    s.infectionHours = 0;
    s.hasSymptoms = false;
    if (s.rig && s.rig.jellyMat && s.def) {
      s.rig.jellyMat.color.setHex(s.def.pastel);
    }
    logEvent(`${s.name} took Antibiotics and CURED their infection!`, 'loot');
    reportDirectorEvent('armor_equip', 80, { subject: s, captionTitle: s.name, captionSub: 'took antibiotics — infection cured!' });
    playSound('upgrade');
    return true;
  }
  logEvent(`${s.name} took antibiotics preventatively.`, 'loot');
  playSound('eat');
  return true;
}

function inspectSurvivorForInfection(inspector, target) {
  if (!inspector || !target || target.dead) return 'Nothing unusual.';
  const d = Math.hypot(inspector.x - target.x, inspector.z - target.z);
  if (d > 4.5) return `${target.name} is too far away to inspect closely.`;
  if (target.infected && (target.hasSymptoms || target.infectionHours >= 4)) {
    if (!target.knownInfectedBy) target.knownInfectedBy = new Set();
    target.knownInfectedBy.add(inspector.id);
    logEvent(`${inspector.name} inspected ${target.name} and spotted a fresh bite mark!`, 'warn');
    return `You spotted a nasty bite mark and fever on ${target.name} — they are INFECTED!`;
  }
  return `${target.name} looks clean — no obvious bite marks found.`;
}

function getInfectionSpeedMultiplier(s) {
  return s && s.infected && s.hasSymptoms ? 0.72 : 1.0;
}

function updateInfections(dt, allSurvivors, spawnTurnedZombieFn, onTurnedFn) {
  const camPos = camera.position;
  for (const s of allSurvivors) {
    if (s.dead || !s.infected) continue;

    s.infectionGameSec += dt * GAME_SECONDS_PER_REAL_SEC;
    s.infectionHours = s.infectionGameSec / 3600;

    // Symptoms appear after ~12 in-game hours
    if (!s.hasSymptoms && s.infectionHours >= SYMPTOM_HOURS) {
      s.hasSymptoms = true;
      logEvent(`${s.name} started coughing and looks pale...`, 'warn');
    }

    if (s.hasSymptoms) {
      // Periodic coughing sound (draws tiny attention & gives clue up close)
      s.coughTimer -= dt;
      if (s.coughTimer <= 0) {
        s.coughTimer = 9 + rng() * 11;
        playSound('cough');
        emitNoise(s.x, s.z, 'walk', 8, `${s.name} coughing`, false, s.id);
      }

      // Slight green tint ONLY visible when camera is close (< 14m)!
      if (s.rig && s.rig.jellyMat && s.def) {
        const camDist = Math.hypot(camPos.x - s.x, camPos.z - s.z);
        const closeFactor = clamp(1 - (camDist - 5) / 10, 0, 1);
        const severity = clamp((s.infectionHours - SYMPTOM_HOURS) / (TURN_HOURS - SYMPTOM_HOURS), 0.18, 0.55);
        _origColor.setHex(s.def.pastel);
        s.rig.jellyMat.color.copy(_origColor).lerp(_greenTintColor, closeFactor * severity);
      }
    }

    // Turn into a zombie at 24 in-game hours!
    if (s.infectionHours >= TURN_HOURS) {
      const tx = s.x;
      const tz = s.z;
      s.infected = false;
      s.hasSymptoms = false;
      s.health = 0;
      s.dead = true;
      s.turnedZombie = true;
      if (s.rig) {
        s.rig.root.visible = false;
        s.rig.headlampCone.visible = false;
        s.rig.headlampPool.visible = false;
        s.rig.headlampLight.intensity = 0;
      }
      if (spawnTurnedZombieFn) {
        spawnTurnedZombieFn(tx, tz, 'fast', `${s.name} (Turned)`);
      }
      if (onTurnedFn) onTurnedFn(s);
      logEvent(`HORROR: ${s.name} TURNED INTO A ZOMBIE!`, 'warn');
      reportDirectorEvent('death', 100, { targetPos: { x: tx, z: tz }, captionTitle: `${s.name} TURNED!`, captionSub: 'The infection took over — a new zombie rises!' });
      triggerSlowMo(1.8);
      emitNoise(tx, tz, 'scream', 25, `${s.name} turning scream`, false, s.id);
    }
  }
}

export {
  SYMPTOM_HOURS, TURN_HOURS, cureInfectionWithAntibiotics,
  getInfectionSpeedMultiplier, initInfectionState,
  inspectSurvivorForInfection, tryInfectFromBite, updateInfections
};
