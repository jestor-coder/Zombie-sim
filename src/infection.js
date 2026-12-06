import * as THREE from 'three';
import { GAME_SECONDS_PER_REAL_SEC, clamp, rng } from './config.js';
import { camera, playSound } from './engine.js';
import { hasLineOfSight } from './base.js';
import { logEvent } from './ui.js';
import { reportDirectorEvent, triggerSlowMo } from './cinematics.js';
import { emitNoise } from './noise.js';
import { dayCount, timeOfDaySec } from './environment.js';
import { incStat, recordDeathStat } from './telemetry.js';
import { ACTION_PRIORITY, interruptSurvivorAI, setSurvivorAction } from './ai.js';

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
  s.witnessedBiteBy = new Set(); // survivor IDs who directly saw a nasty bite/scratch happen
  s.knownInfectedBy = new Set(); // survivor IDs who confirmed infection (via inspect or confession)
  s.checkedCleanBy = new Map();  // inspectorId -> { clearedAtHour } (clears false suspicion unless symptoms later appear!)
  s.antibioticsHoldGameSec = 0;  // FIX_V097_2_ANTIBIOTICS_CURE: tracks how long infected survivor carried unused antibiotics
}

function clearWitnessSuspicion(inspector, target, nowGameHours = 0) {
  if (!inspector || !target) return;
  if (target.witnessedBiteBy) target.witnessedBiteBy.delete(inspector.id);
  if (!target.checkedCleanBy) target.checkedCleanBy = new Map();
  target.checkedCleanBy.set(inspector.id, nowGameHours);
}

function tryInfectFromBite(victim, allSurvivors) {
  if (!victim || victim.dead || victim.infected) return false;
  let chance = 0.30;
  if (victim.armor > 0 && victim.armorTier === 1) chance = 0.18;
  else if (victim.armor > 0 && victim.armorTier === 2) chance = 0.10;
  else if (victim.armor > 0 && victim.armorTier >= 3) chance = 0.04;

  const didInfect = rng() < chance;
  // Flag nearby witnesses ONLY when actually bitten badly (infected) OR on an occasional 22% bloody close-call scratch
  // (which can be permanently cleared by inspect() so nobody gets stuck screaming forever!)
  const looksLikeBite = didInfect || rng() < 0.22;
  if (looksLikeBite) {
    for (const other of allSurvivors) {
      if (other.dead || other.id === victim.id) continue;
      const d = Math.hypot(other.x - victim.x, other.z - victim.z);
      if (d < 14 && hasLineOfSight(other.x, other.z, victim.x, victim.z, false)) {
        if (!victim.witnessedBiteBy) victim.witnessedBiteBy = new Set();
        victim.witnessedBiteBy.add(other.id);
        if (victim.checkedCleanBy) victim.checkedCleanBy.delete(other.id);
      }
    }
  }

  if (didInfect) {
    victim.infected = true;
    victim.infectionGameSec = 0;
    victim.infectionHours = 0;
    victim.hasSymptoms = false;
    victim.coughTimer = 6;
    if (victim.checkedCleanBy) victim.checkedCleanBy.clear();
    logEvent(`${victim.name} was bitten badly... (secretly infected!)`, 'warn');
    // === FIX_V0910_10_ACTION_OWNER_LADDER === (Infection is a hard plan-breaker!)
    interruptSurvivorAI(victim, 'bitten and infected!', { keepPath: false, hardBreak: true });
    return true;
  }
  return false;
}

function cureInfectionWithAntibiotics(s) {
  if (!s || s.dead) return false;
  if ((s.inventory.antibiotics || 0) <= 0) return false;
  s.inventory.antibiotics--;
  incStat('antibioticsUsed', s.name);
  if (s.infected) {
    s.infected = false;
    s.infectionGameSec = 0;
    s.infectionHours = 0;
    s.hasSymptoms = false;
    s.antibioticsHoldGameSec = 0;
    if (s.witnessedBiteBy) s.witnessedBiteBy.clear();
    if (s.knownInfectedBy) s.knownInfectedBy.clear();
    if (s.rig && s.rig.jellyMat && s.def) {
      s.rig.jellyMat.color.setHex(s.def.pastel);
    }
    incStat('infectionsCured', s.name);
    logEvent(`${s.name} took Antibiotics and CURED their infection!`, 'loot');
    reportDirectorEvent('armor_equip', 80, { subject: s, captionTitle: s.name, captionSub: 'took antibiotics — infection cured!' });
    playSound('upgrade');
    return true;
  }
  logEvent(`${s.name} took antibiotics preventatively.`, 'loot');
  playSound('eat');
  return true;
}

function inspectSurvivorForInfection(inspector, target, nowGameHours = 0) {
  if (!inspector || !target || target.dead) return { text: 'Nothing unusual.', infectedConfirmed: false, cleared: false };
  const d = Math.hypot(inspector.x - target.x, inspector.z - target.z);
  if (d > 4.5) return { text: `${target.name} is too far away to inspect closely.`, infectedConfirmed: false, cleared: false };

  if (target.infected && (target.hasSymptoms || target.infectionHours >= 4)) {
    if (!target.knownInfectedBy) target.knownInfectedBy = new Set();
    target.knownInfectedBy.add(inspector.id);
    if (target.checkedCleanBy) target.checkedCleanBy.delete(inspector.id);
    logEvent(`${inspector.name} inspected ${target.name} and spotted a fresh bite mark!`, 'warn');
    return {
      text: `You spotted a nasty bite mark and fever on ${target.name} — they are INFECTED!`,
      infectedConfirmed: true,
      cleared: false
    };
  }

  // Clean inspection immediately clears inspector's suspicion so [bitten?/coughing] disappears!
  clearWitnessSuspicion(inspector, target, nowGameHours);
  logEvent(`${inspector.name} inspected ${target.name} — clean, no bite marks found.`, 'loot');
  return {
    text: `You checked ${target.name} closely: CLEAN — no bite marks or fever found. Suspicion cleared.`,
    infectedConfirmed: false,
    cleared: true
  };
}

function getInfectionSpeedMultiplier(s) {
  return s && s.infected && s.hasSymptoms ? 0.72 : 1.0;
}

function updateInfections(dt, allSurvivors, spawnTurnedZombieFn, onTurnedFn) {
  const camPos = camera.position;
  for (const s of allSurvivors) {
    // === FIX_V096_EDGE_CASES === (Pause infection timer once survivor boards Rescue Helicopter!)
    if (s.dead || s.extracted || !s.infected) continue;

    s.infectionGameSec += dt * GAME_SECONDS_PER_REAL_SEC;
    s.infectionHours = s.infectionGameSec / 3600;

    // === FIX_V097_2_ANTIBIOTICS_CURE === (If infected survivor holds antibiotics for >= 1 game hour without AI using them, reflex uses them!)
    if ((s.inventory?.antibiotics || 0) > 0) {
      s.antibioticsHoldGameSec = (s.antibioticsHoldGameSec || 0) + dt * GAME_SECONDS_PER_REAL_SEC;
      if (s.antibioticsHoldGameSec >= 3600) {
        // === FIX_V0910_10_ACTION_OWNER_LADDER === (Antibiotics reflex uses action owner ladder!)
        if (s.sleepingBed) setSurvivorAction(s, null, ACTION_PRIORITY.REFLEX, 'antibiotics_reflex', { preserveQueue: true });
        cureInfectionWithAntibiotics(s);
        continue;
      }
    } else {
      s.antibioticsHoldGameSec = 0;
    }

    if (!s.hasSymptoms && s.infectionHours >= SYMPTOM_HOURS) {
      s.hasSymptoms = true;
      if (s.checkedCleanBy) s.checkedCleanBy.clear(); // real symptoms override earlier pre-symptom checks!
      logEvent(`${s.name} started coughing and looks pale...`, 'warn');
    }

    if (s.hasSymptoms) {
      s.coughTimer -= dt;
      if (s.coughTimer <= 0) {
        s.coughTimer = 9 + rng() * 11;
        playSound('cough');
        emitNoise(s.x, s.z, 'walk', 8, `${s.name} coughing`, false, s.id);
      }

      if (s.rig && s.rig.jellyMat && s.def) {
        const camDist = Math.hypot(camPos.x - s.x, camPos.z - s.z);
        const closeFactor = clamp(1 - (camDist - 5) / 10, 0, 1);
        const severity = clamp((s.infectionHours - SYMPTOM_HOURS) / (TURN_HOURS - SYMPTOM_HOURS), 0.18, 0.55);
        _origColor.setHex(s.def.pastel);
        s.rig.jellyMat.color.copy(_origColor).lerp(_greenTintColor, closeFactor * severity);
      }
    }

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
      incStat('infectionsTurned', s.name);
      recordDeathStat(s.name, dayCount, timeOfDaySec / 3600, 'infection', `(${Math.round(tx)},${Math.round(tz)})`);
      logEvent(`HORROR: ${s.name} TURNED INTO A ZOMBIE!`, 'warn');
      reportDirectorEvent('death', 100, { targetPos: { x: tx, z: tz }, captionTitle: `${s.name} TURNED!`, captionSub: 'The infection took over — a new zombie rises!' });
      triggerSlowMo(1.8);
      emitNoise(tx, tz, 'scream', 25, `${s.name} turning scream`, false, s.id);
    }
  }
}

export {
  SYMPTOM_HOURS, TURN_HOURS, clearWitnessSuspicion, cureInfectionWithAntibiotics,
  getInfectionSpeedMultiplier, initInfectionState,
  inspectSurvivorForInfection, tryInfectFromBite, updateInfections
};
