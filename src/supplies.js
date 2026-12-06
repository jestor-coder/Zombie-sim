import * as THREE from 'three';
import { HIGH_QUALITY, MAP_SIZE, pick, rng, tileToWorld } from './config.js';
import { TILE_GRASS, forestWoodSpots, mapGrid, shelfSpots, worldGroup } from './world.js';

// === SIMPLIFIED_3_MATERIALS_AND_PHYSICAL_3D_LOOT ===
const MATERIAL_KEYS = ['wood', 'concrete', 'steel'];
const WEAPON_ITEM_KEYS = ['bat', 'pipe', 'axe', 'pistol', 'shotgun', 'rifle', 'grenade'];
const AMMO_ITEM_KEYS = ['ammo_pistol', 'ammo_shotgun', 'ammo_rifle'];

const ITEM_META = {
  // Survival & medical (Bandages + Antibiotics only!)
  food:         { label: 'food',            color: 0xe6953e, sx: 0.24, sy: 0.22, sz: 0.24 },
  water:        { label: 'water',           color: 0x3da5e8, sx: 0.16, sy: 0.30, sz: 0.16 },
  bandage:      { label: 'bandages',        color: 0xf7f2f2, sx: 0.24, sy: 0.16, sz: 0.22 },
  antibiotics:  { label: 'antibiotics',     color: 0x4ef0c8, sx: 0.18, sy: 0.24, sz: 0.18 },
  flare:        { label: 'a flare',         color: 0xff3b5c, sx: 0.10, sy: 0.26, sz: 0.10 },
  flashlight:   { label: 'a flashlight',    color: 0xffe478, sx: 0.14, sy: 0.14, sz: 0.28 },
  backpack:     { label: 'a backpack',      color: 0x4f7a44, sx: 0.34, sy: 0.36, sz: 0.24 },
  // Armour drops
  vest:         { label: 'a police vest',   color: 0x2a4e8c, sx: 0.34, sy: 0.20, sz: 0.28 },
  mil_armor:    { label: 'military armour', color: 0x4b5e40, sx: 0.36, sy: 0.24, sz: 0.30 },
  // 3 Building & Upgrade Materials: Wood -> Concrete -> Steel
  wood:         { label: 'wood planks',     color: 0xb8814a, sx: 0.42, sy: 0.16, sz: 0.24 },
  concrete:     { label: 'concrete bag',    color: 0x9aa2ab, sx: 0.36, sy: 0.20, sz: 0.26 },
  steel:        { label: 'steel plates',    color: 0x738fa8, sx: 0.40, sy: 0.16, sz: 0.26 },
  // Weapons (Fire Axe also chops trees for Wood!)
  bat:          { label: 'a baseball bat',  color: 0xc28a4f, sx: 0.12, sy: 0.12, sz: 0.50 },
  pipe:         { label: 'a lead pipe',     color: 0x7f8c99, sx: 0.10, sy: 0.10, sz: 0.48 },
  axe:          { label: 'a fire axe',      color: 0xc94238, sx: 0.20, sy: 0.12, sz: 0.52 },
  pistol:       { label: 'a 9mm pistol',    color: 0x38414d, sx: 0.14, sy: 0.18, sz: 0.30 },
  shotgun:      { label: 'a pump shotgun',  color: 0x5c4636, sx: 0.16, sy: 0.18, sz: 0.54 },
  rifle:        { label: 'an assault rifle',color: 0x2f3b32, sx: 0.16, sy: 0.20, sz: 0.58 },
  grenade:      { label: 'a frag grenade',  color: 0x4d633c, sx: 0.16, sy: 0.18, sz: 0.16 },
  // Per-type Ammo
  ammo:         { label: 'pistol ammo',     color: 0xd9c24c, sx: 0.20, sy: 0.16, sz: 0.16 },
  ammo_pistol:  { label: 'pistol ammo',     color: 0xd9c24c, sx: 0.20, sy: 0.16, sz: 0.16 },
  ammo_shotgun: { label: 'shotgun shells',  color: 0xd94841, sx: 0.22, sy: 0.16, sz: 0.18 },
  ammo_rifle:   { label: 'rifle ammo',      color: 0x628c4b, sx: 0.24, sy: 0.16, sz: 0.18 }
};

// === SHARED GEOMETRIES & MATERIALS FOR RECOGNIZABLE 3D LOOT ===
const _gPlank = new THREE.BoxGeometry(0.42, 0.06, 0.10);
const _gStrap = new THREE.BoxGeometry(0.05, 0.15, 0.25);
const _gBag = new THREE.BoxGeometry(0.36, 0.16, 0.24);
const _gBagBand = new THREE.BoxGeometry(0.37, 0.06, 0.10);
const _gSteelPlate = new THREE.BoxGeometry(0.40, 0.055, 0.24);
const _gCan = new THREE.CylinderGeometry(0.10, 0.10, 0.20, 8);
const _gBottle = new THREE.CylinderGeometry(0.07, 0.075, 0.24, 8);
const _gCap = new THREE.CylinderGeometry(0.04, 0.04, 0.05, 7);
const _gRoll = new THREE.CylinderGeometry(0.09, 0.09, 0.22, 8);
const _gCrossH = new THREE.BoxGeometry(0.14, 0.03, 0.045);
const _gCrossV = new THREE.BoxGeometry(0.045, 0.03, 0.14);
const _gPill = new THREE.CylinderGeometry(0.075, 0.075, 0.18, 8);
const _gShaft = new THREE.CylinderGeometry(0.025, 0.028, 0.50, 6);
const _gAxeHead = new THREE.BoxGeometry(0.16, 0.04, 0.12);
const _gGunBody = new THREE.BoxGeometry(0.08, 0.10, 0.36);
const _gGunShort = new THREE.BoxGeometry(0.07, 0.10, 0.22);
const _gGunGrip = new THREE.BoxGeometry(0.06, 0.12, 0.07);
const _gVest = new THREE.BoxGeometry(0.32, 0.14, 0.28);
const _gPack = new THREE.BoxGeometry(0.30, 0.32, 0.18);
const _gAmmoBox = new THREE.BoxGeometry(0.22, 0.14, 0.16);
const _gGrenade = new THREE.SphereGeometry(0.09, 7, 6);
const _gFlare = new THREE.CylinderGeometry(0.035, 0.035, 0.24, 6);

const _mWoodA = new THREE.MeshLambertMaterial({ color: 0xc28a4f });
const _mWoodB = new THREE.MeshLambertMaterial({ color: 0xa36e38 });
const _mDark = new THREE.MeshLambertMaterial({ color: 0x262c36 });
const _mConcrete = new THREE.MeshLambertMaterial({ color: 0x9aa2ab });
const _mConcBand = new THREE.MeshLambertMaterial({ color: 0xebe6dc });
const _mSteel = new THREE.MeshStandardMaterial({ color: 0x7c9cb8, roughness: 0.32, metalness: 0.72 });
const _mSteelEdge = new THREE.MeshStandardMaterial({ color: 0x45586b, roughness: 0.4, metalness: 0.65 });
const _mFood = new THREE.MeshLambertMaterial({ color: 0xe68838 });
const _mFoodLbl = new THREE.MeshLambertMaterial({ color: 0xffe49e });
const _mWater = new THREE.MeshStandardMaterial({ color: 0x3eb0f2, roughness: 0.25 });
const _mWhite = new THREE.MeshLambertMaterial({ color: 0xf6f8fa });
const _mRed = new THREE.MeshLambertMaterial({ color: 0xe64545 });
const _mCyan = new THREE.MeshStandardMaterial({ color: 0x4ef0c8, emissive: 0x166e58, emissiveIntensity: 0.35, roughness: 0.3 });
const _mMetal = new THREE.MeshStandardMaterial({ color: 0x6f7d8c, roughness: 0.4, metalness: 0.6 });
const _mVest = new THREE.MeshLambertMaterial({ color: 0x2b559c });
const _mMil = new THREE.MeshLambertMaterial({ color: 0x4b5e40 });
const _mPack = new THREE.MeshLambertMaterial({ color: 0x4f7a44 });
const _mGold = new THREE.MeshLambertMaterial({ color: 0xd9c24c });
const _mFlare = new THREE.MeshBasicMaterial({ color: 0xff4060 });
const _mYellow = new THREE.MeshLambertMaterial({ color: 0xffe478 });

function createPhysicalLootMesh(type) {
  const g = new THREE.Group();
  if (type === 'wood') {
    const p1 = new THREE.Mesh(_gPlank, _mWoodA); p1.position.set(0, 0.03, -0.06);
    const p2 = new THREE.Mesh(_gPlank, _mWoodB); p2.position.set(0, 0.03, 0.06);
    const p3 = new THREE.Mesh(_gPlank, _mWoodA); p3.position.set(0, 0.095, 0);
    const st = new THREE.Mesh(_gStrap, _mDark); st.position.set(0, 0.075, 0);
    g.add(p1, p2, p3, st);
  } else if (type === 'concrete') {
    const bag = new THREE.Mesh(_gBag, _mConcrete); bag.position.y = 0.08;
    const band = new THREE.Mesh(_gBagBand, _mConcBand); band.position.y = 0.14;
    g.add(bag, band);
  } else if (type === 'steel') {
    const s1 = new THREE.Mesh(_gSteelPlate, _mSteel); s1.position.y = 0.03;
    const s2 = new THREE.Mesh(_gSteelPlate, _mSteelEdge); s2.position.set(0, 0.085, 0); s2.rotation.y = 0.12;
    const s3 = new THREE.Mesh(_gSteelPlate, _mSteel); s3.position.y = 0.14;
    g.add(s1, s2, s3);
  } else if (type === 'food') {
    const can = new THREE.Mesh(_gCan, _mFood); can.position.y = 0.10;
    const lbl = new THREE.Mesh(_gCan, _mFoodLbl); lbl.scale.set(1.04, 0.45, 1.04); lbl.position.y = 0.10;
    g.add(can, lbl);
  } else if (type === 'water') {
    const bot = new THREE.Mesh(_gBottle, _mWater); bot.position.y = 0.12;
    const cap = new THREE.Mesh(_gCap, _mWhite); cap.position.y = 0.26;
    g.add(bot, cap);
  } else if (type === 'bandage') {
    const roll = new THREE.Mesh(_gRoll, _mWhite); roll.rotation.z = Math.PI / 2; roll.position.y = 0.09;
    const ch = new THREE.Mesh(_gCrossH, _mRed); ch.position.y = 0.18;
    const cv = new THREE.Mesh(_gCrossV, _mRed); cv.position.y = 0.18;
    g.add(roll, ch, cv);
  } else if (type === 'antibiotics') {
    const b = new THREE.Mesh(_gPill, _mCyan); b.position.y = 0.09;
    const c = new THREE.Mesh(_gCap, _mWhite); c.position.y = 0.20;
    g.add(b, c);
  } else if (type === 'axe') {
    const sh = new THREE.Mesh(_gShaft, _mWoodA); sh.rotation.x = Math.PI / 2; sh.position.y = 0.05;
    const hd = new THREE.Mesh(_gAxeHead, _mRed); hd.position.set(0.06, 0.06, 0.18);
    g.add(sh, hd);
  } else if (type === 'bat' || type === 'pipe') {
    const sh = new THREE.Mesh(_gShaft, type === 'bat' ? _mWoodA : _mMetal);
    sh.rotation.x = Math.PI / 2; sh.position.y = 0.05;
    g.add(sh);
  } else if (type === 'pistol') {
    const b = new THREE.Mesh(_gGunShort, _mDark); b.position.set(0, 0.11, 0);
    const gr = new THREE.Mesh(_gGunGrip, _mDark); gr.position.set(0, 0.05, -0.07); gr.rotation.x = 0.25;
    g.add(b, gr);
  } else if (type === 'shotgun' || type === 'rifle') {
    const b = new THREE.Mesh(_gGunBody, type === 'rifle' ? _mMil : _mWoodB); b.position.y = 0.09;
    const brl = new THREE.Mesh(_gShaft, _mDark); brl.scale.set(0.75, 0.9, 0.75); brl.rotation.x = Math.PI / 2; brl.position.set(0, 0.11, 0.12);
    g.add(b, brl);
  } else if (type === 'vest' || type === 'mil_armor') {
    const v = new THREE.Mesh(_gVest, type === 'vest' ? _mVest : _mMil); v.position.y = 0.08;
    const trim = new THREE.Mesh(_gBagBand, _mDark); trim.position.y = 0.15;
    g.add(v, trim);
  } else if (type === 'backpack') {
    const pk = new THREE.Mesh(_gPack, _mPack); pk.position.y = 0.16;
    const pocket = new THREE.Mesh(_gAmmoBox, _mWoodB); pocket.position.set(0, 0.10, 0.08);
    g.add(pk, pocket);
  } else if (type === 'grenade') {
    const gr = new THREE.Mesh(_gGrenade, _mMil); gr.position.y = 0.09;
    const pin = new THREE.Mesh(_gCap, _mGold); pin.position.y = 0.18;
    g.add(gr, pin);
  } else if (type === 'flare') {
    const fl = new THREE.Mesh(_gFlare, _mFlare); fl.rotation.z = Math.PI / 2; fl.position.y = 0.05;
    g.add(fl);
  } else if (type === 'flashlight') {
    const fl = new THREE.Mesh(_gFlare, _mDark); fl.rotation.x = Math.PI / 2; fl.position.y = 0.05;
    const ln = new THREE.Mesh(_gCap, _mYellow); ln.rotation.x = Math.PI / 2; ln.position.set(0, 0.05, 0.12);
    g.add(fl, ln);
  } else {
    // Ammo boxes (gold pistol, red shotgun, olive rifle)
    const mat = type === 'ammo_shotgun' ? _mRed : type === 'ammo_rifle' ? _mMil : _mGold;
    const bx = new THREE.Mesh(_gAmmoBox, mat); bx.position.y = 0.07;
    const tp = new THREE.Mesh(_gAmmoBox, _mDark); tp.scale.set(1.02, 0.28, 1.02); tp.position.y = 0.13;
    g.add(bx, tp);
  }
  return g;
}

const supplies = [];

function spawnSupplyOnShelf(shelf, type, slotIndex) {
  const offsetX = slotIndex === 0 ? -0.20 : 0.20;
  const offsetZ = (rng() - 0.5) * 0.20;
  const basePos = tileToWorld(shelf.tx, shelf.tz);
  const wx = basePos.x + offsetX;
  const wy = 1.10;
  const wz = basePos.z + offsetZ;
  const rotY = (rng() - 0.5) * 0.7;
  const mesh = createPhysicalLootMesh(type);
  mesh.position.set(wx, wy, wz);
  mesh.rotation.y = rotY;
  worldGroup.add(mesh);

  supplies.push({
    id: supplies.length,
    type,
    tx: shelf.tx,
    tz: shelf.tz,
    buildingId: shelf.buildingId,
    roomTag: shelf.roomTag || '',
    wx, wy, wz,
    rotY,
    taken: false,
    reservedBy: -1,
    mesh
  });
}

function spawnGroundSupply(tx, tz, type, buildingId = -1, labelHint = 'the street') {
  if (tx < 1 || tz < 1 || tx >= MAP_SIZE - 1 || tz >= MAP_SIZE - 1) return null;
  const basePos = tileToWorld(tx, tz);
  const wx = basePos.x + (rng() - 0.5) * 0.25;
  const wy = 0.07;
  const wz = basePos.z + (rng() - 0.5) * 0.25;
  const rotY = rng() * Math.PI;
  const mesh = createPhysicalLootMesh(type);
  mesh.position.set(wx, wy, wz);
  mesh.rotation.y = rotY;
  worldGroup.add(mesh);

  const item = {
    id: supplies.length,
    type,
    tx, tz,
    buildingId,
    roomTag: '',
    spotName: labelHint,
    wx, wy, wz,
    rotY,
    taken: false,
    reservedBy: -1,
    mesh
  };
  supplies.push(item);
  return item;
}

let backpacksSpawned = 0;
let hwIdx = 0;
let mallIdx = 0;
let barnAxePlaced = false;
let farmAxePlaced = false;
let policeIdx = 0;
let hospIdx = 0;
let armyIdx = 0;
// === FIX_V0915_4_ANTIBIOTICS_SUPPLY === (Exact guaranteed antibiotics counts: St. Jude Lab 4, Pharmacy 2, Police Armoury 1!)
let hospLabAbCount = 0;
let pharmAbCount = 0;
let policeArmAbPlaced = false;

for (const sh of shelfSpots) {
  if (sh.buildingType === 'police') {
    if (sh.roomTag === 'armoury') {
      // Locked Police Armoury: pistols, pistol ammo, Police Vests, Steel + 1 emergency Antibiotics!
      const armA = ['pistol', 'vest', 'steel', 'pistol'][policeIdx % 4];
      let armB = ['ammo_pistol', 'steel', 'ammo_pistol', 'vest'][policeIdx % 4];
      // === FIX_V0915_4_ANTIBIOTICS_SUPPLY === (1 antibiotics inside Police Station armoury!)
      if (!policeArmAbPlaced) {
        armB = 'antibiotics';
        policeArmAbPlaced = true;
      }
      policeIdx++;
      spawnSupplyOnShelf(sh, armA, 0);
      spawnSupplyOnShelf(sh, armB, 1);
    } else {
      const polA = ['pistol', 'flashlight', 'vest', 'ammo_pistol', 'flare'][policeIdx % 5];
      const polB = ['ammo_pistol', 'ammo_pistol', 'bandage', 'bat', 'flashlight'][policeIdx % 5];
      policeIdx++;
      spawnSupplyOnShelf(sh, polA, 0);
      spawnSupplyOnShelf(sh, polB, 1);
    }
  } else if (sh.buildingType === 'hospital') {
    // === FIX_V0915_4_ANTIBIOTICS_SUPPLY === (St. Jude Hospital lab holds 4 guaranteed antibiotics + bandages!)
    if (sh.roomTag === 'lab') {
      const labSlot0 = hospLabAbCount < 4 ? (hospLabAbCount++, 'antibiotics') : 'bandage';
      spawnSupplyOnShelf(sh, labSlot0, 0);
      spawnSupplyOnShelf(sh, 'bandage', 1);
    } else {
      spawnSupplyOnShelf(sh, 'bandage', 0);
      spawnSupplyOnShelf(sh, 'bandage', 1);
    }
  } else if (sh.buildingType === 'army_armoury' || sh.buildingType === 'army_barracks' || sh.buildingType === 'army_command') {
    // Fort Echo Army Base: MAIN STEEL SUPPLY + Rifles, Shotguns, Military Armour, Grenades!
    if (sh.buildingType === 'army_armoury') {
      const mA = ['rifle', 'shotgun', 'steel', 'mil_armor', 'steel'][armyIdx % 5];
      const mB = ['ammo_rifle', 'ammo_shotgun', 'steel', 'grenade', 'ammo_rifle'][armyIdx % 5];
      armyIdx++;
      spawnSupplyOnShelf(sh, mA, 0);
      spawnSupplyOnShelf(sh, mB, 1);
    } else {
      const bA = ['steel', 'mil_armor', 'ammo_rifle', 'steel'][armyIdx % 4];
      const bB = ['grenade', 'bandage', 'ammo_shotgun', 'food'][armyIdx % 4];
      armyIdx++;
      spawnSupplyOnShelf(sh, bA, 0);
      spawnSupplyOnShelf(sh, bB, 1);
    }
  // === FIX_V098_2_GUARANTEED_AXES_AND_HINT === (Guarantee 1 Fire Axe in Red Barn and 1 in Edgewater Farmhouse!)
  } else if (sh.buildingType === 'farmhouse' || sh.buildingType === 'barn') {
    if (sh.buildingType === 'barn') {
      const slot0 = !barnAxePlaced ? (barnAxePlaced = true, 'axe') : pick(['wood', 'concrete', 'axe', 'wood']);
      spawnSupplyOnShelf(sh, slot0, 0);
      spawnSupplyOnShelf(sh, pick(['wood', 'concrete', 'food']), 1);
    } else {
      const slot0 = !farmAxePlaced ? (farmAxePlaced = true, 'axe') : 'food';
      spawnSupplyOnShelf(sh, slot0, 0);
      spawnSupplyOnShelf(sh, 'water', 1);
    }
  } else if (sh.buildingType === 'mall') {
    // Small Mall: Axes, Backpacks, scarce Wood, Bandages, Food, Water!
    const mA = ['axe', 'backpack', 'wood', 'backpack', 'food', 'wood', 'axe', 'bandage'][mallIdx % 8];
    const mB = ['water', 'bandage', 'food', 'water', 'wood', 'bandage', 'water', 'flashlight'][mallIdx % 8];
    if (mA === 'backpack') backpacksSpawned++;
    mallIdx++;
    spawnSupplyOnShelf(sh, mA, 0);
    spawnSupplyOnShelf(sh, mB, 1);
  } else if (sh.buildingType === 'grocery') {
    spawnSupplyOnShelf(sh, 'food', 0);
    spawnSupplyOnShelf(sh, 'water', 1);
  } else if (sh.buildingType === 'pharmacy') {
    // === FIX_V0910_3_ANTIBIOTICS_STOCKPILE & FIX_V0915_4_ANTIBIOTICS_SUPPLY === (Guaranteed 2 antibiotics in Pharmacy!)
    spawnSupplyOnShelf(sh, 'bandage', 0);
    const pSlot1 = pharmAbCount < 2 ? (pharmAbCount++, 'antibiotics') : (rng() < 0.65 ? 'bandage' : 'flare');
    spawnSupplyOnShelf(sh, pSlot1, 1);
  } else if (sh.buildingType === 'gas') {
    spawnSupplyOnShelf(sh, rng() < 0.55 ? 'concrete' : 'flare', 0);
    spawnSupplyOnShelf(sh, rng() < 0.55 ? 'water' : 'bandage', 1);
  } else if (sh.buildingType === 'hardware') {
    // Hardware Store: Fire Axes, Concrete Bags, Wood, Lead Pipes!
    const hwA = ['axe', 'concrete', 'wood', 'concrete'][hwIdx % 4];
    const hwB = ['concrete', 'wood', 'axe', 'pipe'][hwIdx % 4];
    hwIdx++;
    spawnSupplyOnShelf(sh, hwA, 0);
    spawnSupplyOnShelf(sh, hwB, 1);
  } else if (sh.buildingType === 'hotel') {
    if (backpacksSpawned < 3) {
      spawnSupplyOnShelf(sh, 'backpack', 0);
      backpacksSpawned++;
    } else {
      spawnSupplyOnShelf(sh, 'water', 0);
    }
    spawnSupplyOnShelf(sh, rng() < 0.5 ? 'bandage' : 'ammo_pistol', 1);
  } else if (sh.buildingType === 'house') {
    // Suburb Houses: scarce loose wood + everyday scraps
    if (backpacksSpawned < 4 && rng() < 0.35) {
      spawnSupplyOnShelf(sh, 'backpack', 0);
      backpacksSpawned++;
    } else {
      spawnSupplyOnShelf(sh, pick(['food', 'water', 'bandage', 'wood', 'bat']), 0);
    }
    spawnSupplyOnShelf(sh, pick(['food', 'water', 'wood', 'bandage', 'pipe']), 1);
  }
}

while (backpacksSpawned < 4 && shelfSpots.length > 0) {
  spawnSupplyOnShelf(pick(shelfSpots), 'backpack', 0);
  backpacksSpawned++;
}

// Forest Edge fallen wood log piles (scarce loose wood; main wood comes from chopping trees with an Axe!)
for (let i = 0; i < forestWoodSpots.length; i += 2) {
  const fw = forestWoodSpots[i];
  if (mapGrid[fw.tz][fw.tx] === TILE_GRASS) {
    spawnGroundSupply(fw.tx, fw.tz, 'wood', -1, 'Pine Forest Edge');
  }
}

// 2 Construction Yards stocked with Concrete Bags & Wood Planks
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
  const yardMats = ['concrete', 'wood', 'concrete', 'concrete', 'wood', 'concrete'];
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

function takeSupplyItem(item) {
  item.taken = true;
  item.reservedBy = -1;
  if (item.mesh) {
    worldGroup.remove(item.mesh);
    item.mesh = null;
  }
}

function spawnSupplyDropAt(tx, tz, type, spotName = 'Supply Airdrop') {
  if (!ITEM_META[type]) return null;
  return spawnGroundSupply(tx, tz, type, -1, spotName);
}

export { AMMO_ITEM_KEYS, ITEM_META, MATERIAL_KEYS, WEAPON_ITEM_KEYS, spawnSupplyDropAt, supplies, takeSupplyItem };
