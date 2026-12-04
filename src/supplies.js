import * as THREE from 'three';
import { HIGH_QUALITY, MAP_SIZE, pick, rng, tileToWorld } from './config.js';
import { TILE_GRASS, TILE_ROAD, carSpots, dummy, forestWoodSpots, mapGrid, shelfSpots, tmpColor, worldGroup } from './world.js';

// === SUPPLIES ===
const MATERIAL_KEYS = ['wood', 'scrap', 'nails', 'concrete', 'cloth', 'tyres'];
const WEAPON_ITEM_KEYS = ['bat', 'pipe', 'axe', 'pistol', 'shotgun', 'rifle', 'grenade'];
const AMMO_ITEM_KEYS = ['ammo_pistol', 'ammo_shotgun', 'ammo_rifle'];

const ITEM_META = {
  // Survival & medical
  food:         { label: 'food',            color: 0xe6953e, sx: 0.24, sy: 0.20, sz: 0.20 },
  water:        { label: 'water',           color: 0x3da5e8, sx: 0.16, sy: 0.28, sz: 0.16 },
  medkit:       { label: 'a medkit',        color: 0xf4f7fa, sx: 0.28, sy: 0.16, sz: 0.22 },
  antibiotics:  { label: 'antibiotics',     color: 0x4ef0c8, sx: 0.20, sy: 0.22, sz: 0.16 },
  bandage:      { label: 'bandages',        color: 0xf7e6e6, sx: 0.22, sy: 0.12, sz: 0.20 },
  flare:        { label: 'a flare',         color: 0xff3b5c, sx: 0.10, sy: 0.26, sz: 0.10 },
  flashlight:   { label: 'a flashlight',    color: 0xffe478, sx: 0.14, sy: 0.14, sz: 0.28 },
  radio:        { label: 'a police radio',  color: 0x2c3645, sx: 0.16, sy: 0.26, sz: 0.12 },
  fuel:         { label: 'fuel',            color: 0xd93829, sx: 0.24, sy: 0.30, sz: 0.18 },
  tools:        { label: 'tools',           color: 0x768594, sx: 0.30, sy: 0.18, sz: 0.20 },
  backpack:     { label: 'a backpack',      color: 0x4f7a44, sx: 0.32, sy: 0.34, sz: 0.24 },
  // Armour drops
  armor:        { label: 'armor scraps',    color: 0x4c6b8a, sx: 0.30, sy: 0.14, sz: 0.26 },
  vest:         { label: 'a police vest',   color: 0x2a4e8c, sx: 0.32, sy: 0.18, sz: 0.28 },
  mil_armor:    { label: 'military armour', color: 0x4b5e40, sx: 0.36, sy: 0.22, sz: 0.30 },
  // Crafting & building materials
  wood:         { label: 'wood planks',     color: 0xb8814a, sx: 0.38, sy: 0.14, sz: 0.18 },
  scrap:        { label: 'scrap metal',     color: 0x7f8c99, sx: 0.32, sy: 0.12, sz: 0.24 },
  nails:        { label: 'nails',           color: 0xd9c282, sx: 0.18, sy: 0.16, sz: 0.18 },
  concrete:     { label: 'concrete blocks', color: 0x9aa2ab, sx: 0.34, sy: 0.22, sz: 0.22 },
  cloth:        { label: 'cloth',           color: 0xe8d5c4, sx: 0.26, sy: 0.14, sz: 0.24 },
  tyres:        { label: 'tyres',           color: 0x262b33, sx: 0.34, sy: 0.18, sz: 0.34 },
  // Weapons
  bat:          { label: 'a baseball bat',  color: 0xc28a4f, sx: 0.12, sy: 0.12, sz: 0.48 },
  pipe:         { label: 'a lead pipe',     color: 0x7f8c99, sx: 0.10, sy: 0.10, sz: 0.46 },
  axe:          { label: 'a fire axe',      color: 0xc94238, sx: 0.16, sy: 0.12, sz: 0.50 },
  pistol:       { label: 'a 9mm pistol',    color: 0x38414d, sx: 0.14, sy: 0.18, sz: 0.28 },
  shotgun:      { label: 'a pump shotgun',  color: 0x5c4636, sx: 0.16, sy: 0.18, sz: 0.54 },
  rifle:        { label: 'an assault rifle',color: 0x2f3b32, sx: 0.16, sy: 0.20, sz: 0.58 },
  grenade:      { label: 'a frag grenade',  color: 0x4d633c, sx: 0.16, sy: 0.18, sz: 0.16 },
  // Per-type Ammo
  ammo:         { label: 'pistol ammo',     color: 0xc9b438, sx: 0.20, sy: 0.16, sz: 0.16 },
  ammo_pistol:  { label: 'pistol ammo',     color: 0xd9c24c, sx: 0.20, sy: 0.16, sz: 0.16 },
  ammo_shotgun: { label: 'shotgun shells',  color: 0xd94841, sx: 0.22, sy: 0.16, sz: 0.18 },
  ammo_rifle:   { label: 'rifle ammo',      color: 0x628c4b, sx: 0.24, sy: 0.16, sz: 0.18 }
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
    roomTag: shelf.roomTag || '',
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
    tx, tz,
    buildingId,
    roomTag: '',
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
let policeIdx = 0;
let hospIdx = 0;
let armyIdx = 0;

for (const sh of shelfSpots) {
  if (sh.buildingType === 'police') {
    if (sh.roomTag === 'armoury') {
      // Locked Police Armoury: guaranteed pistols, pistol ammo, light vests!
      const armA = ['pistol', 'vest', 'pistol', 'vest'][policeIdx % 4];
      const armB = ['ammo_pistol', 'ammo_pistol', 'ammo_pistol', 'radio'][policeIdx % 4];
      policeIdx++;
      spawnSupplyOnShelf(sh, armA, 0);
      spawnSupplyOnShelf(sh, armB, 1);
    } else {
      const polA = ['pistol', 'flashlight', 'vest', 'radio', 'ammo_pistol'][policeIdx % 5];
      const polB = ['ammo_pistol', 'ammo_pistol', 'flashlight', 'bat', 'flare'][policeIdx % 5];
      policeIdx++;
      spawnSupplyOnShelf(sh, polA, 0);
      spawnSupplyOnShelf(sh, polB, 1);
    }
  } else if (sh.buildingType === 'hospital') {
    // Hospital: ANTIBIOTICS (only infection cure!), medkits, bandages!
    if (sh.roomTag === 'lab') {
      spawnSupplyOnShelf(sh, 'antibiotics', 0);
      spawnSupplyOnShelf(sh, hospIdx++ % 2 === 0 ? 'medkit' : 'bandage', 1);
    } else {
      spawnSupplyOnShelf(sh, 'medkit', 0);
      spawnSupplyOnShelf(sh, 'bandage', 1);
    }
  } else if (sh.buildingType === 'army_armoury' || sh.buildingType === 'army_barracks' || sh.buildingType === 'army_command') {
    // Army Base: SHOTGUNS, RIFLES, shotgun/rifle ammo, military armour, grenades!
    if (sh.buildingType === 'army_armoury') {
      const mA = ['rifle', 'shotgun', 'mil_armor', 'rifle', 'shotgun'][armyIdx % 5];
      const mB = ['ammo_rifle', 'ammo_shotgun', 'grenade', 'ammo_rifle', 'ammo_shotgun'][armyIdx % 5];
      armyIdx++;
      spawnSupplyOnShelf(sh, mA, 0);
      spawnSupplyOnShelf(sh, mB, 1);
    } else {
      const bA = ['mil_armor', 'ammo_rifle', 'ammo_shotgun', 'grenade'][armyIdx % 4];
      const bB = ['food', 'medkit', 'ammo_rifle', 'flashlight'][armyIdx % 4];
      armyIdx++;
      spawnSupplyOnShelf(sh, bA, 0);
      spawnSupplyOnShelf(sh, bB, 1);
    }
  } else if (sh.buildingType === 'farmhouse' || sh.buildingType === 'barn') {
    // Farm: food, water, tools, axe, wood!
    spawnSupplyOnShelf(sh, sh.buildingType === 'barn' ? pick(['tools', 'wood', 'axe', 'food']) : 'food', 0);
    spawnSupplyOnShelf(sh, sh.buildingType === 'barn' ? pick(['wood', 'nails', 'food']) : 'water', 1);
  } else if (sh.buildingType === 'mall') {
    if (backpacksSpawned < 4) {
      spawnSupplyOnShelf(sh, 'backpack', 0);
      backpacksSpawned++;
    } else {
      spawnSupplyOnShelf(sh, pick(['food', 'cloth', 'bat', 'flashlight']), 0);
    }
    spawnSupplyOnShelf(sh, pick(['water', 'cloth', 'bandage', 'pipe']), 1);
  } else if (sh.buildingType === 'grocery') {
    spawnSupplyOnShelf(sh, 'food', 0);
    spawnSupplyOnShelf(sh, rng() < 0.25 ? 'cloth' : 'water', 1);
  } else if (sh.buildingType === 'pharmacy') {
    spawnSupplyOnShelf(sh, 'medkit', 0);
    spawnSupplyOnShelf(sh, rng() < 0.55 ? 'bandage' : 'flare', 1);
  } else if (sh.buildingType === 'gas') {
    spawnSupplyOnShelf(sh, rng() < 0.45 ? 'tyres' : 'fuel', 0);
    spawnSupplyOnShelf(sh, rng() < 0.45 ? 'scrap' : 'tools', 1);
  } else if (sh.buildingType === 'hardware') {
    const hwA = ['wood', 'scrap', 'nails', 'concrete'][hwIdx % 4];
    const hwB = ['nails', 'axe', 'concrete', 'pipe'][hwIdx % 4];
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
    spawnSupplyOnShelf(sh, 'ammo_pistol', 1);
  } else if (sh.buildingType === 'house') {
    if (backpacksSpawned < 5 && rng() < 0.45) {
      spawnSupplyOnShelf(sh, 'backpack', 0);
      backpacksSpawned++;
    } else {
      spawnSupplyOnShelf(sh, pick(['food', 'water', 'cloth', 'wood', 'bat']), 0);
    }
    spawnSupplyOnShelf(sh, pick(['ammo_pistol', 'nails', 'scrap', 'wood', 'pipe']), 1);
  }
}

while (backpacksSpawned < 4 && shelfSpots.length > 0) {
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

// Forest Edge wood-gathering log piles!
for (const fw of forestWoodSpots) {
  if (mapGrid[fw.tz][fw.tx] === TILE_GRASS) {
    spawnGroundSupply(fw.tx, fw.tz, 'wood', -1, 'Pine Forest Edge');
    if (fw.tx + 1 < MAP_SIZE - 1 && mapGrid[fw.tz][fw.tx + 1] === TILE_GRASS) {
      spawnGroundSupply(fw.tx + 1, fw.tz, 'wood', -1, 'Pine Forest Edge');
    }
  }
}

// 2 Construction Yards (Suburb-Downtown border & Farm edge) stocked with building materials
const constructionYards = [
  { name: 'West Construction Yard', x: 66, z: 98, w: 6, d: 6 },
  { name: 'East Construction Yard', x: 119, z: 102, w: 6, d: 6 }
];
for (const cy of constructionYards) {
  const cPos = tileToWorld(cy.x + (cy.w - 1) * 0.5, cy.z + (cy.d - 1) * 0.5);
  const pad = new THREE.Mesh(
    new THREE.BoxGeometry(cy.w, 0.08, cy.d),
    new THREE.MeshLambertMaterial({ color: 0x9b9282 })
  );
  pad.position.set(cPos.x, 0.03, cPos.z);
  worldGroup.add(pad);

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
  if (item.dynamicMesh) {
    worldGroup.remove(item.dynamicMesh);
    item.dynamicMesh = null;
  } else {
    syncSupplyInstance(item);
    supplyInst.instanceMatrix.needsUpdate = true;
  }
}

function spawnSupplyDropAt(tx, tz, type, spotName = 'Supply Airdrop') {
  const meta = ITEM_META[type];
  if (!meta) return null;
  const basePos = tileToWorld(tx, tz);
  const wx = basePos.x + (rng() - 0.5) * 0.35;
  const wy = 0.08 + meta.sy * 0.5;
  const wz = basePos.z + (rng() - 0.5) * 0.35;
  const mesh = new THREE.Mesh(
    new THREE.BoxGeometry(meta.sx * 1.2, meta.sy * 1.2, meta.sz * 1.2),
    new THREE.MeshLambertMaterial({ color: meta.color })
  );
  mesh.position.set(wx, wy, wz);
  worldGroup.add(mesh);
  const item = {
    id: supplies.length,
    type,
    tx, tz,
    buildingId: -1,
    roomTag: '',
    spotName,
    wx, wy, wz,
    rotY: 0,
    taken: false,
    reservedBy: -1,
    dynamicMesh: mesh
  };
  supplies.push(item);
  return item;
}

export { AMMO_ITEM_KEYS, ITEM_META, MATERIAL_KEYS, WEAPON_ITEM_KEYS, spawnSupplyDropAt, supplies, takeSupplyItem };
