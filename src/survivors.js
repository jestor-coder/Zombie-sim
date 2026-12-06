import * as THREE from 'three';
import { HIGH_QUALITY, MAP_SIZE, clamp, pick, rng, tileToWorld, worldToTile } from './config.js';
import { playSound, scene } from './engine.js';
import { POLICE_ARMOURY_DOOR, TILE_OBSTACLE, bedSpots, buildingGrid, buildings, chopTreeAt, farmWaterPumpTile, makeContactShadow, mapGrid } from './world.js';
import { ITEM_META, supplies, takeSupplyItem } from './supplies.js';
import { WEAPONS, computeWeaponShot, consumeWeaponAmmo, getAmmoForWeapon, getBestAvailableWeapon, getCombatRange, getEquippedWeapon, getTotalAmmo, isGunWeapon, syncSurvivorWeaponVisual } from './weapons.js';
import { ARMOR_TIERS, baseStash, breakInDoor, buildBarricade, buildFarmAndWater, buildGate, buildSafeRoad, buildSpikeTrap, buildTyreWall, buildWatchtower, buildWorkbench, claimHomeBase, consumeResources, createOrRepairBarricade, getAdjacentWalkableTile, getIndoorAdjacentWalkableTile, hasLineOfSight, hasResources, homeBase, isWalkable, raycastWalls, repairStructure, spawnArmorDebris, spawnImpactSpark, structures, syncSurvivorArmorVisual, upgradeHomeBase, upgradeStructure } from './base.js';
import { ACTION_PRIORITY, assignActionPath, chooseAction, clearSurvivorAction, failActivePlanStep, interruptSurvivorAI, recordStepResult, setSurvivorAction } from './ai.js';
import { runCloseRangeVerbNow } from './actions.js';
import { discoverNearbyPlaces, hasGrudgeAgainst, initSurvivorMemory, markPlaceItemGone, markPlaceLooted, recordMemoryEvent } from './memory.js';
import { cureInfectionWithAntibiotics, getInfectionSpeedMultiplier, initInfectionState } from './infection.js';
import { emitNoise } from './noise.js';
import { alertZombiesToNoise, damageZombie, zombies } from './zombies.js';
import { camState, dayCount, timeOfDaySec } from './environment.js';
import { getAISettings, hasAnySavedAIKey, logEvent } from './ui.js';
import { playEntityClip } from './modelLoader.js';
import { directorState, reportDirectorEvent, storyMode, triggerSlowMo } from './cinematics.js';
import { incStat, recordDeathStat, recordSleepNight } from './telemetry.js';
import { pruneEmptyAirdrops } from './events.js';

// === SURVIVORS ===
const projectiles = [];
const projGeo = new THREE.SphereGeometry(0.085, 6, 6);
const projMat = new THREE.MeshBasicMaterial({ color: 0xffe484 });

function spawnProjectile(fromX, fromZ, targetX, targetZ, damage, shooter) {
  const mesh = new THREE.Mesh(projGeo, projMat);
  mesh.position.set(fromX, 1.18, fromZ);
  scene.add(mesh);
  const dx = targetX - fromX;
  const dz = targetZ - fromZ;
  const dist = Math.max(0.01, Math.hypot(dx, dz));
  projectiles.push({
    mesh,
    vx: (dx / dist) * 30,
    vz: (dz / dist) * 30,
    life: Math.min(0.7, dist / 30 + 0.08),
    damage,
    shooter
  });
}

function updateProjectiles(dt) {
  for (let i = projectiles.length - 1; i >= 0; i--) {
    const p = projectiles[i];
    const prevX = p.mesh.position.x;
    const prevZ = p.mesh.position.z;
    const nextX = prevX + p.vx * dt;
    const nextZ = prevZ + p.vz * dt;
    p.life -= dt;

    // Check wall collision along segment — bullets never pass through walls!
    const wallHit = raycastWalls(prevX, prevZ, nextX, nextZ, false);
    if (wallHit.hit) {
      spawnImpactSpark(wallHit.x, 1.18, wallHit.z);
      scene.remove(p.mesh);
      projectiles.splice(i, 1);
      continue;
    }

    p.mesh.position.x = nextX;
    p.mesh.position.z = nextZ;

    let hit = false;
    for (const z of zombies) {
      if (z.dead) continue;
      if (Math.hypot(z.x - nextX, z.z - nextZ) < 0.62) {
        damageZombie(z, p.damage, p.shooter);
        spawnImpactSpark(nextX, 1.15, nextZ);
        hit = true;
        break;
      }
    }

    if (hit || p.life <= 0) {
      scene.remove(p.mesh);
      projectiles.splice(i, 1);
    }
  }
}

// Compact Overhead Badge: small name + slim HP bar + tiny status icons (never giant in follow-cam!)
function makeOverheadBadge(label, accentHex) {
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 76;
  const ctx = c.getContext('2d');
  const tex = new THREE.CanvasTexture(c);
  tex.minFilter = THREE.LinearFilter;
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false }));
  sprite.scale.set(1.55, 0.46, 1);
  sprite.position.y = 2.25;
  return { sprite, canvas: c, ctx, tex, label, accentHex };
}

function redrawStatsSprite(s) {
  const { ctx, canvas, tex, label, accentHex } = s.rig.statsUI;
  ctx.clearRect(0, 0, canvas.width, canvas.height);

  // Compact translucent pill
  ctx.fillStyle = 'rgba(12, 18, 30, 0.78)';
  ctx.beginPath();
  ctx.roundRect(14, 6, 228, 62, 14);
  ctx.fill();
  ctx.strokeStyle = accentHex;
  ctx.lineWidth = 3;
  ctx.stroke();

  // Name + role
  ctx.fillStyle = '#ffffff';
  ctx.font = 'bold 21px sans-serif';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(label, 28, 26);

  // Tiny status icons on top-right of pill
  let icons = '';
  if (s.dead) icons = '💀';
  else {
    if (s.armor > 5) icons += '🛡';
    if (s.sleepingBed) icons += '💤';
    if (s.hunger < 45) icons += '🍖';
    if (s.thirst < 45) icons += '💧';
    if (s.fear > 65) icons += '!';
  }
  if (icons) {
    ctx.font = '18px sans-serif';
    ctx.textAlign = 'right';
    ctx.fillText(icons, 232, 26);
  }

  // Thin crisp HP bar underneath
  const hpRatio = clamp(s.health / 100, 0, 1);
  ctx.fillStyle = 'rgba(255, 255, 255, 0.16)';
  ctx.beginPath();
  ctx.roundRect(26, 46, 204, 11, 5);
  ctx.fill();
  ctx.fillStyle = hpRatio > 0.55 ? '#6ee09a' : hpRatio > 0.28 ? '#f4b959' : '#f26060';
  ctx.beginPath();
  ctx.roundRect(26, 46, Math.max(6, Math.round(204 * hpRatio)), 11, 5);
  ctx.fill();

  tex.needsUpdate = true;
}

// === BLOB_CHARACTERS ===
function makeZzzSprite() {
  const c = document.createElement('canvas');
  c.width = 128;
  c.height = 64;
  const ctx = c.getContext('2d');
  ctx.font = 'bold 34px sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.strokeStyle = 'rgba(20, 28, 48, 0.85)';
  ctx.lineWidth = 6;
  ctx.strokeText('Zzz', 64, 34);
  ctx.fillStyle = '#c8ecff';
  ctx.fillText('Zzz', 64, 34);
  const tex = new THREE.CanvasTexture(c);
  tex.minFilter = THREE.LinearFilter;
  const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false }));
  sp.scale.set(0.95, 0.48, 1);
  sp.position.set(0.28, 1.05, 0);
  sp.visible = false;
  return sp;
}

function createJellyBlobRig(def) {
  const root = new THREE.Group();
  const body = new THREE.Group(); // jelly root scaled for squash/stretch, puddle melt & wobble
  root.add(body);

  // Glossy pastel candy jelly material (lightweight clearcoat on phones, optional transmission on high quality)
  const jellyMat = new THREE.MeshPhysicalMaterial({
    color: def.pastel,
    roughness: 0.24,
    metalness: 0.02,
    clearcoat: 0.92,
    clearcoatRoughness: 0.14,
    reflectivity: 0.85,
    emissive: new THREE.Color(0x000000),
    emissiveIntensity: 0.0,
    ...(HIGH_QUALITY ? { transmission: 0.14, thickness: 0.45 } : {})
  });
  const limbMat = new THREE.MeshPhysicalMaterial({
    color: new THREE.Color(def.pastel).offsetHSL(0, 0.04, -0.06),
    roughness: 0.26,
    metalness: 0.02,
    clearcoat: 0.85,
    clearcoatRoughness: 0.16,
    emissive: new THREE.Color(0x000000),
    emissiveIntensity: 0.0
  });
  const whiteMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.18 });
  const pupilMat = new THREE.MeshStandardMaterial({ color: 0x151924, roughness: 0.15 });
  const highlightMat = new THREE.MeshBasicMaterial({ color: 0xffffff });
  const blushMat = new THREE.MeshBasicMaterial({ color: 0xff8fab, transparent: true, opacity: 0.52 });
  const darkMat = new THREE.MeshStandardMaterial({ color: 0x1d2229, roughness: 0.5, metalness: 0.25 });
  const metalMat = new THREE.MeshStandardMaterial({ color: 0x748091, roughness: 0.35, metalness: 0.55 });

  // Soft rounded capsule jelly torso merged smoothly into a slightly squashed sphere head
  const jellyBody = new THREE.Mesh(new THREE.CapsuleGeometry(0.37, 0.32, 10, 18), jellyMat);
  jellyBody.position.y = 0.56;
  jellyBody.scale.set(1.04, 1.0, 0.98);
  jellyBody.castShadow = HIGH_QUALITY;
  jellyBody.receiveShadow = HIGH_QUALITY;
  body.add(jellyBody);

  const headDome = new THREE.Mesh(new THREE.SphereGeometry(0.355, 16, 14), jellyMat);
  headDome.position.set(0, 0.96, 0.01);
  headDome.scale.set(1.06, 0.88, 1.02);
  headDome.castShadow = HIGH_QUALITY;
  body.add(headDome);

  // Cute glossy top highlight bead on the jelly dome
  const jellyGloss = new THREE.Mesh(
    new THREE.SphereGeometry(0.08, 8, 8),
    new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.42 })
  );
  jellyGloss.scale.set(1.3, 0.5, 0.9);
  jellyGloss.position.set(-0.14, 1.22, 0.16);
  body.add(jellyGloss);

  // Face container mounted on front of merged head
  const faceGroup = new THREE.Group();
  faceGroup.position.set(0, 0.94, 0.33);
  body.add(faceGroup);

  // Rosy pastel cheeks
  const cheekGeo = new THREE.SphereGeometry(0.058, 8, 6);
  const cheekL = new THREE.Mesh(cheekGeo, blushMat);
  cheekL.scale.set(1.25, 0.65, 0.35);
  cheekL.position.set(-0.21, -0.05, -0.02);
  const cheekR = cheekL.clone();
  cheekR.position.x = 0.21;
  faceGroup.add(cheekL, cheekR);

  // --- EXPRESSION EYE SETS ---
  function makeBigEye(xPos, pupilScale = 1.0, scleraScale = 1.0) {
    const g = new THREE.Group();
    g.position.set(xPos, 0.03, 0);
    const sclera = new THREE.Mesh(new THREE.SphereGeometry(0.092 * scleraScale, 12, 10), whiteMat);
    sclera.scale.set(1.0, 1.12, 0.58);
    const pupil = new THREE.Mesh(new THREE.SphereGeometry(0.056 * pupilScale, 10, 8), pupilMat);
    pupil.scale.set(1.0, 1.12, 0.62);
    pupil.position.set(0, 0.0, 0.040 * scleraScale);
    const glint = new THREE.Mesh(new THREE.SphereGeometry(0.021 * pupilScale, 6, 6), highlightMat);
    glint.position.set(0.024 * pupilScale, 0.026 * pupilScale, 0.068 * scleraScale);
    g.add(sclera, pupil, glint);
    return g;
  }

  // 1. Happy / Normal shiny eyes
  const eyesNormal = new THREE.Group();
  eyesNormal.add(makeBigEye(-0.135, 1.0, 1.0), makeBigEye(0.135, 1.0, 1.0));
  faceGroup.add(eyesNormal);

  // 2. Angry eyes (shiny eyes + bold slanted furrowed eyebrows)
  const eyesAngry = new THREE.Group();
  eyesAngry.add(makeBigEye(-0.135, 0.92, 0.96), makeBigEye(0.135, 0.92, 0.96));
  const browGeo = new THREE.BoxGeometry(0.16, 0.032, 0.04);
  const browL = new THREE.Mesh(browGeo, pupilMat);
  browL.position.set(-0.13, 0.13, 0.045);
  browL.rotation.z = -0.36;
  const browR = new THREE.Mesh(browGeo, pupilMat);
  browR.position.set(0.13, 0.13, 0.045);
  browR.rotation.z = 0.36;
  eyesAngry.add(browL, browR);
  eyesAngry.visible = false;
  faceGroup.add(eyesAngry);

  // 3. Scared eyes (wide sclera + tiny panicked pupils)
  const eyesScared = new THREE.Group();
  eyesScared.add(makeBigEye(-0.14, 0.52, 1.18), makeBigEye(0.14, 0.52, 1.18));
  eyesScared.visible = false;
  faceGroup.add(eyesScared);

  // 4. Sleeping eyes (closed horizontal lines)
  const eyesSleep = new THREE.Group();
  const lineEyeGeo = new THREE.CapsuleGeometry(0.016, 0.11, 4, 6);
  const sEyeL = new THREE.Mesh(lineEyeGeo, pupilMat);
  sEyeL.rotation.z = Math.PI / 2;
  sEyeL.position.set(-0.135, 0.02, 0.03);
  const sEyeR = sEyeL.clone();
  sEyeR.position.x = 0.135;
  eyesSleep.add(sEyeL, sEyeR);
  eyesSleep.visible = false;
  faceGroup.add(eyesSleep);

  // 5. Dead eyes (X X crossed bars)
  const eyesDead = new THREE.Group();
  const xBarGeo = new THREE.BoxGeometry(0.14, 0.028, 0.03);
  for (const ex of [-0.135, 0.135]) {
    const b1 = new THREE.Mesh(xBarGeo, pupilMat);
    b1.position.set(ex, 0.03, 0.035);
    b1.rotation.z = Math.PI / 4;
    const b2 = new THREE.Mesh(xBarGeo, pupilMat);
    b2.position.set(ex, 0.03, 0.035);
    b2.rotation.z = -Math.PI / 4;
    eyesDead.add(b1, b2);
  }
  eyesDead.visible = false;
  faceGroup.add(eyesDead);

  // --- EXPRESSION MOUTH SETS ---
  const mouthHappy = new THREE.Mesh(
    new THREE.TorusGeometry(0.055, 0.014, 6, 12, Math.PI),
    pupilMat
  );
  mouthHappy.rotation.z = Math.PI;
  mouthHappy.position.set(0, -0.065, 0.035);
  faceGroup.add(mouthHappy);

  const mouthAngry = new THREE.Mesh(
    new THREE.TorusGeometry(0.052, 0.014, 6, 10, Math.PI),
    pupilMat
  );
  mouthAngry.position.set(0, -0.105, 0.035);
  mouthAngry.visible = false;
  faceGroup.add(mouthAngry);

  const mouthScared = new THREE.Mesh(
    new THREE.SphereGeometry(0.044, 10, 8),
    pupilMat
  );
  mouthScared.scale.set(0.85, 1.25, 0.45);
  mouthScared.position.set(0, -0.095, 0.03);
  mouthScared.visible = false;
  faceGroup.add(mouthScared);

  const mouthSleep = new THREE.Mesh(
    new THREE.SphereGeometry(0.024, 8, 6),
    pupilMat
  );
  mouthSleep.scale.set(1.2, 0.7, 0.5);
  mouthSleep.position.set(0, -0.085, 0.032);
  mouthSleep.visible = false;
  faceGroup.add(mouthSleep);

  const mouthDead = new THREE.Mesh(
    new THREE.BoxGeometry(0.11, 0.022, 0.026),
    pupilMat
  );
  mouthDead.position.set(0, -0.09, 0.032);
  mouthDead.visible = false;
  faceGroup.add(mouthDead);

  // --- TWO TINY STUB ARMS (right arm carries scaled weapon/tool hand attach point!) ---
  const stubArmGeo = new THREE.CapsuleGeometry(0.085, 0.14, 6, 10);
  const leftArmPivot = new THREE.Group();
  leftArmPivot.position.set(-0.37, 0.66, 0.04);
  const leftArmMesh = new THREE.Mesh(stubArmGeo, limbMat);
  leftArmMesh.position.set(-0.05, -0.08, 0.03);
  leftArmMesh.rotation.z = 0.42;
  leftArmMesh.castShadow = HIGH_QUALITY;
  leftArmPivot.add(leftArmMesh);
  body.add(leftArmPivot);

  const rightArmPivot = new THREE.Group();
  rightArmPivot.position.set(0.37, 0.66, 0.04);
  const rightArmMesh = new THREE.Mesh(stubArmGeo, limbMat);
  rightArmMesh.position.set(0.05, -0.08, 0.03);
  rightArmMesh.rotation.z = -0.42;
  rightArmMesh.castShadow = HIGH_QUALITY;
  rightArmPivot.add(rightArmMesh);

  // Hand attach point on right stub arm (weapons & gear scaled up ~1.35x to read clearly on camera!)
  const rightHandAttach = new THREE.Group();
  rightHandAttach.position.set(0.11, -0.13, 0.12);
  rightArmPivot.add(rightHandAttach);
  body.add(rightArmPivot);

  // Scaled-up Rifle on stub hand
  const gunGroup = new THREE.Group();
  gunGroup.scale.setScalar(1.36);
  const gunStock = new THREE.Mesh(new THREE.BoxGeometry(0.065, 0.095, 0.20), new THREE.MeshStandardMaterial({ color: 0x7a5230, roughness: 0.8 }));
  gunStock.position.set(0, -0.01, -0.10);
  const gunBody = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.105, 0.30), darkMat);
  gunBody.position.set(0, 0.01, 0.09);
  const gunMag = new THREE.Mesh(new THREE.BoxGeometry(0.05, 0.14, 0.07), darkMat);
  gunMag.position.set(0, -0.08, 0.14);
  gunMag.rotation.x = 0.22;
  const gunBarrel = new THREE.Mesh(new THREE.CylinderGeometry(0.025, 0.028, 0.30, 8), metalMat);
  gunBarrel.rotation.x = Math.PI / 2;
  gunBarrel.position.set(0, 0.035, 0.32);
  const muzzleFlash = new THREE.Mesh(new THREE.SphereGeometry(0.17, 7, 7), new THREE.MeshBasicMaterial({ color: 0xffe066 }));
  muzzleFlash.position.set(0, 0.035, 0.50);
  muzzleFlash.visible = false;
  gunGroup.add(gunStock, gunBody, gunMag, gunBarrel, muzzleFlash);
  rightHandAttach.add(gunGroup);

  // Scaled-up Hammer on stub hand (shown when building/barricading/crafting)
  const hammerGroup = new THREE.Group();
  hammerGroup.scale.setScalar(1.38);
  const hShaft = new THREE.Mesh(new THREE.CylinderGeometry(0.022, 0.024, 0.38, 6), new THREE.MeshStandardMaterial({ color: 0x996b3d }));
  hShaft.rotation.x = Math.PI / 2;
  hShaft.position.z = 0.15;
  const hHead = new THREE.Mesh(new THREE.BoxGeometry(0.18, 0.075, 0.085), metalMat);
  hHead.position.z = 0.34;
  hammerGroup.add(hShaft, hHead);
  hammerGroup.visible = false;
  rightHandAttach.add(hammerGroup);

  // Scaled-up Melee Weapon visual (bat / pipe / axe)
  const meleeGroup = new THREE.Group();
  meleeGroup.scale.setScalar(1.36);
  const meleeShaftMat = new THREE.MeshStandardMaterial({ color: 0xb8844c, roughness: 0.65 });
  const mShaft = new THREE.Mesh(new THREE.CylinderGeometry(0.026, 0.020, 0.56, 7), meleeShaftMat);
  mShaft.rotation.x = Math.PI / 2;
  mShaft.position.z = 0.24;
  const axeBlade = new THREE.Mesh(new THREE.BoxGeometry(0.18, 0.03, 0.14), metalMat);
  axeBlade.position.set(0.08, 0, 0.45);
  axeBlade.visible = false;
  meleeGroup.add(mShaft, axeBlade);
  meleeGroup.visible = false;
  rightHandAttach.add(meleeGroup);

  // --- TWO TINY STUB FEET ---
  const footGeo = new THREE.SphereGeometry(0.125, 10, 8);
  const leftFoot = new THREE.Mesh(footGeo, limbMat);
  leftFoot.scale.set(0.95, 0.62, 1.25);
  leftFoot.position.set(-0.18, 0.08, 0.06);
  leftFoot.castShadow = HIGH_QUALITY;
  const rightFoot = leftFoot.clone();
  rightFoot.position.x = 0.18;
  body.add(leftFoot, rightFoot);

  // --- SCALED BACKPACK & STARTER ARMOR BAND ON BLOB ---
  const backpackGroup = new THREE.Group();
  backpackGroup.scale.setScalar(1.22);
  const packMat = new THREE.MeshStandardMaterial({ color: 0x6b563e, roughness: 0.8 });
  const packMain = new THREE.Mesh(new THREE.CapsuleGeometry(0.17, 0.16, 6, 10), packMat);
  packMain.scale.set(1.15, 1.0, 0.72);
  packMain.position.set(0, 0.52, -0.34);
  const packRoll = new THREE.Mesh(new THREE.CylinderGeometry(0.07, 0.07, 0.36, 10), new THREE.MeshStandardMaterial({ color: 0xd4a96a, roughness: 0.82 }));
  packRoll.rotation.z = Math.PI / 2;
  packRoll.position.set(0, 0.72, -0.33);
  backpackGroup.add(packMain, packRoll);
  backpackGroup.visible = false;
  body.add(backpackGroup);

  // === WEARABLE_ARMOR (Tier 1: cloth wraps + pot helmet | Tier 2: tyre pads + scrap chest | Tier 3: full metal + visor) ===
  const armorGroup = new THREE.Group();

  // Tier 1: Strapped Wood Armour (wooden plank chest & shoulder guards!)
  const armorTier1 = new THREE.Group();
  const woodArmMat = new THREE.MeshStandardMaterial({ color: 0xb8814a, roughness: 0.82 });
  const strapDarkMat = new THREE.MeshStandardMaterial({ color: 0x38281c, roughness: 0.9 });
  const wChest = new THREE.Mesh(new THREE.BoxGeometry(0.54, 0.38, 0.14), woodArmMat);
  wChest.position.set(0, 0.56, 0.36);
  const wBack = wChest.clone();
  wBack.position.z = -0.34;
  const wBelt = new THREE.Mesh(new THREE.TorusGeometry(0.40, 0.036, 6, 16), strapDarkMat);
  wBelt.rotation.x = Math.PI / 2;
  wBelt.position.y = 0.52;
  for (const sx of [-0.42, 0.42]) {
    const sp = new THREE.Mesh(new THREE.BoxGeometry(0.14, 0.22, 0.24), woodArmMat);
    sp.position.set(sx, 0.74, 0.02);
    sp.rotation.z = sx < 0 ? 0.32 : -0.32;
    armorTier1.add(sp);
  }
  armorTier1.add(wChest, wBack, wBelt);
  armorTier1.visible = false;

  // Tier 2: Navy Police Vest (looted at Police Station!)
  const armorTier2 = new THREE.Group();
  const vestBlueMat = new THREE.MeshStandardMaterial({ color: 0x244a8a, roughness: 0.62 });
  const vestTrimMat = new THREE.MeshStandardMaterial({ color: 0x182230, roughness: 0.7 });
  const chestPlate = new THREE.Mesh(new THREE.CylinderGeometry(0.425, 0.41, 0.44, 14), vestBlueMat);
  chestPlate.position.y = 0.56;
  const badge = new THREE.Mesh(new THREE.BoxGeometry(0.10, 0.10, 0.05), new THREE.MeshStandardMaterial({ color: 0xffd166, metalness: 0.6 }));
  badge.position.set(-0.14, 0.66, 0.41);
  const strapT2 = new THREE.Mesh(new THREE.TorusGeometry(0.415, 0.035, 6, 16), vestTrimMat);
  strapT2.rotation.x = Math.PI / 2;
  strapT2.position.y = 0.40;
  armorTier2.add(chestPlate, badge, strapT2);
  armorTier2.visible = false;

  // Tier 3: Full scrap-metal armour + steel helmet with visor
  const armorTier3 = new THREE.Group();
  const heavyMetalMat = new THREE.MeshStandardMaterial({ color: 0x677585, roughness: 0.38, metalness: 0.72 });
  const visorMat = new THREE.MeshStandardMaterial({ color: 0x16202e, emissive: 0x3da5e8, emissiveIntensity: 0.55, roughness: 0.2, metalness: 0.8 });
  const fullCuirass = new THREE.Mesh(new THREE.CylinderGeometry(0.44, 0.42, 0.48, 14), heavyMetalMat);
  fullCuirass.position.y = 0.56;
  const pauldronGeo = new THREE.SphereGeometry(0.18, 10, 8, 0, Math.PI * 2, 0, Math.PI * 0.65);
  for (const sx of [-0.43, 0.43]) {
    const pld = new THREE.Mesh(pauldronGeo, heavyMetalMat);
    pld.position.set(sx, 0.78, 0);
    pld.rotation.z = sx < 0 ? 0.5 : -0.5;
    armorTier3.add(pld);
  }
  const helmet = new THREE.Mesh(new THREE.SphereGeometry(0.39, 14, 10, 0, Math.PI * 2, 0, Math.PI * 0.62), heavyMetalMat);
  helmet.position.set(0, 1.00, 0.01);
  const visor = new THREE.Mesh(new THREE.BoxGeometry(0.46, 0.14, 0.14), visorMat);
  visor.position.set(0, 1.01, 0.34);
  const crest = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.16, 0.42), new THREE.MeshStandardMaterial({ color: 0xc95b42, roughness: 0.5 }));
  crest.position.set(0, 1.37, 0);
  armorTier3.add(fullCuirass, helmet, visor, crest);
  armorTier3.visible = false;

  armorGroup.add(armorTier1, armorTier2, armorTier3);
  body.add(armorGroup);

  // Headlamp strap & lens on top of blob head
  const strap = new THREE.Mesh(new THREE.TorusGeometry(0.32, 0.022, 6, 18), darkMat);
  strap.rotation.x = Math.PI / 2;
  strap.position.set(0, 1.12, 0.01);
  body.add(strap);

  const lampLensMat = new THREE.MeshBasicMaterial({ color: 0x6b7280 });
  const lampLens = new THREE.Mesh(new THREE.CylinderGeometry(0.055, 0.062, 0.055, 8), lampLensMat);
  lampLens.rotation.x = Math.PI / 2;
  lampLens.position.set(0, 1.13, 0.33);
  body.add(lampLens);

  // Volumetric headlamp cone & floor pool (attached to root for wall-clipped night beam)
  const coneGeo = new THREE.ConeGeometry(2.35, 7.6, 14, 1, true);
  coneGeo.translate(0, -3.8, 0);
  coneGeo.rotateX(-Math.PI / 2);
  const headlampCone = new THREE.Mesh(
    coneGeo,
    new THREE.MeshBasicMaterial({ color: 0xfff0b8, transparent: true, opacity: 0.16, side: THREE.DoubleSide, depthWrite: false })
  );
  headlampCone.position.set(0, 1.16, 0.34);
  headlampCone.rotation.x = 0.20;
  headlampCone.visible = false;
  root.add(headlampCone);

  const headlampPool = new THREE.Mesh(
    new THREE.CircleGeometry(2.2, 14),
    new THREE.MeshBasicMaterial({ color: 0xfff0b8, transparent: true, opacity: 0.20, depthWrite: false })
  );
  headlampPool.rotation.x = -Math.PI / 2;
  headlampPool.position.set(0, 0.09, 3.8);
  headlampPool.visible = false;
  root.add(headlampPool);

  const headlampLight = new THREE.PointLight(0xfff2c2, 0, 11, 1.6);
  headlampLight.position.set(0, 1.25, 3.2);
  root.add(headlampLight);

  const statsUI = makeOverheadBadge(def.name, def.hex);
  statsUI.sprite.position.y = 1.92;
  const zzzSprite = makeZzzSprite();
  const shadowDisc = makeContactShadow(1.05, 1.05, 0.04);
  const modelContainer = new THREE.Group();
  root.add(shadowDisc, modelContainer, statsUI.sprite, zzzSprite);

  return {
    root, body, modelContainer, jellyBody, headDome, faceGroup, jellyMat, limbMat,
    eyesNormal, eyesAngry, eyesScared, eyesSleep, eyesDead,
    mouthHappy, mouthAngry, mouthScared, mouthSleep, mouthDead,
    leftArmPivot, rightArmPivot, rightHandAttach, leftFoot, rightFoot,
    armorGroup, armorTier1, armorTier2, armorTier3, backpackGroup, gunGroup, gunBarrel, muzzleFlash, hammerGroup, meleeGroup, meleeShaftMat, axeBlade,
    lampLensMat, headlampCone, headlampPool, headlampLight,
    shadowDisc, statsUI, zzzSprite
  };
}

function setBlobExpression(s, expr) {
  if (s.expression === expr) return;
  s.expression = expr;
  const r = s.rig;
  r.eyesNormal.visible = expr === 'happy';
  r.eyesAngry.visible  = expr === 'angry';
  r.eyesScared.visible = expr === 'scared';
  r.eyesSleep.visible  = expr === 'sleeping';
  r.eyesDead.visible   = expr === 'dead';

  r.mouthHappy.visible  = expr === 'happy';
  r.mouthAngry.visible  = expr === 'angry';
  r.mouthScared.visible = expr === 'scared';
  r.mouthSleep.visible  = expr === 'sleeping';
  r.mouthDead.visible   = expr === 'dead';
}

// === EQUAL_BLANK_SLATE_START === (No preset roles or starter guns — pure AI survival benchmark!)
const survivorDefs = [
  { name: 'Rex',  role: 'survivor', roleLabel: 'AI', pastel: 0xff7a8a, hex: '#ff7a8a', tx: 33, tz: 124, startWeapons: ['bat'], startAmmo: { pistol: 0, shotgun: 0, rifle: 0 } },
  { name: 'Maya', role: 'survivor', roleLabel: 'AI', pastel: 0x68e8b8, hex: '#68e8b8', tx: 34, tz: 125, startWeapons: ['bat'], startAmmo: { pistol: 0, shotgun: 0, rifle: 0 } },
  { name: 'Cole', role: 'survivor', roleLabel: 'AI', pastel: 0xffd966, hex: '#ffd966', tx: 35, tz: 124, startWeapons: ['bat'], startAmmo: { pistol: 0, shotgun: 0, rifle: 0 } }
];

function createSurvivorFromDef(def, idx) {
  const rig = createJellyBlobRig(def);
  const pos = tileToWorld(def.tx, def.tz);
  rig.root.position.set(pos.x, 0.06, pos.z);
  scene.add(rig.root);
  const s = {
    id: idx,
    name: def.name,
    role: def.role,
    roleLabel: def.roleLabel,
    def,
    modelKey: `survivor${idx + 1}`,
    mixer: null,
    animClips: null,
    activeClipName: '',
    activeClipAction: null,
    modelAttached: false,
    animMode: 'idle',
    expression: 'happy',
    rig,
    x: pos.x,
    z: pos.z,
    facing: 0,
    path: [],
    pathIndex: 0,
    action: null,
    idleTimer: 0.35 + idx * 0.45,
    workTimer: 0,
    running: false,
    walkCycle: 0,
    animTime: idx * 2.1,
    // Stats (0-100)
    health: 100,
    hunger: 90 - idx * 4,
    thirst: 88 - idx * 5,
    energy: 92,
    fear: 8,
    armor: 0,
    battery: 100,
    headlampOn: false,
    dead: false,
    extracted: false,
    // Inventory & gear (3 Materials: wood, concrete, steel + Bandages & Antibiotics!)
    hasBackpack: false,
    armorTier: 0,
    pendingEquipArmorTier: 0,
    capacity: 8,
    inventory: {
      food: 1,
      water: 1,
      bandage: 1,
      antibiotics: 0,
      flare: 0,
      flashlight: 0,
      grenade: 0,
      vest: 0,
      mil_armor: 0,
      wood: 1,
      concrete: 0,
      steel: 0
    },
    weapons: [...(def.startWeapons || ['bat'])],
    equippedWeapon: (def.startWeapons && def.startWeapons[0]) || 'bat',
    ammoByType: { ...(def.startAmmo || { pistol: 8, shotgun: 0, rifle: 0 }) },
    ammo: ((def.startAmmo?.pistol || 0) + (def.startAmmo?.shotgun || 0) + (def.startAmmo?.rifle || 0)),
    weaponLevel: 1,
    jamTimer: 0,
    shootCooldown: 0,
    shootAnim: 0,
    flinchAnim: 0,
    hitJiggle: 0,
    flareCooldown: 0,
    sleepCooldown: 0,
    sleepingBed: null,
    targetBuildingId: -1,
    statsRedrawTimer: 0
  };
  s.actionQueue = [];
  s.pausedPlan = [];
  s.pausedPlanSetGameSec = 0;
  s.currentQueueVerb = null;
  s.currentPlanStepIndex = 0;
  s.lastDuskBreakDay = -1;
  // === FIX_V0912_1_STEP_TIMEOUT & FIX_V0912_2_FAILURE_FEEDBACK & FIX_V0912_3_SURVIVAL_REFLEX ===
  s.lastPlanResult = '';
  s.recentStepResults = [];
  s.stepProgressX = pos.x;
  s.stepProgressZ = pos.z;
  s.stepProgressGameSec = 0;
  s.indoorRest = false;
  s.lastSurvivalReflexGoalGameSec = -9999;
  s.aiNeedsThink = false;
  s.aiInterruptedReason = '';
  s.lastAICallMs = 0;
  s.sawCloseZombie = false;
  s.lowHpInterrupted = false;
  s.stepNoiseTimer = 0;
  s.conversationAwakeTimer = 0;
  s.lastThought = '';
  s.discoverTimer = 0.2 + idx * 0.25;
  s.recentVerbs = [];
  s.exhaustionCollapseAccum = 0;
  s.exhaustedCollapseTimer = 0;
  s.collapsedAsleep = false;
  s.lastZombieIntMs = 0;
  s.dangerReflexCd = 0;
  s.recentGiveLog = [];
  s.recentGivePairs = [];
  s.badTargets = new Map();
  s.noActionRealSec = 0;
  s.lastSleepLogNight = -1;
  initSurvivorMemory(s);
  initInfectionState(s);
  syncSurvivorWeaponVisual(s);
  redrawStatsSprite(s);
  return s;
}

const survivors = survivorDefs.map((def, idx) => createSurvivorFromDef(def, idx));

const STRANGER_POOL = [
  { name: 'Elena',  role: 'survivor', roleLabel: 'AI', pastel: 0xc59cff, hex: '#c59cff', startWeapons: ['bat'], startAmmo: { pistol: 0, shotgun: 0, rifle: 0 } },
  { name: 'Marcus', role: 'survivor', roleLabel: 'AI', pastel: 0x7ec8ff, hex: '#7ec8ff', startWeapons: ['bat'], startAmmo: { pistol: 0, shotgun: 0, rifle: 0 } },
  { name: 'Nadia',  role: 'survivor', roleLabel: 'AI', pastel: 0xffb380, hex: '#ffb380', startWeapons: ['bat'], startAmmo: { pistol: 0, shotgun: 0, rifle: 0 } },
  { name: 'Sam',    role: 'survivor', roleLabel: 'AI', pastel: 0xf79ad3, hex: '#f79ad3', startWeapons: ['bat'], startAmmo: { pistol: 0, shotgun: 0, rifle: 0 } }
];
let strangerCursor = 0;

function spawnStrangerSurvivor() {
  if (survivors.length >= 6 || strangerCursor >= STRANGER_POOL.length) return null;
  const tpl = STRANGER_POOL[strangerCursor++];
  const def = { ...tpl, tx: 44, tz: 116 }; // arrives on Suburb collector road!
  const s = createSurvivorFromDef(def, survivors.length);
  survivors.push(s);
  recordMemoryEvent(s, 'Arrived at Maple Suburb looking for other survivors to join.');
  return s;
}

function getInventoryCount(s) {
  const inv = s.inventory;
  return (inv.food || 0) + (inv.water || 0) + (inv.antibiotics || 0) + (inv.bandage || 0) +
         (inv.flare || 0) + (inv.flashlight || 0) + (inv.grenade || 0) +
         (inv.vest || 0) + (inv.mil_armor || 0) +
         (inv.wood || 0) + (inv.concrete || 0) + (inv.steel || 0);
}

function hurtSurvivor(s, rawDamage, sourceLabel = 'damage') {
  if (s.dead) return;
  let dmg = rawDamage;
  if (s.armor > 0 && s.armorTier > 0) {
    const tierInfo = ARMOR_TIERS[s.armorTier] || ARMOR_TIERS[1];
    const prevArmor = s.armor;
    const soaked = Math.min(s.armor, dmg * tierInfo.reduction);
    s.armor = Math.max(0, s.armor - soaked);
    dmg -= soaked;
    if (prevArmor > tierInfo.maxDur * 0.5 && s.armor <= tierInfo.maxDur * 0.5 && s.armor > 0) {
      spawnArmorDebris(s.x, s.z, tierInfo.color, 3);
    }
    if (s.armor <= 0) {
      spawnArmorDebris(s.x, s.z, tierInfo.color, 6);
      logEvent(`${s.name}'s ${tierInfo.name} broke apart!`, 'warn');
      s.armorTier = 0;
    }
    syncSurvivorArmorVisual(s);
  }
  s.health = Math.max(0, s.health - dmg);
  const isPassiveDrain = sourceLabel === 'starvation' || sourceLabel === 'dehydration';
  if (!isPassiveDrain) {
    s.flinchAnim = 0.45;
    s.hitJiggle = 0.55;
    s.fear = clamp(s.fear + 14, 0, 100);
    recordMemoryEvent(s, `Took ${Math.round(dmg)} damage from ${sourceLabel} (HP ${Math.round(s.health)}).`);
    // === FIX_V0910_10_ACTION_OWNER_LADDER & FIX_V0912_1_STEP_TIMEOUT === (Only combat hits hard-break plans; starvation/dehydration DoT NEVER wipes walking paths!)
    const keepFleeing = Boolean(s.action && s.action.type === 'hide');
    interruptSurvivorAI(s, `took damage from ${sourceLabel} (HP ${Math.round(s.health)})`, { keepPath: keepFleeing, hardBreak: true });
    if (s.health > 0 && s.health < 32) {
      reportDirectorEvent('near_death', 88, { subject: s, captionTitle: s.name, captionSub: `critically wounded (${Math.round(s.health)} HP)!` });
    }
    // Wake up if physically attacked while sleeping, resting, or collapsed!
    if (s.collapsedAsleep || s.indoorRest) {
      s.collapsedAsleep = false;
      s.indoorRest = false;
      s.exhaustionCollapseAccum = 0;
      s.rig.zzzSprite.visible = false;
    }
    if (s.sleepingBed) {
      setSurvivorAction(s, null, ACTION_PRIORITY.REFLEX, 'attacked_while_sleeping', { clearQueue: true, sleepCooldown: 7.0 });
    }
  }

  if (s.health <= 0) {
    s.dead = true;
    clearSurvivorAction(s);
    s.headlampOn = false;
    s.rig.headlampCone.visible = false;
    s.rig.headlampPool.visible = false;
    s.rig.headlampLight.intensity = 0;
    s.rig.zzzSprite.visible = false;
    setBlobExpression(s, 'dead');
    // === FIX_V099_8_TELEMETRY ===
    const dtTile = worldToTile(s.x, s.z);
    const dBId = buildingGrid[dtTile.tz][dtTile.tx];
    const dLoc = dBId >= 0 ? buildings[dBId].name : `outdoors (${Math.round(s.x)},${Math.round(s.z)})`;
    // === FIX_V0915_6_TURNED_STAT === (Do NOT increment infectionsTurned on combat death — infection.js increments it only when actually turning!)
    recordDeathStat(s.name, dayCount, timeOfDaySec / 3600, sourceLabel, dLoc);
    logEvent(`${s.name} melted after ${sourceLabel}!`, 'warn');
    reportDirectorEvent('death', 100, { subject: s, captionTitle: s.name, captionSub: `fell to ${sourceLabel}` });
    triggerSlowMo(1.8);
  }
}

function isSurvivorInSafeBase(s) {
  if (!homeBase) return false;
  const ct = worldToTile(s.x, s.z);
  return buildingGrid[ct.tz][ct.tx] === homeBase.id;
}

function getTargetedBuildingIds(excludeSurvivorId) {
  const used = new Set();
  for (const other of survivors) {
    if (other.dead || other.id === excludeSurvivorId) continue;
    if (other.targetBuildingId >= 0) used.add(other.targetBuildingId);
  }
  return used;
}

// === FIX_V099_1_UNREACHABLE_TARGET_BLACKLIST === (Skip unreachable blacklisted targets & locked armoury shelves!)
function getNowGameHours() {
  return dayCount * 24 + timeOfDaySec / 3600;
}

function isTargetKeyBlacklisted(s, key, nowGH = getNowGameHours()) {
  if (!s || !s.badTargets || !key) return false;
  const exp = s.badTargets.get(key);
  if (exp === undefined) return false;
  if (nowGH >= exp) {
    s.badTargets.delete(key);
    return false;
  }
  return true;
}

function isItemBlacklisted(s, item, nowGH = getNowGameHours()) {
  if (!item) return true;
  if (item.roomTag === 'armoury' && POLICE_ARMOURY_DOOR && POLICE_ARMOURY_DOOR.locked) return true;
  return isTargetKeyBlacklisted(s, `item:${item.id}`, nowGH) || isTargetKeyBlacklisted(s, `tile:${item.tx},${item.tz}`, nowGH);
}

// Role-aware & anti-clumping supply search: prefers role buildings and avoids crowding teammates!
function findNearestSupply(s, allowedTypes, preferBuildingTypes = []) {
  const takenBuildings = getTargetedBuildingIds(s.id);
  const nowGH = getNowGameHours();
  let best = null;
  let bestScore = Infinity;
  for (const item of supplies) {
    if (item.taken) continue;
    if (item.reservedBy !== -1 && item.reservedBy !== s.id) continue;
    if (!allowedTypes.includes(item.type)) continue;
    if (isItemBlacklisted(s, item, nowGH)) continue;
    const b = item.buildingId >= 0 ? buildings[item.buildingId] : null;
    const d = Math.hypot(item.wx - s.x, item.wz - s.z);
    let score = d;
    if (b && preferBuildingTypes.length > 0 && preferBuildingTypes.includes(b.type)) {
      score -= 18; // strong role specialty pull so team splits across different stores!
    }
    if (item.buildingId >= 0 && takenBuildings.has(item.buildingId) && (!homeBase || item.buildingId !== homeBase.id)) {
      score += 24; // avoid marching single-file into the same building as a teammate
    }
    if (score < bestScore) {
      bestScore = score;
      best = item;
    }
  }
  return best;
}

function findUnbarricadedBaseOpening() {
  if (!homeBase) return null;
  for (const dr of homeBase.doors) {
    if (!dr.barricade || dr.barricade.hp < dr.barricade.maxHp * 0.65) {
      return { kind: 'door', obj: dr };
    }
  }
  for (const wn of homeBase.windows) {
    if (!wn.barricade || wn.barricade.hp < wn.barricade.maxHp * 0.65) {
      return { kind: 'window', obj: wn };
    }
  }
  return null;
}

// === FIX_V097_1_SLEEP_REFLEX & FIX_V097_3_INDOOR_BED_SLEEP === (Prefer free indoor beds in known buildings!)
function findBestAvailableBed(s, knownOnly = false) {
  const cur = worldToTile(s.x, s.z);
  const kp = s.memory?.knownPlaces || {};
  const disc = s.memory?.discoveredBuildingIds;
  const pickFrom = (restrictKnown) => {
    let best = null;
    let bestScore = -Infinity;
    for (const bed of bedSpots) {
      if (bed.occupantId !== -1 && bed.occupantId !== s.id) continue;
      if (bed.buildingId < 0) continue;
      const b = buildings[bed.buildingId];
      if (!b) continue;
      if (restrictKnown) {
        const isKnown = (homeBase && bed.buildingId === homeBase.id) || Boolean(kp[b.name]) || (disc && disc.has(bed.buildingId));
        if (!isKnown) continue;
      }
      if (!getIndoorAdjacentWalkableTile(bed.tx, bed.tz, bed.buildingId, cur.tx, cur.tz)) continue;
      const bPos = tileToWorld(bed.tx, bed.tz);
      const dist = Math.hypot(bPos.x - s.x, bPos.z - s.z);
      const isBase = homeBase && bed.buildingId === homeBase.id ? 60 : 0;
      const qualityBonus = bed.quality === 'hotel' ? 24 : 0;
      const score = isBase + qualityBonus - dist * 0.85;
      if (score > bestScore) {
        bestScore = score;
        best = bed;
      }
    }
    return best;
  };
  return pickFrom(knownOnly) || (knownOnly ? pickFrom(false) : null);
}

function findNearestZombie(x, z, maxRange, requireLOS = true) {
  let best = null;
  let bestD = maxRange;
  for (const zmb of zombies) {
    if (zmb.dead) continue;
    const d = Math.hypot(zmb.x - x, zmb.z - z);
    if (d < bestD) {
      if (requireLOS && !hasLineOfSight(x, z, zmb.x, zmb.z, false)) continue;
      bestD = d;
      best = zmb;
    }
  }
  return best ? { zombie: best, dist: bestD } : null;
}

// True ONLY when a zombie is actually INSIDE the building (never wakes sleepers for zombies outside the wall!)
function findZombieInsideBuilding(buildingId) {
  if (buildingId < 0) return null;
  for (const zmb of zombies) {
    if (zmb.dead) continue;
    const zt = worldToTile(zmb.x, zmb.z);
    if (buildingGrid[zt.tz][zt.tx] === buildingId) return zmb;
  }
  return null;
}

function findZombieAttackingBase() {
  if (!homeBase) return null;
  for (const zmb of zombies) {
    if (zmb.dead) continue;
    if (zmb.state === 'attack_barricade' && zmb.targetBarricade && zmb.targetBarricade.buildingId === homeBase.id) {
      return zmb;
    }
  }
  return null;
}

function findTeammateNeedingHeal(medic) {
  for (const other of survivors) {
    if (other.dead || other.extracted || other.id === medic.id) continue;
    if (hasGrudgeAgainst(medic, other.name)) continue;
    if (other.health < 70 && Math.hypot(other.x - medic.x, other.z - medic.z) < 18) {
      return other;
    }
  }
  return null;
}

function survivorHasSurplusForBase(s) {
  const inv = s.inventory;
  // === FIX_V0910_3_ANTIBIOTICS_STOCKPILE === (Keep 1 personal antibiotics and deposit extras into Base Crate!)
  return (inv.food || 0) >= 2 || (inv.water || 0) >= 2 || (inv.bandage || 0) >= 2 || (inv.antibiotics || 0) >= 2 ||
         (inv.wood || 0) >= 3 || (inv.concrete || 0) >= 2 || (inv.steel || 0) >= 2;
}

function survivorNeedsFromBaseStash(s) {
  const inv = s.inventory;
  if (s.health < 70 && (inv.bandage || 0) === 0 && (baseStash.bandage || 0) > 0) return 'bandage';
  if (s.thirst < 55 && (inv.water || 0) === 0 && (baseStash.water || 0) > 0) return 'water';
  if (s.hunger < 55 && (inv.food || 0) === 0 && (baseStash.food || 0) > 0) return 'food';
  if (s.ammo < 10 && (baseStash.ammo_pistol || baseStash.ammo || 0) >= 6) return 'ammo';
  return null;
}


function damp(cur, target, rate, dt) {
  return cur + (target - cur) * Math.min(1, rate * dt);
}

function animateSurvivorRig(s, mode, dt) {
  const r = s.rig;
  s.animTime += dt;
  s.animMode = mode;
  const t = s.animTime;
  const blend = 14;

  // Choose expressive blob face automatically from state
  if (mode === 'dead' || s.dead) {
    setBlobExpression(s, 'dead');
  } else if (mode === 'sleep') {
    setBlobExpression(s, 'sleeping');
  } else if (mode === 'shoot') {
    setBlobExpression(s, 'angry');
  } else if (s.fear > 42 || s.flinchAnim > 0 || s.health < 35 || (s.action && s.action.type === 'hide')) {
    setBlobExpression(s, 'scared');
  } else {
    setBlobExpression(s, 'happy');
  }

  // Hit jiggle & bright red candy flash
  if (s.hitJiggle > 0) {
    s.hitJiggle = Math.max(0, s.hitJiggle - dt);
    const flash = clamp(s.hitJiggle / 0.38, 0, 1);
    r.jellyMat.emissive.setHex(0xff2233);
    r.jellyMat.emissiveIntensity = flash * 0.85;
    r.limbMat.emissive.setHex(0xff2233);
    r.limbMat.emissiveIntensity = flash * 0.75;
  } else {
    r.jellyMat.emissiveIntensity = 0;
    r.limbMat.emissiveIntensity = 0;
  }

  let sx = 1.0, sy = 1.0, sz = 1.0;
  let bodyY = 0, bodyZ = 0, bodyRotX = 0, bodyRotZ = 0;
  let lArmX = 0, rArmX = 0, lArmZ = 0, rArmZ = 0;
  let lFootZ = 0.06, rFootZ = 0.06, lFootY = 0.08, rFootY = 0.08;
  let showHammer = false;
  let showZzz = false;

  if (mode === 'idle') {
    // Slow jelly squash & stretch breathing
    const breath = Math.sin(t * 2.4) * 0.065;
    sy = 1.0 + breath;
    sx = 1.0 / Math.sqrt(sy);
    sz = sx;
    lArmZ = Math.sin(t * 2.4) * 0.08;
    rArmZ = -lArmZ;
  } else if (mode === 'walk' || mode === 'run') {
    // Bouncy hop with squash on landing + cute side wobble
    const isRun = mode === 'run';
    const freq = isRun ? 11.2 : 7.6;
    s.walkCycle += dt * freq;
    const hopSin = Math.sin(s.walkCycle);
    const bounce = Math.abs(hopSin);
    const lift = Math.pow(bounce, 0.72);
    bodyY = lift * (isRun ? 0.34 : 0.19);

    // Stretch while airborne, squash wide when feet land!
    const stretchAmt = (lift - 0.38) * (isRun ? 0.38 : 0.24);
    sy = clamp(1.0 + stretchAmt, 0.74, 1.32);
    sx = 1.0 / Math.sqrt(sy);
    sz = sx;

    bodyRotZ = hopSin * (isRun ? 0.16 : 0.10);
    bodyRotX = isRun ? 0.14 : 0.06;

    // Stub arms & feet bounce playfully
    lArmX = -hopSin * (isRun ? 0.75 : 0.45);
    rArmX = hopSin * (isRun ? 0.55 : 0.32) - 0.15;
    lFootZ = 0.06 + hopSin * 0.14;
    rFootZ = 0.06 - hopSin * 0.14;
    lFootY = 0.08 + Math.max(0, hopSin) * 0.09;
    rFootY = 0.08 + Math.max(0, -hopSin) * 0.09;
  } else if (mode === 'shoot') {
    // Quick lunge + stretch toward zombie target!
    const lunge = s.shootAnim > 0 ? Math.sin((s.shootAnim / 0.22) * Math.PI) : 0;
    bodyZ = lunge * 0.20;
    sz = 1.0 + lunge * 0.26;
    sy = 1.0 - lunge * 0.12;
    sx = 1.0 - lunge * 0.10;
    bodyRotX = 0.12 - lunge * 0.14;
    rArmX = -0.95 + lunge * 0.35;
    lArmX = -0.45;
  } else if (mode === 'work') {
    showHammer = true;
    const swing = Math.sin(s.workTimer * 15);
    const hit = Math.max(0, swing);
    bodyZ = hit * 0.14;
    sy = 1.0 + (0.5 - hit) * 0.16;
    sx = 1.0 / Math.sqrt(sy);
    sz = sx + hit * 0.12;
    bodyRotX = 0.14 + hit * 0.14;
    rArmX = -1.25 + swing * 0.85;
    lArmX = -0.4;
  } else if (mode === 'loot') {
    const bob = Math.sin(s.workTimer * 9);
    sy = 0.84 + bob * 0.08;
    sx = 1.0 / Math.sqrt(sy);
    sz = sx;
    bodyRotX = 0.24;
    rArmX = -0.95 + bob * 0.22;
    lArmX = -0.75 - bob * 0.15;
  } else if (mode === 'sleep') {
    // Flatten into a cozy sleeping puddle with floating "Zzz"
    showZzz = true;
    const pulse = Math.sin(t * 1.9) * 0.04;
    sx = 1.44 + pulse;
    sy = 0.34 - pulse * 0.5;
    sz = 1.38 + pulse;
    bodyY = -0.02;
    r.zzzSprite.position.y = 0.92 + Math.sin(t * 2.5) * 0.14;
    r.zzzSprite.position.x = 0.28 + Math.cos(t * 1.8) * 0.07;
  } else if (mode === 'dead') {
    // Deflate & melt into a flat glossy puddle that stays on the ground
    sx = 1.72;
    sy = 0.13;
    sz = 1.66;
    bodyY = -0.02;
  }

  // Superimpose rapid elastic jelly jiggle when hit!
  if (s.hitJiggle > 0) {
    const j = Math.sin(s.hitJiggle * 52) * (s.hitJiggle / 0.55) * 0.24;
    sx += j;
    sy -= j * 0.85;
    sz += j * 0.6;
    bodyRotZ += j * 0.7;
  }

  // === FIX_4_SLEEP_POSE_AND_WEAPONS === (Hide all held weapons while sleeping/melted; restore cleanly on wake!)
  const hideWeapons = mode === 'dead' || mode === 'sleep' || s.sleepingBed !== null;
  const eqIsGun = isGunWeapon(s.equippedWeapon);
  r.hammerGroup.visible = showHammer && !hideWeapons;
  r.gunGroup.visible = !showHammer && !hideWeapons && eqIsGun;
  if (r.meleeGroup) r.meleeGroup.visible = !showHammer && !hideWeapons && !eqIsGun && s.equippedWeapon !== 'fists';
  r.zzzSprite.visible = showZzz;

  const scaleRate = mode === 'dead' ? 5.5 : 15;
  r.body.scale.x = damp(r.body.scale.x, sx, scaleRate, dt);
  r.body.scale.y = damp(r.body.scale.y, sy, scaleRate, dt);
  r.body.scale.z = damp(r.body.scale.z, sz, scaleRate, dt);

  r.body.position.y = damp(r.body.position.y, bodyY, blend, dt);
  r.body.position.z = damp(r.body.position.z, bodyZ, blend, dt);
  r.body.rotation.x = damp(r.body.rotation.x, bodyRotX, blend, dt);
  r.body.rotation.z = damp(r.body.rotation.z, bodyRotZ, blend, dt);

  r.leftArmPivot.rotation.x = damp(r.leftArmPivot.rotation.x, lArmX, blend, dt);
  r.leftArmPivot.rotation.z = damp(r.leftArmPivot.rotation.z, lArmZ, blend, dt);
  r.rightArmPivot.rotation.x = damp(r.rightArmPivot.rotation.x, rArmX, blend, dt);
  r.rightArmPivot.rotation.z = damp(r.rightArmPivot.rotation.z, rArmZ, blend, dt);

  r.leftFoot.position.z = damp(r.leftFoot.position.z, lFootZ, blend, dt);
  r.rightFoot.position.z = damp(r.rightFoot.position.z, rFootZ, blend, dt);
  r.leftFoot.position.y = damp(r.leftFoot.position.y, lFootY, blend, dt);
  r.rightFoot.position.y = damp(r.rightFoot.position.y, rFootY, blend, dt);

  // Expand contact shadow softly when flattened into a puddle
  const shScale = mode === 'dead' ? 1.55 : mode === 'sleep' ? 1.32 : clamp(1.05 - bodyY * 0.45, 0.72, 1.15);
  r.shadowDisc.scale.set(shScale, shScale, 1);

  if (s.mixer) {
    r.modelContainer.rotation.x = mode === 'sleep' ? -Math.PI / 2 : 0;
    r.modelContainer.position.y = mode === 'sleep' ? 0.22 : 0;
    playEntityClip(s, s.flinchAnim > 0.1 ? 'hit' : mode, mode === 'dead');
  }
}

function updateSurvivors(dt, worldState) {
  const { hour } = worldState;
  const isNight = hour >= 20 || hour < 5.5;
  const darkOut = hour >= 19 || hour < 6.0;

  for (const s of survivors) {
    if (s.extracted) {
      s.rig.statsUI.sprite.visible = false;
      continue;
    }
    if (s.dead) {
      s.rig.statsUI.sprite.visible = false;
      animateSurvivorRig(s, 'dead', dt);
      continue;
    }

    const sleeping = s.action && s.action.type === 'sleep' && s.sleepingBed !== null;
    const inBase = isSurvivorInSafeBase(s);
    if (s.conversationAwakeTimer > 0) s.conversationAwakeTimer = Math.max(0, s.conversationAwakeTimer - dt);
    s.discoverTimer -= dt;
    if (s.discoverTimer <= 0) {
      s.discoverTimer = 1.25;
      discoverNearbyPlaces(s, buildings, zombies, farmWaterPumpTile);
    }

    // === FIX_V0913_1_SURVIVAL_REFLEX_NO_CANCEL === (~35% slower hunger/thirst drain so survivors spend time building, fighting & interacting instead of constant drinking!)
    s.hunger = clamp(s.hunger - dt * (sleeping ? 0.065 : 0.135), 0, 100);
    s.thirst = clamp(s.thirst - dt * (sleeping ? 0.085 : 0.17), 0, 100);
    if (!sleeping) {
      s.energy = clamp(s.energy - dt * (s.running ? 0.34 : 0.18), 0, 100);
      if (inBase && s.hunger > 35 && s.thirst > 35 && s.health < 100) {
        s.health = clamp(s.health + dt * 0.45, 0, 100);
      }
    }

    if (s.hunger <= 0) hurtSurvivor(s, dt * 1.4, 'starvation');
    if (s.thirst <= 0) hurtSurvivor(s, dt * 1.8, 'dehydration');
    if (s.dead) continue;

    // === FIX_V0912_3_SURVIVAL_REFLEX === (Safe indoor floor rest when energy < 10% at night inside a bedless building — pauses & resumes plan cleanly!)
    if (s.indoorRest) {
      s.energy = clamp(s.energy + dt * 3.4, 0, 100);
      animateSurvivorRig(s, 'sleep', dt);
      const curRT = worldToTile(s.x, s.z);
      const curRBId = buildingGrid[curRT.tz][curRT.tx];
      const intruderHere = curRBId >= 0 ? findZombieInsideBuilding(curRBId) : findNearestZombie(s.x, s.z, 6, true);
      if (intruderHere || s.energy >= 55 || (!isNight && s.energy >= 35) || s.thirst < 15 || s.hunger < 15) {
        s.indoorRest = false;
        s.rig.zzzSprite.visible = false;
        s.sleepCooldown = intruderHere ? 6.0 : 2.5;
        logEvent(`${s.name} woke up from resting indoors (Energy ${Math.round(s.energy)}%).`);
      }
      continue;
    }
    // === FIX_V097_1_SLEEP_REFLEX === (0-energy collapse turns into REAL vulnerable sleep on the spot until energy >= 35 or attacked!)
    if (s.collapsedAsleep) {
      s.energy = clamp(s.energy + dt * 2.2, 0, 100);
      animateSurvivorRig(s, 'sleep', dt);
      if (s.energy >= 35) {
        s.collapsedAsleep = false;
        s.rig.zzzSprite.visible = false;
        logEvent(`${s.name} staggered back up after collapsing (Energy ${Math.round(s.energy)}%).`, 'warn');
      }
      continue;
    }
    if (!sleeping && s.energy <= 0.5) {
      s.exhaustionCollapseAccum += dt;
      if (s.exhaustionCollapseAccum >= 4) {
        s.exhaustionCollapseAccum = 0;
        s.collapsedAsleep = true;
        setSurvivorAction(s, null, ACTION_PRIORITY.REFLEX, 'exhaustion_collapse', { clearQueue: true });
        const cNight = hour < 12 ? Math.max(1, dayCount - 1) : dayCount;
        recordSleepNight(s.name, cNight, false);
        logEvent(`${s.name} collapsed asleep on the spot from 0% energy (vulnerable)!`, 'warn');
        recordMemoryEvent(s, 'Passed out on the ground from 0% energy! Must find a bed indoors.');
        animateSurvivorRig(s, 'sleep', dt);
        continue;
      }
    } else if (sleeping || s.energy > 5) {
      s.exhaustionCollapseAccum = 0;
    }

    // Headlamp night vision + battery drain/recharge
    const wantsLamp = darkOut && !sleeping && s.battery > 0;
    s.headlampOn = wantsLamp;
    if (wantsLamp) {
      s.battery = clamp(s.battery - dt * 0.55, 0, 100);
      const power = s.battery < 15 ? (0.4 + Math.sin(performance.now() * 0.025) * 0.35) : 1.0;
      const maxBeam = 7.6;
      const fx = Math.sin(s.facing);
      const fz = Math.cos(s.facing);
      const beamCast = raycastWalls(s.x, s.z, s.x + fx * maxBeam, s.z + fz * maxBeam, true);
      const beamLen = clamp(beamCast.dist, 0.65, maxBeam);
      const beamScale = beamLen / maxBeam;

      s.rig.headlampCone.visible = true;
      s.rig.headlampCone.scale.set(Math.max(0.28, beamScale), Math.max(0.28, beamScale), beamScale);
      s.rig.headlampPool.visible = beamLen > 1.0;
      s.rig.headlampPool.position.z = Math.max(0.7, beamLen * 0.52);
      s.rig.headlampPool.scale.setScalar(clamp(beamScale * 1.05, 0.3, 1.0));
      s.rig.headlampLight.position.z = Math.max(0.45, Math.min(2.8, beamLen * 0.45));
      s.rig.headlampLight.distance = Math.max(3.5, beamLen + 2.2);
      const allowRealHeadlampLight = HIGH_QUALITY || (storyMode ? directorState.subject === s : camState.followIndex === s.id);
      s.rig.headlampLight.intensity = allowRealHeadlampLight ? (2.5 * power) : 0;
      s.rig.lampLensMat.color.setHex(0xfff0a6);
    } else {
      s.rig.headlampCone.visible = false;
      s.rig.headlampPool.visible = false;
      s.rig.headlampLight.intensity = 0;
      s.rig.lampLensMat.color.setHex(0x525a66);
      if (inBase) {
        // Recharge headlamp battery while resting at base
        const chargeRate = 2.4;
        s.battery = clamp(s.battery + dt * chargeRate, 0, 100);
      }
    }

    // Fear logic: rises near zombies and at night, falls when resting safely at base
    const closeZombie = findNearestZombie(s.x, s.z, 13);
    if (closeZombie) {
      s.fear = clamp(s.fear + dt * (closeZombie.dist < 6 ? 5.5 : 2.2), 0, 100);
    } else if (inBase && (sleeping || !isNight)) {
      s.fear = clamp(s.fear - dt * (sleeping ? 2.6 : 1.1), 0, 100);
    } else if (isNight && !inBase) {
      s.fear = clamp(s.fear + dt * 1.6, 0, 100);
    } else {
      s.fear = clamp(s.fear - dt * 0.4, 0, 100);
    }

    if (s.shootCooldown > 0) s.shootCooldown -= dt;
    if (s.jamTimer > 0) s.jamTimer = Math.max(0, s.jamTimer - dt);
    if (s.flareCooldown > 0) s.flareCooldown -= dt;
    if (s.sleepCooldown > 0) s.sleepCooldown -= dt;
    if (s.shootAnim > 0) {
      s.shootAnim = Math.max(0, s.shootAnim - dt);
      s.rig.muzzleFlash.visible = s.shootAnim > 0.11;
    } else {
      s.rig.muzzleFlash.visible = false;
    }
    if (s.flinchAnim > 0) s.flinchAnim = Math.max(0, s.flinchAnim - dt);

    const isFollowed = camState.followIndex === s.id;
    s.rig.statsUI.sprite.visible = !isFollowed;
    const badgeScale = clamp(camState.distance * 0.065, 0.72, 1.65);
    s.rig.statsUI.sprite.scale.set(badgeScale, badgeScale * 0.30, 1);
    s.statsRedrawTimer -= dt;
    if (s.statsRedrawTimer <= 0) {
      redrawStatsSprite(s);
      s.statsRedrawTimer = 0.28;
    }

    // === DANGER_REFLEX === (Instant zero-AI-delay survival reflex: flee if zombie <=6m & hurt/unarmed/outnumbered, or fight if cornered & armed!)
    if (s.dangerReflexCd > 0) s.dangerReflexCd = Math.max(0, s.dangerReflexCd - dt);
    if (!sleeping && !s.collapsedAsleep) {
      let near8Count = 0;
      let closest6 = null;
      let closest6D = 6.0;
      let sumZx = 0;
      let sumZz = 0;
      const _drTile = worldToTile(s.x, s.z);
      const _drBId = buildingGrid[_drTile.tz][_drTile.tx];
      for (const zmb of zombies) {
        if (zmb.dead) continue;
        const d = Math.hypot(zmb.x - s.x, zmb.z - s.z);
        if (d <= 8.0) {
          // === FIX_V0912_1_STEP_TIMEOUT === (Ignore zombies behind solid exterior walls unless inside same building or in LOS!)
          if (_drBId >= 0) {
            const zt = worldToTile(zmb.x, zmb.z);
            if (buildingGrid[zt.tz][zt.tx] !== _drBId && !hasLineOfSight(s.x, s.z, zmb.x, zmb.z, false)) continue;
          }
          near8Count++;
          sumZx += zmb.x;
          sumZz += zmb.z;
          if (d < closest6D) {
            closest6D = d;
            closest6 = zmb;
          }
        }
      }
      const isUnarmed = !s.weapons || s.weapons.every((w) => w === 'fists');
      const inDanger = Boolean(closest6 && (s.health < 50 || isUnarmed || near8Count >= 2));
      const alreadyFleeing = Boolean(s.action && s.action.type === 'hide' && s.pathIndex < s.path.length);
      if (inDanger && !alreadyFleeing && s.dangerReflexCd <= 0) {
        let escaped = false;
        const curT = worldToTile(s.x, s.z);
        const curBId = buildingGrid[curT.tz][curT.tx];
        const nightInsideRule = hour >= 18.5 || hour < 5.5;
        let fleeDest = null;

        // === FIX_V0910_4_DAY_CLEAR_NIGHT_INSIDE === (At night, NEVER flee outdoors into the street — retreat to farthest tile inside Maple House / current building or stand & fight!)
        if (nightInsideRule) {
          const avgZx = sumZx / Math.max(1, near8Count);
          const avgZz = sumZz / Math.max(1, near8Count);
          const safeBuilding = (homeBase && curBId === homeBase.id)
            ? homeBase
            : (curBId >= 0 ? buildings[curBId] : homeBase);
          if (safeBuilding && safeBuilding.interiorTiles && safeBuilding.interiorTiles.length) {
            let bestTile = null;
            let bestDist = -1;
            for (const tile of safeBuilding.interiorTiles) {
              if (!isWalkable(tile.tx, tile.tz, false)) continue;
              const tp = tileToWorld(tile.tx, tile.tz);
              const dz = Math.hypot(tp.x - avgZx, tp.z - avgZz);
              if (dz > bestDist && Math.hypot(tp.x - s.x, tp.z - s.z) >= 1.4) {
                bestDist = dz;
                bestTile = tile;
              }
            }
            if (bestTile) {
              fleeDest = { tx: bestTile.tx, tz: bestTile.tz, buildingId: safeBuilding.id, label: safeBuilding.name };
            }
          }
        } else {
          // Daytime: prefer fleeing indoors into Home Base (if not already inside and reasonably close) or nearest indoor building away from pack
          if (homeBase && curBId !== homeBase.id) {
            const hbPos = tileToWorld(homeBase.centerTile.tx, homeBase.centerTile.tz);
            if (Math.hypot(hbPos.x - s.x, hbPos.z - s.z) <= 55) {
              const tile = pick(homeBase.interiorTiles) || homeBase.centerTile;
              fleeDest = { tx: tile.tx, tz: tile.tz, buildingId: homeBase.id, label: homeBase.name };
            }
          }
          if (!fleeDest) {
            const avgZx = sumZx / Math.max(1, near8Count);
            const avgZz = sumZz / Math.max(1, near8Count);
            const awayX = s.x - avgZx;
            const awayZ = s.z - avgZz;
            const awayLen = Math.max(0.1, Math.hypot(awayX, awayZ));
            let bestB = null;
            let bestBScore = Infinity;
            for (const b of buildings) {
              if (b.id === curBId || !b.interiorTiles || !b.interiorTiles.length) continue;
              const bp = tileToWorld(b.centerTile.tx, b.centerTile.tz);
              const db = Math.hypot(bp.x - s.x, bp.z - s.z);
              if (db > 36 || db < 4) continue;
              const dot = ((bp.x - s.x) * awayX + (bp.z - s.z) * awayZ) / (db * awayLen);
              if (dot < -0.25) continue;
              const sc = db - dot * 10;
              if (sc < bestBScore) { bestBScore = sc; bestB = b; }
            }
            if (bestB) {
              const tile = pick(bestB.interiorTiles) || bestB.centerTile;
              fleeDest = { tx: tile.tx, tz: tile.tz, buildingId: bestB.id, label: bestB.name };
            } else {
              for (const stepD of [12, 9, 6]) {
                for (const angOff of [0, 0.55, -0.55, 1.1, -1.1]) {
                  const baseAng = Math.atan2(awayX, awayZ) + angOff;
                  const ft = worldToTile(s.x + Math.sin(baseAng) * stepD, s.z + Math.cos(baseAng) * stepD);
                  const tx = clamp(ft.tx, 2, MAP_SIZE - 3);
                  const tz = clamp(ft.tz, 2, MAP_SIZE - 3);
                  if (isWalkable(tx, tz, false)) {
                    fleeDest = { tx, tz, buildingId: -1, label: 'away from zombies' };
                    break;
                  }
                }
                if (fleeDest) break;
              }
            }
          }
        }

        // === FIX_V0910_10_ACTION_OWNER_LADDER === (Route DANGER_REFLEX through setSurvivorAction at REFLEX priority!)
        if (fleeDest) {
          escaped = setSurvivorAction(s, { type: 'hide', target: fleeDest }, ACTION_PRIORITY.REFLEX, 'danger_flee', { pausePlan: true });
        }
        if (escaped) {
          s.dangerReflexCd = 2.0;
          s.running = true;
          logEvent(`${s.name} fled from ${near8Count} zombie(s) (${Math.round(closest6D)}m away)!`, 'warn');
          const nowMs = Date.now();
          if (nowMs - (s.lastZombieIntMs || 0) >= 30000) {
            s.lastZombieIntMs = nowMs;
            // === FIX_V0911_4_LIVE_AI_PLANS === (DANGER_REFLEX pauses plan & resumes after fleeing unless actually hurt!)
            recordMemoryEvent(s, `Reflex fled from ${near8Count} zombie(s) (${Math.round(closest6D)}m away); plan paused.`);
          }
        } else if (!isUnarmed && s.shootCooldown <= 0 && s.jamTimer <= 0) {
          // Cornered (or holding indoors at night) and armed -> fight back immediately!
          s.dangerReflexCd = 1.0;
          setSurvivorAction(s, { type: 'shoot', target: closest6 }, ACTION_PRIORITY.REFLEX, 'danger_fight_cornered', { direct: true, path: [], workTimer: 0, pausePlan: true });
        }
      }
    }

    // Opportunistic self-defense interrupt while walking or working (routed via setSurvivorAction!)
    if (s.action && s.action.type !== 'shoot' && s.action.type !== 'hide' && s.action.type !== 'break_in' && !sleeping) {
      const combatRange = getCombatRange(s, 0);
      const nearby = findNearestZombie(s.x, s.z, Math.max(combatRange, 5.5));
      if (nearby && nearby.dist <= combatRange && s.shootCooldown <= 0 && s.jamTimer <= 0) {
        setSurvivorAction(s, { type: 'shoot', target: nearby.zombie }, ACTION_PRIORITY.REFLEX, 'self_defense_shoot', { direct: true, path: [], workTimer: 0, pausePlan: true });
      } else if (nearby && nearby.dist < 4.5 && !isGunWeapon(getBestAvailableWeapon(s, nearby.dist)) && s.action.type !== 'hide') {
        setSurvivorAction(s, { type: 'shoot', target: nearby.zombie }, ACTION_PRIORITY.REFLEX, 'self_defense_melee', { direct: true, path: [], workTimer: 0, pausePlan: true });
      }
    }

    if (!s.action) {
      // === FIX_V099_1_UNREACHABLE_TARGET_BLACKLIST === (Retry immediately on newly blacklisted targets + 10s idle safety net!)
      s.noActionRealSec = (s.noActionRealSec || 0) + dt;
      s.idleTimer -= dt;
      if (s.idleTimer <= 0) {
        let assigned = false;
        for (let tries = 0; tries < 3; tries++) {
          const nextAct = chooseAction(s, worldState);
          if (!nextAct) break;
          if (assignActionPath(s, nextAct)) {
            assigned = true;
            break;
          }
        }
        if (!assigned) s.idleTimer = 0.9;
      }
      // === FIX_V0913_1_SURVIVAL_REFLEX_NO_CANCEL === (Never rubber-band Live AI survivors back to Maple House while waiting for an AI plan!)
      const _aiCfgNow = getAISettings();
      const _liveAIOn = Boolean(_aiCfgNow && _aiCfgNow.enabled && hasAnySavedAIKey(_aiCfgNow));
      if (!s.action && !_liveAIOn && s.noActionRealSec > 10) {
        s.noActionRealSec = 0;
        if (s.badTargets) s.badTargets.clear();
        if (homeBase && !inBase) {
          const dest = pick(homeBase.interiorTiles) || homeBase.centerTile;
          assignActionPath(s, { type: 'goto', target: { tx: dest.tx, tz: dest.tz, buildingId: homeBase.id, label: homeBase.name } });
        } else {
          const retryAct = chooseAction(s, worldState);
          if (retryAct) assignActionPath(s, retryAct);
        }
      }
      if (s.conversationAwakeTimer > 0) {
        let nearOther = null;
        let nearD = 10.5;
        for (const o of survivors) {
          if (o.dead || o.id === s.id) continue;
          const d = Math.hypot(o.x - s.x, o.z - s.z);
          if (d < nearD) { nearD = d; nearOther = o; }
        }
        if (nearOther) {
          const tAng = Math.atan2(nearOther.x - s.x, nearOther.z - s.z);
          let diff = tAng - s.facing;
          while (diff > Math.PI) diff -= Math.PI * 2;
          while (diff < -Math.PI) diff += Math.PI * 2;
          s.facing += diff * Math.min(1, dt * 8);
          s.rig.root.rotation.y = s.facing;
        }
      }
      animateSurvivorRig(s, 'idle', dt);
      continue;
    }

    s.noActionRealSec = 0;

    // Travel along A* path
    if (s.pathIndex < s.path.length) {
      // === FIX_V0912_1_STEP_TIMEOUT === (Progress watchdog: if walking moves < 0.5m in 10 game-min (600 game-sec), fail step, blacklist 2h, and replan!)
      const nowStepGSec = dayCount * 86400 + timeOfDaySec;
      if (!s.stepProgressGameSec) {
        s.stepProgressX = s.x;
        s.stepProgressZ = s.z;
        s.stepProgressGameSec = nowStepGSec;
      } else {
        const movedSinceCheck = Math.hypot(s.x - s.stepProgressX, s.z - s.stepProgressZ);
        if (movedSinceCheck >= 0.5) {
          s.stepProgressX = s.x;
          s.stepProgressZ = s.z;
          s.stepProgressGameSec = nowStepGSec;
        } else if (nowStepGSec - s.stepProgressGameSec >= 600) {
          s.stepProgressGameSec = 0;
          failActivePlanStep(s, 'could not reach target (stuck — moved < 0.5m in 10 game-min)', 2);
          continue;
        }
      }
      const wp = s.path[s.pathIndex];
      const tPos = tileToWorld(wp.tx, wp.tz);
      const dx = tPos.x - s.x;
      const dz = tPos.z - s.z;
      const dist = Math.hypot(dx, dz);
      s.running = isNight || s.fear > 42 || s.action.type === 'hide';
      const tiredMul = s.energy < 10 ? 0.50 : s.energy < 22 ? 0.75 : 1.0;
      const speed = (s.running ? 4.4 : 2.6) * tiredMul * getInfectionSpeedMultiplier(s);
      s.stepNoiseTimer = (s.stepNoiseTimer || 0) - dt;
      if (s.stepNoiseTimer <= 0) {
        s.stepNoiseTimer = s.running ? 0.9 : 1.8;
        emitNoise(s.x, s.z, s.running ? 'run' : 'walk', null, s.running ? 'footsteps running' : 'footsteps', false, s.id);
      }
      const step = speed * dt;

      if (dist <= step) {
        s.x = tPos.x;
        s.z = tPos.z;
        s.pathIndex++;
      } else {
        s.x += (dx / dist) * step;
        s.z += (dz / dist) * step;
        const targetAngle = Math.atan2(dx, dz);
        let diff = targetAngle - s.facing;
        while (diff > Math.PI) diff -= Math.PI * 2;
        while (diff < -Math.PI) diff += Math.PI * 2;
        s.facing += diff * Math.min(1, dt * 12);
      }

      animateSurvivorRig(s, s.running ? 'run' : 'walk', dt);

      s.rig.root.position.set(s.x, 0.06, s.z);
      s.rig.root.rotation.y = s.facing;
      continue;
    }

    s.stepProgressGameSec = 0;
    // Execute action at target
    const act = s.action;
    if (act.type === 'goto' || act.type === 'hide') {
      if (act.target.claimBase && !homeBase) {
        claimHomeBase(buildings[act.target.buildingId], s.name);
      }
      if (act.target.depositStash) {
        let deposited = [];
        const onlyItem = act.target.depositItem;
        const keys = onlyItem ? [onlyItem] : ['food', 'water', 'bandage', 'antibiotics', 'wood', 'concrete', 'steel'];
        for (const k of keys) {
          const keep = onlyItem ? 0 : ((k === 'food' || k === 'water' || k === 'bandage' || k === 'antibiotics') ? 1 : 0);
          while ((s.inventory[k] || 0) > keep) {
            s.inventory[k]--;
            baseStash[k] = (baseStash[k] || 0) + 1;
            deposited.push(k);
          }
        }
        if (deposited.length > 0) {
          logEvent(`${s.name} stashed ${deposited.length} item(s) in the Base Crate.`, 'loot');
          recordMemoryEvent(s, `Stashed ${deposited.join(', ')} in Base Crate.`);
          playSound('loot');
        }
      }
      if (act.target.takeStash) {
        const k = act.target.takeStash;
        let tookLabel = '';
        if (k === 'ammo' && (baseStash.ammo_pistol || baseStash.ammo) >= 6) {
          const takeAmt = Math.min(10, baseStash.ammo_pistol || baseStash.ammo);
          if (baseStash.ammo_pistol >= takeAmt) baseStash.ammo_pistol -= takeAmt;
          else baseStash.ammo = Math.max(0, baseStash.ammo - takeAmt);
          s.ammoByType.pistol = (s.ammoByType.pistol || 0) + takeAmt;
          s.ammo = getTotalAmmo(s);
          tookLabel = `+${takeAmt} pistol ammo`;
          logEvent(`${s.name} took ${tookLabel} from the Base Crate.`, 'loot');
          playSound('loot');
        } else if (baseStash[k] > 0) {
          baseStash[k]--;
          // === FIX_V0912_3_SURVIVAL_REFLEX === (Consume immediately on arrival when reflex or empty-bag drink/eat!)
          if (act.target.consumeOnArrival === 'water' && k === 'water') {
            s.thirst = clamp(s.thirst + 54, 0, 100);
            tookLabel = 'water (drank)';
            logEvent(`${s.name} took water from the Base Crate and drank it!`, 'loot');
            recordStepResult(s, 'drink(Base Crate): OK');
            playSound('eat');
          } else if (act.target.consumeOnArrival === 'food' && k === 'food') {
            s.hunger = clamp(s.hunger + 50, 0, 100);
            tookLabel = 'food (ate)';
            logEvent(`${s.name} took food from the Base Crate and ate it!`, 'loot');
            recordStepResult(s, 'eat(Base Crate): OK');
            playSound('eat');
          } else {
            s.inventory[k] = (s.inventory[k] || 0) + 1;
            tookLabel = ITEM_META[k]?.label || k;
            logEvent(`${s.name} took ${tookLabel} from the Base Crate.`, 'loot');
            playSound('loot');
          }
        }
        // Witnesses in base notice who takes scarce items from the Base Crate!
        if (tookLabel && ['antibiotics', 'bandage', 'steel', 'concrete', 'water', 'food', 'ammo'].includes(k)) {
          for (const other of survivors) {
            if (!other.dead && other.id !== s.id && Math.hypot(other.x - s.x, other.z - s.z) <= 12) {
              recordMemoryEvent(other, `Saw ${s.name} take ${tookLabel} from the Base Crate.`);
            }
          }
        }
      }
      // === FIX_V099_6_RULE_BRAIN_DEFENSE_AND_INFECTION === (Hand over antibiotics to infected teammate on arrival!)
      if (act.target.giveTargetId !== undefined) {
        const gItem = act.target.giveItem || 'antibiotics';
        const rec = survivors[act.target.giveTargetId];
        if (rec && !rec.dead && !rec.extracted && (s.inventory[gItem] || 0) > 0) {
          s.inventory[gItem]--;
          rec.inventory[gItem] = (rec.inventory[gItem] || 0) + 1;
          logEvent(`${s.name} gave ${ITEM_META[gItem]?.label || gItem} to ${rec.name}!`, 'loot');
          recordMemoryEvent(rec, `${s.name} gave me ${gItem}!`);
          playSound('loot');
        }
      }
      if (act.target.healTargetId !== undefined) {
        const hItem = 'bandage';
        if ((s.inventory[hItem] || 0) > 0) {
          const patient = survivors[act.target.healTargetId];
          if (patient && !patient.dead && patient.health < 90) {
            s.inventory[hItem]--;
            const healAmt = 40;
            patient.health = clamp(patient.health + healAmt, 0, 100);
            logEvent(`${s.name} bandaged ${patient.name} (+${healAmt} HP)!`, 'loot');
            recordMemoryEvent(patient, `${s.name} healed me with ${hItem} (+${healAmt} HP)!`);
            playSound('eat');
          }
        }
      }
      // If arriving inside a building that has 0 un-taken supplies left, mark it looted!
      if (act.target.buildingId >= 0) {
        const anyLeft = supplies.some((it) => !it.taken && it.buildingId === act.target.buildingId);
        if (!anyLeft) {
          markPlaceLooted(s, buildings[act.target.buildingId].name, worldState.dayCount);
        }
      }
      clearSurvivorAction(s);
      s.idleTimer = 0.8 + rng() * 1.1;
    } else if (act.type === 'eat') {
      s.workTimer -= dt;
      if (s.workTimer <= 0) {
        if (act.target.item === 'antibiotics' && (s.inventory.antibiotics || 0) > 0) {
          cureInfectionWithAntibiotics(s);
          recordMemoryEvent(s, 'Took antibiotics to cure infection.');

        } else if (act.target.item === 'bandage' && s.inventory.bandage > 0) {
          s.inventory.bandage--;
          s.health = clamp(s.health + 40, 0, 100);
          logEvent(`${s.name} wrapped a bandage (+40 HP).`, 'loot');
        } else if (s.inventory.food > 0) {
          s.inventory.food--;
          s.hunger = clamp(s.hunger + 50, 0, 100);
          logEvent(`${s.name} ate food.`, 'loot');
          recordStepResult(s, 'eat: OK');
        }
        playSound('eat');
        clearSurvivorAction(s);
        s.idleTimer = 0.5;
      }
    } else if (act.type === 'drink') {
      s.workTimer -= dt;
      if (s.workTimer <= 0) {
        if (s.inventory.water > 0) {
          s.inventory.water--;
          s.thirst = clamp(s.thirst + 54, 0, 100);
          logEvent(`${s.name} drank water.`, 'loot');
          recordStepResult(s, 'drink: OK');
          playSound('eat');
        }
        clearSurvivorAction(s);
        s.idleTimer = 0.5;
      }
    } else if (act.type === 'loot' || act.type === 'gather') {
      const consumeNow = act.target && act.target.consumeOnArrival ? act.target.consumeOnArrival : null;
      const item = act.type === 'gather' ? act.target.item : (act.target && act.target._srcItem ? act.target._srcItem : act.target);
      if (!item || item.taken) {
        clearSurvivorAction(s);
        s.idleTimer = 0.25;
      } else {
        s.workTimer += dt;
        animateSurvivorRig(s, 'loot', dt);
        if (s.workTimer >= 0.65) {
          takeSupplyItem(item);
          const bName = item.buildingId >= 0 ? buildings[item.buildingId].name : (item.spotName || 'the street');
          if (item.type === 'backpack') {
            s.hasBackpack = true;
            s.capacity = 12;
            s.rig.backpackGroup.visible = true;
            logEvent(`${s.name} equipped a backpack at ${bName} (cap 12).`, 'loot');
          } else if (item.type === 'ammo' || item.type === 'ammo_pistol') {
            s.ammoByType.pistol = (s.ammoByType.pistol || 0) + 12;
            s.ammo = getTotalAmmo(s);
            logEvent(`${s.name} looted pistol ammo (+12) at ${bName}.`, 'loot');
          } else if (item.type === 'ammo_shotgun') {
            s.ammoByType.shotgun = (s.ammoByType.shotgun || 0) + 8;
            s.ammo = getTotalAmmo(s);
            logEvent(`${s.name} looted shotgun shells (+8) at ${bName}.`, 'loot');
          } else if (item.type === 'ammo_rifle') {
            s.ammoByType.rifle = (s.ammoByType.rifle || 0) + 16;
            s.ammo = getTotalAmmo(s);
            logEvent(`${s.name} looted rifle ammo (+16) at ${bName}.`, 'loot');
          } else if (WEAPONS[item.type] && item.type !== 'grenade') {
            if (!s.weapons.includes(item.type)) s.weapons.push(item.type);
            // Bonus starter rounds inside found firearms
            if (item.type === 'pistol') s.ammoByType.pistol += 8;
            else if (item.type === 'shotgun') s.ammoByType.shotgun += 6;
            else if (item.type === 'rifle') s.ammoByType.rifle += 14;
            s.ammo = getTotalAmmo(s);
            s.equippedWeapon = getBestAvailableWeapon(s, 10);
            syncSurvivorWeaponVisual(s);
            logEvent(`${s.name} found ${ITEM_META[item.type].label} at ${bName}!`, 'build');
          } else if (item.type === 'vest') {
            if (s.armorTier < 2) {
              s.armorTier = 2;
              s.armor = Math.max(s.armor, 110);
              syncSurvivorArmorVisual(s);
              logEvent(`${s.name} put on a Police Vest at ${bName}!`, 'build');
            } else {
              s.inventory.vest = (s.inventory.vest || 0) + 1;
              logEvent(`${s.name} packed a Police Vest at ${bName}.`, 'loot');
            }
          } else if (item.type === 'mil_armor') {
            s.armorTier = 3;
            s.armor = 200;
            syncSurvivorArmorVisual(s);
            logEvent(`${s.name} equipped Military Armour at ${bName}!`, 'build');
          } else if (item.type === 'flashlight') {
            s.battery = 100;
            s.inventory.flashlight = (s.inventory.flashlight || 0) + 1;
            logEvent(`${s.name} grabbed a flashlight at ${bName} (battery 100%).`, 'loot');
          } else if (consumeNow === 'water' && item.type === 'water') {
            // === FIX_V0912_3_SURVIVAL_REFLEX === (Consume water straight from shelf — works even when bag is full!)
            s.thirst = clamp(s.thirst + 54, 0, 100);
            logEvent(`${s.name} grabbed water at ${bName} and drank it immediately!`, 'loot');
            recordStepResult(s, `drink(${bName}): OK`);
          } else if (consumeNow === 'food' && item.type === 'food') {
            // === FIX_V0912_3_SURVIVAL_REFLEX === (Consume food straight from shelf — works even when bag is full!)
            s.hunger = clamp(s.hunger + 50, 0, 100);
            logEvent(`${s.name} grabbed food at ${bName} and ate it immediately!`, 'loot');
            recordStepResult(s, `eat(${bName}): OK`);
          } else {
            s.inventory[item.type] = (s.inventory[item.type] || 0) + 1;
            if (item.type === 'wood') incStat('woodGathered', s.name, 1);
            const verb = act.type === 'gather' ? 'gathered' : 'looted';
            logEvent(`${s.name} ${verb} ${ITEM_META[item.type].label} at ${bName}.`, 'loot');
            recordStepResult(s, `${verb} ${item.type} at ${bName}: OK`);
          }
          if (item.buildingId >= 0) {
            const emptyName = buildings[item.buildingId].name;
            const anyLeft = supplies.some((it) => !it.taken && it.buildingId === item.buildingId);
            if (!anyLeft) {
              markPlaceLooted(s, emptyName, worldState.dayCount);
              for (const other of survivors) {
                if (!other.dead && other.id !== s.id) {
                  const ot = worldToTile(other.x, other.z);
                  if (buildingGrid[ot.tz][ot.tx] === item.buildingId) {
                    markPlaceLooted(other, emptyName, worldState.dayCount);
                  }
                }
              }
            } else if (item.type === 'antibiotics') {
              // === FIX_V0915_2_EMPTY_PLACE_MEMORY === (Record "<place>: antibiotics GONE" the moment the last bottle in that building is taken!)
              const anyAbLeft = supplies.some((it) => !it.taken && it.buildingId === item.buildingId && it.type === 'antibiotics');
              if (!anyAbLeft) {
                markPlaceItemGone(s, emptyName, 'antibiotics');
                for (const other of survivors) {
                  if (!other.dead && other.id !== s.id) {
                    const ot = worldToTile(other.x, other.z);
                    if (buildingGrid[ot.tz][ot.tx] === item.buildingId) {
                      markPlaceItemGone(other, emptyName, 'antibiotics');
                    }
                  }
                }
              }
            }
          } else {
            // === FIX_V0915_1_AIRDROP_PLACE === (Remove temporary Airdrop place immediately once its last item is taken!)
            pruneEmptyAirdrops();
          }
          playSound('loot');
          clearSurvivorAction(s);
          s.idleTimer = 0.4;
        }
      }
    } else if (act.type === 'build') {
      s.workTimer += dt;
      animateSurvivorRig(s, 'work', dt);
      if (s.workTimer >= 1.35) {
        const t = act.target;
        if (hasResources(s, t.cost)) {
          consumeResources(s, t.cost);
          let built = null;
          if (t.structureType === 'workbench') built = buildWorkbench(t.tx, t.tz, t.buildingId);
          else if (t.structureType === 'gate') built = buildGate(t.tx, t.tz, t.rotY || 0, t.buildingId, t.label);
          else if (t.structureType === 'wall') built = buildBarricade(t.tx, t.tz, t.rotY || 0, t.buildingId, t.label);
          else if (t.structureType === 'watchtower') built = buildWatchtower(t.tx, t.tz, t.buildingId);
          else if (t.structureType === 'spiketrap') built = buildSpikeTrap(t.tx, t.tz, t.buildingId);
          else if (t.structureType === 'tyrewall') built = buildTyreWall(t.tx, t.tz, t.rotY || 0, t.buildingId);
          else if (t.structureType === 'farm') built = buildFarmAndWater(t.tx, t.tz, t.buildingId);
          if (built) {
            incStat('structuresBuilt', s.name);
            logEvent(`${s.name} built ${built.name}!`, 'build');
            const bwPos = tileToWorld(built.tx, built.tz);
            reportDirectorEvent('build_done', 74, { subject: s, targetPos: bwPos, captionTitle: `${s.name} BUILDING`, captionSub: `Built ${built.name}` });
            playSound('hammer');
          }
        }
        clearSurvivorAction(s);
        s.idleTimer = 0.5;
      }
    } else if (act.type === 'repair') {
      s.workTimer += dt;
      animateSurvivorRig(s, 'work', dt);
      if (s.workTimer >= 1.1) {
        const st = structures[act.target.structureId];
        if (st && st.hp > 0 && hasResources(s, { wood: 1 })) {
          consumeResources(s, { wood: 1 });
          repairStructure(st, s.name);
        }
        clearSurvivorAction(s);
        s.idleTimer = 0.45;
      }
    } else if (act.type === 'craft') {
      s.workTimer += dt;
      animateSurvivorRig(s, 'work', dt);
      if (s.workTimer >= 1.25) {
        if (act.target.item === 'weapon' && s.inventory.tools > 0 && s.weaponLevel < 3) {
          s.inventory.tools--;
          s.weaponLevel++;
          s.rig.gunBarrel.scale.y = 1 + (s.weaponLevel - 1) * 0.45;
          s.rig.gunBarrel.position.z = 0.32 + (s.weaponLevel - 1) * 0.06;
          logEvent(`${s.name} crafted a Lv.${s.weaponLevel} Gun at the Workbench!`, 'build');
          playSound('upgrade');
        } else if (act.target.tier && ARMOR_TIERS[act.target.tier]) {
          const recipe = ARMOR_TIERS[act.target.tier];
          if (hasResources(s, recipe.cost)) {
            consumeResources(s, recipe.cost);
            s.pendingEquipArmorTier = act.target.tier;
            logEvent(`${s.name} crafted ${recipe.name}!`, 'build');
            playSound('upgrade');
          }
        }
        clearSurvivorAction(s);
        s.idleTimer = 0.3;
      }
    } else if (act.type === 'equip') {
      s.workTimer -= dt;
      if (s.workTimer <= 0) {
        const tier = act.target.tier || 1;
        const recipe = ARMOR_TIERS[tier];
        if (recipe) {
          s.armorTier = tier;
          s.armor = recipe.maxDur;
          s.pendingEquipArmorTier = 0;
          syncSurvivorArmorVisual(s);
          logEvent(`${s.name} equipped ${recipe.name}!`, 'build');
          reportDirectorEvent('armor_equip', 60, { subject: s, captionTitle: s.name, captionSub: `equipped ${recipe.name}` });
          playSound('upgrade');
        }
        clearSurvivorAction(s);
        s.idleTimer = 0.4;
      }
    } else if (act.type === 'approach_verb') {
      const target = survivors[act.target.targetId];
      if (!target || target.dead) {
        clearSurvivorAction(s);
        s.idleTimer = 0.25;
      } else {
        const dist = Math.hypot(target.x - s.x, target.z - s.z);
        if (dist > 3.6 && s.workTimer < 0.1) {
          // Target moved while we walked — re-path once to follow right up to them!
          const ot = worldToTile(target.x, target.z);
          s.workTimer = 0.2;
          assignActionPath(s, { type: 'approach_verb', target: { ...act.target, tx: ot.tx, tz: ot.tz } });
        } else {
          s.facing = Math.atan2(target.x - s.x, target.z - s.z);
          s.rig.root.rotation.y = s.facing;
          runCloseRangeVerbNow(s, act.target.verb, target, act.target.args || {}, worldState, (listener, reason) => interruptSurvivorAI(listener, reason));
          clearSurvivorAction(s);
          s.idleTimer = 0.45;
        }
      }
    } else if (act.type === 'follow_bodyguard') {
      const target = survivors[act.target.targetId];
      act.target.timer = (act.target.timer || 24) - dt;
      act.target.repathCd = Math.max(0, (act.target.repathCd || 0) - dt);
      if (!target || target.dead || act.target.timer <= 0) {
        clearSurvivorAction(s);
        s.idleTimer = 0.4;
      } else {
        // Protect teammate if any zombie threatens either of us!
        const zNearMe = findNearestZombie(s.x, s.z, 7.5, true);
        const zNearBuddy = findNearestZombie(target.x, target.z, 7.5, true);
        const threatObj = zNearMe || zNearBuddy;
        if (threatObj && s.shootCooldown <= 0 && s.jamTimer <= 0 && hasLineOfSight(s.x, s.z, threatObj.zombie.x, threatObj.zombie.z, false)) {
          setSurvivorAction(s, { type: 'shoot', target: threatObj.zombie }, ACTION_PRIORITY.REFLEX, 'bodyguard_defend', { direct: true, path: [], workTimer: 0 });
        } else {
          const d = Math.hypot(target.x - s.x, target.z - s.z);
          if (d > 3.2 && act.target.repathCd <= 0) {
            const ot = worldToTile(target.x, target.z);
            const cur = worldToTile(s.x, s.z);
            const adj = getAdjacentWalkableTile(ot.tx, ot.tz, cur.tx, cur.tz, false) || ot;
            act.target.tx = adj.tx;
            act.target.tz = adj.tz;
            act.target.repathCd = 1.2;
            assignActionPath(s, act);
          } else {
            s.facing = Math.atan2(target.x - s.x, target.z - s.z);
            s.rig.root.rotation.y = s.facing;
            animateSurvivorRig(s, 'idle', dt);
          }
        }
      }
    // === FIX_V0910_6_TREE_CHOP_VALIDATE === (Re-validate live unchopped obstacle tree & proximity every tick and before awarding wood!)
    } else if (act.type === 'chop_tree') {
      const tree = act.target?.tree;
      const treeLive = Boolean(
        tree && !tree.chopped &&
        mapGrid[tree.tz]?.[tree.tx] === TILE_OBSTACLE &&
        (tree.reservedBy === -1 || tree.reservedBy === s.id) &&
        Math.hypot(tree.wx - s.x, tree.wz - s.z) <= 2.8
      );
      if (!treeLive || !s.weapons.includes('axe')) {
        clearSurvivorAction(s, 'tree_gone_or_invalid');
        s.idleTimer = 0.3;
      } else {
        tree.reservedBy = s.id;
        if (s.workTimer === 0) {
          s.equippedWeapon = 'axe';
          syncSurvivorWeaponVisual(s);
          logEvent(`${s.name} started chopping a tree for wood...`, 'build');
          reportDirectorEvent('build_done', 70, { subject: s, targetPos: { x: tree.wx, z: tree.wz }, captionTitle: `${s.name} CHOPPING WOOD`, captionSub: 'Felling tree with Fire Axe (noisy!)' });
        }
        s.facing = Math.atan2(tree.wx - s.x, tree.wz - s.z);
        s.rig.root.rotation.y = s.facing;
        const prevSec = Math.floor(s.workTimer);
        s.workTimer += dt;
        animateSurvivorRig(s, 'work', dt);
        if (Math.floor(s.workTimer) !== prevSec) {
          playSound('hammer');
          emitNoise(s.x, s.z, 'melee', 14, `${s.name} chopping wood`, false, s.id);
        }
        if (s.workTimer >= 3.8) {
          const stillLive = Boolean(!tree.chopped && mapGrid[tree.tz]?.[tree.tx] === TILE_OBSTACLE);
          if (stillLive && chopTreeAt(tree)) {
            s.inventory.wood = (s.inventory.wood || 0) + 3;
            incStat('chops', s.name, 1);
            incStat('woodGathered', s.name, 3);
            spawnArmorDebris(tree.wx, tree.wz, 0x8a6139, 5);
            logEvent(`${s.name} chopped down a tree (+3 Wood)!`, 'loot');
            recordMemoryEvent(s, 'Chopped down a tree with Fire Axe (+3 wood).');
            playSound('loot');
          }
          clearSurvivorAction(s, 'chop_complete');
          s.idleTimer = 0.45;
        }
      }
    } else if (act.type === 'drink_pump') {
      s.workTimer += dt;
      animateSurvivorRig(s, 'loot', dt);
      if (s.workTimer >= 1.0) {
        s.thirst = 100;
        s.inventory.water = Math.min(3, (s.inventory.water || 0) + 1);
        logEvent(`${s.name} drank fresh water and refilled a bottle at Edgewater Farm Water Pump!`, 'loot');
        recordMemoryEvent(s, 'Drank & refilled water at Edgewater Farm Water Pump.');
        playSound('eat');
        clearSurvivorAction(s);
        s.idleTimer = 0.4;
      }
    } else if (act.type === 'secureRoad') {
      if (s.workTimer === 0) {
        const destB = buildings[act.target.toId];
        logEvent(`${s.name} started building a Safe Road to ${destB ? destB.name : 'town'}...`, 'build');
        reportDirectorEvent('build_done', 74, { subject: s, captionTitle: `${s.name} BUILDING ROAD`, captionSub: `Securing road to ${destB ? destB.name : 'town'}` });
      }
      s.workTimer += dt;
      animateSurvivorRig(s, 'work', dt);
      if (s.workTimer >= 2.2) {
        if (hasResources(s, act.target.cost)) {
          consumeResources(s, act.target.cost);
          buildSafeRoad(act.target.fromId, act.target.toId, s.name, s);
        }
        clearSurvivorAction(s);
        s.idleTimer = 0.6;
      }
    } else if (act.type === 'barricade') {
      if (!hasResources(s, { wood: 1 })) {
        clearSurvivorAction(s);
      } else {
        s.workTimer += dt;
        animateSurvivorRig(s, 'work', dt);
        if (s.workTimer >= 1.35) {
          consumeResources(s, { wood: 1 });
          const bonus = homeBase ? (homeBase.baseLevel - 1) * 40 : 0;
          createOrRepairBarricade(act.target.obj, act.target.kind, bonus);
          incStat('structuresBuilt', s.name);
          const bName = buildings[act.target.obj.buildingId].name;
          logEvent(`${s.name} barricaded a ${act.target.kind} at ${bName}.`, 'build');
          playSound('hammer');
          clearSurvivorAction(s);
          s.idleTimer = 0.65;
        }
      }
    } else if (act.type === 'upgrade') {
      s.workTimer += dt;
      animateSurvivorRig(s, 'work', dt);
      if (s.workTimer >= 1.15) {
        if (act.target.structureId !== undefined) {
          const st = structures[act.target.structureId];
          if (st && st.hp > 0 && hasResources(s, act.target.cost)) {
            consumeResources(s, act.target.cost);
            upgradeStructure(st, s.name);
          }
        } else if (act.target.kind === 'armor' && s.inventory.armor > 0) {
          s.inventory.armor--;
          s.armor = clamp(s.armor + 48, 0, 100);
          s.rig.armorGroup.visible = true;
          logEvent(`${s.name} strapped on armor scraps (${Math.round(s.armor)} armor).`, 'build');
          playSound('upgrade');
        } else if (act.target.kind === 'weapon' && s.inventory.tools > 0 && s.weaponLevel < 3) {
          s.inventory.tools--;
          s.weaponLevel++;
          s.rig.gunBarrel.scale.y = 1 + (s.weaponLevel - 1) * 0.45;
          s.rig.gunBarrel.position.z = 0.28 + (s.weaponLevel - 1) * 0.06;
          logEvent(`${s.name} upgraded their gun to Lv.${s.weaponLevel}!`, 'build');
          playSound('upgrade');
        } else if (act.target.kind === 'base' && homeBase && homeBase.baseLevel < 4) {
          if (s.inventory.wood >= 2) s.inventory.wood -= 2;
          else if (s.inventory.tools >= 1) s.inventory.tools--;
          else if (s.inventory.fuel >= 1) s.inventory.fuel--;
          upgradeHomeBase(s.name);
        }
        clearSurvivorAction(s);
        s.idleTimer = 0.7;
      }
    // === FIX_V097_3_INDOOR_BED_SLEEP === (NEVER start sleeping outdoors — must be indoors beside a free bed; stay asleep until energy >= 70!)
    } else if (act.type === 'sleep') {
      const bed = act.target;
      const bPos = bed ? tileToWorld(bed.tx, bed.tz) : null;
      if (!bed || !bPos || bed.buildingId < 0) {
        clearSurvivorAction(s);
        continue;
      }
      if (s.sleepingBed === null) {
        if (bed.occupantId !== -1 && bed.occupantId !== s.id) {
          const altBed = findBestAvailableBed(s, true);
          clearSurvivorAction(s);
          if (altBed) assignActionPath(s, { type: 'sleep', target: altBed });
          continue;
        }
        const curT = worldToTile(s.x, s.z);
        const insideSameBuilding = buildingGrid[curT.tz][curT.tx] === bed.buildingId;
        const distToBed = Math.hypot(bPos.x - s.x, (bPos.z + 0.5) - s.z);
        if (!insideSameBuilding || distToBed > 2.6) {
          // Not actually at the indoor bed yet -> re-path indoors to the bed; never sleep outdoors!
          if (!assignActionPath(s, { type: 'sleep', target: bed })) {
            clearSurvivorAction(s);
            s.idleTimer = 0.6;
          }
          continue;
        }
        // === FIX_V099_7_SLEEP_LOOP & FIX_V0911_5_ACTION_OWNER === (Enter bed via single action owner!)
        setSurvivorAction(s, s.action, s.actionPriority || ACTION_PRIORITY.REFLEX, 'enter_bed', { enterBed: bed });
        s.conversationAwakeTimer = 0;
        const sleepNightNum = hour < 12 ? Math.max(1, dayCount - 1) : dayCount;
        recordSleepNight(s.name, sleepNightNum, true);
        if (s.lastSleepLogNight !== sleepNightNum) {
          s.lastSleepLogNight = sleepNightNum;
          logEvent(`${s.name} went to sleep indoors at ${buildings[bed.buildingId].name} (${bed.quality} bed).`);
        }
      }
      s.rig.root.position.set(bPos.x, 0.56, bPos.z + 0.55);
      s.rig.root.rotation.y = 0;
      animateSurvivorRig(s, 'sleep', dt);

      const recoverRate = bed.quality === 'hotel' ? 6.8 : 4.2;
      const healRate = bed.quality === 'hotel' ? 2.2 : 1.0;
      s.energy = clamp(s.energy + dt * recoverRate, 0, 100);
      if (s.hunger > 25 && s.thirst > 25) s.health = clamp(s.health + dt * healRate, 0, 100);

      // === FIX_V099_7_SLEEP_LOOP === (Stay asleep until energy >= 75/dawn — never bounce at 50 energy from outside gate banging!)
      const intruder = findZombieInsideBuilding(bed.buildingId);
      const baseAttacked = Boolean(homeBase && bed.buildingId === homeBase.id && s.energy >= 75 && findZombieAttackingBase());
      const restedForDay = !isNight && s.energy >= 75;
      const fullyRestedNight = isNight && s.energy >= 95;
      const urgentNeed = s.hunger < 12 || s.thirst < 12;
      const wakeUp = Boolean(intruder || baseAttacked || restedForDay || fullyRestedNight || urgentNeed);
      if (wakeUp) {
        s.rig.zzzSprite.visible = false;
        s.rig.body.rotation.x = 0;
        s.rig.body.position.y = 0;
        s.rig.root.position.set(s.x, 0.06, s.z);
        clearSurvivorAction(s);
        s.sleepCooldown = (intruder || baseAttacked) ? 6.0 : 2.0;
        s.idleTimer = 0.25;
      }
    } else if (act.type === 'break_in') {
      const dr = act.target;
      if (!dr || !dr.locked) {
        clearSurvivorAction(s);
        s.idleTimer = 0.25;
      } else {
        const dp = tileToWorld(dr.tx, dr.tz);
        s.facing = Math.atan2(dp.x - s.x, dp.z - s.z);
        s.rig.root.rotation.y = s.facing;
        s.workTimer += dt;
        animateSurvivorRig(s, 'work', dt);
        if (breakInDoor(dr, s.name, dt)) {
          clearSurvivorAction(s);
          s.idleTimer = 0.3;
        }
      }
    } else if (act.type === 'shoot') {
      const z = act.target;
      const zDist = z ? Math.hypot(z.x - s.x, z.z - s.z) : Infinity;
      const bestWId = getBestAvailableWeapon(s, zDist);
      if (bestWId !== s.equippedWeapon) {
        s.equippedWeapon = bestWId;
        syncSurvivorWeaponVisual(s);
      }
      const wDef = getEquippedWeapon(s);
      const maxRange = getCombatRange(s, 2);

      if (!z || z.dead || zDist > maxRange + 2 || !hasLineOfSight(s.x, s.z, z.x, z.z, false)) {
        clearSurvivorAction(s);
      } else if (wDef.kind === 'melee' && zDist > wDef.range + 0.35) {
        // Close distance for melee strike
        const step = 3.2 * dt;
        s.x += ((z.x - s.x) / zDist) * step;
        s.z += ((z.z - s.z) / zDist) * step;
        s.facing = Math.atan2(z.x - s.x, z.z - s.z);
        s.rig.root.position.set(s.x, 0.06, s.z);
        s.rig.root.rotation.y = s.facing;
        animateSurvivorRig(s, 'run', dt);
      } else if (s.jamTimer > 0) {
        animateSurvivorRig(s, 'work', dt);
      } else {
        s.facing = Math.atan2(z.x - s.x, z.z - s.z);
        s.rig.root.rotation.y = s.facing;
        animateSurvivorRig(s, 'shoot', dt);

        // Throw frag grenade if surrounded by 3+ clustered zombies!
        if (s.inventory.grenade > 0 && zDist > 4.2 && zDist <= 11.5 && s.shootCooldown <= 0) {
          const cluster = zombies.filter((zm) => !zm.dead && Math.hypot(zm.x - z.x, zm.z - z.z) <= 3.8);
          if (cluster.length >= 3) {
            s.inventory.grenade--;
            s.shootCooldown = 1.5;
            s.shootAnim = 0.25;
            for (const cz of cluster) damageZombie(cz, WEAPONS.grenade.damage, s);
            spawnImpactSpark(z.x, 0.9, z.z);
            playSound('flare');
            emitNoise(z.x, z.z, 'grenade', WEAPONS.grenade.noise, 'grenade explosion', false, s.id);
            logEvent(`${s.name} threw a Frag Grenade! (${cluster.length} zombies hit!)`, 'warn');
            reportDirectorEvent('combat', 84, { subject: s, other: z, captionTitle: s.name, captionSub: `FRAG GRENADE — ${cluster.length} zombies blasted!` });
            clearSurvivorAction(s);
            continue;
          }
        }

        if (s.shootCooldown <= 0) {
          const shot = computeWeaponShot(wDef.id, zDist, s.weaponLevel, rng);
          if (shot.jammed) {
            s.jamTimer = 1.55;
            s.shootCooldown = 0.5;
            playSound('thud');
            logEvent(`${s.name}'s ${wDef.name} jammed! Clearing...`, 'warn');
            continue;
          }

          // === FIX_V096_EXHAUSTION_STAKES === (Exhausted <10 energy: 1.45x slower combat & 25% miss chance!)
          const exhCdMul = s.energy < 10 ? 1.45 : 1.0;
          const exhMiss = s.energy < 10 && rng() < 0.25;
          if (wDef.kind === 'melee') {
            s.shootCooldown = wDef.cooldown * exhCdMul;
            s.shootAnim = 0.22;
            if (!exhMiss) damageZombie(z, shot.damage, s);
            else logEvent(`${s.name} swung weakly from exhaustion and missed!`, 'warn');
            playSound('thud');
            emitNoise(s.x, s.z, 'melee', shot.noise, 'melee fight', false, s.id);
            clearSurvivorAction(s);
          } else if (consumeWeaponAmmo(s, wDef.id)) {
            s.shootCooldown = Math.max(0.36, wDef.cooldown - (s.weaponLevel - 1) * 0.08) * exhCdMul;
            s.shootAnim = 0.22;
            const pellets = shot.pellets || 1;
            const dmgPerPellet = exhMiss ? 0 : (shot.damage / pellets);
            for (let p = 0; p < pellets; p++) {
              const spread = (pellets > 1 ? (p - 1) * 0.28 : 0) + (exhMiss ? 0.9 : 0);
              spawnProjectile(s.x, s.z, z.x + spread, z.z - spread * 0.7, dmgPerPellet, s);
            }
            playSound('shot');
            emitNoise(s.x, s.z, wDef.id, shot.noise, `${wDef.name.toLowerCase()} gunshot`, false, s.id);
            const nearZCount = zombies.filter((zm) => !zm.dead && Math.hypot(zm.x - s.x, zm.z - s.z) < 12).length;
            const hsTag = shot.isHeadshot ? ' · HEADSHOT!' : '';
            reportDirectorEvent('combat', 72, {
              subject: s, other: z,
              captionTitle: `${s.name} (${wDef.name})`,
              captionSub: `${getAmmoForWeapon(s, wDef.id)} rds left${hsTag} · ${nearZCount} Z`
            });
            clearSurvivorAction(s);
          } else {
            s.equippedWeapon = getBestAvailableWeapon(s, zDist);
            syncSurvivorWeaponVisual(s);
            clearSurvivorAction(s);
          }
        }
      }
    }
  }
}

export { damp, spawnStrangerSurvivor, findBestAvailableBed, findNearestSupply, findNearestZombie, findTeammateNeedingHeal, findZombieAttackingBase, findZombieInsideBuilding, getInventoryCount, hurtSurvivor, isItemBlacklisted, isSurvivorInSafeBase, isTargetKeyBlacklisted, survivorHasSurplusForBase, survivorNeedsFromBaseStash, survivors, updateProjectiles, updateSurvivors };
