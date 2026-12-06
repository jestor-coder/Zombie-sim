import * as THREE from 'three';
import { HIGH_QUALITY, MAP_SIZE, clamp, rng, tileToWorld, worldToTile } from './config.js';
import { playSound, scene } from './engine.js';
import { TILE_DOOR, TILE_FLOOR, TILE_GRASS, TILE_PARK_PATH, TILE_ROAD, TILE_SIDEWALK, TILE_WALL, WALL_H, addEdgeOutline, buildingGrid, buildings, dummy, extWallSegments, lockedDoors, makeContactShadow, mapGrid, worldGroup } from './world.js';
import { damp, survivors } from './survivors.js';
import { alertZombiesToNoise, damageZombie, zombies } from './zombies.js';
import { logEvent } from './ui.js';
import { reportDirectorEvent, triggerSlowMo } from './cinematics.js';
import { incStat } from './telemetry.js';

// === BARRICADES & BASE ===
const barricades = [];
// === FIX_V097_4_BASE_DEFENSE_AND_REPAIR === (Tracks recent base breaches & damaged defenses for PRIORITIES prompt!)
const recentBaseBreaches = []; // { name, kind, timeMs }
function recordBaseBreach(name, kind = 'structure') {
  const clean = String(name || 'Base Defense');
  if (!recentBaseBreaches.some((b) => b.name === clean)) {
    recentBaseBreaches.push({ name: clean, kind, timeMs: performance.now() });
    if (recentBaseBreaches.length > 6) recentBaseBreaches.shift();
  }
}
function clearBaseBreach(name) {
  const idx = recentBaseBreaches.findIndex((b) => b.name === name);
  if (idx >= 0) recentBaseBreaches.splice(idx, 1);
}
function getBaseRepairTargets() {
  const list = [];
  for (const st of structures) {
    if (st.hp > 0 && st.hp < st.maxHp * 0.85) {
      list.push({ name: st.name, action: 'repair' });
    }
  }
  if (homeBase) {
    for (const dr of homeBase.doors) {
      if (dr.barricade && dr.barricade.hp > 0 && dr.barricade.hp < dr.barricade.maxHp * 0.85) {
        list.push({ name: `${homeBase.name} door barricade`, action: 'barricade' });
      }
    }
  }
  // === FIX_V098_3_REPAIR_WOOD_CHECK === (Always report 'repair' verb for damaged/breached base defenses!)
  for (const br of recentBaseBreaches) {
    if (!list.some((x) => x.name === br.name)) {
      list.push({ name: br.name, action: 'repair', kind: br.kind });
    }
  }
  return list;
}
const barricadeGrid = Array.from({ length: MAP_SIZE }, () => new Array(MAP_SIZE).fill(null));
const lockedDoorGrid = Array.from({ length: MAP_SIZE }, () => new Array(MAP_SIZE).fill(null));
for (const ldr of lockedDoors) {
  lockedDoorGrid[ldr.tz][ldr.tx] = ldr;
}

function breakInDoor(doorObj, actorName, dt) {
  if (!doorObj || !doorObj.locked) return true;
  const prevSec = Math.floor(doorObj.breakProgress);
  doorObj.breakProgress += dt;
  const curSec = Math.floor(doorObj.breakProgress);
  if (curSec !== prevSec) {
    const { x, z } = tileToWorld(doorObj.tx, doorObj.tz);
    playSound('hammer');
    // Breaking in is loud (noise radius 20) — draws nearby zombies!
    alertZombiesToNoise(x, z, 20, false);
  }
  if (doorObj.breakProgress >= (doorObj.breakTime || 4.8)) {
    doorObj.locked = false;
    lockedDoorGrid[doorObj.tz][doorObj.tx] = null;
    if (doorObj.lockMesh) {
      doorObj.lockMesh.visible = false;
    }
    const { x, z } = tileToWorld(doorObj.tx, doorObj.tz);
    spawnArmorDebris(x, z, 0x4b5563, 4);
    logEvent(`${actorName} broke into the ${doorObj.lockLabel || 'locked room'}! (Loud noise!)`, 'build');
    reportDirectorEvent('build_done', 70, { targetPos: { x, z }, captionTitle: actorName, captionSub: `breached ${doorObj.lockLabel || 'locked door'}!` });
    playSound('upgrade');
    return true;
  }
  return false;
}
let homeBase = null;
const baseVisualsGroup = new THREE.Group();
worldGroup.add(baseVisualsGroup);

function makeBarricadeBarSprite() {
  const c = document.createElement('canvas');
  c.width = 96;
  c.height = 18;
  const ctx = c.getContext('2d');
  const tex = new THREE.CanvasTexture(c);
  tex.minFilter = THREE.LinearFilter;
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false }));
  sprite.scale.set(0.95, 0.18, 1);
  return { sprite, canvas: c, ctx, tex };
}

function redrawBarricadeBar(barricade) {
  const { ctx, canvas, tex } = barricade.barUI;
  const ratio = clamp(barricade.hp / barricade.maxHp, 0, 1);
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = 'rgba(10, 14, 22, 0.82)';
  ctx.fillRect(2, 2, canvas.width - 4, canvas.height - 4);
  ctx.fillStyle = ratio > 0.5 ? '#f0b354' : ratio > 0.25 ? '#e87a3d' : '#e84848';
  ctx.fillRect(5, 5, Math.round((canvas.width - 10) * ratio), canvas.height - 10);
  tex.needsUpdate = true;
}

function createOrRepairBarricade(target, kind, maxHpBonus = 0) {
  if (target.barricade && target.barricade.hp > 0) {
    target.barricade.maxHp = Math.max(target.barricade.maxHp, 100 + maxHpBonus);
    target.barricade.hp = target.barricade.maxHp;
    redrawBarricadeBar(target.barricade);
    return target.barricade;
  }

  const group = new THREE.Group();
  const { x, z } = tileToWorld(target.tx, target.tz);
  const plankMat = new THREE.MeshLambertMaterial({ color: 0xa67443 });

  if (kind === 'door') {
    group.position.set(x, 0, z);
    group.rotation.y = target.axis === 'z' ? Math.PI / 2 : 0;
    for (let i = 0; i < 3; i++) {
      const plank = new THREE.Mesh(new THREE.BoxGeometry(0.94, 0.18, 0.12), plankMat);
      plank.position.set(0, 0.45 + i * 0.48, 0);
      plank.rotation.z = (i - 1) * 0.08;
      plank.castShadow = HIGH_QUALITY;
      group.add(plank);
    }
  } else {
    const wx = target.horiz ? x : x + Math.sign(target.offset) * 0.16;
    const wz = target.horiz ? z + Math.sign(target.offset) * 0.16 : z;
    group.position.set(wx, 0, wz);
    group.rotation.y = target.horiz ? 0 : Math.PI / 2;
    for (let i = 0; i < 2; i++) {
      const plank = new THREE.Mesh(new THREE.BoxGeometry(0.76, 0.16, 0.1), plankMat);
      plank.position.set(0, 1.18 + i * 0.34, 0);
      plank.rotation.z = (i === 0 ? 0.07 : -0.07);
      group.add(plank);
    }
  }

  const barUI = makeBarricadeBarSprite();
  barUI.sprite.position.set(0, 2.08, 0);
  group.add(barUI.sprite);
  worldGroup.add(group);

  const bObj = {
    id: barricades.length,
    kind,
    tx: target.tx,
    tz: target.tz,
    buildingId: target.buildingId,
    target,
    hp: 100 + maxHpBonus,
    maxHp: 100 + maxHpBonus,
    group,
    barUI
  };
  redrawBarricadeBar(bObj);
  target.barricade = bObj;
  if (homeBase && target.buildingId === homeBase.id) clearBaseBreach(`${buildings[target.buildingId].name} ${kind} barricade`);
  barricades.push(bObj);
  if (kind === 'door') barricadeGrid[target.tz][target.tx] = bObj;
  return bObj;
}

function damageBarricade(bObj, amount) {
  if (!bObj || bObj.hp <= 0) return;
  bObj.hp = Math.max(0, bObj.hp - amount);
  redrawBarricadeBar(bObj);
  playSound('thud');
  if (bObj.hp <= 0) {
    worldGroup.remove(bObj.group);
    bObj.target.barricade = null;
    if (bObj.kind === 'door' && barricadeGrid[bObj.tz][bObj.tx] === bObj) {
      barricadeGrid[bObj.tz][bObj.tx] = null;
    }
    if (homeBase && bObj.buildingId === homeBase.id) recordBaseBreach(`${buildings[bObj.buildingId].name} ${bObj.kind} barricade`, 'barricade');
    incStat('structuresDestroyed');
    logEvent(`Zombies smashed a ${bObj.kind} barricade at ${buildings[bObj.buildingId].name}!`, 'warn');
    const bpW = tileToWorld(bObj.tx, bObj.tz);
    reportDirectorEvent('wall_break', 85, { targetPos: bpW, captionTitle: 'BARRICADE BROKEN', captionSub: `Zombies breached ${buildings[bObj.buildingId].name}!` });
    triggerSlowMo(1.3);
  }
}

function makeBaseSignSprite(text) {
  const c = document.createElement('canvas');
  c.width = 320;
  c.height = 72;
  const ctx = c.getContext('2d');
  const tex = new THREE.CanvasTexture(c);
  tex.minFilter = THREE.LinearFilter;
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false }));
  sprite.scale.set(3.2, 0.72, 1);
  const ui = { sprite, canvas: c, ctx, tex };
  drawBaseSign(ui, text);
  return ui;
}

function drawBaseSign(ui, text) {
  const { ctx, canvas, tex } = ui;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = 'rgba(20, 28, 40, 0.84)';
  ctx.beginPath();
  ctx.roundRect(8, 8, 304, 56, 14);
  ctx.fill();
  ctx.strokeStyle = '#f0b354';
  ctx.lineWidth = 4;
  ctx.stroke();
  ctx.fillStyle = '#ffd98e';
  ctx.font = 'bold 22px sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, 160, 36);
  tex.needsUpdate = true;
}

let baseSignUI = null;
function setBaseSignVisible(visible) {
  if (baseSignUI && baseSignUI.sprite) baseSignUI.sprite.visible = Boolean(visible);
}

// Shared team stockpile stored inside the Home Base crate
const baseStash = {
  food: 4,
  water: 4,
  bandage: 3,
  antibiotics: 0,
  wood: 4,
  concrete: 0,
  steel: 0,
  ammo: 12,
  ammo_pistol: 12,
  ammo_shotgun: 0,
  ammo_rifle: 0,
  flare: 1,
  flashlight: 0,
  vest: 0,
  mil_armor: 0,
  grenade: 0
};
let baseCrateTile = null;

function claimHomeBase(building, claimerName, silent = false) {
  if (homeBase) return;
  homeBase = building;
  building.isHomeBase = true;
  building.baseLevel = 1;

  const cPos = tileToWorld(building.centerTile.tx, building.centerTile.tz);
  baseSignUI = makeBaseSignSprite('HOME BASE · LV.1');
  baseSignUI.sprite.position.set(cPos.x, 5.2, cPos.z);
  baseVisualsGroup.add(baseSignUI.sprite);

  // Place visible wooden Team Supply Crate in lobby of Home Base
  const crateTile = building.interiorTiles.find(
    (t) => t.tx >= building.x + Math.floor(building.w * 0.5) && t.tz >= building.z + Math.floor(building.d * 0.5)
  ) || building.interiorTiles[0];
  baseCrateTile = crateTile;
  const crPos = tileToWorld(crateTile.tx, crateTile.tz);
  const crateGroup = new THREE.Group();
  crateGroup.position.set(crPos.x, 0, crPos.z);
  const crateBox = new THREE.Mesh(
    new THREE.BoxGeometry(0.76, 0.56, 0.76),
    new THREE.MeshStandardMaterial({ color: 0x8a6139, roughness: 0.85 })
  );
  crateBox.position.y = 0.34;
  crateBox.castShadow = HIGH_QUALITY;
  const crateTrim = new THREE.Mesh(
    new THREE.BoxGeometry(0.80, 0.1, 0.80),
    new THREE.MeshStandardMaterial({ color: 0x4b5563, roughness: 0.5, metalness: 0.4 })
  );
  crateTrim.position.y = 0.56;
  const medCrossH = new THREE.Mesh(new THREE.BoxGeometry(0.28, 0.04, 0.08), new THREE.MeshBasicMaterial({ color: 0xe85d5d }));
  medCrossH.position.y = 0.63;
  const medCrossV = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.04, 0.28), new THREE.MeshBasicMaterial({ color: 0xe85d5d }));
  medCrossV.position.y = 0.63;
  crateGroup.add(crateBox, crateTrim, medCrossH, medCrossV);
  baseVisualsGroup.add(crateGroup);

  // Day 1 starts as an open shelter (with Base Crate only) so base growth from Day 1 -> Day 7 is clearly visible!
  initBaseBlueprints(building);

  if (!silent) {
    logEvent(`${claimerName} secured ${building.name} as Home Base with starter door blockers!`, 'build');
    playSound('upgrade');
  }
}

function upgradeHomeBase(builderName) {
  if (!homeBase || homeBase.baseLevel >= 4) return false;
  homeBase.baseLevel++;
  const lvl = homeBase.baseLevel;

  if (lvl === 2) {
    const reinforceMat = new THREE.MeshLambertMaterial({ color: 0x6b5642 });
    const baseWalls = extWallSegments.filter((w) => w.buildingId === homeBase.id);
    const thickInst = new THREE.InstancedMesh(new THREE.BoxGeometry(0.56, 1.35, 0.34), reinforceMat, Math.max(1, baseWalls.length));
    baseWalls.forEach((w, i) => {
      dummy.position.set(w.x, 0.72, w.z);
      dummy.rotation.set(0, w.horiz ? 0 : Math.PI / 2, 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      thickInst.setMatrixAt(i, dummy.matrix);
    });
    thickInst.instanceMatrix.needsUpdate = true;
    baseVisualsGroup.add(thickInst);
    for (const bc of barricades) {
      if (bc.buildingId === homeBase.id && bc.hp > 0) {
        bc.maxHp = 160;
        bc.hp = 160;
        redrawBarricadeBar(bc);
      }
    }
    logEvent(`${builderName} reinforced ${homeBase.name}'s walls (Base Lv.2)!`, 'build');
  } else if (lvl === 3) {
    const steelMat = new THREE.MeshLambertMaterial({ color: 0x5c6a75 });
    const baseWalls = extWallSegments.filter((w) => w.buildingId === homeBase.id);
    const capInst = new THREE.InstancedMesh(new THREE.BoxGeometry(0.58, 0.24, 0.36), steelMat, Math.max(1, baseWalls.length));
    baseWalls.forEach((w, i) => {
      dummy.position.set(w.x, WALL_H + 0.26, w.z);
      dummy.rotation.set(0, w.horiz ? 0 : Math.PI / 2, 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      capInst.setMatrixAt(i, dummy.matrix);
    });
    capInst.instanceMatrix.needsUpdate = true;
    baseVisualsGroup.add(capInst);
    for (const dr of homeBase.doors) createOrRepairBarricade(dr, 'door', 100);
    for (const wn of homeBase.windows) createOrRepairBarricade(wn, 'window', 100);
    logEvent(`${builderName} fortified ${homeBase.name}'s perimeter (Base Lv.3)!`, 'build');
  } else if (lvl === 4) {
    homeBase.hasWatchtower = true;
    const corner = tileToWorld(homeBase.x + 1, homeBase.z + 1);
    const tower = new THREE.Group();
    tower.position.set(corner.x, 2.5, corner.z);

    const postGeo = new THREE.BoxGeometry(0.18, 2.8, 0.18);
    const woodMat = new THREE.MeshLambertMaterial({ color: 0x8c6239 });
    const railMat = new THREE.MeshLambertMaterial({ color: 0x6e4b2a });
    for (const [px, pz] of [[-1.0, -1.0], [1.0, -1.0], [-1.0, 1.0], [1.0, 1.0]]) {
      const post = new THREE.Mesh(postGeo, woodMat);
      post.position.set(px, 1.4, pz);
      post.castShadow = HIGH_QUALITY;
      tower.add(post);
    }
    const deck = new THREE.Mesh(new THREE.BoxGeometry(2.5, 0.22, 2.5), woodMat);
    deck.position.y = 2.0;
    deck.castShadow = HIGH_QUALITY;
    tower.add(deck);
    const railH = new THREE.Mesh(new THREE.BoxGeometry(2.5, 0.14, 0.14), railMat);
    const railN = railH.clone(); railN.position.set(0, 2.65, -1.12);
    const railS = railH.clone(); railS.position.set(0, 2.65, 1.12);
    const railV = new THREE.Mesh(new THREE.BoxGeometry(0.14, 0.14, 2.5), railMat);
    const railW = railV.clone(); railW.position.set(-1.12, 2.65, 0);
    const railE = railV.clone(); railE.position.set(1.12, 2.65, 0);
    tower.add(railN, railS, railW, railE);

    const roof = new THREE.Mesh(new THREE.ConeGeometry(2.05, 1.0, 4), new THREE.MeshLambertMaterial({ color: 0x4b5563 }));
    roof.position.y = 3.55;
    roof.rotation.y = Math.PI / 4;
    roof.castShadow = HIGH_QUALITY;
    tower.add(roof);

    const lamp = new THREE.Mesh(
      new THREE.SphereGeometry(0.2, 8, 8),
      new THREE.MeshBasicMaterial({ color: 0xffe08a })
    );
    lamp.position.set(0, 2.95, 0);
    tower.add(lamp);

    const towerLight = new THREE.PointLight(0xffdd88, 0, 20, 1.6);
    towerLight.position.set(0, 2.9, 0);
    tower.add(towerLight);
    homeBase.watchtowerLight = towerLight;

    baseVisualsGroup.add(tower);
    if (baseSignUI) baseSignUI.sprite.position.y = 5.45;
    logEvent(`${builderName} built a Rooftop Watchtower on ${homeBase.name}!`, 'build');
  }

  if (baseSignUI) {
    drawBaseSign(baseSignUI, homeBase.hasWatchtower ? 'HOME BASE · ★ TOWER' : `HOME BASE · LV.${homeBase.baseLevel}`);
  }
  playSound('upgrade');
  return true;
}


// === MATERIALS_AND_BUILDABLES ===
const structures = []; // All player-built structures (walls, gates, watchtowers, spike traps, tyre walls, workbench, farm)
const structureGrid = Array.from({ length: MAP_SIZE }, () => new Array(MAP_SIZE).fill(null));
const safeRoadGrid = Array.from({ length: MAP_SIZE }, () => new Uint8Array(MAP_SIZE));
const securedRoutes = new Set(); // "fromId->toId"
let baseWorkbench = null;
let baseFarm = null;
const baseBlueprints = []; // Planned compound build slots populated when Home Base is claimed
const armorDebris = [];

const ARMOR_TIERS = {
  1: { name: 'Tier 1 Wood Armour',     maxDur: 70,  reduction: 0.30, color: 0xb8814a, craftable: true,  cost: { wood: 2 } },
  2: { name: 'Tier 2 Police Vest',     maxDur: 110, reduction: 0.50, color: 0x2b559c, craftable: false, cost: null },
  3: { name: 'Tier 3 Steel Armour',    maxDur: 200, reduction: 0.75, color: 0x738fa8, craftable: true,  cost: { steel: 2 } }
};

function spawnArmorDebris(wx, wz, colorHex, count = 4) {
  const mat = new THREE.MeshStandardMaterial({ color: colorHex, roughness: 0.55, metalness: 0.45 });
  const geo = new THREE.BoxGeometry(0.16, 0.12, 0.14);
  for (let i = 0; i < count; i++) {
    const m = new THREE.Mesh(geo, mat);
    m.position.set(wx + (rng() - 0.5) * 0.3, 0.75 + rng() * 0.4, wz + (rng() - 0.5) * 0.3);
    scene.add(m);
    const ang = rng() * Math.PI * 2;
    const spd = 1.6 + rng() * 2.4;
    armorDebris.push({
      mesh: m,
      vx: Math.cos(ang) * spd,
      vy: 2.2 + rng() * 2.0,
      vz: Math.sin(ang) * spd,
      rx: (rng() - 0.5) * 10,
      rz: (rng() - 0.5) * 10,
      life: 4.5
    });
  }
}

function updateArmorDebris(dt) {
  for (let i = armorDebris.length - 1; i >= 0; i--) {
    const d = armorDebris[i];
    d.life -= dt;
    d.vy -= 9.8 * dt;
    d.mesh.position.x += d.vx * dt;
    d.mesh.position.y += d.vy * dt;
    d.mesh.position.z += d.vz * dt;
    if (d.mesh.position.y < 0.12) {
      d.mesh.position.y = 0.12;
      d.vy *= -0.35;
      d.vx *= 0.65;
      d.vz *= 0.65;
    }
    d.mesh.rotation.x += d.rx * dt;
    d.mesh.rotation.z += d.rz * dt;
    if (d.life < 1.0) d.mesh.scale.setScalar(Math.max(0.01, d.life));
    if (d.life <= 0) {
      scene.remove(d.mesh);
      armorDebris.splice(i, 1);
    }
  }
}

function syncSurvivorArmorVisual(s) {
  const r = s.rig;
  r.armorTier1.visible = s.armorTier === 1 && s.armor > 0;
  r.armorTier2.visible = s.armorTier === 2 && s.armor > 0;
  r.armorTier3.visible = s.armorTier === 3 && s.armor > 0;
}

function makeStructureCracks() {
  const g = new THREE.Group();
  const cMat = new THREE.MeshBasicMaterial({ color: 0x15181f });
  const c1 = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.045, 0.46), cMat);
  c1.position.set(-0.1, 0.65, 0);
  c1.rotation.z = 0.55;
  const c2 = new THREE.Mesh(new THREE.BoxGeometry(0.46, 0.05, 0.46), cMat);
  c2.position.set(0.12, 1.05, 0);
  c2.rotation.z = -0.62;
  c2.visible = false;
  g.add(c1, c2);
  g.visible = false;
  return { group: g, minor: c1, major: c2 };
}

function updateStructureDamageVisuals(st) {
  if (!st || !st.barUI) return;
  const ratio = clamp(st.hp / st.maxHp, 0, 1);
  redrawBarricadeBar(st);
  st.barUI.sprite.visible = ratio < 0.99;
  if (st.cracks) {
    st.cracks.group.visible = ratio < 0.72;
    st.cracks.major.visible = ratio < 0.38;
  }
  if (st.visualRoot) {
    st.visualRoot.rotation.z = ratio < 0.38 ? 0.09 : ratio < 0.72 ? 0.035 : 0;
  }
}

function registerStructure(st) {
  st.id = structures.length;
  st.barUI = makeBarricadeBarSprite();
  st.barUI.sprite.position.set(0, st.barY || 2.15, 0);
  st.group.add(st.barUI.sprite);
  st.cracks = makeStructureCracks();
  st.group.add(st.cracks.group);
  updateStructureDamageVisuals(st);
  worldGroup.add(st.group);
  structures.push(st);
  clearBaseBreach(st.name);
  if (st.blocksZombies) {
    structureGrid[st.tz][st.tx] = st;
  }
  return st;
}

function buildWallVisualForTier(tier) {
  const g = new THREE.Group();
  if (tier === 1) {
    // Tier 1: Wooden Wall (crossed planks + stakes)
    const woodM = new THREE.MeshLambertMaterial({ color: 0xb07c48 });
    const postM = new THREE.MeshLambertMaterial({ color: 0x6e4a2b });
    for (const px of [-0.36, 0.36]) {
      const p = new THREE.Mesh(new THREE.BoxGeometry(0.14, 1.45, 0.14), postM);
      p.position.set(px, 0.72, 0);
      g.add(p);
    }
    for (let i = 0; i < 3; i++) {
      const pl = new THREE.Mesh(new THREE.BoxGeometry(0.96, 0.22, 0.12), woodM);
      pl.position.set(0, 0.36 + i * 0.42, 0);
      pl.rotation.z = (i - 1) * 0.06;
      addEdgeOutline(pl);
      g.add(pl);
    }
  } else if (tier === 2) {
    // Tier 2: Concrete Wall (heavy grey stacked concrete blocks)
    const concM = new THREE.MeshLambertMaterial({ color: 0x9aa3ad });
    const darkM = new THREE.MeshLambertMaterial({ color: 0x767f8a });
    for (let r = 0; r < 3; r++) {
      const blk = new THREE.Mesh(new THREE.BoxGeometry(0.98, 0.62, 0.34), r % 2 === 0 ? concM : darkM);
      blk.position.y = 0.32 + r * 0.63;
      addEdgeOutline(blk);
      g.add(blk);
    }
  } else {
    // Tier 3: Steel Fortress Wall (riveted metallic blue-steel armour plates + iron spikes!)
    const steelM = new THREE.MeshStandardMaterial({ color: 0x6b869e, roughness: 0.34, metalness: 0.76 });
    const braceM = new THREE.MeshStandardMaterial({ color: 0x384959, roughness: 0.42, metalness: 0.80 });
    const sheet = new THREE.Mesh(new THREE.BoxGeometry(0.98, 2.02, 0.38), steelM);
    sheet.position.y = 1.02;
    addEdgeOutline(sheet);
    const rib1 = new THREE.Mesh(new THREE.BoxGeometry(1.0, 0.14, 0.42), braceM);
    rib1.position.y = 0.55;
    const rib2 = rib1.clone();
    rib2.position.y = 1.55;
    g.add(sheet, rib1, rib2);
    for (const sx of [-0.34, -0.11, 0.11, 0.34]) {
      const sp = new THREE.Mesh(new THREE.ConeGeometry(0.065, 0.40, 5), braceM);
      sp.position.set(sx, 2.22, 0);
      g.add(sp);
    }
  }
  return g;
}

// 1. Barricade (wood) -> Scrap Wall -> Concrete Wall
function buildBarricade(tx, tz, rotY = 0, buildingId = -1, label = 'Wooden Barricade') {
  const group = new THREE.Group();
  const { x, z } = tileToWorld(tx, tz);
  group.position.set(x, 0.04, z);
  group.rotation.y = rotY;
  const visualRoot = buildWallVisualForTier(1);
  group.add(visualRoot, makeContactShadow(1.15, 0.65, 0.04));

  return registerStructure({
    type: 'wall',
    tier: 1,
    maxTier: 3,
    name: label,
    tx, tz, rotY, buildingId,
    hp: 140, maxHp: 140,
    blocksZombies: true,
    blocksSurvivors: true,
    barY: 2.25,
    group, visualRoot
  });
}

// 2. Gate in a wall (opens smoothly for survivors, blocks zombies)
function buildGate(tx, tz, rotY = 0, buildingId = -1, label = 'Compound Gate') {
  const group = new THREE.Group();
  const { x, z } = tileToWorld(tx, tz);
  group.position.set(x, 0.04, z);
  group.rotation.y = rotY;

  const visualRoot = new THREE.Group();
  const postM = new THREE.MeshStandardMaterial({ color: 0x4b5563, roughness: 0.5, metalness: 0.55 });
  const doorM = new THREE.MeshLambertMaterial({ color: 0xa67443 });
  for (const px of [-0.45, 0.45]) {
    const post = new THREE.Mesh(new THREE.BoxGeometry(0.14, 1.95, 0.16), postM);
    post.position.set(px, 0.98, 0);
    visualRoot.add(post);
  }
  const arch = new THREE.Mesh(new THREE.BoxGeometry(1.04, 0.14, 0.18), postM);
  arch.position.y = 1.96;
  visualRoot.add(arch);

  const gatePivot = new THREE.Group();
  gatePivot.position.set(-0.40, 0, 0);
  const panel = new THREE.Mesh(new THREE.BoxGeometry(0.80, 1.65, 0.12), doorM);
  panel.position.set(0.40, 0.86, 0);
  addEdgeOutline(panel);
  const cross = new THREE.Mesh(new THREE.BoxGeometry(0.76, 0.12, 0.16), postM);
  cross.position.set(0.40, 0.90, 0);
  gatePivot.add(panel, cross);
  visualRoot.add(gatePivot);
  group.add(visualRoot, makeContactShadow(1.15, 0.6, 0.04));

  return registerStructure({
    type: 'gate',
    tier: 1,
    maxTier: 3,
    name: label,
    tx, tz, rotY, buildingId,
    hp: 180, maxHp: 180,
    blocksZombies: true,
    blocksSurvivors: false,
    gatePivot,
    gateAngle: 0,
    barY: 2.35,
    group, visualRoot
  });
}

// 4. Watchtower (wood -> metal, increases night vision & gun range)
function buildWatchtowerVisual(tier) {
  const g = new THREE.Group();
  const mat = tier === 1
    ? new THREE.MeshLambertMaterial({ color: 0x9c6b3d })
    : new THREE.MeshStandardMaterial({ color: 0x5c6a78, roughness: 0.42, metalness: 0.65 });
  const roofMat = new THREE.MeshLambertMaterial({ color: tier === 1 ? 0x6e4a2b : 0x3b4856 });
  for (const [px, pz] of [[-0.42, -0.42], [0.42, -0.42], [-0.42, 0.42], [0.42, 0.42]]) {
    const leg = new THREE.Mesh(new THREE.BoxGeometry(0.12, 2.75, 0.12), mat);
    leg.position.set(px, 1.38, pz);
    g.add(leg);
  }
  const deck = new THREE.Mesh(new THREE.BoxGeometry(1.25, 0.16, 1.25), mat);
  deck.position.y = 2.1;
  addEdgeOutline(deck);
  const railN = new THREE.Mesh(new THREE.BoxGeometry(1.25, 0.12, 0.08), mat); railN.position.set(0, 2.6, -0.58);
  const railS = railN.clone(); railS.position.z = 0.58;
  const roof = new THREE.Mesh(new THREE.ConeGeometry(1.08, 0.72, 4), roofMat);
  roof.position.y = 3.25;
  roof.rotation.y = Math.PI / 4;
  const bulb = new THREE.Mesh(new THREE.SphereGeometry(0.16, 8, 8), new THREE.MeshBasicMaterial({ color: 0xffe699 }));
  bulb.position.y = 2.82;
  g.add(deck, railN, railS, roof, bulb);
  return g;
}

function buildWatchtower(tx, tz, buildingId = -1) {
  const group = new THREE.Group();
  const { x, z } = tileToWorld(tx, tz);
  group.position.set(x, 0.04, z);
  const visualRoot = buildWatchtowerVisual(1);
  const spotLight = HIGH_QUALITY ? new THREE.PointLight(0xffe299, 0, 22, 1.5) : null;
  if (spotLight) { spotLight.position.set(0, 2.9, 0); group.add(spotLight); }
  group.add(visualRoot, makeContactShadow(1.5, 1.5, 0.04));

  return registerStructure({
    type: 'watchtower',
    tier: 1,
    maxTier: 2,
    name: 'Wooden Watchtower',
    tx, tz, rotY: 0, buildingId,
    hp: 220, maxHp: 220,
    blocksZombies: true,
    blocksSurvivors: true,
    spotLight,
    barY: 3.85,
    group, visualRoot
  });
}

// 5a. Spike Trap on roads (damages & slows zombies stepping on it)
function buildSpikeTrap(tx, tz, buildingId = -1) {
  const group = new THREE.Group();
  const { x, z } = tileToWorld(tx, tz);
  group.position.set(x, 0.05, z);
  const visualRoot = new THREE.Group();
  const base = new THREE.Mesh(new THREE.BoxGeometry(0.86, 0.08, 0.86), new THREE.MeshLambertMaterial({ color: 0x6e4f35 }));
  base.position.y = 0.04;
  const spikeM = new THREE.MeshStandardMaterial({ color: 0xc2ccd6, roughness: 0.3, metalness: 0.75 });
  for (const sx of [-0.26, 0, 0.26]) {
    for (const sz of [-0.26, 0, 0.26]) {
      const sp = new THREE.Mesh(new THREE.ConeGeometry(0.055, 0.34, 5), spikeM);
      sp.position.set(sx, 0.22, sz);
      visualRoot.add(sp);
    }
  }
  visualRoot.add(base);
  group.add(visualRoot);

  return registerStructure({
    type: 'spiketrap',
    tier: 1,
    maxTier: 1,
    name: 'Spike Trap',
    tx, tz, rotY: 0, buildingId,
    hp: 110, maxHp: 110,
    blocksZombies: false,
    blocksSurvivors: false,
    barY: 0.95,
    group, visualRoot
  });
}

// 5b. Tyre Wall on roads
function buildTyreWall(tx, tz, rotY = 0, buildingId = -1) {
  const group = new THREE.Group();
  const { x, z } = tileToWorld(tx, tz);
  group.position.set(x, 0.04, z);
  group.rotation.y = rotY;
  const visualRoot = new THREE.Group();
  const tyreM = new THREE.MeshStandardMaterial({ color: 0x222730, roughness: 0.92 });
  const stakeM = new THREE.MeshLambertMaterial({ color: 0x7a5738 });
  for (let row = 0; row < 2; row++) {
    for (const ox of [-0.24, 0.24]) {
      const ty = new THREE.Mesh(new THREE.TorusGeometry(0.22, 0.11, 8, 12), tyreM);
      ty.rotation.x = Math.PI / 2;
      ty.position.set(ox, 0.14 + row * 0.24, (row % 2) * 0.05);
      visualRoot.add(ty);
    }
  }
  for (const ox of [-0.24, 0.24]) {
    const st = new THREE.Mesh(new THREE.CylinderGeometry(0.04, 0.05, 0.95, 6), stakeM);
    st.position.set(ox, 0.48, 0);
    visualRoot.add(st);
  }
  group.add(visualRoot, makeContactShadow(1.15, 0.72, 0.04));

  return registerStructure({
    type: 'tyrewall',
    tier: 1,
    maxTier: 2,
    name: 'Tyre Wall',
    tx, tz, rotY, buildingId,
    hp: 195, maxHp: 195,
    blocksZombies: true,
    blocksSurvivors: true,
    barY: 1.45,
    group, visualRoot
  });
}

// 6. Workbench at the Base (required to craft armour tiers & weapon upgrades)
function buildWorkbench(tx, tz, buildingId = -1) {
  const group = new THREE.Group();
  const { x, z } = tileToWorld(tx, tz);
  group.position.set(x, 0.05, z);
  const visualRoot = new THREE.Group();
  const woodM = new THREE.MeshLambertMaterial({ color: 0x8f5e36 });
  const topM = new THREE.MeshLambertMaterial({ color: 0xb88454 });
  const redM = new THREE.MeshLambertMaterial({ color: 0xd94848 });
  const ironM = new THREE.MeshStandardMaterial({ color: 0x454e59, roughness: 0.4, metalness: 0.7 });

  const tableTop = new THREE.Mesh(new THREE.BoxGeometry(0.95, 0.10, 0.65), topM);
  tableTop.position.y = 0.76;
  addEdgeOutline(tableTop);
  for (const [lx, lz] of [[-0.4, -0.25], [0.4, -0.25], [-0.4, 0.25], [0.4, 0.25]]) {
    const leg = new THREE.Mesh(new THREE.BoxGeometry(0.09, 0.74, 0.09), woodM);
    leg.position.set(lx, 0.37, lz);
    visualRoot.add(leg);
  }
  const toolbox = new THREE.Mesh(new THREE.BoxGeometry(0.32, 0.20, 0.20), redM);
  toolbox.position.set(-0.22, 0.90, -0.05);
  const anvil = new THREE.Mesh(new THREE.BoxGeometry(0.28, 0.16, 0.18), ironM);
  anvil.position.set(0.22, 0.88, 0.05);
  visualRoot.add(tableTop, toolbox, anvil);
  group.add(visualRoot, makeContactShadow(1.1, 0.85, 0.04));

  const st = registerStructure({
    type: 'workbench',
    tier: 1,
    maxTier: 1,
    name: 'Base Workbench',
    tx, tz, rotY: 0, buildingId,
    hp: 200, maxHp: 200,
    blocksZombies: false,
    blocksSurvivors: false,
    barY: 1.55,
    group, visualRoot
  });
  baseWorkbench = st;
  return st;
}

// 7. Farm Patch & Rainwater Collector (late-game base sustainability)
function buildFarmAndWater(tx, tz, buildingId = -1) {
  const group = new THREE.Group();
  const { x, z } = tileToWorld(tx, tz);
  group.position.set(x, 0.04, z);
  const visualRoot = new THREE.Group();
  const bedBox = new THREE.Mesh(new THREE.BoxGeometry(1.15, 0.24, 0.90), new THREE.MeshLambertMaterial({ color: 0x7d5634 }));
  bedBox.position.set(-0.18, 0.12, 0);
  const soil = new THREE.Mesh(new THREE.BoxGeometry(1.02, 0.08, 0.78), new THREE.MeshLambertMaterial({ color: 0x453222 }));
  soil.position.set(-0.18, 0.24, 0);
  const cropM = new THREE.MeshLambertMaterial({ color: 0x57c765 });
  for (const cx of [-0.50, -0.18, 0.14]) {
    for (const cz of [-0.18, 0.18]) {
      const sprout = new THREE.Mesh(new THREE.DodecahedronGeometry(0.11, 0), cropM);
      sprout.position.set(cx, 0.36, cz);
      visualRoot.add(sprout);
    }
  }
  const barrel = new THREE.Mesh(new THREE.CylinderGeometry(0.26, 0.26, 0.72, 10), new THREE.MeshStandardMaterial({ color: 0x3b8ed6, roughness: 0.45 }));
  barrel.position.set(0.62, 0.36, 0);
  const waterTop = new THREE.Mesh(new THREE.CircleGeometry(0.22, 10), new THREE.MeshBasicMaterial({ color: 0x7ad0ff }));
  waterTop.rotation.x = -Math.PI / 2;
  waterTop.position.set(0.62, 0.73, 0);
  visualRoot.add(bedBox, soil, barrel, waterTop);
  group.add(visualRoot, makeContactShadow(1.6, 1.1, 0.04));

  const st = registerStructure({
    type: 'farm',
    tier: 1,
    maxTier: 1,
    name: 'Farm & Water Collector',
    tx, tz, rotY: 0, buildingId,
    hp: 140, maxHp: 140,
    blocksZombies: false,
    blocksSurvivors: false,
    harvestTimer: 22,
    barY: 1.35,
    group, visualRoot
  });
  baseFarm = st;
  return st;
}

// 3. Safe Road: secures a road corridor between Home Base and a supply building (fences + barriers + streetlamps + glowing safe lane!)
const safeRoadLampLights = [];
// === FIX_V0910_5_ROAD_FENCE_COLLISION === (Real colliding, destructible road fences flanking the walkable safe lane — never sealing doors/gates!)
function buildRoadFence(tx, tz, rotY = 0, buildingId = -1) {
  const group = new THREE.Group();
  const { x, z } = tileToWorld(tx, tz);
  group.position.set(x, 0.04, z);
  group.rotation.y = rotY;
  const visualRoot = new THREE.Group();
  const railMat = new THREE.MeshLambertMaterial({ color: 0x997046 });
  const postMat = new THREE.MeshLambertMaterial({ color: 0x6e4a2b });
  for (const pz of [-0.34, 0.34]) {
    const post = new THREE.Mesh(new THREE.BoxGeometry(0.16, 0.92, 0.16), postMat);
    post.position.set(0, 0.46, pz);
    visualRoot.add(post);
  }
  for (const ry of [0.34, 0.68]) {
    const beam = new THREE.Mesh(new THREE.BoxGeometry(0.14, 0.18, 0.96), railMat);
    beam.position.set(0, ry, 0);
    addEdgeOutline(beam);
    visualRoot.add(beam);
  }
  group.add(visualRoot, makeContactShadow(0.65, 1.05, 0.04));

  return registerStructure({
    type: 'road_fence',
    tier: 1,
    maxTier: 1,
    name: 'Road Fence',
    tx, tz, rotY, buildingId,
    hp: 110, maxHp: 110,
    blocksZombies: true,
    blocksSurvivors: true,
    barY: 1.45,
    group, visualRoot
  });
}

// === CONTINUOUS_SAFE_ROADS === (Smooth walkable center lane flanked by real colliding Road Fence structures!)
function buildSafeRoad(fromId, toId, builderName, builderObj = null) {
  const key = `${fromId}->${toId}`;
  if (securedRoutes.has(key)) return false;
  const bA = buildings[fromId];
  const bB = buildings[toId];
  if (!bA || !bB) return false;
  const startDr = bA.doors[0] || bA.centerTile;
  const endDr = bB.doors[0] || bB.centerTile;
  const route = findPath(startDr.tx, startDr.tz, endDr.tx, endDr.tz, false, 3200);
  if (!route || route.length < 3) return false;

  securedRoutes.add(key);
  const stripMat = new THREE.MeshBasicMaterial({ color: 0x6ef0b4, transparent: true, opacity: 0.24, depthWrite: false });
  const lampPostMat = new THREE.MeshLambertMaterial({ color: 0x3f4752 });
  const bulbM = new THREE.MeshBasicMaterial({ color: 0xffe494 });

  const outdoorPts = [];
  const laneTileKeys = new Set();
  for (let i = 1; i < route.length - 1; i++) {
    const pt = route[i];
    if (buildingGrid[pt.tz][pt.tx] >= 0) continue;
    safeRoadGrid[pt.tz][pt.tx] = 1;
    laneTileKeys.add(`${pt.tx},${pt.tz}`);
    outdoorPts.push({ ...pt, ...tileToWorld(pt.tx, pt.tz) });
  }

  // Keep a clear buffer around every building door, compound gate, and existing blueprint so nobody is ever sealed in!
  const protectedKeys = new Set(laneTileKeys);
  for (const b of buildings) {
    for (const dr of b.doors) {
      for (let oz = -1; oz <= 1; oz++) {
        for (let ox = -1; ox <= 1; ox++) {
          protectedKeys.add(`${dr.tx + ox},${dr.tz + oz}`);
        }
      }
    }
  }
  for (const bp of baseBlueprints) {
    protectedKeys.add(`${bp.tx},${bp.tz}`);
  }
  const placedFenceKeys = new Set();

  for (let i = 0; i < outdoorPts.length; i++) {
    const cur = outdoorPts[i];
    const strip = new THREE.Mesh(new THREE.PlaneGeometry(1.04, 1.04), stripMat);
    strip.rotation.x = -Math.PI / 2;
    strip.position.set(cur.x, 0.068, cur.z);
    worldGroup.add(strip);

    if (i < outdoorPts.length - 1) {
      const nxt = outdoorPts[i + 1];
      const dx = nxt.x - cur.x;
      const dz = nxt.z - cur.z;
      const segLen = Math.hypot(dx, dz);
      if (segLen > 0.1 && segLen < 2.2) {
        const ang = Math.atan2(dx, dz);
        const perpX = dz / segLen;
        const perpZ = -dx / segLen;
        const stepOffX = Math.abs(perpX) >= Math.abs(perpZ) ? Math.sign(perpX) : 0;
        const stepOffZ = Math.abs(perpZ) > Math.abs(perpX) ? Math.sign(perpZ) : 0;

        // Leave a periodic 1-tile crossover gap every 10 tiles + open entrances near doors/gates
        if (i >= 2 && i <= outdoorPts.length - 3 && (i % 10 !== 0)) {
          for (const side of [-1, 1]) {
            const ftx = cur.tx + stepOffX * side;
            const ftz = cur.tz + stepOffZ * side;
            const fKey = `${ftx},${ftz}`;
            if (placedFenceKeys.has(fKey) || protectedKeys.has(fKey)) continue;
            if (ftx < 2 || ftz < 2 || ftx >= MAP_SIZE - 2 || ftz >= MAP_SIZE - 2) continue;
            if (buildingGrid[ftz][ftx] >= 0) continue;
            if (structureGrid[ftz][ftx] || safeRoadGrid[ftz][ftx]) continue;
            if (!isWalkable(ftx, ftz, false)) continue;
            // Don't drop a fence directly on top of a survivor standing there
            const fp = tileToWorld(ftx, ftz);
            if (survivors.some((sv) => !sv.dead && Math.hypot(sv.x - fp.x, sv.z - fp.z) < 0.9)) continue;
            placedFenceKeys.add(fKey);
            buildRoadFence(ftx, ftz, stepOffX !== 0 ? 0 : Math.PI / 2, fromId);
          }
        }

        if (i % 6 === 0) {
          const lx = cur.x + perpX * 1.12;
          const lz = cur.z + perpZ * 1.12;
          const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.08, 2.8, 6), lampPostMat);
          pole.position.set(lx, 1.4, lz);
          const head = new THREE.Mesh(new THREE.SphereGeometry(0.16, 8, 8), bulbM);
          head.position.set(lx, 2.85, lz);
          worldGroup.add(pole, head);
          if (HIGH_QUALITY && safeRoadLampLights.length < 4) {
            const pl = new THREE.PointLight(0xffdd88, 0, 12, 1.6);
            pl.position.set(lx, 2.75, lz);
            scene.add(pl);
            safeRoadLampLights.push(pl);
          }
        }
      }
    }
  }

  logEvent(`${builderName} built a Safe Road from ${bA.name} to ${bB.name} (${outdoorPts.length} tiles)!`, 'build');
  const midPt = outdoorPts[Math.floor(outdoorPts.length * 0.35)] || tileToWorld(startDr.tx, startDr.tz);
  reportDirectorEvent('build_done', 76, {
    subject: builderObj || undefined,
    targetPos: { x: midPt.x, z: midPt.z },
    captionTitle: `${builderName} BUILT SAFE ROAD`,
    captionSub: `Secured corridor: ${bA.name} → ${bB.name}`
  });
  playSound('upgrade');
  return true;
}

function upgradeStructure(st, builderName) {
  if (!st || st.hp <= 0 || st.tier >= st.maxTier) return false;
  st.tier++;
  if (st.type === 'wall') {
    st.group.remove(st.visualRoot);
    st.visualRoot = buildWallVisualForTier(st.tier);
    st.group.add(st.visualRoot);
    st.maxHp = st.tier === 2 ? 320 : 550;
    st.hp = st.maxHp;
    st.name = st.tier === 2 ? 'Concrete Wall' : 'Steel Fortress Wall';
  } else if (st.type === 'watchtower') {
    st.group.remove(st.visualRoot);
    st.visualRoot = buildWatchtowerVisual(2);
    st.group.add(st.visualRoot);
    st.maxHp = 450;
    st.hp = st.maxHp;
    st.name = 'Steel Watchtower';
  } else if (st.type === 'gate') {
    st.maxHp = st.tier === 2 ? 340 : 560;
    st.hp = st.maxHp;
    st.name = st.tier === 2 ? 'Concrete Gate' : 'Steel Gate';
  }
  updateStructureDamageVisuals(st);
  incStat('structuresUpgraded', builderName);
  logEvent(`${builderName} upgraded a structure to ${st.name}!`, 'build');
  const upPos = tileToWorld(st.tx, st.tz);
  reportDirectorEvent('build_done', 65, { targetPos: upPos, captionTitle: builderName, captionSub: `upgraded to ${st.name}` });
  playSound('upgrade');
  return true;
}

function repairStructure(st, builderName) {
  if (!st || st.hp <= 0) return false;
  st.hp = st.maxHp;
  updateStructureDamageVisuals(st);
  clearBaseBreach(st.name);
  incStat('structuresRepaired', builderName);
  logEvent(`${builderName} repaired ${st.name}.`, 'build');
  playSound('hammer');
  return true;
}

function damageStructure(st, amount) {
  if (!st || st.hp <= 0) return;
  st.hp = Math.max(0, st.hp - amount);
  updateStructureDamageVisuals(st);
  playSound('thud');
  if (st.hp <= 0) {
    worldGroup.remove(st.group);
    if (structureGrid[st.tz][st.tx] === st) structureGrid[st.tz][st.tx] = null;
    if (st === baseWorkbench) baseWorkbench = null;
    if (st === baseFarm) baseFarm = null;
    const { x, z } = tileToWorld(st.tx, st.tz);
    spawnArmorDebris(x, z, 0x8a6a4a, 6);
    if (homeBase && st.buildingId === homeBase.id) recordBaseBreach(st.name, st.type);
    incStat('structuresDestroyed');
    logEvent(`${st.name} destroyed by zombies!`, 'warn');
    reportDirectorEvent('wall_break', 85, { targetPos: { x, z }, captionTitle: 'PERIMETER BREACH', captionSub: `${st.name} smashed by zombies!` });
    triggerSlowMo(1.4);
  }
}

function initBaseBlueprints(b) {
  baseBlueprints.length = 0;
  // 1. Gates right outside Home Base doors (2 wood -> upgrade 2 concrete -> upgrade 2 steel!)
  const gateCoords = new Set();
  for (const dr of b.doors) {
    let gx = dr.tx, gz = dr.tz, rotY = 0, gLabel = 'Compound Gate';
    if (dr.tz === b.z) { gz = dr.tz - 1; rotY = 0; gLabel = 'North Gate'; }
    else if (dr.tz === b.z + b.d - 1) { gz = dr.tz + 1; rotY = 0; gLabel = 'South Gate'; }
    else if (dr.tx === b.x) { gx = dr.tx - 1; rotY = Math.PI / 2; gLabel = 'West Gate'; }
    else { gx = dr.tx + 1; rotY = Math.PI / 2; gLabel = 'East Gate'; }
    gateCoords.add(`${gx},${gz}`);
    baseBlueprints.push({ structureType: 'gate', tx: gx, tz: gz, rotY, buildingId: b.id, label: gLabel, cost: { wood: 2 } });
  }
  // 2. Compound perimeter walls along North & East yard edges (2 wood -> 2 concrete -> 2 steel)
  for (let wx = b.x + 1; wx <= b.x + b.w - 2; wx++) {
    if (!gateCoords.has(`${wx},${b.z - 1}`)) {
      baseBlueprints.push({ structureType: 'wall', tx: wx, tz: b.z - 1, rotY: 0, buildingId: b.id, label: 'North Wall', cost: { wood: 2 } });
    }
  }
  for (let wz = b.z + 1; wz <= b.z + b.d - 2; wz++) {
    if (!gateCoords.has(`${b.x + b.w},${wz}`)) {
      baseBlueprints.push({ structureType: 'wall', tx: b.x + b.w, tz: wz, rotY: Math.PI / 2, buildingId: b.id, label: 'East Wall', cost: { wood: 2 } });
    }
  }
  // 3. Spike traps on street approaches (2 wood)
  baseBlueprints.push({ structureType: 'spiketrap', tx: b.x + Math.floor(b.w / 2), tz: b.z - 2, rotY: 0, buildingId: b.id, label: 'North Spike Trap', cost: { wood: 2 } });
  baseBlueprints.push({ structureType: 'spiketrap', tx: b.x + b.w + 1, tz: b.z + Math.floor(b.d / 2), rotY: 0, buildingId: b.id, label: 'East Spike Trap', cost: { wood: 2 } });
  // 4. Watchtowers at NE & NW yard corners (3 wood -> upgrade 2 steel!)
  baseBlueprints.push({ structureType: 'watchtower', tx: b.x + b.w, tz: b.z - 1, rotY: 0, buildingId: b.id, label: 'East Watchtower', cost: { wood: 3 } });
  // === FIX_V0910_2_UPGRADE_GOAL === (2nd watchtower slot so rule brain builds extra towers before raid nights!)
  if (b.x - 1 >= 2 && b.z - 1 >= 2 && isWalkable(b.x - 1, b.z - 1, false)) {
    baseBlueprints.push({ structureType: 'watchtower', tx: b.x - 1, tz: b.z - 1, rotY: 0, buildingId: b.id, label: 'West Watchtower', cost: { wood: 3 } });
  }
}

// === FIX_V0910_2_UPGRADE_GOAL === (True once starter wood shell — gates + wall line — is built!)
function isStarterBaseShellReady() {
  if (!homeBase) return false;
  let gates = 0;
  let walls = 0;
  for (const st of structures) {
    if (st.hp <= 0 || st.buildingId !== homeBase.id) continue;
    if (st.type === 'gate') gates++;
    else if (st.type === 'wall') walls++;
  }
  return gates >= 2 && walls >= 6;
}

function getWatchtowerVisionBonus() {
  let bonus = 0;
  for (const st of structures) {
    if (st.hp > 0 && st.type === 'watchtower') {
      bonus = Math.max(bonus, st.tier >= 2 ? 9 : 5);
    }
  }
  return bonus;
}

function hasResources(s, cost) {
  for (const [k, amt] of Object.entries(cost)) {
    if ((s.inventory[k] || 0) + (baseStash[k] || 0) < amt) return false;
  }
  return true;
}

function consumeResources(s, cost) {
  for (const [k, amt] of Object.entries(cost)) {
    let rem = amt;
    const fromBag = Math.min(rem, s.inventory[k] || 0);
    s.inventory[k] = (s.inventory[k] || 0) - fromBag;
    rem -= fromBag;
    if (rem > 0) {
      baseStash[k] = Math.max(0, (baseStash[k] || 0) - rem);
    }
  }
}

function getMissingMaterial(s, cost) {
  for (const [k, amt] of Object.entries(cost)) {
    if ((s.inventory[k] || 0) + (baseStash[k] || 0) < amt) return k;
  }
  return null;
}

function updateStructures(dt, lampPower) {
  for (const pl of safeRoadLampLights) pl.intensity = lampPower * 1.9;

  for (const st of structures) {
    if (st.hp <= 0) continue;

    // Watchtower night floodlight
    if (st.spotLight) {
      st.spotLight.intensity = lampPower * (st.tier >= 2 ? 4.4 : 2.8);
    }

    // Gate swings smoothly open when any survivor approaches, closes tightly for zombies!
    if (st.type === 'gate' && st.gatePivot) {
      const { x, z } = tileToWorld(st.tx, st.tz);
      let openWant = false;
      for (const s of survivors) {
        if (!s.dead && Math.hypot(s.x - x, s.z - z) < 2.2) { openWant = true; break; }
      }
      const targetAng = openWant ? -Math.PI * 0.48 : 0;
      st.gateAngle = damp(st.gateAngle, targetAng, 10, dt);
      st.gatePivot.rotation.y = st.gateAngle;
    }

    // Spike trap damages & slows zombies walking over it!
    if (st.type === 'spiketrap') {
      const { x, z } = tileToWorld(st.tx, st.tz);
      for (const zmb of zombies) {
        if (zmb.dead) continue;
        if (Math.hypot(zmb.x - x, zmb.z - z) < 0.85) {
          damageZombie(zmb, 18 * dt, null);
          st.hp = Math.max(0, st.hp - 5 * dt);
          updateStructureDamageVisuals(st);
          if (st.hp <= 0) {
            damageStructure(st, 1);
            break;
          }
        }
      }
    }

    // Farm & water collector produces fresh food & water for the team crate!
    if (st.type === 'farm') {
      st.harvestTimer -= dt;
      if (st.harvestTimer <= 0) {
        st.harvestTimer = 28;
        baseStash.food = Math.min(12, (baseStash.food || 0) + 1);
        baseStash.water = Math.min(12, (baseStash.water || 0) + 1);
        logEvent('Base Farm & Water Collector produced +1 food and +1 water.', 'loot');
      }
    }
  }
}

// === PATHFINDING (Zero-GC typed arrays scaled for 160x160!) ===
const _gridCells = MAP_SIZE * MAP_SIZE;
const _gScore = new Float32Array(_gridCells);
const _cameFrom = new Int32Array(_gridCells);
const _seenStamp = new Uint32Array(_gridCells);
const _closedStamp = new Uint32Array(_gridCells);
let _pathStamp = 1;

function isWalkable(tx, tz, respectBarricades = false) {
  if (tx < 0 || tz < 0 || tx >= MAP_SIZE || tz >= MAP_SIZE) return false;
  const t = mapGrid[tz][tx];
  if (t === TILE_DOOR) {
    // Locked Armoury doors block EVERYONE until broken into!
    const ldr = lockedDoorGrid[tz][tx];
    if (ldr && ldr.locked) return false;
    if (respectBarricades && barricadeGrid[tz][tx] && barricadeGrid[tz][tx].hp > 0) {
      return false;
    }
  }
  const st = structureGrid[tz][tx];
  if (st && st.hp > 0) {
    if (respectBarricades && st.blocksZombies) return false;
    if (!respectBarricades && st.blocksSurvivors) return false;
  }
  return (
    t === TILE_GRASS ||
    t === TILE_ROAD ||
    t === TILE_SIDEWALK ||
    t === TILE_FLOOR ||
    t === TILE_DOOR ||
    t === TILE_PARK_PATH
  );
}

function getAdjacentWalkableTile(tx, tz, fromTx, fromTz, respectBarricades = false) {
  const candidates = [
    { tx: tx + 1, tz }, { tx: tx - 1, tz },
    { tx, tz: tz + 1 }, { tx, tz: tz - 1 }
  ].filter((c) => isWalkable(c.tx, c.tz, respectBarricades));
  if (!candidates.length) return null;
  candidates.sort((a, b) => Math.hypot(a.tx - fromTx, a.tz - fromTz) - Math.hypot(b.tx - fromTx, b.tz - fromTz));
  return candidates[0];
}

// === FIX_V097_3_INDOOR_BED_SLEEP === (Strictly picks a walkable tile INSIDE the same building as the bed!)
function getIndoorAdjacentWalkableTile(tx, tz, buildingId, fromTx, fromTz) {
  const candidates = [
    { tx: tx + 1, tz }, { tx: tx - 1, tz },
    { tx, tz: tz + 1 }, { tx, tz: tz - 1 },
    { tx: tx + 1, tz: tz + 1 }, { tx: tx - 1, tz: tz + 1 },
    { tx: tx + 1, tz: tz - 1 }, { tx: tx - 1, tz: tz - 1 }
  ].filter((c) => isWalkable(c.tx, c.tz, false) && (buildingId < 0 || buildingGrid[c.tz][c.tx] === buildingId));
  if (!candidates.length) return null;
  candidates.sort((a, b) => Math.hypot(a.tx - fromTx, a.tz - fromTz) - Math.hypot(b.tx - fromTx, b.tz - fromTz));
  return candidates[0];
}

const DIRS = [
  [1, 0, 1], [-1, 0, 1], [0, 1, 1], [0, -1, 1],
  [1, 1, 1.414], [1, -1, 1.414], [-1, 1, 1.414], [-1, -1, 1.414]
];

// === FIX_V096_EDGE_CASES === (9000-node typed-array A* handles diagonal 160x160 Army Base & LZ routes cleanly)
function findPath(startTx, startTz, goalTx, goalTz, respectBarricades = false, maxNodes = 9000) {
  if (!isWalkable(goalTx, goalTz, respectBarricades)) return null;
  const startKey = startTz * MAP_SIZE + startTx;
  const goalKey = goalTz * MAP_SIZE + goalTx;
  if (startKey === goalKey) return [{ tx: goalTx, tz: goalTz }];

  const stamp = ++_pathStamp;
  if (stamp >= 0xFFFFFFFE) {
    _seenStamp.fill(0);
    _closedStamp.fill(0);
    _pathStamp = 1;
  }

  const heapKey = [];
  const heapF = [];
  function push(key, f) {
    heapKey.push(key);
    heapF.push(f);
    let i = heapKey.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heapF[p] <= heapF[i]) break;
      [heapKey[p], heapKey[i]] = [heapKey[i], heapKey[p]];
      [heapF[p], heapF[i]] = [heapF[i], heapF[p]];
      i = p;
    }
  }
  function pop() {
    const top = heapKey[0];
    const lastK = heapKey.pop();
    const lastF = heapF.pop();
    if (heapKey.length > 0) {
      heapKey[0] = lastK;
      heapF[0] = lastF;
      let i = 0;
      const n = heapKey.length;
      while (true) {
        let s = i;
        const l = i * 2 + 1;
        const r = l + 1;
        if (l < n && heapF[l] < heapF[s]) s = l;
        if (r < n && heapF[r] < heapF[s]) s = r;
        if (s === i) break;
        [heapKey[i], heapKey[s]] = [heapKey[s], heapKey[i]];
        [heapF[i], heapF[s]] = [heapF[s], heapF[i]];
        i = s;
      }
    }
    return top;
  }

  _seenStamp[startKey] = stamp;
  _gScore[startKey] = 0;
  _cameFrom[startKey] = -1;
  push(startKey, Math.hypot(goalTx - startTx, goalTz - startTz));

  let expanded = 0;
  while (heapKey.length > 0 && expanded < maxNodes) {
    const cur = pop();
    if (_closedStamp[cur] === stamp) continue;
    if (cur === goalKey) {
      const path = [];
      let k = cur;
      while (k !== -1 && k !== startKey) {
        path.push({ tx: k % MAP_SIZE, tz: (k / MAP_SIZE) | 0 });
        k = _cameFrom[k];
      }
      path.reverse();
      return path;
    }
    _closedStamp[cur] = stamp;
    expanded++;

    const cx = cur % MAP_SIZE;
    const cz = (cur / MAP_SIZE) | 0;
    const curG = _gScore[cur];

    for (let d = 0; d < 8; d++) {
      const dx = DIRS[d][0];
      const dz = DIRS[d][1];
      const nx = cx + dx;
      const nz = cz + dz;
      if (!isWalkable(nx, nz, respectBarricades)) continue;
      if (dx !== 0 && dz !== 0) {
        if (!isWalkable(cx + dx, cz, respectBarricades) || !isWalkable(cx, cz + dz, respectBarricades)) continue;
      }
      const nk = nz * MAP_SIZE + nx;
      if (_closedStamp[nk] === stamp) continue;
      const extraCost = (barricadeGrid[nz][nx] && barricadeGrid[nz][nx].hp > 0) ? 1.4 : 0;
      const tentativeG = curG + DIRS[d][2] + extraCost;
      if (_seenStamp[nk] !== stamp || tentativeG < _gScore[nk]) {
        _seenStamp[nk] = stamp;
        _gScore[nk] = tentativeG;
        _cameFrom[nk] = cur;
        push(nk, tentativeG + Math.hypot(goalTx - nx, goalTz - nz));
      }
    }
  }
  return null;
}

// === LINE OF SIGHT & WALL PHYSICS ===
function isVisionBlockedTile(tx, tz, blockBarricades = false) {
  if (tx < 0 || tz < 0 || tx >= MAP_SIZE || tz >= MAP_SIZE) return true;
  const t = mapGrid[tz][tx];
  if (t === TILE_WALL) return true;
  if (t === TILE_DOOR && blockBarricades && barricadeGrid[tz][tx] && barricadeGrid[tz][tx].hp > 0) {
    return true;
  }
  return false;
}

// Fast grid raycast for bullets, vision, and headlamp wall-clipping
function raycastWalls(x1, z1, x2, z2, blockBarricades = false) {
  const dx = x2 - x1;
  const dz = z2 - z1;
  const totalDist = Math.hypot(dx, dz);
  if (totalDist < 0.05) return { hit: false, dist: totalDist, x: x2, z: z2 };

  const stepSize = 0.22;
  const steps = Math.ceil(totalDist / stepSize);
  const invSteps = 1 / steps;
  const startTile = worldToTile(x1, z1);

  for (let i = 1; i <= steps; i++) {
    const t = i * invSteps;
    const rx = x1 + dx * t;
    const rz = z1 + dz * t;
    const tile = worldToTile(rx, rz);
    if (tile.tx === startTile.tx && tile.tz === startTile.tz) continue;
    if (isVisionBlockedTile(tile.tx, tile.tz, blockBarricades)) {
      const hitDist = Math.max(0.25, (i - 1) * stepSize);
      return { hit: true, dist: hitDist, x: x1 + (dx / totalDist) * hitDist, z: z1 + (dz / totalDist) * hitDist };
    }
  }
  return { hit: false, dist: totalDist, x: x2, z: z2 };
}

function hasLineOfSight(x1, z1, x2, z2, blockBarricades = false) {
  return !raycastWalls(x1, z1, x2, z2, blockBarricades).hit;
}

// Brief wall-impact spark particles when bullets hit walls or barricades
const sparks = [];
const sparkGeo = new THREE.BoxGeometry(0.09, 0.09, 0.09);
const sparkMat = new THREE.MeshBasicMaterial({ color: 0xffc857 });

function spawnImpactSpark(wx, wy, wz) {
  for (let i = 0; i < 3; i++) {
    const m = new THREE.Mesh(sparkGeo, sparkMat);
    m.position.set(wx, wy, wz);
    scene.add(m);
    sparks.push({
      mesh: m,
      vx: (rng() - 0.5) * 4.5,
      vy: 1.0 + rng() * 2.5,
      vz: (rng() - 0.5) * 4.5,
      life: 0.22
    });
  }
}

function updateSparks(dt) {
  for (let i = sparks.length - 1; i >= 0; i--) {
    const sp = sparks[i];
    sp.mesh.position.x += sp.vx * dt;
    sp.mesh.position.y += sp.vy * dt;
    sp.mesh.position.z += sp.vz * dt;
    sp.vy -= 9.8 * dt;
    sp.life -= dt;
    sp.mesh.scale.setScalar(Math.max(0.01, sp.life / 0.22));
    if (sp.life <= 0) {
      scene.remove(sp.mesh);
      sparks.splice(i, 1);
    }
  }
}

// === NIGHT VISION (HEADLAMPS & FLARES) ===
const activeFlares = [];
const flareStickGeo = new THREE.CylinderGeometry(0.05, 0.05, 0.32, 6);
const flareGlowGeo = new THREE.SphereGeometry(0.18, 8, 8);
const flarePoolGeo = new THREE.CircleGeometry(11.5, 24);
const flareSparkGeo = new THREE.BoxGeometry(0.07, 0.07, 0.07);

function throwFlare(x, z, throwerName) {
  const group = new THREE.Group();
  group.position.set(x, 0.1, z);

  const stick = new THREE.Mesh(flareStickGeo, new THREE.MeshBasicMaterial({ color: 0xff2e55 }));
  stick.rotation.z = Math.PI / 2;
  group.add(stick);

  const core = new THREE.Mesh(flareGlowGeo, new THREE.MeshBasicMaterial({ color: 0xffb3c1 }));
  core.position.set(0.16, 0.08, 0);
  group.add(core);

  const poolMat = new THREE.MeshBasicMaterial({
    color: 0xff3b5c,
    transparent: true,
    opacity: 0.34,
    depthWrite: false
  });
  const pool = new THREE.Mesh(flarePoolGeo, poolMat);
  pool.rotation.x = -Math.PI / 2;
  pool.position.y = 0.04;
  group.add(pool);

  // Real street-wide dynamic red light
  const light = new THREE.PointLight(0xff4264, 7.5, 28, 1.35);
  light.position.set(0, 1.4, 0);
  group.add(light);

  // Simple rising embers
  const sparks = [];
  for (let i = 0; i < 6; i++) {
    const sp = new THREE.Mesh(flareSparkGeo, new THREE.MeshBasicMaterial({ color: 0xffd1dc }));
    sp.position.set((rng() - 0.5) * 0.3, 0.2 + i * 0.25, (rng() - 0.5) * 0.3);
    group.add(sp);
    sparks.push({ mesh: sp, phase: rng() * Math.PI * 2 });
  }

  scene.add(group);
  activeFlares.push({
    x,
    z,
    life: 24, // burns for 24 real seconds (~2.4 game hours)
    maxLife: 24,
    group,
    core,
    poolMat,
    light,
    sparks
  });

  logEvent(`${throwerName} threw a flare — the street lit up & zombies are drawn to it!`, 'flare');
  playSound('flare');
  alertZombiesToNoise(x, z, 40, true);
}

function updateFlares(dt) {
  for (let i = activeFlares.length - 1; i >= 0; i--) {
    const f = activeFlares[i];
    f.life -= dt;
    const fade = clamp(f.life / 4, 0, 1);
    const flicker = 0.86 + Math.sin(f.life * 26) * 0.14;
    f.light.intensity = 7.5 * fade * flicker;
    f.poolMat.opacity = 0.32 * fade * flicker;
    f.core.scale.setScalar(0.85 + Math.sin(f.life * 32) * 0.22);

    for (const sp of f.sparks) {
      sp.mesh.position.y += dt * 1.6;
      sp.mesh.position.x = Math.sin(f.life * 5 + sp.phase) * 0.28;
      if (sp.mesh.position.y > 1.9) sp.mesh.position.y = 0.15;
    }

    // Continuously lure nearby zombies while flare burns
    if (Math.floor((f.life + dt) * 2) !== Math.floor(f.life * 2)) {
      alertZombiesToNoise(f.x, f.z, 36, true);
    }

    if (f.life <= 0) {
      scene.remove(f.group);
      activeFlares.splice(i, 1);
    }
  }
}

export { ARMOR_TIERS, breakInDoor, lockedDoorGrid, activeFlares, barricades, baseBlueprints, baseCrateTile, baseStash, baseWorkbench, buildBarricade, buildFarmAndWater, buildGate, buildRoadFence, buildSafeRoad, buildSpikeTrap, buildTyreWall, buildWatchtower, buildWorkbench, claimHomeBase, consumeResources, createOrRepairBarricade, damageBarricade, damageStructure, findPath, getAdjacentWalkableTile, getBaseRepairTargets, getIndoorAdjacentWalkableTile, getMissingMaterial, getWatchtowerVisionBonus, hasLineOfSight, hasResources, homeBase, isStarterBaseShellReady, isWalkable, raycastWalls, repairStructure, safeRoadGrid, securedRoutes, setBaseSignVisible, spawnArmorDebris, spawnImpactSpark, structureGrid, structures, syncSurvivorArmorVisual, throwFlare, updateArmorDebris, updateFlares, updateSparks, updateStructures, upgradeHomeBase, upgradeStructure };
