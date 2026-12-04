import * as THREE from 'three';
import { HIGH_QUALITY, MAP_SIZE, pick, rng, tileToWorld } from './config.js';
import { TILE_GRASS, TILE_ROAD, carSpots, dummy, mapGrid, shelfSpots, tmpColor, worldGroup } from './world.js';

// === SUPPLIES ===
const MATERIAL_KEYS = ['wood', 'scrap', 'nails', 'concrete', 'cloth', 'tyres'];

const ITEM_META = {
  food:     { label: 'food',            color: 0xe6953e, sx: 0.24, sy: 0.20, sz: 0.20 },
  water:    { label: 'water',           color: 0x3da5e8, sx: 0.16, sy: 0.28, sz: 0.16 },
  medkit:   { label: 'a medkit',        color: 0xf4f7fa, sx: 0.28, sy: 0.16, sz: 0.22 },
  flare:    { label: 'a flare',         color: 0xff3b5c, sx: 0.10, sy: 0.26, sz: 0.10 },
  fuel:     { label: 'fuel',            color: 0xd93829, sx: 0.24, sy: 0.30, sz: 0.18 },
  tools:    { label: 'tools',           color: 0x768594, sx: 0.30, sy: 0.18, sz: 0.20 },
  armor:    { label: 'armor scraps',    color: 0x4c6b8a, sx: 0.30, sy: 0.14, sz: 0.26 },
  wood:     { label: 'wood planks',     color: 0xb8814a, sx: 0.38, sy: 0.14, sz: 0.18 },
  scrap:    { label: 'scrap metal',     color: 0x7f8c99, sx: 0.32, sy: 0.12, sz: 0.24 },
  nails:    { label: 'nails',           color: 0xd9c282, sx: 0.18, sy: 0.16, sz: 0.18 },
  concrete: { label: 'concrete blocks', color: 0x9aa2ab, sx: 0.34, sy: 0.22, sz: 0.22 },
  cloth:    { label: 'cloth',           color: 0xe8d5c4, sx: 0.26, sy: 0.14, sz: 0.24 },
  tyres:    { label: 'tyres',           color: 0x262b33, sx: 0.34, sy: 0.18, sz: 0.34 },
  ammo:     { label: 'ammo',            color: 0xc9b438, sx: 0.20, sy: 0.16, sz: 0.16 },
  backpack: { label: 'a backpack',      color: 0x4f7a44, sx: 0.32, sy: 0.34, sz: 0.24 }
};

const supplies = [];

function spawnSupplyOnShelf(shelf, type, slotIndex) {
  const offsetX = slotIndex === 0 ? -0.2 : 0.2;
  const offsetZ = (rng() - 0.5) * 0.22;
  const basePos = tileToWorld(shelf.tx, shelf.tz);
  const meta = ITEM_META[type];
  supplies.push({
    id: supplies.length,
    type,
    tx: shelf.tx,
    tz: shelf.tz,
    buildingId: shelf.buildingId,
    wx: basePos.x + offsetX,
    wy: 1.11 + meta.sy * 0.5,
    wz: basePos.z + offsetZ,
    rotY: (rng() - 0.5) * 0.7,
    taken: false,
    reservedBy: -1
  });
}

function spawnGroundSupply(tx, tz, type, buildingId = -1, labelHint = 'the street') {
  if (tx < 1 || tz < 1 || tx >= MAP_SIZE - 1 || tz >= MAP_SIZE - 1) return;
  const basePos = tileToWorld(tx, tz);
  const meta = ITEM_META[type];
  supplies.push({
    id: supplies.length,
    type,
    tx,
    tz,
    buildingId,
    spotName: labelHint,
    wx: basePos.x + (rng() - 0.5) * 0.25,
    wy: 0.08 + meta.sy * 0.5,
    wz: basePos.z + (rng() - 0.5) * 0.25,
    rotY: rng() * Math.PI,
    taken: false,
    reservedBy: -1
  });
}

let backpacksSpawned = 0;
let hwIdx = 0;
for (const sh of shelfSpots) {
  if (sh.buildingType === 'grocery') {
    spawnSupplyOnShelf(sh, 'food', 0);
    spawnSupplyOnShelf(sh, rng() < 0.25 ? 'cloth' : 'water', 1);
  } else if (sh.buildingType === 'pharmacy') {
    spawnSupplyOnShelf(sh, 'medkit', 0);
    spawnSupplyOnShelf(sh, rng() < 0.45 ? 'cloth' : 'flare', 1);
  } else if (sh.buildingType === 'gas') {
    spawnSupplyOnShelf(sh, rng() < 0.45 ? 'tyres' : 'fuel', 0);
    spawnSupplyOnShelf(sh, rng() < 0.45 ? 'scrap' : 'tools', 1);
  } else if (sh.buildingType === 'hardware') {
    const hwA = ['wood', 'scrap', 'nails', 'concrete'][hwIdx % 4];
    const hwB = ['nails', 'wood', 'concrete', 'scrap'][(hwIdx + 1) % 4];
    hwIdx++;
    spawnSupplyOnShelf(sh, hwA, 0);
    spawnSupplyOnShelf(sh, hwB, 1);
  } else if (sh.buildingType === 'hotel') {
    if (backpacksSpawned < 2) {
      spawnSupplyOnShelf(sh, 'backpack', 0);
      backpacksSpawned++;
    } else {
      spawnSupplyOnShelf(sh, 'cloth', 0);
    }
    spawnSupplyOnShelf(sh, 'ammo', 1);
  } else if (sh.buildingType === 'house') {
    if (backpacksSpawned < 4 && rng() < 0.55) {
      spawnSupplyOnShelf(sh, 'backpack', 0);
      backpacksSpawned++;
    } else {
      spawnSupplyOnShelf(sh, pick(['food', 'water', 'cloth', 'wood']), 0);
    }
    spawnSupplyOnShelf(sh, pick(['ammo', 'nails', 'scrap', 'wood']), 1);
  }
}

while (backpacksSpawned < 3 && shelfSpots.length > 0) {
  spawnSupplyOnShelf(pick(shelfSpots), 'backpack', 0);
  backpacksSpawned++;
}

// Spawn scrap metal & tyres beside crashed car wrecks on the roads
for (const c of carSpots) {
  const offsets = [[1, 0], [-1, 0], [0, 1], [0, -1]];
  for (const [ox, oz] of offsets) {
    const nx = c.tx + ox;
    const nz = c.tz + oz;
    if (nx > 1 && nz > 1 && nx < MAP_SIZE - 2 && nz < MAP_SIZE - 2 && mapGrid[nz][nx] === TILE_ROAD) {
      spawnGroundSupply(nx, nz, rng() < 0.52 ? 'scrap' : 'tyres', -1, 'a car wreck');
      break;
    }
  }
}

// Build 2 visible Construction Yards (NW & SE lots) stocked with wood, concrete, scrap, nails & tyres!
const constructionYards = [
  { name: 'North Construction Yard', x: 6, z: 6, w: 6, d: 6 },
  { name: 'East Construction Yard', x: 67, z: 67, w: 6, d: 6 }
];
for (const cy of constructionYards) {
  const cPos = tileToWorld(cy.x + (cy.w - 1) * 0.5, cy.z + (cy.d - 1) * 0.5);
  const pad = new THREE.Mesh(
    new THREE.BoxGeometry(cy.w, 0.08, cy.d),
    new THREE.MeshLambertMaterial({ color: 0x9b9282 })
  );
  pad.position.set(cPos.x, 0.03, cPos.z);
  worldGroup.add(pad);

  // Orange corner cones + pallet visual
  const coneMat = new THREE.MeshLambertMaterial({ color: 0xf27127 });
  for (const [cx, cz] of [[-cy.w * 0.45, -cy.d * 0.45], [cy.w * 0.45, -cy.d * 0.45], [-cy.w * 0.45, cy.d * 0.45], [cy.w * 0.45, cy.d * 0.45]]) {
    const cone = new THREE.Mesh(new THREE.ConeGeometry(0.16, 0.42, 6), coneMat);
    cone.position.set(cPos.x + cx, 0.25, cPos.z + cz);
    worldGroup.add(cone);
  }
  const yardMats = ['wood', 'concrete', 'scrap', 'nails', 'tyres', 'concrete', 'wood', 'scrap'];
  let ymIdx = 0;
  for (let dz = 1; dz <= 4; dz += 1) {
    for (let dx = 1; dx <= 4; dx += 2) {
      const tx = cy.x + dx;
      const tz = cy.z + dz;
      if (mapGrid[tz][tx] === TILE_GRASS) {
        spawnGroundSupply(tx, tz, yardMats[ymIdx++ % yardMats.length], -1, cy.name);
      }
    }
  }
}

const supplyInst = new THREE.InstancedMesh(
  new THREE.BoxGeometry(1, 1, 1),
  new THREE.MeshLambertMaterial({ color: 0xffffff }),
  Math.max(1, supplies.length)
);
supplyInst.castShadow = HIGH_QUALITY;

function syncSupplyInstance(item) {
  if (item.taken) {
    dummy.position.set(0, -100, 0);
    dummy.scale.set(0.0001, 0.0001, 0.0001);
  } else {
    const meta = ITEM_META[item.type];
    dummy.position.set(item.wx, item.wy, item.wz);
    dummy.rotation.set(0, item.rotY, 0);
    dummy.scale.set(meta.sx, meta.sy, meta.sz);
  }
  dummy.updateMatrix();
  supplyInst.setMatrixAt(item.id, dummy.matrix);
  tmpColor.setHex(ITEM_META[item.type].color);
  supplyInst.setColorAt(item.id, tmpColor);
}

for (const item of supplies) syncSupplyInstance(item);
supplyInst.instanceMatrix.needsUpdate = true;
if (supplyInst.instanceColor) supplyInst.instanceColor.needsUpdate = true;
worldGroup.add(supplyInst);

function takeSupplyItem(item) {
  item.taken = true;
  item.reservedBy = -1;
  syncSupplyInstance(item);
  supplyInst.instanceMatrix.needsUpdate = true;
}

export { ITEM_META, MATERIAL_KEYS, supplies, takeSupplyItem };
