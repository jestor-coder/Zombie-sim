import * as THREE from 'three';
import { DAWN_CLEANUP_MAX_ROAMERS, HIGH_QUALITY, MAP_SIZE, MAX_ZOMBIES, MIDNIGHT_TRICKLE_SIZE, NIGHT_WAVE_BASE, NIGHT_WAVE_CAP, NIGHT_WAVE_PER_DAY, RAID_EVERY_N_NIGHTS, RAID_HEAVY_CHANCE, RAID_WARNING_HOUR, RAID_WAVE_BONUS, clamp, pick, randInt, rng, tileToWorld, worldToTile } from './config.js';
import { playSound, scene } from './engine.js';
import { buildingGrid, buildings, makeContactShadow } from './world.js';
import { activeFlares, damageBarricade, damageStructure, findPath, getAdjacentWalkableTile, hasLineOfSight, homeBase, isWalkable, safeRoadGrid, structures } from './base.js';
import { damp, hurtSurvivor, survivors } from './survivors.js';
import { dayCount } from './environment.js';
import { RUN_LENGTH_DAYS } from './overlay.js';
import { logEvent } from './ui.js';
import { playEntityClip, tryAttachZombieModel } from './modelLoader.js';
import { reportDirectorEvent, triggerSlowMo } from './cinematics.js';
import { tryInfectFromBite } from './infection.js';
import { recordMemoryEvent } from './memory.js';

// === ZOMBIES ===
const zombies = [];
let totalZombieKills = 0;

// Shared smooth low-poly geometries for zombies
const zHipGeo = new THREE.CapsuleGeometry(0.145, 0.12, 4, 8);
const zTorsoGeo = new THREE.CylinderGeometry(0.20, 0.155, 0.48, 10);
const zShoulderGeo = new THREE.CapsuleGeometry(0.105, 0.26, 4, 8);
const zHeadGeo = new THREE.SphereGeometry(0.16, 10, 8);
const zJawGeo = new THREE.BoxGeometry(0.10, 0.055, 0.05);
const zEyeGeo = new THREE.SphereGeometry(0.028, 6, 6);
const zUpperArmGeo = new THREE.CapsuleGeometry(0.052, 0.19, 4, 6);
const zForearmGeo = new THREE.CapsuleGeometry(0.044, 0.18, 4, 6);
const zThighGeo = new THREE.CapsuleGeometry(0.072, 0.21, 4, 6);
const zShinGeo = new THREE.CapsuleGeometry(0.058, 0.22, 4, 6);
const zFootGeo = new THREE.CapsuleGeometry(0.052, 0.09, 4, 6);
const zTatterGeo = new THREE.ConeGeometry(0.065, 0.14, 4);
const zDarkMat = new THREE.MeshLambertMaterial({ color: 0x161d17 });
const zNightEyeMat = new THREE.MeshBasicMaterial({ color: 0xb8ff70 });

function createDetailedZombieRig(isSoldier = false) {
  const root = new THREE.Group();
  const body = new THREE.Group();
  root.add(body);

  const skinHex = pick([0x6d9159, 0x5d8251, 0x7b9c65, 0x577548]);
  const clothHex = isSoldier ? 0x4a593d : pick([0x5a5543, 0x4b4e52, 0x5c473e, 0x455046, 0x5c3e3e]);
  const pantsHex = pick([0x31363b, 0x38322c, 0x2d3830]);

  const skinMat = new THREE.MeshStandardMaterial({ color: skinHex, roughness: 0.78 });
  const clothMat = new THREE.MeshStandardMaterial({ color: clothHex, roughness: 0.92 });
  const pantsMat = new THREE.MeshStandardMaterial({ color: pantsHex, roughness: 0.9 });

  // Pelvis
  const pelvis = new THREE.Group();
  pelvis.position.y = 0.78;
  body.add(pelvis);

  const hips = new THREE.Mesh(zHipGeo, pantsMat);
  hips.rotation.z = Math.PI / 2;
  hips.scale.set(1, 1, 0.78);
  pelvis.add(hips);

  // Hunched upper torso
  const torsoPivot = new THREE.Group();
  torsoPivot.position.y = 0.08;
  torsoPivot.rotation.x = 0.30;
  pelvis.add(torsoPivot);

  const torso = new THREE.Mesh(zTorsoGeo, clothMat);
  torso.scale.set(1.04, 1, 0.72);
  torso.position.y = 0.25;
  torso.castShadow = HIGH_QUALITY;
  torsoPivot.add(torso);

  const shoulders = new THREE.Mesh(zShoulderGeo, clothMat);
  shoulders.rotation.z = Math.PI / 2;
  shoulders.position.y = 0.45;
  torsoPivot.add(shoulders);

  // Jagged torn shirt hem strips
  for (const tx of [-0.14, 0, 0.14]) {
    const strip = new THREE.Mesh(zTatterGeo, clothMat);
    strip.rotation.x = Math.PI;
    strip.position.set(tx, -0.02, 0.11);
    torsoPivot.add(strip);
  }

  // Sculpted tilted zombie head with sunken eyes & open jaw
  const headGroup = new THREE.Group();
  headGroup.position.set(0, 0.64, 0.06);
  headGroup.rotation.set(0.12, 0, (rng() - 0.5) * 0.34);
  const head = new THREE.Mesh(zHeadGeo, skinMat);
  head.scale.set(0.9, 1.08, 0.95);
  head.castShadow = HIGH_QUALITY;
  headGroup.add(head);

  const eyeL = new THREE.Mesh(zEyeGeo, zDarkMat);
  eyeL.position.set(-0.058, 0.02, 0.135);
  const eyeR = new THREE.Mesh(zEyeGeo, zDarkMat);
  eyeR.position.set(0.058, 0.02, 0.135);
  const jaw = new THREE.Mesh(zJawGeo, zDarkMat);
  jaw.position.set(0, -0.075, 0.125);
  headGroup.add(eyeL, eyeR, jaw);
  if (isSoldier) {
    const milHelm = new THREE.Mesh(
      new THREE.SphereGeometry(0.185, 10, 8, 0, Math.PI * 2, 0, Math.PI * 0.58),
      new THREE.MeshStandardMaterial({ color: 0x3b4732, roughness: 0.65 })
    );
    milHelm.position.y = 0.04;
    headGroup.add(milHelm);
  }
  torsoPivot.add(headGroup);

  // Articulated outstretched zombie arms (Shoulder -> Elbow)
  function buildZArm(sideX) {
    const armPivot = new THREE.Group();
    armPivot.position.set(sideX, 0.44, 0.03);
    const upper = new THREE.Mesh(zUpperArmGeo, clothMat);
    upper.position.y = -0.12;
    upper.castShadow = HIGH_QUALITY;
    armPivot.add(upper);

    const elbowPivot = new THREE.Group();
    elbowPivot.position.y = -0.25;
    const fore = new THREE.Mesh(zForearmGeo, skinMat);
    fore.position.y = -0.12;
    fore.castShadow = HIGH_QUALITY;
    elbowPivot.add(fore);
    armPivot.add(elbowPivot);
    torsoPivot.add(armPivot);
    return { armPivot, elbowPivot };
  }

  const zArmL = buildZArm(-0.255);
  const zArmR = buildZArm(0.255);

  // Articulated limping zombie legs (Hip -> Knee)
  function buildZLeg(sideX) {
    const legPivot = new THREE.Group();
    legPivot.position.set(sideX, -0.05, 0);
    const thigh = new THREE.Mesh(zThighGeo, pantsMat);
    thigh.position.y = -0.16;
    thigh.castShadow = HIGH_QUALITY;
    legPivot.add(thigh);

    const kneePivot = new THREE.Group();
    kneePivot.position.y = -0.34;
    const shin = new THREE.Mesh(zShinGeo, skinMat);
    shin.position.y = -0.15;
    shin.castShadow = HIGH_QUALITY;
    const foot = new THREE.Mesh(zFootGeo, skinMat);
    foot.rotation.x = Math.PI / 2;
    foot.position.set(0, -0.31, 0.04);
    kneePivot.add(shin, foot);
    legPivot.add(kneePivot);
    pelvis.add(legPivot);
    return { legPivot, kneePivot };
  }

  const zLegL = buildZLeg(-0.12);
  const zLegR = buildZLeg(0.12);

  const shadowDisc = makeContactShadow(0.92, 0.92, 0.04);
  const modelContainer = new THREE.Group();
  root.add(shadowDisc, modelContainer);

  return {
    root, body, modelContainer, shadowDisc, pelvis, torsoPivot, headGroup, skinMat, eyeL, eyeR,
    leftArmPivot: zArmL.armPivot, leftElbowPivot: zArmL.elbowPivot,
    rightArmPivot: zArmR.armPivot, rightElbowPivot: zArmR.elbowPivot,
    leftLegPivot: zLegL.legPivot, leftKneePivot: zLegL.kneePivot,
    rightLegPivot: zLegR.legPivot, rightKneePivot: zLegR.kneePivot
  };
}

function animateZombieRig(z, mode, isNight, dt) {
  const r = z.rig;
  const blend = 11;
  let bodyY = 0, bodyRotZ = 0, torsoX = 0.30, torsoY = 0;
  let headZ = Math.sin(z.shamblePhase * 0.7) * 0.22;
  let lArmX = -1.15, lElbowX = -0.45, rArmX = -1.25, rElbowX = -0.4;
  let lLegX = 0, lKneeX = 0.14, rLegX = 0, rKneeX = 0.22;

  if (mode === 'attack') {
    const slam = Math.sin((z.attackAnim / 0.35) * Math.PI);
    torsoX = 0.24 + slam * 0.38;
    lArmX = -1.85 + slam * 0.95;
    rArmX = -1.85 + slam * 0.95;
    lElbowX = -0.35 - slam * 0.35;
    rElbowX = -0.35 - slam * 0.35;
    bodyY = slam * 0.07;
  } else if (mode === 'move') {
    const chasing = z.state === 'chase' || z.state === 'attack_barricade' || z.state === 'investigate';
    z.shamblePhase += dt * (isNight && chasing ? 9.2 : 5.6);
    const sA = Math.sin(z.shamblePhase);
    const cA = Math.cos(z.shamblePhase);
    const sB = Math.sin(z.shamblePhase + z.limpOffset);
    // Asymmetric limping walk: left bends normally, right drags slightly stiffer
    lLegX = sA * 0.56;
    lKneeX = Math.max(0.08, -cA * 0.65 + 0.15);
    rLegX = -sB * 0.38 + 0.08;
    rKneeX = 0.28 + Math.max(0, sB) * 0.35;

    lArmX = -1.22 + sA * 0.22;
    rArmX = -1.32 - sB * 0.22;
    lElbowX = -0.52 + cA * 0.16;
    rElbowX = -0.42 - cA * 0.16;

    torsoX = chasing ? 0.38 : 0.28;
    torsoY = sA * 0.16;
    bodyRotZ = sA * 0.11;
    bodyY = Math.abs(sA) * 0.055;
  }

  r.body.position.y = damp(r.body.position.y, bodyY, blend, dt);
  r.body.rotation.z = damp(r.body.rotation.z, bodyRotZ, blend, dt);
  r.torsoPivot.rotation.x = damp(r.torsoPivot.rotation.x, torsoX, blend, dt);
  r.torsoPivot.rotation.y = damp(r.torsoPivot.rotation.y, torsoY, blend, dt);
  r.headGroup.rotation.z = damp(r.headGroup.rotation.z, headZ, 6, dt);

  r.leftArmPivot.rotation.x = damp(r.leftArmPivot.rotation.x, lArmX, blend, dt);
  r.leftElbowPivot.rotation.x = damp(r.leftElbowPivot.rotation.x, lElbowX, blend, dt);
  r.rightArmPivot.rotation.x = damp(r.rightArmPivot.rotation.x, rArmX, blend, dt);
  r.rightElbowPivot.rotation.x = damp(r.rightElbowPivot.rotation.x, rElbowX, blend, dt);
  r.leftLegPivot.rotation.x = damp(r.leftLegPivot.rotation.x, lLegX, blend, dt);
  r.leftKneePivot.rotation.x = damp(r.leftKneePivot.rotation.x, lKneeX, blend, dt);
  r.rightLegPivot.rotation.x = damp(r.rightLegPivot.rotation.x, rLegX, blend, dt);
  r.rightKneePivot.rotation.x = damp(r.rightKneePivot.rotation.x, rKneeX, blend, dt);

  if (z.mixer) {
    const chasing = z.state === 'chase' || z.state === 'attack_barricade' || z.state === 'investigate';
    let clipKey = 'idle';
    if (z.dead) clipKey = 'dead';
    else if (z.hitFlash > 0.05) clipKey = 'hit';
    else if (mode === 'attack') clipKey = 'attack';
    else if (mode === 'move') clipKey = (isNight && chasing) ? 'run' : 'walk';
    playEntityClip(z, clipKey, z.dead);
  }
}

function createZombieEntityAt(wx, wz, typeOverride = null, customLabel = '') {
  const aliveCount = zombies.filter((z) => !z.dead).length;
  if (aliveCount >= MAX_ZOMBIES && typeOverride !== 'soldier' && !customLabel) return null;

  let zType = typeOverride;
  if (!zType) {
    const roll = rng();
    zType = roll < 0.48 ? 'shambler' : roll < 0.68 ? 'fast' : roll < 0.85 ? 'crawler' : 'brute';
  }
  const isSoldier = zType === 'soldier';
  const rig = createDetailedZombieRig(isSoldier);
  rig.root.position.set(wx, 0.06, wz);
  scene.add(rig.root);

  const zModelKey = zType === 'shambler' ? 'zombie1' : zType === 'crawler' ? 'zombie2' : (zType === 'brute' || isSoldier) ? 'zombie3' : 'zombie4';
  // Standard zombie = ~100 HP; Army Base Soldier zombie = +50% HP (~150 HP)!
  const hpMul = isSoldier ? 1.50 : zType === 'brute' ? 1.60 : zType === 'crawler' ? 0.78 : 1.0;
  const speedMul = zType === 'fast' ? 1.22 : isSoldier ? 1.06 : zType === 'crawler' ? 0.72 : zType === 'brute' ? 0.86 : 1.0;
  if (zType === 'brute') rig.body.scale.set(1.22, 1.18, 1.22);
  else if (isSoldier) rig.body.scale.set(1.10, 1.08, 1.10);
  else if (zType === 'crawler') rig.body.scale.set(0.95, 0.72, 0.95);

  const zObj = {
    rig,
    zType,
    customLabel,
    isSoldier,
    isGarrison: isSoldier,
    homeGuardPos: isSoldier ? { x: wx, z: wz } : null,
    modelKey: zModelKey,
    speedMul,
    mixer: null,
    animClips: null,
    activeClipName: '',
    activeClipAction: null,
    x: wx,
    z: wz,
    facing: rng() * Math.PI * 2,
    hp: Math.round((96 + Math.min(dayCount - 1, 12) * 5) * hpMul),
    dead: false,
    killCounted: false,
    corpseTimer: 16,
    hitFlash: 0,
    state: 'wander',
    targetSurvivor: null,
    targetBarricade: null,
    investigatePos: null,
    path: [],
    pathIndex: 0,
    repathTimer: rng() * 0.8,
    attackCooldown: 0,
    attackAnim: 0,
    shamblePhase: rng() * Math.PI * 2,
    limpOffset: 0.45 + rng() * 0.45,
    farSkipAccum: 0
  };
  tryAttachZombieModel(zObj);
  zombies.push(zObj);
  return zObj;
}

function spawnZombieAtWorld(wx, wz, typeOverride = null, customLabel = '') {
  return createZombieEntityAt(wx, wz, typeOverride, customLabel);
}

// Garrison Fort Echo Army Base with a big pack of Soldier Zombies (+50% HP), Hospital with infected wards, and Police Precinct!
function spawnDistrictGarrisons() {
  // 1. Fort Echo Army Base (12 Soldier Zombies guarding the compound — a real raid!)
  const armyGuardTiles = [
    [126, 21], [131, 21], [136, 18], [136, 25], [140, 26], [146, 25],
    [136, 32], [120, 19], [144, 15], [128, 14], [138, 14], [150, 18]
  ];
  for (const [tx, tz] of armyGuardTiles) {
    if (isWalkable(tx, tz, false)) {
      const p = tileToWorld(tx, tz);
      createZombieEntityAt(p.x, p.z, 'soldier');
    }
  }
  // === FIX_V098_9_DAY1_WARMUP & FIX_V0910_1_SPAWN_AND_DAWN_CLEANUP === (Garrisons stay leashed to Hospital/Police/Army & survive dawn cleanup!)
  // 2. St. Jude Hospital (3 zombies guarding Hospital)
  const hospTiles = [[20, 54], [26, 54], [28, 59]];
  for (const [tx, tz] of hospTiles) {
    if (isWalkable(tx, tz, false)) {
      const p = tileToWorld(tx, tz);
      const hz = createZombieEntityAt(p.x, p.z, rng() < 0.4 ? 'fast' : 'shambler');
      if (hz) { hz.isGarrison = true; hz.homeGuardPos = { x: p.x, z: p.z }; }
    }
  }
  // 3. Police Station (1 zombie guarding Precinct)
  for (const [tx, tz] of [[52, 106]]) {
    if (isWalkable(tx, tz, false)) {
      const p = tileToWorld(tx, tz);
      const pz = createZombieEntityAt(p.x, p.z, 'shambler');
      if (pz) { pz.isGarrison = true; pz.homeGuardPos = { x: p.x, z: p.z }; }
    }
  }
}

function spawnZombieAtEdge() {
  const aliveCount = zombies.filter((z) => !z.dead).length;
  if (aliveCount >= MAX_ZOMBIES) return null;

  // Pick a walkable tile along one of the 4 map borders
  let tx = 1;
  let tz = 1;
  for (let tries = 0; tries < 25; tries++) {
    const side = randInt(0, 3);
    if (side === 0) { tx = randInt(2, MAP_SIZE - 3); tz = 1; }
    else if (side === 1) { tx = randInt(2, MAP_SIZE - 3); tz = MAP_SIZE - 2; }
    else if (side === 2) { tx = 1; tz = randInt(2, MAP_SIZE - 3); }
    else { tx = MAP_SIZE - 2; tz = randInt(2, MAP_SIZE - 3); }
    if (isWalkable(tx, tz, false)) break;
  }

  const pos = tileToWorld(tx, tz);
  return createZombieEntityAt(pos.x, pos.z, null);
}

function alertZombiesToNoise(wx, wz, radius, isFlare = false) {
  for (const z of zombies) {
    if (z.dead) continue;
    const d = Math.hypot(z.x - wx, z.z - wz);
    if (d > radius) continue;
    // Flares override wandering and mid-range chases; gunshots pull wanderers & distant zombies
    if (isFlare || z.state === 'wander' || (z.state === 'chase' && z.targetSurvivor && Math.hypot(z.x - z.targetSurvivor.x, z.z - z.targetSurvivor.z) > 6)) {
      z.state = 'investigate';
      z.investigatePos = { x: wx, z: wz, isFlare };
      z.targetSurvivor = null;
      z.targetBarricade = null;
      z.repathTimer = 0;
    }
  }
}

function damageZombie(z, amount, shooter) {
  if (z.dead) return;
  z.hp -= amount;
  z.hitFlash = 0.16;
  z.rig.skinMat.color.setHex(0xd9534f);

  // Immediately aggro on shooter
  if (shooter && !shooter.dead) {
    z.state = 'chase';
    z.targetSurvivor = shooter;
    z.targetBarricade = null;
    z.repathTimer = 0;
  }

  // === FIX_6_ZOMBIE_KILL_COUNTER === (Count every zombie death once, whether from gun, melee, grenade, or spike trap!)
  if (z.hp <= 0 && !z.dead) {
    z.dead = true;
    if (!z.killCounted) {
      z.killCounted = true;
      totalZombieKills++;
    }
    z.rig.body.rotation.x = -Math.PI / 2;
    z.rig.body.position.y = 0.2;
    if (z.mixer) playEntityClip(z, 'dead', true);
    if (shooter) {
      recordMemoryEvent(shooter, `Killed a ${z.zType} zombie.`);
      logEvent(`${shooter.name} killed a ${z.zType} zombie (Total kills: ${totalZombieKills}).`);
      reportDirectorEvent('kill', 76, { subject: shooter, targetPos: { x: z.x, z: z.z }, captionTitle: shooter.name, captionSub: `eliminated a zombie (${totalZombieKills} kills)` });
      triggerSlowMo(1.25);
    } else {
      logEvent(`A ${z.zType} zombie died on base defenses (Total kills: ${totalZombieKills}).`);
    }
  }
}

let lastWaveKey = '';

function spawnSiegeZombieAtEdge(forceHeavy = false) {
  const aliveCount = zombies.filter((z) => !z.dead).length;
  if (aliveCount >= MAX_ZOMBIES) return null;
  let tx = 1;
  let tz = 1;
  for (let tries = 0; tries < 25; tries++) {
    const side = randInt(0, 3);
    if (side === 0) { tx = randInt(2, MAP_SIZE - 3); tz = 1; }
    else if (side === 1) { tx = randInt(2, MAP_SIZE - 3); tz = MAP_SIZE - 2; }
    else if (side === 2) { tx = 1; tz = randInt(2, MAP_SIZE - 3); }
    else { tx = MAP_SIZE - 2; tz = randInt(2, MAP_SIZE - 3); }
    if (isWalkable(tx, tz, false)) break;
  }
  const pos = tileToWorld(tx, tz);
  let zType = null;
  if (forceHeavy) {
    const r = rng();
    zType = r < 0.35 ? 'brute' : r < 0.72 ? 'fast' : 'soldier';
  }
  const z = createZombieEntityAt(pos.x, pos.z, zType);
  // Siege soldiers actively rush the base instead of guarding Army Base!
  if (z && forceHeavy) { z.homeGuardPos = null; z.isGarrison = false; }
  return z;
}

// === FIX_V0910_1_SPAWN_AND_DAWN_CLEANUP === (Calm days via dawn cleanup, 1 nightly dusk attack, RAID every N nights + afternoon warning, no duplicate NIGHT n labels!)
let lastRaidWarningDay = -1;

function isRaidNightNum(n) {
  return n > 0 && (n % RAID_EVERY_N_NIGHTS === 0);
}

function performDawnCleanup(dayNum) {
  // Keep Hospital/Police/Army garrisons; retreat/despawn excess leftover night roamers so town stays calm in daytime!
  const roamers = [];
  for (let i = 0; i < zombies.length; i++) {
    const z = zombies[i];
    if (z.dead || z.isGarrison) continue;
    // Keep at most DAWN_CLEANUP_MAX_ROAMERS wanderers; clear the rest at sunrise
    const dBase = homeBase ? Math.hypot(z.x - tileToWorld(homeBase.centerTile.tx, homeBase.centerTile.tz).x, z.z - tileToWorld(homeBase.centerTile.tx, homeBase.centerTile.tz).z) : 99;
    roamers.push({ z, dBase });
  }
  if (roamers.length <= DAWN_CLEANUP_MAX_ROAMERS) return 0;
  // Prefer despawning zombies furthest or lingering from night siege (keep a few scattered roamers)
  roamers.sort((a, b) => a.dBase - b.dBase);
  const toRemove = new Set(roamers.slice(DAWN_CLEANUP_MAX_ROAMERS).map((r) => r.z));
  let removed = 0;
  for (let i = zombies.length - 1; i >= 0; i--) {
    const z = zombies[i];
    if (toRemove.has(z)) {
      scene.remove(z.rig.root);
      zombies.splice(i, 1);
      removed++;
    }
  }
  if (removed > 0) {
    logEvent(`Day ${dayNum} dawn: ${removed} night zombies retreated into the outskirts.`);
  }
  return removed;
}

// === WEEKLY_HORDE_ESCALATION_AND_FINAL_5_DAY_SIEGE + FIX_V097_6_NIGHT_WAVE_LABEL + FIX_V0910_1_SPAWN_AND_DAWN_CLEANUP ===
function updateZombieSpawns(hour) {
  // Waves after midnight (00:00-05:59) belong to the night that started at 20:00 the previous day!
  const nightNum = hour < 12 ? Math.max(1, dayCount - 1) : dayCount;
  const daysUntilRescue = Math.max(0, RUN_LENGTH_DAYS - dayCount);
  const isFinalSiege = daysUntilRescue <= 4; // Final 5 days (Days 26-30 on a 30-day run!)
  const isRaidNight = isRaidNightNum(nightNum);

  // Afternoon RAID warning so survivors & viewers get advance notice to upgrade/return home!
  if (hour >= RAID_WARNING_HOUR && hour < RAID_WARNING_HOUR + 0.5 && lastRaidWarningDay !== dayCount) {
    if (isRaidNightNum(dayCount) || isFinalSiege) {
      lastRaidWarningDay = dayCount;
      const warnTitle = isFinalSiege ? 'FINAL SIEGE TONIGHT' : 'HORDE COMING TONIGHT';
      const warnSub = isFinalSiege
        ? `Heavy siege wave at dusk (${daysUntilRescue}d left) — reinforce walls & get home!`
        : `RAID NIGHT ${dayCount} approaching — upgrade walls to concrete/steel & get indoors!`;
      logEvent(`WARNING: ${warnTitle}! ${warnSub}`, 'warn');
      for (const s of survivors) {
        if (!s.dead && !s.extracted) recordMemoryEvent(s, `WARNING: ${warnTitle} — upgrade defenses & return home before dusk!`);
      }
      reportDirectorEvent('horde_wall', 82, { captionTitle: warnTitle, captionSub: warnSub });
      playSound('groan');
    }
  }

  let slot = '';
  if (hour >= 20 && hour < 20.5) slot = `n${nightNum}_dusk`;
  else if (hour >= 0.5 && hour < 1.0 && (isRaidNight || isFinalSiege)) slot = `n${nightNum}_cont`;

  if (slot && slot !== lastWaveKey) {
    lastWaveKey = slot;
    const isCont = slot.endsWith('_cont');

    let waveSize = Math.min(NIGHT_WAVE_CAP, Math.round(NIGHT_WAVE_BASE + (nightNum - 1) * NIGHT_WAVE_PER_DAY));
    let heavyChance = nightNum >= 8 ? 0.15 : 0.0;
    if (isFinalSiege) {
      waveSize = isCont ? 6 : 16;
      heavyChance = 0.60;
    } else if (isRaidNight) {
      waveSize = isCont ? MIDNIGHT_TRICKLE_SIZE : Math.min(NIGHT_WAVE_CAP + RAID_WAVE_BONUS, waveSize + RAID_WAVE_BONUS);
      heavyChance = RAID_HEAVY_CHANCE;
    } else if (isCont) {
      waveSize = MIDNIGHT_TRICKLE_SIZE;
    }

    let spawned = 0;
    for (let i = 0; i < waveSize; i++) {
      const z = rng() < heavyChance ? spawnSiegeZombieAtEdge(true) : spawnZombieAtEdge();
      if (z) spawned++;
    }
    if (spawned > 0) {
      const tag = isCont
        ? `Night ${nightNum} continues`
        : isFinalSiege
          ? 'FINAL SIEGE'
          : isRaidNight
            ? `RAID NIGHT ${nightNum}`
            : `NIGHT ${nightNum}`;
      logEvent(`${tag}: ${spawned} zombies swarming in toward Home Base!`, 'warn');
      reportDirectorEvent('horde_wall', (isFinalSiege || isRaidNight) ? 84 : 58, {
        captionTitle: tag,
        captionSub: isFinalSiege
          ? `${spawned} heavy zombies — ${daysUntilRescue} days until Rescue Chopper!`
          : isRaidNight
            ? `Raid horde (${spawned} zombies) assaulting Home Base!`
            : `${spawned} zombies closing in`
      });
      playSound('groan');
    }
  }
}

function findBlockingBarricadeForBuilding(buildingId, fromX, fromZ) {
  let best = null;
  let bestD = Infinity;
  for (const st of structures) {
    // === FIX_V0910_5_ROAD_FENCE_COLLISION === (Also let zombies attack blocking road_fence structures!)
    if (st.hp > 0 && st.blocksZombies && (st.type === 'road_fence' || st.buildingId === buildingId || st.buildingId === (homeBase ? homeBase.id : -1))) {
      const p = tileToWorld(st.tx, st.tz);
      const d = Math.hypot(p.x - fromX, p.z - fromZ);
      if (d < bestD) { bestD = d; best = st; }
    }
  }
  const b = buildings[buildingId];
  if (!b) return best;
  for (const dr of b.doors) {
    if (dr.barricade && dr.barricade.hp > 0) {
      const p = tileToWorld(dr.tx, dr.tz);
      const d = Math.hypot(p.x - fromX, p.z - fromZ);
      if (d < bestD) { bestD = d; best = dr.barricade; }
    }
  }
  for (const wn of b.windows) {
    if (wn.barricade && wn.barricade.hp > 0) {
      const p = tileToWorld(wn.tx, wn.tz);
      const d = Math.hypot(p.x - fromX, p.z - fromZ);
      if (d < bestD) { bestD = d; best = wn.barricade; }
    }
  }
  return best;
}

function updateZombies(dt, worldState) {
  const { hour } = worldState;
  const isNight = hour >= 20 || hour < 5.5;
  updateZombieSpawns(hour);

  // Nighttime glowing zombie eyes
  const eyeMat = isNight ? zNightEyeMat : zDarkMat;

  for (let i = zombies.length - 1; i >= 0; i--) {
    const z = zombies[i];

    if (z.dead) {
      z.corpseTimer -= dt;
      if (z.corpseTimer < 2) {
        z.rig.root.position.y = 0.06 - (2 - z.corpseTimer) * 0.25;
      }
      if (z.corpseTimer <= 0) {
        scene.remove(z.rig.root);
        zombies.splice(i, 1);
      }
      continue;
    }

    // Scalable mobile perf: zombies > 65 tiles from every alive survivor tick at 1/4 rate!
    let minSurvDist = Infinity;
    for (const s of survivors) {
      if (!s.dead && !s.extracted) {
        const sd = Math.hypot(s.x - z.x, s.z - z.z);
        if (sd < minSurvDist) minSurvDist = sd;
      }
    }
    if (minSurvDist > 68 && z.state === 'wander') {
      z.farSkipAccum = (z.farSkipAccum || 0) + dt;
      if (z.farSkipAccum < 0.25) continue;
      z.farSkipAccum = 0;
    }

    z.rig.eyeL.material = eyeMat;
    z.rig.eyeR.material = eyeMat;

    if (z.hitFlash > 0) {
      z.hitFlash -= dt;
      if (z.hitFlash <= 0) z.rig.skinMat.color.setHex(0x668757);
    }
    if (z.attackCooldown > 0) z.attackCooldown -= dt;
    if (z.attackAnim > 0) z.attackAnim = Math.max(0, z.attackAnim - dt);

    // 1. Check for nearby active flare distraction (unless right next to a survivor)
    let closestSurv = null;
    let closestSurvDist = Infinity;
    for (const s of survivors) {
      if (s.dead || s.extracted) continue;
      const d = Math.hypot(s.x - z.x, s.z - z.z);
      if (d < closestSurvDist) {
        closestSurvDist = d;
        closestSurv = s;
      }
    }

    // Detection check: sight requires clear line-of-sight (no seeing through walls!); hearing only works very close if running
    if (closestSurv) {
      const sightRange = (isNight ? 12.5 : 10.0) + (closestSurv.headlampOn ? 4.0 : 0);
      const hearRange = closestSurv.running ? 4.5 : 2.2;
      const canSee = closestSurvDist < sightRange && hasLineOfSight(z.x, z.z, closestSurv.x, closestSurv.z, true);
      const canHear = closestSurvDist < hearRange;
      const flareActiveNear = activeFlares.some((f) => Math.hypot(f.x - z.x, f.z - z.z) < 34);
      if ((canSee || canHear) && (!flareActiveNear || closestSurvDist < 3.5)) {
        if (z.state !== 'chase' && z.state !== 'attack_barricade') {
          if (rng() < 0.22) playSound('groan');
        }
        z.state = 'chase';
        z.targetSurvivor = closestSurv;
      }
    }

    // Drop chase if survivor died or escaped far away
    if (z.targetSurvivor && (z.targetSurvivor.dead || z.targetSurvivor.extracted || Math.hypot(z.targetSurvivor.x - z.x, z.targetSurvivor.z - z.z) > 26)) {
      z.targetSurvivor = null;
      z.targetBarricade = null;
      z.state = 'wander';
    }

    // 2. Attack survivor if within melee range
    if (z.targetSurvivor && !z.targetSurvivor.dead) {
      const distS = Math.hypot(z.targetSurvivor.x - z.x, z.targetSurvivor.z - z.z);
      if (distS < 1.15) {
        z.facing = Math.atan2(z.targetSurvivor.x - z.x, z.targetSurvivor.z - z.z);
        z.rig.root.rotation.y = z.facing;
        if (z.attackCooldown <= 0) {
          z.attackCooldown = isNight ? 1.15 : 1.35;
          z.attackAnim = 0.35;
          const biteDmg = z.isSoldier ? (isNight ? 14 : 10) : (isNight ? 10 : 7);
          hurtSurvivor(z.targetSurvivor, biteDmg, z.isSoldier ? 'a soldier zombie' : 'a zombie bite');
          tryInfectFromBite(z.targetSurvivor, survivors);
          playSound('groan');
        }
        animateZombieRig(z, 'attack', isNight, dt);
        continue;
      }
    }

    // 3. Attack barricade if standing right beside a targeted barricade
    if (z.state === 'attack_barricade') {
      const bc = z.targetBarricade;
      if (!bc || bc.hp <= 0) {
        z.targetBarricade = null;
        z.state = z.targetSurvivor ? 'chase' : 'wander';
        z.repathTimer = 0;
      } else {
        const bPos = tileToWorld(bc.tx, bc.tz);
        const distB = Math.hypot(bPos.x - z.x, bPos.z - z.z);
        if (distB < 1.55) {
          z.facing = Math.atan2(bPos.x - z.x, bPos.z - z.z);
          z.rig.root.rotation.y = z.facing;
          if (z.attackCooldown <= 0) {
            z.attackCooldown = isNight ? 0.95 : 1.25;
            z.attackAnim = 0.35;
            if (bc.visualRoot) damageStructure(bc, isNight ? 16 : 11); else damageBarricade(bc, isNight ? 14 : 10);
            reportDirectorEvent('horde_wall', 78, { targetPos: bPos, captionTitle: 'HORDE ATTACK', captionSub: `Zombies assaulting ${bc.name || 'barricade'}!` });
          }
          animateZombieRig(z, 'attack', isNight, dt);
          continue;
        }
      }
    }

    // 4. Periodic pathfinding refresh
    z.repathTimer -= dt;
    if (z.repathTimer <= 0 || z.pathIndex >= z.path.length) {
      const cur = worldToTile(z.x, z.z);
      z.repathTimer = 0.85 + rng() * 0.6;

      if (z.state === 'chase' && z.targetSurvivor) {
        const st = worldToTile(z.targetSurvivor.x, z.targetSurvivor.z);
        // Try path respecting barricades first
        const cleanPath = findPath(cur.tx, cur.tz, st.tx, st.tz, true, 1200);
        if (cleanPath) {
          z.path = cleanPath;
          z.pathIndex = 0;
          z.targetBarricade = null;
        } else {
          // Blocked by a barricade! Find the barricade protecting that building & go smash it
          const bId = buildingGrid[st.tz][st.tx];
          // === FIX_V0910_5_ROAD_FENCE_COLLISION === (If outdoors path is blocked by a road fence or perimeter wall, smash it!)
          const bc = bId >= 0
            ? findBlockingBarricadeForBuilding(bId, z.x, z.z)
            : findBlockingBarricadeForBuilding(homeBase ? homeBase.id : -1, z.x, z.z);
          if (bc) {
            const adj = getAdjacentWalkableTile(bc.tx, bc.tz, cur.tx, cur.tz, true);
            if (adj) {
              const bPath = findPath(cur.tx, cur.tz, adj.tx, adj.tz, true, 1200);
              if (bPath) {
                z.state = 'attack_barricade';
                z.targetBarricade = bc;
                z.path = bPath;
                z.pathIndex = 0;
              }
            }
          }
        }
      } else if (z.state === 'attack_barricade' && z.targetBarricade) {
        const adj = getAdjacentWalkableTile(z.targetBarricade.tx, z.targetBarricade.tz, cur.tx, cur.tz, true);
        if (adj) {
          const bPath = findPath(cur.tx, cur.tz, adj.tx, adj.tz, true, 1000);
          if (bPath) { z.path = bPath; z.pathIndex = 0; }
        }
      } else if (z.state === 'investigate' && z.investigatePos) {
        const it = worldToTile(z.investigatePos.x, z.investigatePos.z);
        const iPath = findPath(cur.tx, cur.tz, it.tx, it.tz, true, 1200);
        if (iPath && iPath.length > 1) {
          z.path = iPath;
          z.pathIndex = 0;
        } else {
          // Arrived at sound / flare
          if (!z.investigatePos.isFlare || activeFlares.length === 0) {
            z.state = 'wander';
            z.investigatePos = null;
          }
        }
      } else {
        // === FIX_8_ZOMBIE_DRIFT_AND_BASE_RUSH ===
        // Day: slowly drift inward toward town center; Night: actively rush Home Base & test walls/gates!
        if (isNight && homeBase && !z.homeGuardPos) {
          const goalTile = homeBase.centerTile;
          const rushPath = findPath(cur.tx, cur.tz, goalTile.tx, goalTile.tz, true, 1200);
          if (rushPath) {
            z.path = rushPath;
            z.pathIndex = 0;
          } else {
            // Compound walls/gates block the rush -> target the nearest blocking structure or barricade!
            const bc = findBlockingBarricadeForBuilding(homeBase.id, z.x, z.z);
            if (bc) {
              const adj = getAdjacentWalkableTile(bc.tx, bc.tz, cur.tx, cur.tz, true);
              if (adj) {
                const bPath = findPath(cur.tx, cur.tz, adj.tx, adj.tz, true, 1200);
                if (bPath) {
                  z.state = 'attack_barricade';
                  z.targetBarricade = bc;
                  z.path = bPath;
                  z.pathIndex = 0;
                }
              }
            }
          }
          z.repathTimer = 1.6 + rng() * 1.4;
        } else {
          // Soldier zombies patrol their Army Base post; town zombies drift slowly inward toward town center (78, 78)
          let driftX, driftZ;
          if (z.homeGuardPos) {
            const ht = worldToTile(z.homeGuardPos.x, z.homeGuardPos.z);
            driftX = clamp(ht.tx - cur.tx + randInt(-6, 6), -8, 8);
            driftZ = clamp(ht.tz - cur.tz + randInt(-6, 6), -8, 8);
          } else {
            driftX = cur.tx < 66 ? randInt(2, 14) : cur.tx > 92 ? randInt(-14, -2) : randInt(-10, 10);
            driftZ = cur.tz < 66 ? randInt(2, 14) : cur.tz > 92 ? randInt(-14, -2) : randInt(-10, 10);
          }
          const wx = clamp(cur.tx + driftX, 2, MAP_SIZE - 3);
          const wz = clamp(cur.tz + driftZ, 2, MAP_SIZE - 3);
          if (isWalkable(wx, wz, true)) {
            const wPath = findPath(cur.tx, cur.tz, wx, wz, true, 700);
            if (wPath) { z.path = wPath; z.pathIndex = 0; }
          }
          z.repathTimer = 2.0 + rng() * 2.2;
        }
      }
    }

    // 5. Move along path — faster at night!
    if (z.pathIndex < z.path.length) {
      const wp = z.path[z.pathIndex];
      const tPos = tileToWorld(wp.tx, wp.tz);
      const dx = tPos.x - z.x;
      const dz = tPos.z - z.z;
      const dist = Math.hypot(dx, dz);

      const chasing = z.state === 'chase' || z.state === 'attack_barricade' || z.state === 'investigate';
      // === FIX_V0910_5_ROAD_FENCE_COLLISION === (Road fences now physically block & get attacked instead of passive 0.52x slow!)
      const baseSpeed = (chasing ? (isNight ? 2.65 : 1.75) : (isNight ? 1.35 : 0.95)) * (z.speedMul || 1.0);
      const step = baseSpeed * dt;

      if (dist <= step) {
        z.x = tPos.x;
        z.z = tPos.z;
        z.pathIndex++;
      } else {
        z.x += (dx / dist) * step;
        z.z += (dz / dist) * step;
        const targetAngle = Math.atan2(dx, dz);
        let diff = targetAngle - z.facing;
        while (diff > Math.PI) diff -= Math.PI * 2;
        while (diff < -Math.PI) diff += Math.PI * 2;
        z.facing += diff * Math.min(1, dt * 8);
      }

      animateZombieRig(z, 'move', isNight, dt);

      z.rig.root.position.set(z.x, 0.06, z.z);
      z.rig.root.rotation.y = z.facing;
    }
  }
}

function getTotalZombieKills() { return totalZombieKills; }

export { alertZombiesToNoise, damageZombie, getTotalZombieKills, isRaidNightNum, performDawnCleanup, spawnDistrictGarrisons, spawnZombieAtEdge, spawnZombieAtWorld, updateZombies, zombies };
