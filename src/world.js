import * as THREE from 'three';
import { HALF_MAP, HIGH_QUALITY, MAP_SIZE, OUTLINES_ON, pick, randInt, rng, tileToWorld, worldToTile } from './config.js';
import { scene } from './engine.js';
import {
  DISTRICTS, DISTRICT_MAP, GAS_CANOPY_TILE, POLICE_ARMOURY_DOOR, STARTER_BASE_NAME,
  TILE_DOOR, TILE_FLOOR, TILE_FURNITURE, TILE_GRASS, TILE_OBSTACLE,
  TILE_PARK_PATH, TILE_ROAD, TILE_SIDEWALK, TILE_WALL, TILE_WATER,
  armyFenceTiles, bedSpots, buildingGrid, buildings, doors,
  farmFenceTiles, farmWaterPumpTile, forestWoodSpots, furnitureInstances,
  getDistrictAtTile, getDistrictAtWorld, highwayPileupCars,
  innerWallInstances, lockedDoors, mapGrid, shelfSpots, wallInstances, windowPanes
} from './map.js';

// === PROCEDURAL TEXTURES ===
function makeCanvasTex(w, h, drawFn, repeatX = 1, repeatY = 1) {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d');
  drawFn(ctx, w, h);
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(repeatX, repeatY);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

const texGrass = makeCanvasTex(128, 128, (ctx, w, h) => {
  ctx.fillStyle = '#5f9452';
  ctx.fillRect(0, 0, w, h);
  for (let i = 0; i < 420; i++) {
    ctx.fillStyle = i % 2 === 0 ? 'rgba(132,188,104,0.34)' : 'rgba(66,108,54,0.24)';
    const x = Math.floor(rng() * w);
    const y = Math.floor(rng() * h);
    ctx.fillRect(x, y, 2 + (i % 3), 2 + ((i + 1) % 3));
  }
}, 96, 96);

// Soft radial contact shadow texture (cheap on mobile, grounds every character, car & prop!)
const texContactShadow = (() => {
  const c = document.createElement('canvas');
  c.width = 64;
  c.height = 64;
  const ctx = c.getContext('2d');
  const g = ctx.createRadialGradient(32, 32, 4, 32, 32, 30);
  g.addColorStop(0, 'rgba(12, 18, 34, 0.50)');
  g.addColorStop(0.55, 'rgba(12, 18, 34, 0.24)');
  g.addColorStop(1, 'rgba(12, 18, 34, 0.0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 64, 64);
  const tex = new THREE.CanvasTexture(c);
  tex.minFilter = THREE.LinearFilter;
  return tex;
})();

const contactShadowGeo = new THREE.PlaneGeometry(1, 1);
const contactShadowMat = new THREE.MeshBasicMaterial({
  map: texContactShadow,
  transparent: true,
  depthWrite: false
});

function makeContactShadow(sx = 1.0, sz = 1.0, y = 0.085) {
  const m = new THREE.Mesh(contactShadowGeo, contactShadowMat);
  m.rotation.x = -Math.PI / 2;
  m.position.y = y;
  m.scale.set(sx, sz, 1);
  return m;
}

// Soft warm interior room glow texture (turns on at dusk/night for cozy contrast!)
const texRoomGlow = (() => {
  const c = document.createElement('canvas');
  c.width = 64;
  c.height = 64;
  const ctx = c.getContext('2d');
  const g = ctx.createRadialGradient(32, 32, 2, 32, 32, 30);
  g.addColorStop(0, 'rgba(255, 206, 118, 0.52)');
  g.addColorStop(0.55, 'rgba(255, 184, 88, 0.22)');
  g.addColorStop(1, 'rgba(255, 170, 72, 0.0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 64, 64);
  const tex = new THREE.CanvasTexture(c);
  tex.minFilter = THREE.LinearFilter;
  return tex;
})();

const outlineLineMat = new THREE.LineBasicMaterial({
  color: 0x1e2436,
  transparent: true,
  opacity: 0.34
});

function addEdgeOutline(mesh) {
  if (!OUTLINES_ON) return;
  const edges = new THREE.EdgesGeometry(mesh.geometry, 32);
  const line = new THREE.LineSegments(edges, outlineLineMat);
  mesh.add(line);
}

const texAsphalt = makeCanvasTex(128, 128, (ctx, w, h) => {
  ctx.fillStyle = '#363b43';
  ctx.fillRect(0, 0, w, h);
  for (let i = 0; i < 360; i++) {
    ctx.fillStyle = i % 2 === 0 ? 'rgba(255,255,255,0.045)' : 'rgba(0,0,0,0.12)';
    ctx.fillRect(Math.floor(rng() * w), Math.floor(rng() * h), 2, 2);
  }
  // Hairline road cracks
  ctx.strokeStyle = 'rgba(18, 20, 24, 0.55)';
  ctx.lineWidth = 1.4;
  ctx.beginPath();
  ctx.moveTo(14, 18); ctx.lineTo(38, 44); ctx.lineTo(54, 40); ctx.lineTo(74, 68);
  ctx.moveTo(92, 10); ctx.lineTo(82, 34); ctx.lineTo(106, 56);
  ctx.stroke();
});

const texSidewalk = makeCanvasTex(64, 64, (ctx, w, h) => {
  ctx.fillStyle = '#9aa1aa';
  ctx.fillRect(0, 0, w, h);
  ctx.strokeStyle = 'rgba(55,60,68,0.45)';
  ctx.lineWidth = 2;
  ctx.strokeRect(1, 1, w - 2, h - 2);
  for (let i = 0; i < 90; i++) {
    ctx.fillStyle = i % 2 === 0 ? 'rgba(255,255,255,0.08)' : 'rgba(0,0,0,0.06)';
    ctx.fillRect(Math.floor(rng() * w), Math.floor(rng() * h), 2, 2);
  }
});

const texWoodFloor = makeCanvasTex(128, 128, (ctx, w, h) => {
  ctx.fillStyle = '#d6d0c4';
  ctx.fillRect(0, 0, w, h);
  const rows = 4;
  const rh = h / rows;
  for (let r = 0; r < rows; r++) {
    ctx.fillStyle = r % 2 === 0 ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.05)';
    ctx.fillRect(0, r * rh, w, rh);
    ctx.strokeStyle = 'rgba(40,32,24,0.28)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(0, r * rh); ctx.lineTo(w, r * rh);
    const splitX = ((r * 47 + 22) % (w - 20)) + 10;
    ctx.moveTo(splitX, r * rh); ctx.lineTo(splitX, (r + 1) * rh);
    ctx.stroke();
  }
});

const texBrickWall = makeCanvasTex(128, 128, (ctx, w, h) => {
  ctx.fillStyle = '#dad4cc';
  ctx.fillRect(0, 0, w, h);
  const rows = 8;
  const cols = 4;
  const bh = h / rows;
  const bw = w / cols;
  for (let r = 0; r < rows; r++) {
    const off = (r % 2) * (bw * 0.5);
    for (let c = -1; c <= cols; c++) {
      const shade = 212 + Math.floor((rng() - 0.5) * 26);
      ctx.fillStyle = `rgb(${shade},${shade - 4},${shade - 8})`;
      ctx.fillRect(c * bw + off + 1.5, r * bh + 1.5, bw - 3, bh - 3);
    }
  }
  // Subtle lower grime gradient
  const grad = ctx.createLinearGradient(0, h * 0.6, 0, h);
  grad.addColorStop(0, 'rgba(30,24,18,0)');
  grad.addColorStop(1, 'rgba(30,24,18,0.24)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, h * 0.6, w, h * 0.4);
});

const texPlasterWall = makeCanvasTex(64, 64, (ctx, w, h) => {
  ctx.fillStyle = '#e0dad0';
  ctx.fillRect(0, 0, w, h);
  for (let i = 0; i < 120; i++) {
    ctx.fillStyle = i % 2 === 0 ? 'rgba(255,255,255,0.07)' : 'rgba(60,50,40,0.06)';
    ctx.fillRect(Math.floor(rng() * w), Math.floor(rng() * h), 3, 2);
  }
  ctx.fillStyle = 'rgba(70,56,42,0.22)';
  ctx.fillRect(0, h - 8, w, 8);
});

const texRug = makeCanvasTex(128, 96, (ctx, w, h) => {
  ctx.fillStyle = '#7c3430';
  ctx.fillRect(0, 0, w, h);
  ctx.strokeStyle = '#e0b86b';
  ctx.lineWidth = 6;
  ctx.strokeRect(7, 7, w - 14, h - 14);
  ctx.strokeStyle = '#3b4e6b';
  ctx.lineWidth = 4;
  ctx.strokeRect(16, 16, w - 32, h - 32);
  ctx.fillStyle = '#d49a4c';
  ctx.beginPath();
  ctx.moveTo(w / 2, 24); ctx.lineTo(w - 28, h / 2); ctx.lineTo(w / 2, h - 24); ctx.lineTo(28, h / 2);
  ctx.closePath();
  ctx.fill();
});

function makeAwningTex(stripeHex) {
  return makeCanvasTex(128, 64, (ctx, w, h) => {
    const stripes = 8;
    const sw = w / stripes;
    for (let i = 0; i < stripes; i++) {
      ctx.fillStyle = i % 2 === 0 ? stripeHex : '#f3efe8';
      ctx.fillRect(i * sw, 0, sw, h);
    }
    ctx.fillStyle = 'rgba(0,0,0,0.18)';
    ctx.fillRect(0, h - 10, w, 10);
  });
}

// === BUILD DETAILED WORLD MESHES (INSTANCED FOR MOBILE PERFORMANCE) ===
const worldGroup = new THREE.Group();
scene.add(worldGroup);

// === DISTRICT CHUNKS (Detail vs Low-Detail LOD for smooth mobile FPS on 160x160!) ===
const districtChunks = new Map();
for (const d of DISTRICTS) {
  const detailGroup = new THREE.Group();
  const lodGroup = new THREE.Group();
  lodGroup.visible = false;
  worldGroup.add(detailGroup, lodGroup);
  districtChunks.set(d.id, {
    id: d.id,
    name: d.name,
    cx: DISTRICT_MAP[d.id].cx,
    cz: DISTRICT_MAP[d.id].cz,
    detailGroup,
    lodGroup,
    isDetailed: true
  });
}

function getDistrictDetailGroup(x, z) {
  const dId = getDistrictAtWorld(x, z);
  const ch = districtChunks.get(dId);
  return ch ? ch.detailGroup : worldGroup;
}

const swappableProps = []; // { modelKey, group, fallback, targetHeight, targetSpan, rotY }

function registerPropSlot(modelKey, x, z, rotY, targetHeight, targetSpan, shadowSx, shadowSz, fallbackGroup) {
  const container = new THREE.Group();
  container.position.set(x, 0.04, z);
  container.rotation.y = rotY;
  container.add(fallbackGroup);
  if (shadowSx > 0) {
    const sh = makeContactShadow(shadowSx, shadowSz, 0.045);
    container.add(sh);
  }
  getDistrictDetailGroup(x, z).add(container);
  swappableProps.push({ modelKey, group: container, fallback: fallbackGroup, targetHeight, targetSpan, rotY });
  return container;
}

function updateDistrictChunks(focusX, focusZ) {
  const detailRadius = HIGH_QUALITY ? 92 : 74;
  for (const ch of districtChunks.values()) {
    const dist = Math.hypot(focusX - ch.cx, focusZ - ch.cz);
    const showDetail = dist <= detailRadius;
    if (ch.isDetailed !== showDetail) {
      ch.isDetailed = showDetail;
      ch.detailGroup.visible = showDetail;
      ch.lodGroup.visible = !showDetail;
    }
  }
}

const baseGround = new THREE.Mesh(
  new THREE.PlaneGeometry(390, 390),
  new THREE.MeshLambertMaterial({ map: texGrass })
);
baseGround.rotation.x = -Math.PI / 2;
baseGround.position.y = -0.02;
baseGround.receiveShadow = HIGH_QUALITY;
worldGroup.add(baseGround);

// Soft distant horizon hills & outer forest belt so map edges blend naturally instead of cutting off!
{
  const hillCount = 34;
  const hillInst = new THREE.InstancedMesh(
    new THREE.ConeGeometry(11, 6.5, 7),
    new THREE.MeshLambertMaterial({ color: 0x4d7e4a }),
    hillCount
  );
  const edgePineInst = new THREE.InstancedMesh(
    new THREE.ConeGeometry(1.45, 3.8, 6),
    new THREE.MeshLambertMaterial({ color: 0x3b6e42 }),
    72
  );
  const edgeDummy = new THREE.Object3D();
  for (let i = 0; i < hillCount; i++) {
    const a = (i / hillCount) * Math.PI * 2 + (rng() - 0.5) * 0.14;
    const rad = 104 + rng() * 34;
    const sx = 1.0 + rng() * 1.1;
    const sy = 0.65 + rng() * 1.15;
    edgeDummy.position.set(Math.cos(a) * rad, sy * 2.2 - 1.2, Math.sin(a) * rad);
    edgeDummy.rotation.set(0, rng() * Math.PI, 0);
    edgeDummy.scale.set(sx, sy, sx * (0.8 + rng() * 0.4));
    edgeDummy.updateMatrix();
    hillInst.setMatrixAt(i, edgeDummy.matrix);
  }
  for (let i = 0; i < 72; i++) {
    const a = (i / 72) * Math.PI * 2 + (rng() - 0.5) * 0.08;
    const rad = 85 + rng() * 18;
    const sc = 0.8 + rng() * 0.7;
    edgeDummy.position.set(Math.cos(a) * rad, sc * 1.85, Math.sin(a) * rad);
    edgeDummy.rotation.set(0, rng() * Math.PI, 0);
    edgeDummy.scale.setScalar(sc);
    edgeDummy.updateMatrix();
    edgePineInst.setMatrixAt(i, edgeDummy.matrix);
  }
  hillInst.instanceMatrix.needsUpdate = true;
  edgePineInst.instanceMatrix.needsUpdate = true;
  worldGroup.add(hillInst, edgePineInst);
}

const roadTiles = [];
const sidewalkTiles = [];
const parkPathTiles = [];
const waterTiles = [];
const floorTiles = [];

for (let tz = 0; tz < MAP_SIZE; tz++) {
  for (let tx = 0; tx < MAP_SIZE; tx++) {
    const t = mapGrid[tz][tx];
    if (t === TILE_ROAD) roadTiles.push({ tx, tz });
    else if (t === TILE_SIDEWALK) sidewalkTiles.push({ tx, tz });
    else if (t === TILE_PARK_PATH) parkPathTiles.push({ tx, tz });
    else if (t === TILE_WATER) waterTiles.push({ tx, tz });
    else if (buildingGrid[tz][tx] >= 0) floorTiles.push({ tx, tz, bId: buildingGrid[tz][tx] });
  }
}

const dummy = new THREE.Object3D();
const tmpColor = new THREE.Color();

function makeTileInstanced(list, geo, mat, yPos, colorFn = null) {
  if (!list.length) return null;
  const mesh = new THREE.InstancedMesh(geo, mat, list.length);
  mesh.receiveShadow = HIGH_QUALITY;
  for (let i = 0; i < list.length; i++) {
    const { x, z } = tileToWorld(list[i].tx, list[i].tz);
    dummy.position.set(x, yPos, z);
    dummy.rotation.set(0, 0, 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    mesh.setMatrixAt(i, dummy.matrix);
    if (colorFn) {
      tmpColor.setHex(colorFn(list[i]));
      mesh.setColorAt(i, tmpColor);
    }
  }
  mesh.instanceMatrix.needsUpdate = true;
  if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
  worldGroup.add(mesh);
  return mesh;
}

const tileGeo = new THREE.BoxGeometry(1, 0.06, 1);
makeTileInstanced(roadTiles, tileGeo, new THREE.MeshLambertMaterial({ map: texAsphalt }), 0.0);
makeTileInstanced(sidewalkTiles, new THREE.BoxGeometry(1, 0.14, 1), new THREE.MeshLambertMaterial({ map: texSidewalk }), 0.05);
makeTileInstanced(parkPathTiles, tileGeo, new THREE.MeshLambertMaterial({ color: 0xb8a88a }), 0.01);
makeTileInstanced(waterTiles, tileGeo, new THREE.MeshLambertMaterial({ color: 0x3582a6 }), 0.02);
makeTileInstanced(floorTiles, tileGeo, new THREE.MeshLambertMaterial({ color: 0xffffff, map: texWoodFloor }), 0.05, (item) => buildings[item.bId].floorColor);

// Road lane dashes & central crosswalk stripes (main highways centered at tile 78.5)
const dashCoords = [];
for (let tx = 6; tx < MAP_SIZE - 6; tx += 4) {
  if (tx < 75 || tx > 82) dashCoords.push({ x: tx - HALF_MAP + 0.5, z: 78.5 - HALF_MAP + 0.5, horiz: true });
}
for (let tz = 6; tz < MAP_SIZE - 6; tz += 4) {
  if (tz < 75 || tz > 82) dashCoords.push({ x: 78.5 - HALF_MAP + 0.5, z: tz - HALF_MAP + 0.5, horiz: false });
}
const dashMesh = new THREE.InstancedMesh(
  new THREE.BoxGeometry(1.3, 0.02, 0.16),
  new THREE.MeshBasicMaterial({ color: 0xd9b84e }),
  dashCoords.length
);
dashCoords.forEach((d, i) => {
  dummy.position.set(d.x, 0.036, d.z);
  dummy.rotation.set(0, d.horiz ? 0 : Math.PI / 2, 0);
  dummy.scale.set(1, 1, 1);
  dummy.updateMatrix();
  dashMesh.setMatrixAt(i, dummy.matrix);
});
dashMesh.instanceMatrix.needsUpdate = true;
worldGroup.add(dashMesh);

// Crosswalk stripes at main intersection
const cwStripes = [];
for (let k = -2.2; k <= 2.2; k += 0.9) {
  cwStripes.push({ x: k, z: -3.2, horiz: false });
  cwStripes.push({ x: k, z: 3.2, horiz: false });
  cwStripes.push({ x: -3.2, z: k, horiz: true });
  cwStripes.push({ x: 3.2, z: k, horiz: true });
}
const cwInst = new THREE.InstancedMesh(
  new THREE.BoxGeometry(1.1, 0.02, 0.36),
  new THREE.MeshBasicMaterial({ color: 0xdbe0e6 }),
  cwStripes.length
);
cwStripes.forEach((s, i) => {
  dummy.position.set(s.x, 0.036, s.z);
  dummy.rotation.set(0, s.horiz ? 0 : Math.PI / 2, 0);
  dummy.scale.set(1, 1, 1);
  dummy.updateMatrix();
  cwInst.setMatrixAt(i, dummy.matrix);
});
cwInst.instanceMatrix.needsUpdate = true;
worldGroup.add(cwInst);

// === THIN ARCHITECTURAL WALLS (0.22 thick slabs) + SOLID FLOORS + AUTO-FADING ROOFS ===
// Extend cozy floor slabs cleanly underneath thin walls so zero grass peeks through
for (const b of buildings) {
  const fw = b.w - 0.86;
  const fd = b.d - 0.86;
  const fTex = texWoodFloor.clone();
  fTex.needsUpdate = true;
  fTex.repeat.set(Math.max(2, Math.round(fw * 0.65)), Math.max(2, Math.round(fd * 0.65)));
  const floorMat = new THREE.MeshLambertMaterial({ color: b.floorColor, map: fTex });
  const floorSlab = new THREE.Mesh(new THREE.BoxGeometry(fw, 0.08, fd), floorMat);
  const cPos = tileToWorld(b.x + (b.w - 1) * 0.5, b.z + (b.d - 1) * 0.5);
  floorSlab.position.set(cPos.x, 0.055, cPos.z);
  floorSlab.receiveShadow = HIGH_QUALITY;
  worldGroup.add(floorSlab);
}

const WALL_THICK = 0.22;
const WALL_H = 2.42;
const INNER_H = 1.95;

function isSameBuildingWallOrDoor(tx, tz, bId) {
  if (tx < 0 || tz < 0 || tx >= MAP_SIZE || tz >= MAP_SIZE) return false;
  if (buildingGrid[tz][tx] !== bId) return false;
  const t = mapGrid[tz][tx];
  return t === TILE_WALL || t === TILE_DOOR;
}

const extWallSegments = [];
const extPillars = [];
const extTrims = [];
const extPlinths = [];
const innerSegments = [];
const innerPillars = [];

// Build connected thin exterior wall arms (0.5 long x 0.22 thick)
for (const w of wallInstances) {
  const bId = w.buildingId;
  extPillars.push(w);
  const { x, z } = tileToWorld(w.tx, w.tz);
  const dirs = [
    [1, 0, 0.25, 0, true],
    [-1, 0, -0.25, 0, true],
    [0, 1, 0, 0.25, false],
    [0, -1, 0, -0.25, false]
  ];
  for (const [dx, dz, ox, oz, horiz] of dirs) {
    if (isSameBuildingWallOrDoor(w.tx + dx, w.tz + dz, bId)) {
      const seg = { x: x + ox, z: z + oz, horiz, color: w.color, trimColor: w.trimColor, buildingId: bId };
      extWallSegments.push(seg);
      extTrims.push(seg);
      extPlinths.push(seg);
    }
  }
}

// Build connected thin inner partition walls (0.18 thick so rooms feel open and spacious!)
for (const w of innerWallInstances) {
  const bId = buildingGrid[w.tz][w.tx];
  innerPillars.push(w);
  const { x, z } = tileToWorld(w.tx, w.tz);
  const dirs = [
    [1, 0, 0.25, 0, true],
    [-1, 0, -0.25, 0, true],
    [0, 1, 0, 0.25, false],
    [0, -1, 0, -0.25, false]
  ];
  for (const [dx, dz, ox, oz, horiz] of dirs) {
    if (isSameBuildingWallOrDoor(w.tx + dx, w.tz + dz, bId)) {
      innerSegments.push({ x: x + ox, z: z + oz, horiz, buildingId: bId });
    }
  }
}

const extWallMat = new THREE.MeshLambertMaterial({ color: 0xffffff, map: texBrickWall });
const extArmInst = new THREE.InstancedMesh(new THREE.BoxGeometry(0.54, WALL_H, WALL_THICK), extWallMat, Math.max(1, extWallSegments.length));
extArmInst.castShadow = HIGH_QUALITY;
extArmInst.receiveShadow = HIGH_QUALITY;
extWallSegments.forEach((s, i) => {
  dummy.position.set(s.x, WALL_H * 0.5 + 0.04, s.z);
  dummy.rotation.set(0, s.horiz ? 0 : Math.PI / 2, 0);
  dummy.scale.set(1, 1, 1);
  dummy.updateMatrix();
  extArmInst.setMatrixAt(i, dummy.matrix);
  tmpColor.setHex(s.color);
  extArmInst.setColorAt(i, tmpColor);
});
extArmInst.instanceMatrix.needsUpdate = true;
if (extArmInst.instanceColor) extArmInst.instanceColor.needsUpdate = true;

const extPillarInst = new THREE.InstancedMesh(new THREE.BoxGeometry(0.26, WALL_H, 0.26), extWallMat, Math.max(1, extPillars.length));
extPillarInst.castShadow = HIGH_QUALITY;
extPillars.forEach((w, i) => {
  const { x, z } = tileToWorld(w.tx, w.tz);
  dummy.position.set(x, WALL_H * 0.5 + 0.04, z);
  dummy.rotation.set(0, 0, 0);
  dummy.scale.set(1, 1, 1);
  dummy.updateMatrix();
  extPillarInst.setMatrixAt(i, dummy.matrix);
  tmpColor.setHex(w.color);
  extPillarInst.setColorAt(i, tmpColor);
});
extPillarInst.instanceMatrix.needsUpdate = true;
if (extPillarInst.instanceColor) extPillarInst.instanceColor.needsUpdate = true;

// Thin lower stone plinth & crisp top parapet trim
const plinthInst = new THREE.InstancedMesh(new THREE.BoxGeometry(0.56, 0.34, 0.28), new THREE.MeshLambertMaterial({ color: 0x676d78 }), Math.max(1, extPlinths.length));
const trimInst = new THREE.InstancedMesh(new THREE.BoxGeometry(0.58, 0.20, 0.30), new THREE.MeshLambertMaterial({ color: 0xffffff }), Math.max(1, extTrims.length));
extTrims.forEach((s, i) => {
  dummy.position.set(s.x, 0.20, s.z);
  dummy.rotation.set(0, s.horiz ? 0 : Math.PI / 2, 0);
  dummy.scale.set(1, 1, 1);
  dummy.updateMatrix();
  plinthInst.setMatrixAt(i, dummy.matrix);

  dummy.position.set(s.x, WALL_H + 0.12, s.z);
  dummy.updateMatrix();
  trimInst.setMatrixAt(i, dummy.matrix);
  tmpColor.setHex(s.trimColor);
  trimInst.setColorAt(i, tmpColor);
});
plinthInst.instanceMatrix.needsUpdate = true;
trimInst.instanceMatrix.needsUpdate = true;
if (trimInst.instanceColor) trimInst.instanceColor.needsUpdate = true;
worldGroup.add(extArmInst, extPillarInst, plinthInst, trimInst);

// Thin inner partition walls + cozy wood baseboards
let innerArmInst = null;
let innerCapInst = null;
let innerPostInst = null;
if (innerSegments.length) {
  const innerMat = new THREE.MeshLambertMaterial({ color: 0xeee8dc, map: texPlasterWall });
  innerArmInst = new THREE.InstancedMesh(new THREE.BoxGeometry(0.54, INNER_H, 0.17), innerMat, innerSegments.length);
  innerCapInst = new THREE.InstancedMesh(new THREE.BoxGeometry(0.54, 0.08, 0.20), new THREE.MeshLambertMaterial({ color: 0x7d6552 }), innerSegments.length);
  innerArmInst.castShadow = HIGH_QUALITY;
  innerArmInst.receiveShadow = HIGH_QUALITY;
  innerSegments.forEach((s, i) => {
    dummy.position.set(s.x, INNER_H * 0.5 + 0.06, s.z);
    dummy.rotation.set(0, s.horiz ? 0 : Math.PI / 2, 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    innerArmInst.setMatrixAt(i, dummy.matrix);

    dummy.position.set(s.x, INNER_H + 0.08, s.z);
    dummy.updateMatrix();
    innerCapInst.setMatrixAt(i, dummy.matrix);
  });
  innerArmInst.instanceMatrix.needsUpdate = true;
  innerCapInst.instanceMatrix.needsUpdate = true;

  innerPostInst = new THREE.InstancedMesh(new THREE.BoxGeometry(0.20, INNER_H, 0.20), innerMat, innerPillars.length);
  innerPillars.forEach((w, i) => {
    const { x, z } = tileToWorld(w.tx, w.tz);
    dummy.position.set(x, INNER_H * 0.5 + 0.06, z);
    dummy.rotation.set(0, 0, 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    innerPostInst.setMatrixAt(i, dummy.matrix);
  });
  innerPostInst.instanceMatrix.needsUpdate = true;
  worldGroup.add(innerArmInst, innerCapInst, innerPostInst);
}

// Door thresholds, wooden side jambs & lintels (matching thin walls cleanly!)
const doorSillInst = new THREE.InstancedMesh(
  new THREE.BoxGeometry(0.96, 0.08, 0.34),
  new THREE.MeshLambertMaterial({ color: 0x7a593f }),
  doors.length
);
const doorLintelInst = new THREE.InstancedMesh(
  new THREE.BoxGeometry(1.06, 0.22, 0.28),
  new THREE.MeshLambertMaterial({ color: 0x63452f }),
  doors.length
);
doors.forEach((dr, i) => {
  const { x, z } = tileToWorld(dr.tx, dr.tz);
  const ry = dr.axis === 'z' ? Math.PI / 2 : 0;
  dummy.position.set(x, 0.08, z);
  dummy.rotation.set(0, ry, 0);
  dummy.scale.set(1, 1, 1);
  dummy.updateMatrix();
  doorSillInst.setMatrixAt(i, dummy.matrix);

  dummy.position.set(x, dr.isExterior ? WALL_H - 0.06 : INNER_H - 0.05, z);
  dummy.updateMatrix();
  doorLintelInst.setMatrixAt(i, dummy.matrix);
});
doorSillInst.instanceMatrix.needsUpdate = true;
doorLintelInst.instanceMatrix.needsUpdate = true;
worldGroup.add(doorSillInst, doorLintelInst);

// Warm Glowing Windows seated cleanly inside the thin exterior wall slabs!
const windowMat = new THREE.MeshStandardMaterial({
  color: 0x455c73,
  emissive: 0xffc668,
  emissiveIntensity: 0.15,
  roughness: 0.3
});
const windowInst = new THREE.InstancedMesh(new THREE.BoxGeometry(0.56, 0.68, 0.26), windowMat, windowPanes.length);
const windowFrameInst = new THREE.InstancedMesh(
  new THREE.BoxGeometry(0.68, 0.80, 0.29),
  new THREE.MeshLambertMaterial({ color: 0xf0ece4 }),
  windowPanes.length
);
windowPanes.forEach((wp, i) => {
  const { x, z } = tileToWorld(wp.tx, wp.tz);
  dummy.position.set(x, 1.38, z);
  dummy.rotation.set(0, wp.horiz ? 0 : Math.PI / 2, 0);
  dummy.scale.set(1, 1, 1);
  dummy.updateMatrix();
  windowInst.setMatrixAt(i, dummy.matrix);
  windowFrameInst.setMatrixAt(i, dummy.matrix);
});
windowInst.instanceMatrix.needsUpdate = true;
windowFrameInst.instanceMatrix.needsUpdate = true;
worldGroup.add(windowFrameInst, windowInst);

// Cozy Warm Golden Interior Room Glows + Auto-Fading Roofs per Building
const roomGlowMats = [];
const buildingRoomLights = [];

const houseRoofColors = [0xc95f49, 0x4e799e, 0x5c8c69, 0xb87a4b, 0x7a6694, 0xd17e54, 0x53827a];
let houseRoofIdx = 0;

for (const b of buildings) {
  const cPos = tileToWorld(b.x + (b.w - 1) * 0.5, b.z + (b.d - 1) * 0.5);

  // Subtle golden room floor-glow decals inside every building (brighten at dusk/night)
  const glowMat = new THREE.MeshBasicMaterial({
    map: texRoomGlow,
    transparent: true,
    opacity: 0.0,
    depthWrite: false
  });
  roomGlowMats.push(glowMat);
  const glowPlane = new THREE.Mesh(new THREE.PlaneGeometry(b.w * 0.92, b.d * 0.92), glowMat);
  glowPlane.rotation.x = -Math.PI / 2;
  glowPlane.position.set(cPos.x, 0.115, cPos.z);
  worldGroup.add(glowPlane);

  // === FIX_9_MOBILE_LIGHT_PERF === (Limit real-time PointLights on phones; rely on glowing floor pools & decals!)
  if ((HIGH_QUALITY && (b.type === 'hotel' || b.type === 'grocery' || b.type === 'pharmacy' || b.type === 'hardware')) || (!HIGH_QUALITY && b.type === 'hotel')) {
    const rl = new THREE.PointLight(0xffbe66, 0, Math.max(b.w, b.d) * 1.15, 1.5);
    rl.position.set(cPos.x, 2.3, cPos.z);
    scene.add(rl);
    buildingRoomLights.push(rl);
  }

  // Auto-fading Roof Group (visible on distant buildings, smoothly fades away when looking inside!)
  const roofGroup = new THREE.Group();
  roofGroup.position.set(cPos.x, WALL_H + 0.22, cPos.z);
  const roofFadeMats = [];

  function makeFadeMat(hex, roughness = 0.8) {
    const m = new THREE.MeshStandardMaterial({ color: hex, roughness, transparent: true, opacity: 1.0 });
    roofFadeMats.push(m);
    return m;
  }

  const fallbackRoof = new THREE.Group();
  const rw = b.w - 0.6;
  const rd = b.d - 0.6;

  if (b.type === 'house') {
    const rCol = houseRoofColors[houseRoofIdx++ % houseRoofColors.length];
    const eaves = new THREE.Mesh(new THREE.BoxGeometry(rw + 0.45, 0.18, rd + 0.45), makeFadeMat(0xf2ede4, 0.85));
    eaves.position.y = 0.08;
    const pitch = new THREE.Mesh(new THREE.ConeGeometry(Math.max(rw, rd) * 0.72, 2.1, 4), makeFadeMat(rCol, 0.82));
    pitch.rotation.y = Math.PI / 4;
    pitch.scale.set((rw + 0.5) / Math.max(rw, rd), 1, (rd + 0.5) / Math.max(rw, rd));
    pitch.position.y = 1.22;
    const chimney = new THREE.Mesh(new THREE.BoxGeometry(0.65, 1.3, 0.65), makeFadeMat(0x9c5a4a, 0.9));
    chimney.position.set(rw * 0.25, 1.35, -rd * 0.2);
    fallbackRoof.add(eaves, pitch, chimney);
  } else {
    // Cozy flat commercial roof deck + skylight + rooftop AC vents
    const deck = new THREE.Mesh(new THREE.BoxGeometry(rw, 0.18, rd), makeFadeMat(0x6d7582, 0.88));
    deck.position.y = 0.04;
    const skylight = new THREE.Mesh(new THREE.BoxGeometry(rw * 0.36, 0.16, rd * 0.28), makeFadeMat(0x8ecae6, 0.3));
    skylight.position.set(0, 0.18, 0);
    const acUnit = new THREE.Mesh(new THREE.BoxGeometry(1.1, 0.55, 0.9), makeFadeMat(0xd5dbe3, 0.65));
    acUnit.position.set(-rw * 0.28, 0.38, -rd * 0.22);
    fallbackRoof.add(deck, skylight, acUnit);
  }

  roofGroup.add(fallbackRoof);
  worldGroup.add(roofGroup);

  b.roofGroup = roofGroup;
  b.roofFallback = fallbackRoof;
  b.roofFadeMats = roofFadeMats;
  b.roofOpacity = 1.0;

  // Low-detail LOD silhouette block for distant districts (drawn only when district detailGroup is hidden!)
  const dChunk = districtChunks.get(b.district);
  if (dChunk) {
    const lodBox = new THREE.Mesh(
      new THREE.BoxGeometry(b.w - 0.5, WALL_H + 1.1, b.d - 0.5),
      new THREE.MeshLambertMaterial({ color: b.wallColor })
    );
    lodBox.position.set(cPos.x, (WALL_H + 1.1) * 0.5, cPos.z);
    dChunk.lodGroup.add(lodBox);
  }
}

// Visual steel security bars + red padlock on locked doors (e.g., Police Station Armoury)
for (const ldr of lockedDoors) {
  const { x, z } = tileToWorld(ldr.tx, ldr.tz);
  const lg = new THREE.Group();
  lg.position.set(x, 0.05, z);
  lg.rotation.y = ldr.axis === 'z' ? Math.PI / 2 : 0;
  const barMat = new THREE.MeshStandardMaterial({ color: 0x3b4452, roughness: 0.35, metalness: 0.78 });
  for (const bx of [-0.30, -0.10, 0.10, 0.30]) {
    const bar = new THREE.Mesh(new THREE.CylinderGeometry(0.032, 0.032, 1.85, 6), barMat);
    bar.position.set(bx, 0.94, 0);
    lg.add(bar);
  }
  const lockBox = new THREE.Mesh(
    new THREE.BoxGeometry(0.24, 0.24, 0.16),
    new THREE.MeshBasicMaterial({ color: 0xff4d5e })
  );
  lockBox.position.set(0, 1.02, 0);
  lg.add(lockBox);
  worldGroup.add(lg);
  ldr.lockMesh = lg;
}

function updateBuildingRoofs(dt, viewState) {
  const { activeFollow, focusX, focusZ, camDist } = viewState;
  const followBId = activeFollow && !activeFollow.dead && activeFollow.x !== undefined
    ? buildingGrid[worldToTile(activeFollow.x, activeFollow.z).tz][worldToTile(activeFollow.x, activeFollow.z).tx]
    : -1;

  for (const b of buildings) {
    if (!b.roofGroup) continue;
    const cPos = tileToWorld(b.x + (b.w - 1) * 0.5, b.z + (b.d - 1) * 0.5);
    const distToCamTarget = Math.hypot(focusX - cPos.x, focusZ - cPos.z);
    const radius = Math.max(b.w, b.d) * 0.65 + 4.5;

    // Fade roof out when looking inside this building, following someone inside/near it, or zoomed into Home Base
    const lookingInside = (distToCamTarget < radius && camDist < 38) ||
                          (followBId === b.id) ||
                          (activeFollow && activeFollow.x !== undefined && Math.hypot(activeFollow.x - cPos.x, activeFollow.z - cPos.z) < radius * 0.9) ||
                          (b.isHomeBase && camDist < 28 && distToCamTarget < radius + 6);

    const targetOp = lookingInside ? 0.0 : 0.96;
    b.roofOpacity += (targetOp - b.roofOpacity) * Math.min(1, dt * 7.5);
    b.roofGroup.visible = b.roofOpacity > 0.04;
    if (b.roofGroup.visible) {
      for (const m of b.roofFadeMats) {
        m.opacity = b.roofOpacity;
      }
    }
  }
}

// Rooftop Storefront Signboards for named town landmarks
function addStoreSign(building) {
  if (!building.signLabel) return;
  const c = document.createElement('canvas');
  c.width = 256;
  c.height = 64;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#1b222e';
  ctx.fillRect(0, 0, 256, 64);
  ctx.strokeStyle = building.signColor;
  ctx.lineWidth = 5;
  ctx.strokeRect(4, 4, 248, 56);
  ctx.fillStyle = building.signColor;
  ctx.font = 'bold 30px sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(building.signLabel, 128, 34);

  const tex = new THREE.CanvasTexture(c);
  const mat = new THREE.MeshBasicMaterial({ map: tex });
  const signW = Math.min(5.2, building.w * 0.55);
  const board = new THREE.Mesh(new THREE.BoxGeometry(signW, 1.05, 0.22), mat);
  const pos = tileToWorld(building.x + building.w / 2 - 0.5, building.z + building.d - 1);
  board.position.set(pos.x, 3.05, pos.z);
  getDistrictDetailGroup(pos.x, pos.z).add(board);
}
for (const b of buildings) addStoreSign(b);

// === FIX_3_CANOPY_FADE === (Gas station canopy fades to ~0.2 when camera target or followed survivor is underneath!)
const gasCanopyState = {
  center: tileToWorld(GAS_CANOPY_TILE.tx, GAS_CANOPY_TILE.tz),
  halfW: 3.8,
  halfD: 4.3,
  opacity: 1.0,
  mats: []
};
{
  const canopyGroup = new THREE.Group();
  const { x, z } = gasCanopyState.center;
  const topMat = new THREE.MeshLambertMaterial({ color: 0xc93b3b, transparent: true, opacity: 1.0 });
  const stripeMat = new THREE.MeshLambertMaterial({ color: 0xf0f2f5, transparent: true, opacity: 1.0 });
  const pillarMat = new THREE.MeshLambertMaterial({ color: 0xd8dce0, transparent: true, opacity: 1.0 });
  gasCanopyState.mats.push(topMat, stripeMat, pillarMat);

  const top = new THREE.Mesh(new THREE.BoxGeometry(5.6, 0.42, 6.6), topMat);
  top.position.set(x, 3.15, z);
  top.castShadow = HIGH_QUALITY;
  canopyGroup.add(top);
  const stripe = new THREE.Mesh(new THREE.BoxGeometry(5.7, 0.14, 6.7), stripeMat);
  stripe.position.set(x, 3.0, z);
  canopyGroup.add(stripe);
  const pillarGeo = new THREE.BoxGeometry(0.28, 3.0, 0.28);
  for (const [px, pz] of [[-2.2, -2.6], [2.2, -2.6], [-2.2, 2.6], [2.2, 2.6]]) {
    const p = new THREE.Mesh(pillarGeo, pillarMat);
    p.position.set(x + px, 1.5, z + pz);
    canopyGroup.add(p);
  }
  worldGroup.add(canopyGroup);
}

function updateGasCanopyFade(dt, viewState) {
  const { activeFollow, focusX, focusZ } = viewState;
  const { center, halfW, halfD } = gasCanopyState;

  const targetUnder = Math.abs(focusX - center.x) < halfW && Math.abs(focusZ - center.z) < halfD;
  const survUnder = activeFollow && activeFollow.x !== undefined &&
    Math.abs(activeFollow.x - center.x) < halfW && Math.abs(activeFollow.z - center.z) < halfD;
  const desiredOp = (targetUnder || survUnder) ? 0.20 : 1.0;

  gasCanopyState.opacity += (desiredOp - gasCanopyState.opacity) * Math.min(1, dt * 8);
  for (const m of gasCanopyState.mats) {
    m.opacity = gasCanopyState.opacity;
    m.depthWrite = gasCanopyState.opacity > 0.85;
  }
}

function addFurnitureInst(list, geo, mat, yOffset) {
  if (!list.length) return;
  const inst = new THREE.InstancedMesh(geo, mat, list.length);
  inst.castShadow = HIGH_QUALITY;
  inst.receiveShadow = HIGH_QUALITY;
  list.forEach((f, i) => {
    const { x, z } = tileToWorld(f.tx, f.tz);
    dummy.position.set(x, yOffset, z);
    dummy.rotation.set(0, f.rot || 0, 0);
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    inst.setMatrixAt(i, dummy.matrix);
  });
  inst.instanceMatrix.needsUpdate = true;
  worldGroup.add(inst);
}

// Open 3-Tier Display Shelves (slender posts + 3 open planks + decorative lower-tier goods!)
let shelfPostInst = null;
let shelfTierInst = null;
let shelfDecorInst = null;
if (furnitureInstances.shelf.length) {
  const shList = furnitureInstances.shelf;
  const postMat = new THREE.MeshLambertMaterial({ color: 0x5c4b3c });
  const plankMat = new THREE.MeshLambertMaterial({ color: 0xc29b70 });
  const postInst = new THREE.InstancedMesh(new THREE.BoxGeometry(0.055, 1.12, 0.055), postMat, shList.length * 4);
  const tierInst = new THREE.InstancedMesh(new THREE.BoxGeometry(0.84, 0.05, 0.56), plankMat, shList.length * 3);
  const decorInst = new THREE.InstancedMesh(new THREE.BoxGeometry(0.14, 0.16, 0.14), new THREE.MeshLambertMaterial({ color: 0xffffff }), shList.length * 4);
  shelfPostInst = postInst;
  shelfTierInst = tierInst;
  shelfDecorInst = decorInst;

  const decorColors = {
    grocery:  [0xf27d42, 0x4eb5f1, 0x73c96b, 0xf5d15b],
    pharmacy: [0xf4f8fc, 0x52c4f0, 0xff6b88, 0x70d6a8],
    hardware: [0xd98a4a, 0x6f8499, 0xe8b84b, 0x8f6b4b],
    gas:      [0xe64c3c, 0x7a8a99, 0xf2c94c, 0x4c91d9],
    hotel:    [0xd9c7a8, 0x7ea8cc, 0xc98a7a, 0xe8d7b8],
    house:    [0xd99e62, 0x689bc2, 0x8cbf7c, 0xd4796a]
  };

  let pIdx = 0, tIdx = 0, dIdx = 0;
  for (const sh of shList) {
    const { x, z } = tileToWorld(sh.tx, sh.tz);
    for (const [px, pz] of [[-0.38, -0.24], [0.38, -0.24], [-0.38, 0.24], [0.38, 0.24]]) {
      dummy.position.set(x + px, 0.62, z + pz);
      dummy.rotation.set(0, 0, 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      postInst.setMatrixAt(pIdx++, dummy.matrix);
    }
    for (const ty of [0.28, 0.68, 1.08]) {
      dummy.position.set(x, ty, z);
      dummy.rotation.set(0, 0, 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      tierInst.setMatrixAt(tIdx++, dummy.matrix);
    }
    const pal = decorColors[sh.buildingType] || decorColors.house;
    for (let k = 0; k < 4; k++) {
      const ty = k < 2 ? 0.39 : 0.79;
      const ox = (k % 2 === 0 ? -0.22 : 0.22);
      const oz = (k % 2 === 0 ? -0.06 : 0.08);
      dummy.position.set(x + ox, ty, z + oz);
      dummy.rotation.set(0, (k * 0.4), 0);
      dummy.scale.set(1.0 + (k % 2) * 0.25, 0.85 + (k % 3) * 0.2, 1.0);
      dummy.updateMatrix();
      decorInst.setMatrixAt(dIdx, dummy.matrix);
      tmpColor.setHex(pal[k % pal.length]);
      decorInst.setColorAt(dIdx, tmpColor);
      dIdx++;
    }
  }
  postInst.instanceMatrix.needsUpdate = true;
  tierInst.instanceMatrix.needsUpdate = true;
  decorInst.instanceMatrix.needsUpdate = true;
  if (decorInst.instanceColor) decorInst.instanceColor.needsUpdate = true;
  worldGroup.add(postInst, tierInst, decorInst);
}
addFurnitureInst(furnitureInstances.counter, new THREE.BoxGeometry(0.92, 0.86, 0.76), new THREE.MeshLambertMaterial({ color: 0x5c6873 }), 0.5);
// Park benches (cozy seat + backrest + contact shadow, swappable with MODELS.bench)
for (const bp of furnitureInstances.bench) {
  const { x, z } = tileToWorld(bp.tx, bp.tz);
  const fb = new THREE.Group();
  const woodM = new THREE.MeshLambertMaterial({ color: 0x9c683d });
  const legM = new THREE.MeshLambertMaterial({ color: 0x383e47 });
  const seat = new THREE.Mesh(new THREE.BoxGeometry(0.96, 0.08, 0.40), woodM);
  seat.position.y = 0.36;
  const back = new THREE.Mesh(new THREE.BoxGeometry(0.96, 0.30, 0.07), woodM);
  back.position.set(0, 0.56, -0.17);
  back.rotation.x = -0.14;
  for (const lx of [-0.36, 0.36]) {
    const l = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.36, 0.36), legM);
    l.position.set(lx, 0.18, 0);
    fb.add(l);
  }
  fb.add(seat, back);
  registerPropSlot('bench', x, z, bp.rot || 0, 0.72, 1.0, 1.1, 0.65, fb);
}
addFurnitureInst(furnitureInstances.pump, new THREE.BoxGeometry(0.55, 1.38, 0.45), new THREE.MeshLambertMaterial({ color: 0xd94841 }), 0.72);

// Striped store awnings on commercial fronts
function addStoreAwning(building, stripeHex) {
  const mat = new THREE.MeshLambertMaterial({ map: makeAwningTex(stripeHex) });
  const awningW = Math.min(4.2, building.w * 0.42);
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(awningW, 0.12, 1.15), mat);
  const pos = tileToWorld(building.x + building.w / 2 - 0.5, building.z + building.d - 0.5);
  mesh.position.set(pos.x, 2.28, pos.z + 0.52);
  mesh.rotation.x = 0.28;
  mesh.castShadow = HIGH_QUALITY;
  getDistrictDetailGroup(pos.x, pos.z).add(mesh);
}
for (const b of buildings) {
  if (b.type === 'grocery') addStoreAwning(b, '#c93b3b');
  else if (b.type === 'pharmacy') addStoreAwning(b, '#2b8db8');
  else if (b.type === 'hardware') addStoreAwning(b, '#c96f2d');
  else if (b.type === 'hotel') addStoreAwning(b, '#9c4a3b');
  else if (b.type === 'mall') addStoreAwning(b, '#8c4cd9');
  else if (b.type === 'police') addStoreAwning(b, '#2c5ea8');
}

// Full-Length 2-Tile Beds (frame + cream mattress + blanket + folded cuff + plump pillow + headboard/footboard + rug)
const bedsideLampMat = new THREE.MeshStandardMaterial({
  color: 0xffe4b0,
  emissive: 0xffb85c,
  emissiveIntensity: 0.25
});

if (furnitureInstances.bed.length) {
  const bedCount = furnitureInstances.bed.length;
  const frameInst = new THREE.InstancedMesh(new THREE.BoxGeometry(0.96, 0.28, 1.92), new THREE.MeshLambertMaterial({ color: 0x6b4c35 }), bedCount);
  const mattInst = new THREE.InstancedMesh(new THREE.BoxGeometry(0.88, 0.20, 1.82), new THREE.MeshLambertMaterial({ color: 0xedeae2 }), bedCount);
  const blanketInst = new THREE.InstancedMesh(new THREE.BoxGeometry(0.91, 0.16, 1.24), new THREE.MeshLambertMaterial({ color: 0xffffff }), bedCount);
  const cuffInst = new THREE.InstancedMesh(new THREE.BoxGeometry(0.92, 0.17, 0.18), new THREE.MeshLambertMaterial({ color: 0xf4f2ec }), bedCount);
  const pillowInst = new THREE.InstancedMesh(new THREE.CapsuleGeometry(0.11, 0.42, 4, 8), new THREE.MeshLambertMaterial({ color: 0xf7f8fa }), bedCount);
  const headInst = new THREE.InstancedMesh(new THREE.BoxGeometry(0.98, 0.78, 0.11), new THREE.MeshLambertMaterial({ color: 0x523826 }), bedCount);
  const footInst = new THREE.InstancedMesh(new THREE.BoxGeometry(0.98, 0.44, 0.09), new THREE.MeshLambertMaterial({ color: 0x523826 }), bedCount);
  const rugInst = new THREE.InstancedMesh(new THREE.PlaneGeometry(1.75, 1.3), new THREE.MeshLambertMaterial({ map: texRug }), bedCount);

  frameInst.castShadow = HIGH_QUALITY;
  blanketInst.castShadow = HIGH_QUALITY;

  furnitureInstances.bed.forEach((b, i) => {
    const { x, z } = tileToWorld(b.tx, b.tz);
    const cz = z + 0.5; // centered across the 2 tiles (tz head .. tz+1 foot)

    dummy.rotation.set(0, 0, 0);
    dummy.scale.set(1, 1, 1);

    dummy.position.set(x, 0.20, cz);
    dummy.updateMatrix();
    frameInst.setMatrixAt(i, dummy.matrix);

    dummy.position.set(x, 0.38, cz);
    dummy.updateMatrix();
    mattInst.setMatrixAt(i, dummy.matrix);

    dummy.position.set(x, 0.45, cz + 0.26);
    dummy.updateMatrix();
    blanketInst.setMatrixAt(i, dummy.matrix);
    tmpColor.setHex(b.quality === 'hotel' ? 0x9c3b3b : 0x43688f);
    blanketInst.setColorAt(i, tmpColor);

    dummy.position.set(x, 0.46, cz - 0.34);
    dummy.updateMatrix();
    cuffInst.setMatrixAt(i, dummy.matrix);

    dummy.position.set(x, 0.52, cz - 0.64);
    dummy.rotation.set(0, 0, Math.PI / 2);
    dummy.updateMatrix();
    pillowInst.setMatrixAt(i, dummy.matrix);

    dummy.rotation.set(0, 0, 0);
    dummy.position.set(x, 0.46, cz - 0.92);
    dummy.updateMatrix();
    headInst.setMatrixAt(i, dummy.matrix);

    dummy.position.set(x, 0.28, cz + 0.93);
    dummy.updateMatrix();
    footInst.setMatrixAt(i, dummy.matrix);

    // Decorative bedroom rug next to foot of bed
    dummy.position.set(x + (b.tx % 2 === 0 ? 0.85 : -0.85), 0.085, cz + 0.35);
    dummy.rotation.set(-Math.PI / 2, 0, 0);
    dummy.updateMatrix();
    rugInst.setMatrixAt(i, dummy.matrix);
  });

  [frameInst, mattInst, blanketInst, cuffInst, pillowInst, headInst, footInst, rugInst].forEach((m) => {
    m.instanceMatrix.needsUpdate = true;
    worldGroup.add(m);
  });
  blanketInst.instanceColor.needsUpdate = true;
}

// Nightstands with warm bedside lamps
if (furnitureInstances.nightstand.length) {
  const nCount = furnitureInstances.nightstand.length;
  const standInst = new THREE.InstancedMesh(new THREE.BoxGeometry(0.56, 0.52, 0.52), new THREE.MeshLambertMaterial({ color: 0x634530 }), nCount);
  const lampBaseInst = new THREE.InstancedMesh(new THREE.CylinderGeometry(0.06, 0.1, 0.2, 8), new THREE.MeshLambertMaterial({ color: 0xb8964e }), nCount);
  const lampShadeInst = new THREE.InstancedMesh(new THREE.ConeGeometry(0.18, 0.24, 10, 1, true), bedsideLampMat, nCount);

  furnitureInstances.nightstand.forEach((n, i) => {
    const { x, z } = tileToWorld(n.tx, n.tz);
    dummy.rotation.set(0, 0, 0);
    dummy.scale.set(1, 1, 1);

    dummy.position.set(x, 0.32, z - 0.1);
    dummy.updateMatrix();
    standInst.setMatrixAt(i, dummy.matrix);

    dummy.position.set(x, 0.68, z - 0.1);
    dummy.updateMatrix();
    lampBaseInst.setMatrixAt(i, dummy.matrix);

    dummy.position.set(x, 0.88, z - 0.1);
    dummy.updateMatrix();
    lampShadeInst.setMatrixAt(i, dummy.matrix);
  });
  standInst.instanceMatrix.needsUpdate = true;
  lampBaseInst.instanceMatrix.needsUpdate = true;
  lampShadeInst.instanceMatrix.needsUpdate = true;
  worldGroup.add(standInst, lampBaseInst, lampShadeInst);
}

// Streetlights along main avenues & collectors (160x160)
const streetLightCoords = [];
for (let i = 16; i <= 144; i += 16) {
  if (Math.abs(i - 78) < 6) continue;
  streetLightCoords.push({ tx: i, tz: 75, dirZ: 1, dirX: 0 });
  streetLightCoords.push({ tx: i, tz: 82, dirZ: -1, dirX: 0 });
  streetLightCoords.push({ tx: 75, tz: i, dirZ: 0, dirX: 1 });
  streetLightCoords.push({ tx: 82, tz: i, dirZ: 0, dirX: -1 });
}
const validLights = streetLightCoords.filter((l) => mapGrid[l.tz][l.tx] === TILE_SIDEWALK);

const poleInst = new THREE.InstancedMesh(
  new THREE.CylinderGeometry(0.07, 0.11, 3.7, 6),
  new THREE.MeshLambertMaterial({ color: 0x3b4048 }),
  validLights.length
);
const armInst = new THREE.InstancedMesh(
  new THREE.BoxGeometry(0.1, 0.1, 0.85),
  new THREE.MeshLambertMaterial({ color: 0x3b4048 }),
  validLights.length
);
const bulbMat = new THREE.MeshStandardMaterial({
  color: 0xdde6ee,
  emissive: 0xffd584,
  emissiveIntensity: 0.0
});
const bulbInst = new THREE.InstancedMesh(new THREE.BoxGeometry(0.32, 0.14, 0.32), bulbMat, validLights.length);
const lightPoolMat = new THREE.MeshBasicMaterial({
  color: 0xffd584,
  transparent: true,
  opacity: 0.0,
  depthWrite: false
});
const lightPoolInst = new THREE.InstancedMesh(new THREE.CircleGeometry(2.9, 14), lightPoolMat, validLights.length);

validLights.forEach((l, i) => {
  const { x, z } = tileToWorld(l.tx, l.tz);
  dummy.position.set(x, 1.85, z);
  dummy.rotation.set(0, 0, 0);
  dummy.scale.set(1, 1, 1);
  dummy.updateMatrix();
  poleInst.setMatrixAt(i, dummy.matrix);

  dummy.position.set(x + l.dirX * 0.35, 3.65, z + l.dirZ * 0.35);
  dummy.rotation.set(0, l.dirX !== 0 ? Math.PI / 2 : 0, 0);
  dummy.updateMatrix();
  armInst.setMatrixAt(i, dummy.matrix);

  dummy.position.set(x + l.dirX * 0.65, 3.56, z + l.dirZ * 0.65);
  dummy.rotation.set(0, 0, 0);
  dummy.updateMatrix();
  bulbInst.setMatrixAt(i, dummy.matrix);

  dummy.position.set(x + l.dirX * 0.7, 0.11, z + l.dirZ * 0.7);
  dummy.rotation.set(-Math.PI / 2, 0, 0);
  dummy.updateMatrix();
  lightPoolInst.setMatrixAt(i, dummy.matrix);
});
poleInst.instanceMatrix.needsUpdate = true;
armInst.instanceMatrix.needsUpdate = true;
bulbInst.instanceMatrix.needsUpdate = true;
lightPoolInst.instanceMatrix.needsUpdate = true;
worldGroup.add(poleInst, armInst, bulbInst, lightPoolInst);

const intersectionLights = [];
if (HIGH_QUALITY) {
  for (const [tx, tz] of [[78, 78], [44, 115], [56, 110], [113, 78], [78, 38]]) {
    const { x, z } = tileToWorld(tx, tz);
    const pl = new THREE.PointLight(0xffcf7a, 0, 18, 1.5);
    pl.position.set(x, 4.2, z);
    scene.add(pl);
    intersectionLights.push(pl);
  }
}


// === CUTE DIORAMA CARS, HIGHWAY PILE-UPS, TREES, FARM, ARMY BASE & STREET CLUTTER ===
const carPalette = [0xe86868, 0x5da9e9, 0xf4c95d, 0x6dc48c, 0xf2f0eb, 0xc78ae8];
const carSpots = [];

// Abandoned road cars across all districts
const targetRoadCars = HIGH_QUALITY ? 34 : 26;
for (let attempt = 0; attempt < 220 && carSpots.length < targetRoadCars; attempt++) {
  const tx = randInt(12, MAP_SIZE - 13);
  const tz = randInt(12, MAP_SIZE - 13);
  if (mapGrid[tz][tx] !== TILE_ROAD) continue;
  if (Math.abs(tx - 78.5) < 5 && Math.abs(tz - 78.5) < 5) continue;
  if (carSpots.some((c) => Math.hypot(c.tx - tx, c.tz - tz) < 7)) continue;
  mapGrid[tz][tx] = TILE_OBSTACLE;
  const horiz = (tz >= 76 && tz <= 81) || (tz >= 36 && tz <= 39) || (tz >= 114 && tz <= 117) || (tz >= 140 && tz <= 143);
  carSpots.push({
    tx, tz,
    rot: (horiz ? 0 : Math.PI / 2) + (rng() - 0.5) * 0.55,
    color: pick(carPalette),
    modelKey: `car${(carSpots.length % 4) + 1}`
  });
}

// Add Blocked Highway Pile-Up Wrecks at all 4 town highway exits!
const allRenderCars = [
  ...carSpots,
  ...highwayPileupCars.map((pc, idx) => ({
    tx: pc.tx, tz: pc.tz, rot: pc.rot,
    color: carPalette[idx % carPalette.length],
    modelKey: `car${(idx % 4) + 1}`,
    isPileup: true
  }))
];

const wheelGeoShared = new THREE.CylinderGeometry(0.21, 0.21, 0.16, 10);
const wheelMatShared = new THREE.MeshLambertMaterial({ color: 0x222730 });
const glassMatShared = new THREE.MeshStandardMaterial({ color: 0x76b8e5, roughness: 0.22, metalness: 0.15 });
const headLightMat = new THREE.MeshBasicMaterial({ color: 0xfff3b8 });
const tailLightMat = new THREE.MeshBasicMaterial({ color: 0xff5454 });

for (const c of allRenderCars) {
  const { x, z } = tileToWorld(c.tx, c.tz);
  const fb = new THREE.Group();
  const bodyMat = new THREE.MeshStandardMaterial({ color: c.color, roughness: 0.55 });
  const lower = new THREE.Mesh(new THREE.BoxGeometry(1.88, 0.44, 0.98), bodyMat);
  lower.position.y = 0.36;
  lower.castShadow = HIGH_QUALITY;
  addEdgeOutline(lower);

  const cabin = new THREE.Mesh(new THREE.BoxGeometry(1.06, 0.42, 0.84), bodyMat);
  cabin.position.set(-0.08, 0.76, 0);
  cabin.castShadow = HIGH_QUALITY;
  addEdgeOutline(cabin);

  const windF = new THREE.Mesh(new THREE.BoxGeometry(1.09, 0.28, 0.78), glassMatShared);
  windF.position.set(-0.08, 0.76, 0);
  const windS = new THREE.Mesh(new THREE.BoxGeometry(0.88, 0.28, 0.86), glassMatShared);
  windS.position.set(-0.08, 0.76, 0);

  for (const lz of [-0.30, 0.30]) {
    const hl = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.12, 0.18), headLightMat);
    hl.position.set(0.95, 0.42, lz);
    const tl = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.12, 0.18), tailLightMat);
    tl.position.set(-0.95, 0.42, lz);
    fb.add(hl, tl);
  }
  for (const [lx, lz] of [[-0.56, -0.49], [0.56, -0.49], [-0.56, 0.49], [0.56, 0.49]]) {
    const wh = new THREE.Mesh(wheelGeoShared, wheelMatShared);
    wh.rotation.x = Math.PI / 2;
    wh.position.set(lx, 0.21, lz);
    fb.add(wh);
  }
  fb.add(lower, cabin, windF, windS);
  registerPropSlot(c.modelKey, x, z, c.rot, 1.05, 1.95, 2.35, 1.35, fb);
}

// 2. Cute Cozy Low-Poly Trees (extra dense in Forest Edge, scattered across town & Suburb!)
const treeSpots = [];
const targetTrees = HIGH_QUALITY ? 240 : 165;
for (let attempt = 0; attempt < 2400 && treeSpots.length < targetTrees; attempt++) {
  // Bias 45% of trees into the Forest Edge (north & west edges)
  let tx, tz;
  if (rng() < 0.45) {
    if (rng() < 0.65) { tx = randInt(3, 112); tz = randInt(3, 33); }
    else { tx = randInt(3, 13); tz = randInt(34, 154); }
  } else {
    tx = randInt(3, MAP_SIZE - 4);
    tz = randInt(3, MAP_SIZE - 4);
  }
  if (mapGrid[tz][tx] !== TILE_GRASS) continue;
  // Keep Army Base compound courtyard clear for tactical sightlines
  if (tx >= 118 && tx <= 154 && tz >= 6 && tz <= 34) continue;
  let nearDoor = false;
  for (const dr of doors) {
    if (Math.abs(dr.tx - tx) <= 2 && Math.abs(dr.tz - tz) <= 2) { nearDoor = true; break; }
  }
  if (nearDoor) continue;
  if (treeSpots.some((t) => Math.hypot(t.tx - tx, t.tz - tz) < 3.0)) continue;
  mapGrid[tz][tx] = TILE_OBSTACLE;
  treeSpots.push({
    tx, tz,
    scale: 0.85 + rng() * 0.55,
    isRound: rng() < 0.45,
    hue: pick([0x4fa653, 0x5cb85c, 0x3f8f4b, 0x71bf5e, 0x459457])
  });
}

const trunkGeoShared = new THREE.CylinderGeometry(0.14, 0.22, 1.25, 7);
const trunkMatShared = new THREE.MeshLambertMaterial({ color: 0x785239 });
const puffGeoShared = new THREE.DodecahedronGeometry(0.76, 0);
const pineLowGeo = new THREE.ConeGeometry(0.95, 1.55, 7);
const pineTopGeo = new THREE.ConeGeometry(0.68, 1.35, 7);

for (const t of treeSpots) {
  const { x, z } = tileToWorld(t.tx, t.tz);
  const fb = new THREE.Group();
  const fMat = new THREE.MeshLambertMaterial({ color: t.hue });
  const trunk = new THREE.Mesh(trunkGeoShared, trunkMatShared);
  trunk.position.y = 0.62;
  trunk.castShadow = HIGH_QUALITY;
  fb.add(trunk);

  if (t.isRound) {
    const p1 = new THREE.Mesh(puffGeoShared, fMat);
    p1.position.set(0, 1.68, 0);
    p1.castShadow = HIGH_QUALITY;
    const p2 = new THREE.Mesh(puffGeoShared, fMat);
    p2.scale.setScalar(0.68);
    p2.position.set(0.42, 1.48, 0.22);
    const p3 = new THREE.Mesh(puffGeoShared, fMat);
    p3.scale.setScalar(0.62);
    p3.position.set(-0.38, 1.52, -0.20);
    fb.add(p1, p2, p3);
  } else {
    const c1 = new THREE.Mesh(pineLowGeo, fMat);
    c1.position.y = 1.65;
    c1.castShadow = HIGH_QUALITY;
    const c2 = new THREE.Mesh(pineTopGeo, fMat);
    c2.position.y = 2.48;
    c2.castShadow = HIGH_QUALITY;
    fb.add(c1, c2);
  }
  fb.scale.setScalar(t.scale);
  const treeGroup = registerPropSlot(t.isRound ? 'tree1' : 'tree2', x, z, rng() * Math.PI * 2, 2.8 * t.scale, 1.8 * t.scale, 1.9 * t.scale, 1.9 * t.scale, fb);
  t.wx = x;
  t.wz = z;
  t.group = treeGroup;
  t.chopped = false;
  // === FIX_V0910_6_TREE_CHOP_VALIDATE ===
  t.reservedBy = -1;
}

// 3. Farm Water Pump, Crop Rows & Wooden Fences
{
  const farmGroup = districtChunks.get('farm').detailGroup;
  const { x: px, z: pz } = tileToWorld(farmWaterPumpTile.tx, farmWaterPumpTile.tz);
  const pumpG = new THREE.Group();
  pumpG.position.set(px, 0.04, pz);
  const wellBase = new THREE.Mesh(new THREE.CylinderGeometry(0.52, 0.56, 0.68, 10), new THREE.MeshLambertMaterial({ color: 0x7d848f }));
  wellBase.position.y = 0.34;
  const waterDisc = new THREE.Mesh(new THREE.CircleGeometry(0.42, 10), new THREE.MeshBasicMaterial({ color: 0x4eb5f1 }));
  waterDisc.rotation.x = -Math.PI / 2;
  waterDisc.position.y = 0.69;
  const pumpPipe = new THREE.Mesh(new THREE.CylinderGeometry(0.08, 0.1, 0.95, 7), new THREE.MeshStandardMaterial({ color: 0xd94841, roughness: 0.45 }));
  pumpPipe.position.set(0.32, 0.78, 0);
  const handle = new THREE.Mesh(new THREE.BoxGeometry(0.45, 0.06, 0.06), new THREE.MeshLambertMaterial({ color: 0x333840 }));
  handle.position.set(0.46, 1.05, 0);
  handle.rotation.z = -0.35;
  pumpG.add(wellBase, waterDisc, pumpPipe, handle, makeContactShadow(1.3, 1.3, 0.04));
  farmGroup.add(pumpG);

  // Decorative Farm Crop Rows south of the Barn
  const soilMat = new THREE.MeshLambertMaterial({ color: 0x593d28 });
  const cropMat = new THREE.MeshLambertMaterial({ color: 0x67c954 });
  for (let row = 0; row < 4; row++) {
    const rPos = tileToWorld(142, 146 + row * 2);
    const strip = new THREE.Mesh(new THREE.BoxGeometry(11, 0.12, 1.0), soilMat);
    strip.position.set(rPos.x, 0.06, rPos.z);
    farmGroup.add(strip);
    for (let cx = -4.5; cx <= 4.5; cx += 1.5) {
      const bush = new THREE.Mesh(new THREE.DodecahedronGeometry(0.24, 0), cropMat);
      bush.position.set(rPos.x + cx, 0.28, rPos.z);
      farmGroup.add(bush);
    }
  }

  // Farm Wooden Fences (instanced inside farm detailGroup!)
  if (farmFenceTiles.length) {
    const fInst = new THREE.InstancedMesh(new THREE.BoxGeometry(0.96, 0.75, 0.12), new THREE.MeshLambertMaterial({ color: 0x997046 }), farmFenceTiles.length);
    farmFenceTiles.forEach((ft, i) => {
      const p = tileToWorld(ft.tx, ft.tz);
      dummy.position.set(p.x, 0.42, p.z);
      dummy.rotation.set(0, ft.rotY, 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      fInst.setMatrixAt(i, dummy.matrix);
    });
    fInst.instanceMatrix.needsUpdate = true;
    farmGroup.add(fInst);
  }
}

// 4. Army Base Military Perimeter Fence + Corner Guard Towers
{
  const armyGroup = districtChunks.get('army').detailGroup;
  if (armyFenceTiles.length) {
    const fenceMat = new THREE.MeshStandardMaterial({ color: 0x4b555f, roughness: 0.55, metalness: 0.55 });
    const wireMat = new THREE.MeshBasicMaterial({ color: 0xc2ccd6 });
    const fPostInst = new THREE.InstancedMesh(new THREE.BoxGeometry(0.96, 1.75, 0.12), fenceMat, armyFenceTiles.length);
    const fTopInst = new THREE.InstancedMesh(new THREE.BoxGeometry(0.98, 0.14, 0.26), wireMat, armyFenceTiles.length);
    armyFenceTiles.forEach((ft, i) => {
      const p = tileToWorld(ft.tx, ft.tz);
      dummy.position.set(p.x, 0.92, p.z);
      dummy.rotation.set(0, ft.rotY, 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      fPostInst.setMatrixAt(i, dummy.matrix);

      dummy.position.set(p.x, 1.84, p.z);
      dummy.updateMatrix();
      fTopInst.setMatrixAt(i, dummy.matrix);
    });
    fPostInst.instanceMatrix.needsUpdate = true;
    fTopInst.instanceMatrix.needsUpdate = true;
    armyGroup.add(fPostInst, fTopInst);
  }
  // 2 Military Corner Watchtowers at Army Base South & West Gates
  const towerMat = new THREE.MeshStandardMaterial({ color: 0x525e4a, roughness: 0.7 });
  for (const [tx, tz] of [[119, 32], [152, 32]]) {
    const p = tileToWorld(tx, tz);
    const tg = new THREE.Group();
    tg.position.set(p.x, 0.04, p.z);
    for (const [lx, lz] of [[-0.6, -0.6], [0.6, -0.6], [-0.6, 0.6], [0.6, 0.6]]) {
      const leg = new THREE.Mesh(new THREE.BoxGeometry(0.14, 3.4, 0.14), towerMat);
      leg.position.set(lx, 1.7, lz);
      tg.add(leg);
    }
    const cab = new THREE.Mesh(new THREE.BoxGeometry(1.7, 0.9, 1.7), towerMat);
    cab.position.y = 3.1;
    const roof = new THREE.Mesh(new THREE.ConeGeometry(1.5, 0.75, 4), new THREE.MeshLambertMaterial({ color: 0x3b4436 }));
    roof.position.y = 4.05;
    roof.rotation.y = Math.PI / 4;
    tg.add(cab, roof);
    armyGroup.add(tg);
  }
}

// 5. Cozy Street Clutter: Dumpsters, Trash Cans, Striped Barriers & Water Tanks
function makeDumpsterFallback() {
  const g = new THREE.Group();
  const bin = new THREE.Mesh(new THREE.BoxGeometry(1.15, 0.82, 0.72), new THREE.MeshLambertMaterial({ color: 0x3b7d5c }));
  bin.position.y = 0.44;
  addEdgeOutline(bin);
  const lid = new THREE.Mesh(new THREE.BoxGeometry(1.20, 0.12, 0.78), new THREE.MeshLambertMaterial({ color: 0x262d36 }));
  lid.position.y = 0.88;
  lid.rotation.x = -0.14;
  g.add(bin, lid);
  return g;
}
function makeTrashcanFallback() {
  const g = new THREE.Group();
  const body = new THREE.Mesh(new THREE.CylinderGeometry(0.24, 0.20, 0.62, 8), new THREE.MeshLambertMaterial({ color: 0x5c6b7a }));
  body.position.y = 0.32;
  const lid = new THREE.Mesh(new THREE.CylinderGeometry(0.26, 0.26, 0.08, 8), new THREE.MeshLambertMaterial({ color: 0x3b444f }));
  lid.position.y = 0.66;
  g.add(body, lid);
  return g;
}
function makeBarrierFallback() {
  const g = new THREE.Group();
  const board = new THREE.Mesh(new THREE.BoxGeometry(1.15, 0.28, 0.12), new THREE.MeshLambertMaterial({ map: makeAwningTex('#eb6e34') }));
  board.position.y = 0.68;
  addEdgeOutline(board);
  const legMat = new THREE.MeshLambertMaterial({ color: 0x5c4738 });
  for (const lx of [-0.42, 0.42]) {
    const l1 = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.82, 0.08), legMat);
    l1.position.set(lx, 0.41, 0.12); l1.rotation.x = 0.22;
    const l2 = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.82, 0.08), legMat);
    l2.position.set(lx, 0.41, -0.12); l2.rotation.x = -0.22;
    g.add(l1, l2);
  }
  g.add(board);
  return g;
}
function makeWatertankFallback() {
  const g = new THREE.Group();
  const legMat = new THREE.MeshLambertMaterial({ color: 0x454f5e });
  for (const [lx, lz] of [[-0.45, -0.45], [0.45, -0.45], [-0.45, 0.45], [0.45, 0.45]]) {
    const leg = new THREE.Mesh(new THREE.CylinderGeometry(0.06, 0.07, 1.35, 6), legMat);
    leg.position.set(lx, 0.68, lz);
    g.add(leg);
  }
  const deck = new THREE.Mesh(new THREE.BoxGeometry(1.18, 0.12, 1.18), legMat);
  deck.position.y = 1.35;
  const tank = new THREE.Mesh(new THREE.CylinderGeometry(0.56, 0.56, 1.25, 12), new THREE.MeshStandardMaterial({ color: 0x3b86d1, roughness: 0.45 }));
  tank.position.y = 2.02;
  const cap = new THREE.Mesh(new THREE.ConeGeometry(0.58, 0.34, 12), new THREE.MeshStandardMaterial({ color: 0x2c6db0, roughness: 0.5 }));
  cap.position.y = 2.80;
  g.add(deck, tank, cap);
  return g;
}

function tryPlaceClutter(tx, tz, modelKey, rotY, targetH, targetSpan, shX, shZ, makeFn, blockTile = true) {
  if (tx < 1 || tz < 1 || tx >= MAP_SIZE - 1 || tz >= MAP_SIZE - 1) return;
  const t = mapGrid[tz][tx];
  if (t !== TILE_GRASS && t !== TILE_SIDEWALK) return;
  for (const dr of doors) {
    if (Math.abs(dr.tx - tx) <= 1 && Math.abs(dr.tz - tz) <= 1) return;
  }
  if (blockTile) mapGrid[tz][tx] = TILE_OBSTACLE;
  const { x, z } = tileToWorld(tx, tz);
  registerPropSlot(modelKey, x, z, rotY, targetH, targetSpan, shX, shZ, makeFn());
}

for (const [tx, tz, ry] of [
  [51, 62, Math.PI / 2], [66, 66, Math.PI / 2], [100, 62, Math.PI / 2],
  [94, 88, Math.PI / 2], [110, 88, Math.PI / 2], [64, 102, Math.PI / 2], [36, 56, Math.PI / 2]
]) {
  tryPlaceClutter(tx, tz, 'dumpster', ry, 0.95, 1.2, 1.4, 1.0, makeDumpsterFallback, true);
}
for (const [tx, tz] of [[100, 58], [51, 58], [136, 28], [132, 118]]) {
  tryPlaceClutter(tx, tz, 'watertank', 0, 2.9, 1.3, 1.5, 1.5, makeWatertankFallback, true);
}
for (const [tx, tz] of [[75, 75], [82, 75], [75, 82], [82, 82], [46, 113], [65, 113], [41, 75], [116, 75]]) {
  tryPlaceClutter(tx, tz, 'trashcan', 0, 0.72, 0.55, 0.7, 0.7, makeTrashcanFallback, false);
}
for (const [tx, tz, ry] of [
  [75, 10, 0], [82, 10, 0], [75, 149, 0], [82, 149, 0],
  [10, 75, Math.PI / 2], [149, 75, Math.PI / 2], [65, 96, 0], [136, 35, 0]
]) {
  tryPlaceClutter(tx, tz, 'barrier', ry, 0.85, 1.2, 1.2, 0.7, makeBarrierFallback, false);
}

// === INDOOR_CUTAWAY === (Hides/lowers blocking interior/exterior walls & tall shelves while indoors — runs ONLY on shot/building change, NOT per frame!)
const cutawayByBuilding = new Map();
function _regCutaway(bId, inst, idx, x, z, hideOnly, isExterior, stubH = 0.14) {
  if (!inst || bId < 0) return;
  if (!cutawayByBuilding.has(bId)) cutawayByBuilding.set(bId, []);
  const baseMat = new THREE.Matrix4();
  inst.getMatrixAt(idx, baseMat);
  cutawayByBuilding.get(bId).push({ inst, idx, x, z, baseMat, hideOnly, isExterior, stubH });
}

extWallSegments.forEach((s, i) => {
  _regCutaway(s.buildingId, extArmInst, i, s.x, s.z, false, true, 0.14);
  _regCutaway(s.buildingId, trimInst, i, s.x, s.z, true, true);
});
extPillars.forEach((w, i) => {
  const { x, z } = tileToWorld(w.tx, w.tz);
  _regCutaway(w.buildingId, extPillarInst, i, x, z, false, true, 0.14);
});
if (innerArmInst && innerCapInst) {
  innerSegments.forEach((s, i) => {
    _regCutaway(s.buildingId, innerArmInst, i, s.x, s.z, false, false, 0.15);
    _regCutaway(s.buildingId, innerCapInst, i, s.x, s.z, true, false);
  });
}
if (innerPostInst) {
  innerPillars.forEach((w, i) => {
    const { x, z } = tileToWorld(w.tx, w.tz);
    _regCutaway(w.buildingId, innerPostInst, i, x, z, false, false, 0.15);
  });
}
doors.forEach((dr, i) => {
  const { x, z } = tileToWorld(dr.tx, dr.tz);
  _regCutaway(dr.buildingId, doorLintelInst, i, x, z, true, dr.isExterior);
});
windowPanes.forEach((wp, i) => {
  const { x, z } = tileToWorld(wp.tx, wp.tz);
  _regCutaway(wp.buildingId, windowInst, i, x, z, true, true);
  _regCutaway(wp.buildingId, windowFrameInst, i, x, z, true, true);
});
if (shelfPostInst && shelfTierInst && shelfDecorInst) {
  furnitureInstances.shelf.forEach((sh, i) => {
    const { x, z } = tileToWorld(sh.tx, sh.tz);
    for (let k = 0; k < 4; k++) {
      _regCutaway(sh.buildingId, shelfPostInst, i * 4 + k, x, z, true, false);
      _regCutaway(sh.buildingId, shelfDecorInst, i * 4 + k, x, z, true, false);
    }
    for (let k = 0; k < 3; k++) {
      _regCutaway(sh.buildingId, shelfTierInst, i * 3 + k, x, z, true, false);
    }
  });
}

let _lastCutawayKey = 'out';
let _activeCutawayEntries = [];
const _cwPos = new THREE.Vector3();
const _cwQuat = new THREE.Quaternion();
const _cwScale = new THREE.Vector3();
const _cwMat = new THREE.Matrix4();

function updateIndoorCutaway(camX, camZ, focusX, focusZ, buildingId, force = false) {
  const bId = typeof buildingId === 'number' ? buildingId : -1;
  const key = bId < 0
    ? 'out'
    : `${bId}:${Math.round(camX / 2.5)}:${Math.round(camZ / 2.5)}:${Math.round(focusX / 2.5)}:${Math.round(focusZ / 2.5)}`;
  if (!force && key === _lastCutawayKey) return;
  _lastCutawayKey = key;

  const touchedInsts = new Set();
  // Restore previous cutaway instances
  for (const e of _activeCutawayEntries) {
    e.inst.setMatrixAt(e.idx, e.baseMat);
    touchedInsts.add(e.inst);
  }
  _activeCutawayEntries = [];

  if (bId >= 0) {
    const entries = cutawayByBuilding.get(bId);
    const b = buildings[bId];
    if (entries && b) {
      const bCenter = tileToWorld(b.x + (b.w - 1) * 0.5, b.z + (b.d - 1) * 0.5);
      const vx = camX - focusX;
      const vz = camZ - focusZ;
      const vLen = Math.max(0.01, Math.hypot(vx, vz));
      const vLenSq = vLen * vLen;
      const cvx = camX - bCenter.x;
      const cvz = camZ - bCenter.z;

      for (const e of entries) {
        const dx = e.x - focusX;
        const dz = e.z - focusZ;
        const t = (dx * vx + dz * vz) / vLenSq;
        const perp = Math.abs(dx * vz - dz * vx) / vLen;
        const betweenCamAndSubject = t > 0.02 && t < 1.08 && perp < 4.2;
        const frontFacade = e.isExterior && ((e.x - bCenter.x) * cvx + (e.z - bCenter.z) * cvz) > 0.4;

        if (betweenCamAndSubject || frontFacade) {
          if (e.hideOnly) {
            _cwMat.makeScale(0.0001, 0.0001, 0.0001);
            _cwMat.setPosition(0, -50, 0);
          } else {
            e.baseMat.decompose(_cwPos, _cwQuat, _cwScale);
            _cwScale.y = e.stubH;
            _cwPos.y = 0.22;
            _cwMat.compose(_cwPos, _cwQuat, _cwScale);
          }
          e.inst.setMatrixAt(e.idx, _cwMat);
          touchedInsts.add(e.inst);
          _activeCutawayEntries.push(e);
        }
      }
    }
  }

  for (const inst of touchedInsts) {
    inst.instanceMatrix.needsUpdate = true;
  }
}

// === FIX_V0910_6_TREE_CHOP_VALIDATE === (Deplete tree cleanly, clear reservation, hide/remove full group incl. swapped 3D models, leave stump only!)
function chopTreeAt(tree) {
  if (!tree || tree.chopped) return false;
  if (tree.tz < 0 || tree.tz >= MAP_SIZE || tree.tx < 0 || tree.tx >= MAP_SIZE) return false;
  if (mapGrid[tree.tz][tree.tx] !== TILE_OBSTACLE) {
    tree.chopped = true;
    tree.reservedBy = -1;
    return false;
  }
  tree.chopped = true;
  tree.reservedBy = -1;
  if (tree.group) {
    tree.group.visible = false;
    tree.group.traverse((ch) => { ch.visible = false; });
    if (tree.group.parent) tree.group.parent.remove(tree.group);
    tree.group = null;
  }
  mapGrid[tree.tz][tree.tx] = TILE_GRASS;
  // Leave a cute low tree stump behind!
  const stump = new THREE.Mesh(
    new THREE.CylinderGeometry(0.18, 0.24, 0.24, 7),
    new THREE.MeshLambertMaterial({ color: 0x785239 })
  );
  stump.position.set(tree.wx, 0.14, tree.wz);
  getDistrictDetailGroup(tree.wx, tree.wz).add(stump);
  return true;
}

export {
  DISTRICTS, POLICE_ARMOURY_DOOR, STARTER_BASE_NAME,
  TILE_DOOR, TILE_FLOOR, TILE_GRASS, TILE_OBSTACLE, TILE_PARK_PATH, TILE_ROAD, TILE_SIDEWALK, TILE_WALL,
  WALL_H, addEdgeOutline, armInst, bedSpots, bedsideLampMat, buildingGrid,
  buildingRoomLights, buildings, bulbInst, bulbMat, carSpots, chopTreeAt, districtChunks,
  doors, dummy, extWallSegments, farmWaterPumpTile, forestWoodSpots, getDistrictAtTile, getDistrictAtWorld,
  intersectionLights, lightPoolMat, lockedDoors, makeContactShadow, mapGrid,
  poleInst, roomGlowMats, shelfSpots, swappableProps, tmpColor, treeSpots,
  updateBuildingRoofs, updateDistrictChunks, updateGasCanopyFade, updateIndoorCutaway, validLights,
  windowMat, worldGroup
};
