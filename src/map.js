import { MAP_SIZE, tileToWorld, worldToTile } from './config.js';

// === MAP (160x160 MULTI-DISTRICT WORLD) ===
const TILE_GRASS = 0;
const TILE_ROAD = 1;
const TILE_SIDEWALK = 2;
const TILE_FLOOR = 3;
const TILE_WALL = 4;
const TILE_DOOR = 5;
const TILE_FURNITURE = 6;
const TILE_OBSTACLE = 7;
const TILE_PARK_PATH = 8;
const TILE_WATER = 9;

const STARTER_BASE_NAME = 'Maple House';

const DISTRICTS = [
  { id: 'suburb',   name: 'Maple Suburb',    x0: 12,  z0: 96,  x1: 75,  z1: 158, color: 0x6ea86b },
  { id: 'police',   name: 'Police Precinct', x0: 45,  z0: 92,  x1: 74,  z1: 113, color: 0x4b74b8 },
  { id: 'downtown', name: 'Downtown',        x0: 46,  z0: 40,  x1: 112, z1: 95,  color: 0xd9a86c },
  { id: 'hospital', name: 'Hospital District', x0: 12, z0: 40, x1: 44,  z1: 75,  color: 0x76c7e3 },
  { id: 'farm',     name: 'Edgewater Farm',  x0: 114, z0: 96,  x1: 158, z1: 158, color: 0x9cb856 },
  { id: 'army',     name: 'Fort Echo Army Base', x0: 114, z0: 2, x1: 158, z1: 38, color: 0x5c6e4b },
  { id: 'forest',   name: 'Pine Forest Edge', x0: 0,  z0: 0,   x1: 113, z1: 38,  color: 0x3b7843 }
];

const DISTRICT_MAP = Object.fromEntries(DISTRICTS.map((d) => {
  const c = tileToWorld((d.x0 + d.x1) * 0.5, (d.z0 + d.z1) * 0.5);
  return [d.id, { ...d, cx: c.x, cz: c.z }];
}));

function getDistrictAtTile(tx, tz) {
  // Check specific precincts first
  if (tx >= 46 && tx <= 68 && tz >= 94 && tz <= 112) return 'police';
  if (tx >= 114 && tz <= 38) return 'army';
  if (tx >= 114 && tz >= 96) return 'farm';
  if (tx <= 43 && tz >= 40 && tz <= 76) return 'hospital';
  if (tx >= 46 && tx <= 112 && tz >= 40 && tz <= 95) return 'downtown';
  if (tx >= 12 && tx <= 75 && tz >= 96) return 'suburb';
  return 'forest';
}

function getDistrictAtWorld(x, z) {
  const { tx, tz } = worldToTile(x, z);
  return getDistrictAtTile(tx, tz);
}

const mapGrid = Array.from({ length: MAP_SIZE }, () => new Uint8Array(MAP_SIZE));
const buildingGrid = Array.from({ length: MAP_SIZE }, () => new Int16Array(MAP_SIZE).fill(-1));

function isRoadTile(tx, tz) {
  // Main North-South & East-West Highways (blocked at map edges by car pile-ups!)
  const mainNS = tx >= 76 && tx <= 81;
  const mainEW = tz >= 76 && tz <= 81;
  // West Collector (Hospital <-> Suburb)
  const westV = tx >= 42 && tx <= 45 && tz >= 36 && tz <= 143;
  // East Collector (Army Base <-> Downtown <-> Farm)
  const eastV = tx >= 112 && tx <= 115 && tz >= 36 && tz <= 143;
  // North Collector (Hospital <-> Downtown <-> Army Base)
  const northH = tz >= 36 && tz <= 39 && tx >= 14 && tx <= 146;
  // Suburb Middle Street (Suburb <-> Police <-> Farm)
  const subH = tz >= 114 && tz <= 117 && tx >= 14 && tx <= 146;
  // South Collector (Suburb <-> Farm)
  const southH = tz >= 140 && tz <= 143 && tx >= 14 && tx <= 146;
  return mainNS || mainEW || westV || eastV || northH || subH || southH;
}

for (let tz = 0; tz < MAP_SIZE; tz++) {
  for (let tx = 0; tx < MAP_SIZE; tx++) {
    if (isRoadTile(tx, tz)) mapGrid[tz][tx] = TILE_ROAD;
  }
}

for (let tz = 1; tz < MAP_SIZE - 1; tz++) {
  for (let tx = 1; tx < MAP_SIZE - 1; tx++) {
    if (mapGrid[tz][tx] !== TILE_GRASS) continue;
    if (
      mapGrid[tz - 1][tx] === TILE_ROAD ||
      mapGrid[tz + 1][tx] === TILE_ROAD ||
      mapGrid[tz][tx - 1] === TILE_ROAD ||
      mapGrid[tz][tx + 1] === TILE_ROAD
    ) {
      mapGrid[tz][tx] = TILE_SIDEWALK;
    }
  }
}

// Cozy Downtown Park & Pond (tx 84..108, tz 96..111)
for (let tx = 86; tx <= 106; tx++) mapGrid[103][tx] = TILE_PARK_PATH;
for (let tz = 96; tz <= 111; tz++) mapGrid[tz][96] = TILE_PARK_PATH;
for (let tz = 101; tz <= 105; tz++) {
  for (let tx = 94; tx <= 98; tx++) {
    if (tx === 96 && (tz === 101 || tz === 105)) continue;
    if (tz === 103 && (tx === 94 || tx === 98)) continue;
    mapGrid[tz][tx] = (tx >= 95 && tx <= 97 && tz >= 102 && tz <= 104) ? TILE_WATER : TILE_PARK_PATH;
  }
}

// === BUILDINGS ===
const buildings = [];
const doors = [];
const lockedDoors = [];
const shelfSpots = [];
const bedSpots = [];
const wallInstances = [];
const innerWallInstances = [];
const windowPanes = [];
const furnitureInstances = {
  shelf: [],
  bed: [],
  counter: [],
  bench: [],
  pump: [],
  nightstand: []
};

function addBuilding(spec) {
  const id = buildings.length;
  const {
    name, type, district, x, z, w, d,
    wallColor, floorColor, trimColor,
    signLabel, signColor, doorsList, innerWalls, props
  } = spec;

  const b = {
    id,
    name,
    type,
    district: district || getDistrictAtTile(x + Math.floor(w / 2), z + Math.floor(d / 2)),
    x, z, w, d,
    wallColor, floorColor, trimColor,
    signLabel: signLabel || '',
    signColor: signColor || '#ffffff',
    doors: [],
    windows: [],
    beds: [],
    shelves: [],
    interiorTiles: [],
    centerTile: { tx: Math.floor(x + w / 2), tz: Math.floor(z + d / 2) },
    isHomeBase: false,
    baseLevel: 0,
    hasWatchtower: false,
    watchtowerLight: null
  };

  for (let dz = 0; dz < d; dz++) {
    for (let dx = 0; dx < w; dx++) {
      const tx = x + dx;
      const tz = z + dz;
      buildingGrid[tz][tx] = id;
      const isPerimeter = dx === 0 || dx === w - 1 || dz === 0 || dz === d - 1;
      mapGrid[tz][tx] = isPerimeter ? TILE_WALL : TILE_FLOOR;
    }
  }

  for (const dr of doorsList) {
    const tx = x + dr.dx;
    const tz = z + dr.dz;
    mapGrid[tz][tx] = TILE_DOOR;
    const doorObj = {
      id: doors.length,
      tx, tz,
      buildingId: id,
      isExterior: true,
      axis: dr.axis || 'x',
      locked: Boolean(dr.locked),
      lockLabel: dr.lockLabel || '',
      breakProgress: 0,
      breakTime: dr.breakTime || 4.8,
      lockMesh: null,
      barricade: null
    };
    b.doors.push(doorObj);
    doors.push(doorObj);
    if (doorObj.locked) lockedDoors.push(doorObj);
  }

  if (innerWalls) {
    for (const iw of innerWalls) {
      const tx = x + iw.dx;
      const tz = z + iw.dz;
      if (iw.door) {
        mapGrid[tz][tx] = TILE_DOOR;
        const innerDoor = {
          id: doors.length,
          tx, tz,
          buildingId: id,
          isExterior: false,
          axis: iw.axis || 'x',
          locked: Boolean(iw.locked),
          lockLabel: iw.lockLabel || '',
          breakProgress: 0,
          breakTime: iw.breakTime || 4.8,
          lockMesh: null,
          barricade: null
        };
        doors.push(innerDoor);
        if (innerDoor.locked) lockedDoors.push(innerDoor);
      } else {
        mapGrid[tz][tx] = TILE_WALL;
        innerWallInstances.push({ tx, tz, buildingId: id, district: b.district, color: 0xd9d3c7 });
      }
    }
  }

  // === FIX_V099_2_SEALED_HOUSE_FIX === (Guarantee the tile directly inside every exterior door is walkable TILE_FLOOR!)
  for (const dr of b.doors) {
    const inTx = dr.tx === x ? x + 1 : dr.tx === x + w - 1 ? x + w - 2 : dr.tx;
    const inTz = dr.tz === z ? z + 1 : dr.tz === z + d - 1 ? z + d - 2 : dr.tz;
    if (mapGrid[inTz][inTx] === TILE_WALL) {
      mapGrid[inTz][inTx] = TILE_FLOOR;
      const iwIdx = innerWallInstances.findIndex((iw) => iw.tx === inTx && iw.tz === inTz && iw.buildingId === id);
      if (iwIdx >= 0) innerWallInstances.splice(iwIdx, 1);
    }
  }

  for (let dz = 0; dz < d; dz++) {
    for (let dx = 0; dx < w; dx++) {
      const tx = x + dx;
      const tz = z + dz;
      const isPerimeter = dx === 0 || dx === w - 1 || dz === 0 || dz === d - 1;
      if (!isPerimeter || mapGrid[tz][tx] === TILE_DOOR) continue;
      wallInstances.push({ tx, tz, buildingId: id, district: b.district, color: wallColor, trimColor });

      const isCorner = (dx === 0 || dx === w - 1) && (dz === 0 || dz === d - 1);
      if (!isCorner && ((dx + dz) % 2 === 1)) {
        const horiz = dz === 0 || dz === d - 1;
        const offset = dz === 0 ? -0.51 : dz === d - 1 ? 0.51 : dx === 0 ? -0.51 : 0.51;
        const winObj = { tx, tz, horiz, offset, buildingId: id, district: b.district, barricade: null };
        windowPanes.push(winObj);
        b.windows.push(winObj);
      }
    }
  }

  if (props) {
    for (const p of props) {
      const tx = x + p.dx;
      const tz = z + p.dz;
      if (mapGrid[tz][tx] !== TILE_FLOOR) continue;
      mapGrid[tz][tx] = TILE_FURNITURE;
      const item = {
        tx, tz,
        rot: p.rot || 0,
        buildingId: id,
        buildingType: type,
        district: b.district,
        roomTag: p.roomTag || ''
      };
      if (furnitureInstances[p.kind]) furnitureInstances[p.kind].push(item);
      if (p.kind === 'shelf') {
        shelfSpots.push(item);
        b.shelves.push(item);
      }
      if (p.kind === 'bed') {
        item.quality = (type === 'hotel' || type === 'hospital') ? 'hotel' : 'house';
        item.occupantId = -1;
        item.footTz = tz + 1;
        if (tz + 1 < MAP_SIZE && mapGrid[tz + 1][tx] === TILE_FLOOR) {
          mapGrid[tz + 1][tx] = TILE_FURNITURE;
        }
        if (p.nightstandDx !== undefined) {
          const ntx = x + p.nightstandDx;
          const ntz = tz;
          if (mapGrid[ntz][ntx] === TILE_FLOOR) {
            mapGrid[ntz][ntx] = TILE_FURNITURE;
            furnitureInstances.nightstand.push({ tx: ntx, tz: ntz, buildingId: id, district: b.district });
          }
        }
        bedSpots.push(item);
        b.beds.push(item);
      }
    }
  }

  for (let dz = 1; dz < d - 1; dz++) {
    for (let dx = 1; dx < w - 1; dx++) {
      const tx = x + dx;
      const tz = z + dz;
      if (mapGrid[tz][tx] === TILE_FLOOR) b.interiorTiles.push({ tx, tz });
    }
  }

  buildings.push(b);
  return b;
}

// ==================================================
// 1. SUBURB DISTRICT (12 Houses — Starter Home Base: Maple House!)
// ==================================================
// Starter Base: Maple House (larger 10x9 family house with 3 beds for Rex, Maya & Cole!)
addBuilding({
  name: 'Maple House',
  type: 'house',
  district: 'suburb',
  x: 28, z: 120, w: 10, d: 9,
  wallColor: 0xe3cfb8, floorColor: 0xc9b092, trimColor: 0x4d7a5b,
  signLabel: 'MAPLE HOUSE', signColor: '#a9f0b8',
  doorsList: [
    { dx: 5, dz: 0, axis: 'x' },
    { dx: 9, dz: 5, axis: 'z' }
  ],
  innerWalls: [
    { dx: 4, dz: 1 }, { dx: 4, dz: 2 }, { dx: 4, dz: 3, door: true }, { dx: 4, dz: 4 }, { dx: 4, dz: 5 }
  ],
  props: [
    { kind: 'bed', dx: 2, dz: 1, nightstandDx: 1 },
    { kind: 'bed', dx: 2, dz: 5, nightstandDx: 1 },
    { kind: 'bed', dx: 7, dz: 1, nightstandDx: 8 },
    { kind: 'counter', dx: 6, dz: 6 }, { kind: 'shelf', dx: 8, dz: 7 }
  ]
});

// === FIX_V099_2_SEALED_HOUSE_FIX === (Birch, Cedar, Willow, Ash doors aligned to dx:5 so they open into TILE_FLOOR, not the dx:4 inner partition wall!)
const suburbHouses = [
  { name: 'Oak House',    x: 16, z: 120, w: 9, d: 8, door: { dx: 5, dz: 0, axis: 'x' }, color: 0xc9beae, trim: 0x5c6f7e },
  { name: 'Birch House',  x: 48, z: 120, w: 9, d: 8, door: { dx: 5, dz: 0, axis: 'x' }, color: 0xc8b2a6, trim: 0x6e5548 },
  { name: 'Cedar House',  x: 61, z: 120, w: 9, d: 8, door: { dx: 5, dz: 0, axis: 'x' }, color: 0xb8c4b8, trim: 0x4b6352 },
  { name: 'Elm House',    x: 16, z: 130, w: 9, d: 8, door: { dx: 5, dz: 7, axis: 'x' }, color: 0xd0c6b2, trim: 0x73634a },
  { name: 'Pine House',   x: 29, z: 130, w: 9, d: 8, door: { dx: 5, dz: 7, axis: 'x' }, color: 0xbec5d1, trim: 0x4e5c73 },
  { name: 'Willow House', x: 48, z: 130, w: 9, d: 8, door: { dx: 5, dz: 7, axis: 'x' }, color: 0xccb8a8, trim: 0x7a5043 },
  { name: 'Ash House',    x: 61, z: 130, w: 9, d: 8, door: { dx: 5, dz: 7, axis: 'x' }, color: 0xc2ccb8, trim: 0x556b4d },
  { name: 'Rose House',   x: 16, z: 103, w: 9, d: 8, door: { dx: 5, dz: 7, axis: 'x' }, color: 0xd9c2bd, trim: 0x8c5151 },
  { name: 'Daisy House',  x: 29, z: 103, w: 9, d: 8, door: { dx: 5, dz: 7, axis: 'x' }, color: 0xd9d3b8, trim: 0x827147 },
  { name: 'Ivy House',    x: 16, z: 146, w: 9, d: 8, door: { dx: 5, dz: 0, axis: 'x' }, color: 0xb9c9be, trim: 0x3e6b52 },
  { name: 'Fern House',   x: 29, z: 146, w: 9, d: 8, door: { dx: 5, dz: 0, axis: 'x' }, color: 0xc9c2d1, trim: 0x5a4c73 }
];

for (const hc of suburbHouses) {
  addBuilding({
    name: hc.name,
    type: 'house',
    district: 'suburb',
    x: hc.x, z: hc.z, w: hc.w, d: hc.d,
    wallColor: hc.color, floorColor: 0xbca98e, trimColor: hc.trim,
    doorsList: [hc.door],
    innerWalls: [
      { dx: 4, dz: 1 }, { dx: 4, dz: 2 }, { dx: 4, dz: 3, door: true }, { dx: 4, dz: 4 }, { dx: 4, dz: 5 }, { dx: 4, dz: 6 }
    ],
    props: [
      { kind: 'bed', dx: 2, dz: 1, nightstandDx: 1 },
      { kind: 'counter', dx: 6, dz: 2 },
      { kind: 'shelf', dx: 7, dz: 5 }
    ]
  });
}

// ==================================================
// 2. POLICE STATION (~31 tiles from Maple House, with LOCKABLE ARMOURY ROOM!)
// ==================================================
addBuilding({
  name: 'Police Station',
  type: 'police',
  district: 'police',
  x: 48, z: 96, w: 16, d: 14,
  wallColor: 0xcbd7e8, floorColor: 0xdce2ea, trimColor: 0x2c5ea8,
  signLabel: 'POLICE', signColor: '#6bb4ff',
  doorsList: [
    { dx: 7, dz: 13, axis: 'x' },
    { dx: 0, dz: 7, axis: 'z' }
  ],
  innerWalls: [
    // East wing = LOCKED ARMOURY ROOM (dx 10..14, dz 1..7) — breaking in takes time & creates noise!
    { dx: 10, dz: 1 }, { dx: 10, dz: 2 }, { dx: 10, dz: 3 },
    { dx: 10, dz: 4, door: true, axis: 'z', locked: true, lockLabel: 'Police Armoury', breakTime: 5.0 },
    { dx: 10, dz: 5 }, { dx: 10, dz: 6 }, { dx: 10, dz: 7 },
    { dx: 11, dz: 7 }, { dx: 12, dz: 7 }, { dx: 13, dz: 7 }, { dx: 14, dz: 7 },
    // Briefing divider on west side
    { dx: 1, dz: 5 }, { dx: 2, dz: 5 }, { dx: 3, dz: 5, door: true }, { dx: 4, dz: 5 }, { dx: 5, dz: 5 }
  ],
  props: [
    // Main lobby & gear room shelves
    { kind: 'counter', dx: 5, dz: 10 }, { kind: 'counter', dx: 6, dz: 10 }, { kind: 'counter', dx: 8, dz: 10 },
    { kind: 'shelf', dx: 2, dz: 2 }, { kind: 'shelf', dx: 4, dz: 2 }, { kind: 'shelf', dx: 7, dz: 2 },
    { kind: 'shelf', dx: 2, dz: 9 }, { kind: 'shelf', dx: 12, dz: 11 },
    // Locked Armoury shelves (pistols, ammo, vests!)
    { kind: 'shelf', dx: 12, dz: 2, roomTag: 'armoury' },
    { kind: 'shelf', dx: 14, dz: 2, roomTag: 'armoury' },
    { kind: 'shelf', dx: 12, dz: 5, roomTag: 'armoury' },
    { kind: 'shelf', dx: 14, dz: 5, roomTag: 'armoury' }
  ]
});

// ==================================================
// 3. DOWNTOWN DISTRICT (Grocery, Hotel, Pharmacy, Hardware, Gas Station, Small Mall)
// ==================================================
addBuilding({
  name: 'Grocery Store',
  type: 'grocery',
  district: 'downtown',
  x: 52, z: 58, w: 14, d: 13,
  wallColor: 0xdbe6cf, floorColor: 0xebe8dc, trimColor: 0x43a862,
  signLabel: 'GROCERY', signColor: '#6be38c',
  doorsList: [
    { dx: 6, dz: 12, axis: 'x' },
    { dx: 7, dz: 12, axis: 'x' },
    { dx: 13, dz: 5, axis: 'z' }
  ],
  innerWalls: [
    ...Array.from({ length: 12 }, (_, i) => ({ dx: i + 1, dz: 3, door: i + 1 === 6 }))
  ],
  props: [
    { kind: 'shelf', dx: 2, dz: 5 }, { kind: 'shelf', dx: 2, dz: 6 }, { kind: 'shelf', dx: 2, dz: 7 }, { kind: 'shelf', dx: 2, dz: 8 },
    { kind: 'shelf', dx: 5, dz: 5 }, { kind: 'shelf', dx: 5, dz: 6 }, { kind: 'shelf', dx: 5, dz: 7 }, { kind: 'shelf', dx: 5, dz: 8 },
    { kind: 'shelf', dx: 8, dz: 5 }, { kind: 'shelf', dx: 8, dz: 6 }, { kind: 'shelf', dx: 8, dz: 7 }, { kind: 'shelf', dx: 8, dz: 8 },
    { kind: 'shelf', dx: 11, dz: 5 }, { kind: 'shelf', dx: 11, dz: 6 }, { kind: 'shelf', dx: 11, dz: 7 },
    { kind: 'shelf', dx: 2, dz: 1 }, { kind: 'shelf', dx: 4, dz: 1 }, { kind: 'shelf', dx: 9, dz: 1 }, { kind: 'shelf', dx: 11, dz: 1 },
    { kind: 'counter', dx: 3, dz: 10 }, { kind: 'counter', dx: 4, dz: 10 },
    { kind: 'counter', dx: 10, dz: 10 }, { kind: 'counter', dx: 11, dz: 10 }
  ]
});

addBuilding({
  name: 'Pineview Hotel',
  type: 'hotel',
  district: 'downtown',
  x: 84, z: 56, w: 15, d: 15,
  wallColor: 0xe6cbb0, floorColor: 0xd1b092, trimColor: 0xb85648,
  signLabel: 'HOTEL', signColor: '#ffcf7a',
  doorsList: [
    { dx: 7, dz: 14, axis: 'x' },
    { dx: 0, dz: 10, axis: 'z' }
  ],
  innerWalls: [
    ...Array.from({ length: 13 }, (_, i) => ({ dx: i + 1, dz: 5, door: i + 1 === 3 || i + 1 === 11 })),
    { dx: 7, dz: 1 }, { dx: 7, dz: 2 }, { dx: 7, dz: 3 }, { dx: 7, dz: 4 },
    { dx: 5, dz: 6 }, { dx: 5, dz: 7 }, { dx: 5, dz: 8 }, { dx: 5, dz: 9, door: true }, { dx: 5, dz: 10 },
    { dx: 1, dz: 10 }, { dx: 2, dz: 10 }, { dx: 3, dz: 10 }, { dx: 4, dz: 10 },
    { dx: 9, dz: 6 }, { dx: 9, dz: 7 }, { dx: 9, dz: 8 }, { dx: 9, dz: 9, door: true }, { dx: 9, dz: 10 },
    { dx: 10, dz: 10 }, { dx: 11, dz: 10 }, { dx: 12, dz: 10 }, { dx: 13, dz: 10 }
  ],
  props: [
    { kind: 'bed', dx: 2, dz: 1, nightstandDx: 1 },
    { kind: 'bed', dx: 12, dz: 1, nightstandDx: 13 },
    { kind: 'bed', dx: 2, dz: 6, nightstandDx: 1 },
    { kind: 'bed', dx: 12, dz: 6, nightstandDx: 13 },
    { kind: 'shelf', dx: 5, dz: 1 },
    { kind: 'shelf', dx: 9, dz: 1 },
    { kind: 'counter', dx: 10, dz: 12 }, { kind: 'counter', dx: 11, dz: 12 }, { kind: 'counter', dx: 12, dz: 12 }
  ]
});

addBuilding({
  name: 'Pharmacy',
  type: 'pharmacy',
  district: 'downtown',
  x: 84, z: 84, w: 10, d: 9,
  wallColor: 0xe3f1f7, floorColor: 0xf0f6f8, trimColor: 0x329fd1,
  signLabel: '+ PHARMACY', signColor: '#5ad8ff',
  doorsList: [
    { dx: 5, dz: 0, axis: 'x' },
    { dx: 0, dz: 4, axis: 'z' }
  ],
  innerWalls: [
    { dx: 1, dz: 5 }, { dx: 2, dz: 5 }, { dx: 3, dz: 5, door: true }, { dx: 4, dz: 5 }, { dx: 5, dz: 5 }, { dx: 6, dz: 5 }, { dx: 7, dz: 5 }, { dx: 8, dz: 5 }
  ],
  props: [
    { kind: 'shelf', dx: 2, dz: 2 }, { kind: 'shelf', dx: 2, dz: 3 },
    { kind: 'shelf', dx: 7, dz: 2 }, { kind: 'shelf', dx: 7, dz: 3 },
    { kind: 'counter', dx: 5, dz: 7 }, { kind: 'counter', dx: 6, dz: 7 },
    { kind: 'shelf', dx: 2, dz: 7 }
  ]
});

addBuilding({
  name: 'Hardware Store',
  type: 'hardware',
  district: 'downtown',
  x: 96, z: 84, w: 14, d: 9,
  wallColor: 0xdccbb8, floorColor: 0xc2beb6, trimColor: 0xe07e34,
  signLabel: 'HARDWARE', signColor: '#ffaa5e',
  doorsList: [
    { dx: 6, dz: 0, axis: 'x' },
    { dx: 13, dz: 4, axis: 'z' }
  ],
  innerWalls: [
    { dx: 9, dz: 1 }, { dx: 9, dz: 2 }, { dx: 9, dz: 3, door: true }, { dx: 9, dz: 4 }, { dx: 9, dz: 5 }, { dx: 9, dz: 6 }, { dx: 9, dz: 7 }
  ],
  props: [
    { kind: 'shelf', dx: 2, dz: 2 }, { kind: 'shelf', dx: 4, dz: 2 }, { kind: 'shelf', dx: 6, dz: 2 },
    { kind: 'shelf', dx: 2, dz: 6 }, { kind: 'shelf', dx: 4, dz: 6 }, { kind: 'shelf', dx: 6, dz: 6 },
    { kind: 'counter', dx: 11, dz: 2 }, { kind: 'counter', dx: 12, dz: 2 },
    { kind: 'shelf', dx: 11, dz: 6 }, { kind: 'shelf', dx: 12, dz: 6 }
  ]
});

addBuilding({
  name: 'Gas Station',
  type: 'gas',
  district: 'downtown',
  x: 52, z: 42, w: 10, d: 8,
  wallColor: 0xeee6d8, floorColor: 0xd6d8dc, trimColor: 0xde4747,
  signLabel: 'GAS & TOOLS', signColor: '#ff6b6b',
  doorsList: [
    { dx: 5, dz: 7, axis: 'x' },
    { dx: 9, dz: 4, axis: 'z' }
  ],
  innerWalls: [
    { dx: 1, dz: 3 }, { dx: 2, dz: 3 }, { dx: 3, dz: 3 }, { dx: 4, dz: 3, door: true }, { dx: 5, dz: 3 }
  ],
  props: [
    { kind: 'shelf', dx: 2, dz: 5 }, { kind: 'shelf', dx: 3, dz: 5 },
    { kind: 'counter', dx: 7, dz: 2 }, { kind: 'counter', dx: 8, dz: 2 },
    { kind: 'shelf', dx: 2, dz: 1 }, { kind: 'shelf', dx: 3, dz: 1 }
  ]
});
// Gas pumps right under the canopy (tx 65..67, tz 44..47)
for (const pz of [44, 47]) {
  mapGrid[pz][65] = TILE_FURNITURE;
  furnitureInstances.pump.push({ tx: 65, tz: pz, rot: 0, buildingId: 17, district: 'downtown' });
  mapGrid[pz][67] = TILE_FURNITURE;
  furnitureInstances.pump.push({ tx: 67, tz: pz, rot: 0, buildingId: 17, district: 'downtown' });
}

addBuilding({
  name: 'Small Mall',
  type: 'mall',
  district: 'downtown',
  x: 84, z: 42, w: 22, d: 11,
  wallColor: 0xe8dfd3, floorColor: 0xeeeae3, trimColor: 0x9b5de5,
  signLabel: 'TOWN MALL', signColor: '#d4a6ff',
  doorsList: [
    { dx: 10, dz: 10, axis: 'x' },
    { dx: 11, dz: 10, axis: 'x' },
    { dx: 0, dz: 5, axis: 'z' },
    { dx: 21, dz: 5, axis: 'z' }
  ],
  innerWalls: [
    { dx: 7, dz: 1 }, { dx: 7, dz: 2 }, { dx: 7, dz: 3, door: true }, { dx: 7, dz: 4 },
    { dx: 14, dz: 1 }, { dx: 14, dz: 2 }, { dx: 14, dz: 3, door: true }, { dx: 14, dz: 4 }
  ],
  props: [
    { kind: 'shelf', dx: 2, dz: 2 }, { kind: 'shelf', dx: 4, dz: 2 },
    { kind: 'shelf', dx: 9, dz: 2 }, { kind: 'shelf', dx: 12, dz: 2 },
    { kind: 'shelf', dx: 16, dz: 2 }, { kind: 'shelf', dx: 19, dz: 2 },
    { kind: 'shelf', dx: 3, dz: 8 }, { kind: 'shelf', dx: 18, dz: 8 },
    { kind: 'counter', dx: 10, dz: 6 }, { kind: 'counter', dx: 11, dz: 6 }
  ]
});

// ==================================================
// 4. HOSPITAL DISTRICT (Medkits, ANTIBIOTICS, Bandages — More zombies inside!)
// ==================================================
addBuilding({
  name: 'St. Jude Hospital',
  type: 'hospital',
  district: 'hospital',
  x: 16, z: 46, w: 20, d: 18,
  wallColor: 0xebf4fa, floorColor: 0xf4f8fb, trimColor: 0xe04848,
  signLabel: '+ HOSPITAL', signColor: '#ff7070',
  doorsList: [
    { dx: 19, dz: 8, axis: 'z' },
    { dx: 19, dz: 9, axis: 'z' },
    { dx: 9, dz: 0, axis: 'x' },
    { dx: 9, dz: 17, axis: 'x' }
  ],
  innerWalls: [
    // North ward & antibiotics lab
    ...Array.from({ length: 18 }, (_, i) => ({ dx: i + 1, dz: 6, door: i + 1 === 5 || i + 1 === 14 })),
    { dx: 10, dz: 1 }, { dx: 10, dz: 2 }, { dx: 10, dz: 3 }, { dx: 10, dz: 4 }, { dx: 10, dz: 5 },
    // South ward
    ...Array.from({ length: 18 }, (_, i) => ({ dx: i + 1, dz: 12, door: i + 1 === 5 || i + 1 === 14 })),
    { dx: 10, dz: 13 }, { dx: 10, dz: 14 }, { dx: 10, dz: 15 }, { dx: 10, dz: 16 }
  ],
  props: [
    { kind: 'bed', dx: 2, dz: 1, nightstandDx: 1 },
    { kind: 'bed', dx: 7, dz: 1, nightstandDx: 8 },
    { kind: 'bed', dx: 2, dz: 13, nightstandDx: 1 },
    { kind: 'bed', dx: 16, dz: 13, nightstandDx: 17 },
    // Antibiotics & medical pharmacy lab shelves!
    { kind: 'shelf', dx: 12, dz: 2, roomTag: 'lab' },
    { kind: 'shelf', dx: 15, dz: 2, roomTag: 'lab' },
    { kind: 'shelf', dx: 17, dz: 2, roomTag: 'lab' },
    { kind: 'shelf', dx: 12, dz: 4, roomTag: 'lab' },
    { kind: 'shelf', dx: 4, dz: 9 },
    { kind: 'shelf', dx: 14, dz: 9 },
    { kind: 'shelf', dx: 12, dz: 15 },
    { kind: 'counter', dx: 9, dz: 8 }, { kind: 'counter', dx: 9, dz: 9 }
  ]
});

// ==================================================
// 5. FARM ON THE EDGE (Food, Water Pump, Tools, Fences)
// ==================================================
addBuilding({
  name: 'Farmhouse',
  type: 'farmhouse',
  district: 'farm',
  x: 120, z: 120, w: 10, d: 9,
  wallColor: 0xe6dac4, floorColor: 0xc2aa88, trimColor: 0x6b8c47,
  signLabel: 'FARMHOUSE', signColor: '#b7f07a',
  doorsList: [
    { dx: 5, dz: 0, axis: 'x' },
    { dx: 9, dz: 4, axis: 'z' }
  ],
  innerWalls: [
    { dx: 4, dz: 1 }, { dx: 4, dz: 2 }, { dx: 4, dz: 3, door: true }, { dx: 4, dz: 4 }, { dx: 4, dz: 5 }
  ],
  props: [
    { kind: 'bed', dx: 2, dz: 1, nightstandDx: 1 },
    { kind: 'counter', dx: 6, dz: 2 },
    { kind: 'shelf', dx: 7, dz: 6 },
    { kind: 'shelf', dx: 2, dz: 6 }
  ]
});

addBuilding({
  name: 'Red Barn',
  type: 'barn',
  district: 'farm',
  x: 134, z: 120, w: 14, d: 11,
  wallColor: 0xb84239, floorColor: 0xa68963, trimColor: 0xf2eee8,
  signLabel: 'FARM BARN', signColor: '#ffe08a',
  doorsList: [
    { dx: 6, dz: 0, axis: 'x' },
    { dx: 7, dz: 0, axis: 'x' },
    { dx: 0, dz: 5, axis: 'z' }
  ],
  innerWalls: [],
  props: [
    { kind: 'shelf', dx: 2, dz: 2 }, { kind: 'shelf', dx: 2, dz: 5 }, { kind: 'shelf', dx: 2, dz: 8 },
    { kind: 'shelf', dx: 11, dz: 2 }, { kind: 'shelf', dx: 11, dz: 5 }, { kind: 'shelf', dx: 11, dz: 8 }
  ]
});

const farmWaterPumpTile = { tx: 132, tz: 133 };
mapGrid[farmWaterPumpTile.tz][farmWaterPumpTile.tx] = TILE_FURNITURE;

// Farm perimeter fences (leaving road entrances open!)
const farmFenceTiles = [];
for (let tx = 119; tx <= 150; tx++) {
  if (tx >= 124 && tx <= 128) continue;
  if (mapGrid[136][tx] === TILE_GRASS) {
    mapGrid[136][tx] = TILE_OBSTACLE;
    farmFenceTiles.push({ tx, tz: 136, rotY: 0 });
  }
}
for (let tz = 119; tz <= 136; tz++) {
  if (mapGrid[tz][150] === TILE_GRASS) {
    mapGrid[tz][150] = TILE_OBSTACLE;
    farmFenceTiles.push({ tx: 150, tz, rotY: Math.PI / 2 });
  }
}

// ==================================================
// 6. ARMY BASE FAR CORNER (~155 tiles from Suburb Base, behind fence, Soldier Zombies!)
// ==================================================
addBuilding({
  name: 'Army Barracks',
  type: 'army_barracks',
  district: 'army',
  x: 122, z: 10, w: 14, d: 10,
  wallColor: 0x737d6b, floorColor: 0x8c8f86, trimColor: 0x3b4735,
  signLabel: 'BARRACKS', signColor: '#c2e09b',
  doorsList: [
    { dx: 6, dz: 9, axis: 'x' },
    { dx: 13, dz: 5, axis: 'z' }
  ],
  innerWalls: [
    { dx: 7, dz: 1 }, { dx: 7, dz: 2 }, { dx: 7, dz: 3, door: true }, { dx: 7, dz: 4 }, { dx: 7, dz: 5 }
  ],
  props: [
    { kind: 'bed', dx: 2, dz: 1 }, { kind: 'bed', dx: 5, dz: 1 },
    { kind: 'bed', dx: 10, dz: 1 },
    { kind: 'shelf', dx: 2, dz: 7 }, { kind: 'shelf', dx: 11, dz: 7 }
  ]
});

addBuilding({
  name: 'Army Armoury',
  type: 'army_armoury',
  district: 'army',
  x: 139, z: 10, w: 12, d: 12,
  wallColor: 0x626b5c, floorColor: 0x7e827a, trimColor: 0xd99b26,
  signLabel: 'ARMY ARMOURY', signColor: '#ffd166',
  doorsList: [
    { dx: 5, dz: 11, axis: 'x' },
    { dx: 0, dz: 5, axis: 'z' }
  ],
  innerWalls: [
    { dx: 1, dz: 5 }, { dx: 2, dz: 5 }, { dx: 3, dz: 5 },
    { dx: 5, dz: 5, door: true, axis: 'x' },
    { dx: 7, dz: 5 }, { dx: 8, dz: 5 }, { dx: 9, dz: 5 }, { dx: 10, dz: 5 }
  ],
  props: [
    { kind: 'shelf', dx: 2, dz: 2, roomTag: 'mil' },
    { kind: 'shelf', dx: 5, dz: 2, roomTag: 'mil' },
    { kind: 'shelf', dx: 9, dz: 2, roomTag: 'mil' },
    { kind: 'shelf', dx: 2, dz: 8, roomTag: 'mil' },
    { kind: 'shelf', dx: 9, dz: 8, roomTag: 'mil' }
  ]
});

addBuilding({
  name: 'Army Command',
  type: 'army_command',
  district: 'army',
  x: 122, z: 23, w: 12, d: 8,
  wallColor: 0x6c7566, floorColor: 0x868a82, trimColor: 0x45523d,
  signLabel: 'COMMAND', signColor: '#b5d694',
  doorsList: [
    { dx: 6, dz: 7, axis: 'x' },
    { dx: 11, dz: 4, axis: 'z' }
  ],
  innerWalls: [],
  props: [
    { kind: 'counter', dx: 4, dz: 3 }, { kind: 'counter', dx: 5, dz: 3 }, { kind: 'counter', dx: 6, dz: 3 },
    { kind: 'shelf', dx: 2, dz: 2 }, { kind: 'shelf', dx: 9, dz: 2 }
  ]
});

// Military Perimeter Fence around Fort Echo Army Base (tx 117..155, tz 5..34) with 2 open raid gates!
const armyFenceTiles = [];
for (let tx = 117; tx <= 155; tx++) {
  if (mapGrid[5][tx] === TILE_GRASS) {
    mapGrid[5][tx] = TILE_OBSTACLE;
    armyFenceTiles.push({ tx, tz: 5, rotY: 0 });
  }
  // South fence has wide main gate at tx 135..138
  if (!(tx >= 135 && tx <= 138) && mapGrid[34][tx] === TILE_GRASS) {
    mapGrid[34][tx] = TILE_OBSTACLE;
    armyFenceTiles.push({ tx, tz: 34, rotY: 0 });
  }
}
for (let tz = 6; tz <= 33; tz++) {
  // West fence has secondary breach gate at tz 18..20
  if (!(tz >= 18 && tz <= 20) && mapGrid[tz][117] === TILE_GRASS) {
    mapGrid[tz][117] = TILE_OBSTACLE;
    armyFenceTiles.push({ tx: 117, tz, rotY: Math.PI / 2 });
  }
  if (mapGrid[tz][155] === TILE_GRASS) {
    mapGrid[tz][155] = TILE_OBSTACLE;
    armyFenceTiles.push({ tx: 155, tz, rotY: Math.PI / 2 });
  }
}

// Park benches in Downtown Park
for (const bp of [
  { tx: 91, tz: 102, rot: 0 },
  { tx: 101, tz: 102, rot: 0 },
  { tx: 95, tz: 98, rot: Math.PI / 2 },
  { tx: 97, tz: 108, rot: Math.PI / 2 }
]) {
  if (mapGrid[bp.tz][bp.tx] === TILE_GRASS) {
    mapGrid[bp.tz][bp.tx] = TILE_FURNITURE;
    furnitureInstances.bench.push({ ...bp, district: 'downtown' });
  }
}

// ==================================================
// 7. BLOCKED HIGHWAY CAR PILE-UPS (All 4 highway exits out of town!)
// ==================================================
const highwayPileupCars = [];
const pileupClusters = [
  // North highway exit pile-up (tx 76..81, tz 3..9)
  { tx: 76, tz: 4, rot: 0.4 }, { tx: 78, tz: 5, rot: 1.4 }, { tx: 80, tz: 4, rot: -0.5 },
  { tx: 77, tz: 7, rot: 1.8 }, { tx: 79, tz: 8, rot: 0.7 }, { tx: 81, tz: 6, rot: -1.1 },
  // South highway exit pile-up (tx 76..81, tz 150..156)
  { tx: 76, tz: 152, rot: -0.4 }, { tx: 78, tz: 153, rot: 1.3 }, { tx: 80, tz: 152, rot: 0.6 },
  { tx: 77, tz: 155, rot: 1.7 }, { tx: 79, tz: 154, rot: -0.8 }, { tx: 81, tz: 155, rot: 0.2 },
  // West highway exit pile-up (tx 3..9, tz 76..81)
  { tx: 4, tz: 76, rot: 1.2 }, { tx: 5, tz: 78, rot: 0.2 }, { tx: 4, tz: 80, rot: -1.3 },
  { tx: 7, tz: 77, rot: 0.6 }, { tx: 8, tz: 79, rot: 1.9 }, { tx: 6, tz: 81, rot: -0.5 },
  // East highway exit pile-up (tx 150..156, tz 76..81)
  { tx: 152, tz: 76, rot: -1.2 }, { tx: 153, tz: 78, rot: 0.1 }, { tx: 152, tz: 80, rot: 1.4 },
  { tx: 155, tz: 77, rot: -0.4 }, { tx: 154, tz: 79, rot: 1.8 }, { tx: 155, tz: 81, rot: 0.7 }
];
for (const pc of pileupClusters) {
  mapGrid[pc.tz][pc.tx] = TILE_OBSTACLE;
  highwayPileupCars.push({ ...pc, district: getDistrictAtTile(pc.tx, pc.tz) });
}
// Block the full width across the 4 highway exit seams so nobody walks off-map
for (let k = 76; k <= 81; k++) {
  mapGrid[3][k] = TILE_OBSTACLE;
  mapGrid[156][k] = TILE_OBSTACLE;
  mapGrid[k][3] = TILE_OBSTACLE;
  mapGrid[k][156] = TILE_OBSTACLE;
}

// Forest Edge wood-gathering spots (NW & W forest belt)
const forestWoodSpots = [
  { tx: 8, tz: 16 }, { tx: 14, tz: 22 }, { tx: 26, tz: 18 }, { tx: 38, tz: 24 },
  { tx: 54, tz: 20 }, { tx: 66, tz: 26 }, { tx: 90, tz: 20 }, { tx: 102, tz: 26 },
  { tx: 7, tz: 54 }, { tx: 8, tz: 88 }, { tx: 8, tz: 112 }, { tx: 8, tz: 134 }
];

const POLICE_ARMOURY_DOOR = lockedDoors.find((d) => d.lockLabel === 'Police Armoury') || null;
const GAS_CANOPY_TILE = { tx: 66.5, tz: 45.5 };

export {
  DISTRICTS, DISTRICT_MAP, GAS_CANOPY_TILE, POLICE_ARMOURY_DOOR, STARTER_BASE_NAME,
  TILE_DOOR, TILE_FLOOR, TILE_FURNITURE, TILE_GRASS, TILE_OBSTACLE,
  TILE_PARK_PATH, TILE_ROAD, TILE_SIDEWALK, TILE_WALL, TILE_WATER,
  armyFenceTiles, bedSpots, buildingGrid, buildings, doors,
  farmFenceTiles, farmWaterPumpTile, forestWoodSpots, furnitureInstances,
  getDistrictAtTile, getDistrictAtWorld, highwayPileupCars,
  innerWallInstances, lockedDoors, mapGrid, shelfSpots, wallInstances, windowPanes
};
