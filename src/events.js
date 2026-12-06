import * as THREE from 'three';
import { MIGRATION_MIN_DAY, pick, randInt, rng, tileToWorld } from './config.js';
import { playSound } from './engine.js';
import { worldGroup } from './world.js';
import { spawnSupplyDropAt } from './supplies.js';
import { getAdjacentWalkableTile, isWalkable } from './base.js';
import { ACTION_PRIORITY, clearSurvivorAction, interruptSurvivorAI, setSurvivorAction } from './ai.js';
import { spawnStrangerSurvivor, survivors } from './survivors.js';
import { spawnZombieAtWorld } from './zombies.js';
import { logEvent } from './ui.js';
import { reportDirectorEvent } from './cinematics.js';
import { recordKnownPlace, recordMemoryEvent, removeKnownPlace } from './memory.js';
import { emitNoise } from './noise.js';
import { RUN_LENGTH_DAYS } from './overlay.js';

// === RANDOM_WORLD_EVENTS + DAY_30_RESCUE_HELICOPTER ===
let nextEventDay = randInt(2, 4);
let activeEventSummary = '';
const airdropBeacons = [];
// === FIX_V0915_1_AIRDROP_PLACE === (Temporary named places for active Supply Airdrops so move_to/search/pick_up work!)
const activeAirdrops = [];
let airdropSeq = 0;

function getActiveAirdrops() {
  return activeAirdrops;
}

function pruneEmptyAirdrops() {
  for (let i = activeAirdrops.length - 1; i >= 0; i--) {
    const ad = activeAirdrops[i];
    const hasLeft = ad.items.some((it) => it && !it.taken);
    if (!hasLeft) {
      activeAirdrops.splice(i, 1);
      for (const s of survivors) {
        removeKnownPlace(s, ad.name);
      }
    }
  }
}

function findActiveAirdropByQuery(queryStr) {
  pruneEmptyAirdrops();
  if (!activeAirdrops.length || !queryStr) return null;
  const low = String(queryStr).trim().toLowerCase();
  if (!low) return null;
  // Exact/substring match on name or spot label first
  const byLabel = activeAirdrops.find(
    (ad) => ad.name.toLowerCase().includes(low) || ad.spotLabel.toLowerCase().includes(low) || low.includes(ad.spotLabel.toLowerCase())
  );
  if (byLabel) return byLabel;
  if (low.includes('airdrop') || low.includes('air drop') || low.includes('supply drop') || low.includes('flare crate') || low === 'drop') {
    return activeAirdrops[activeAirdrops.length - 1];
  }
  return null;
}

// === FIX_1_RESCUE_LZ_PATHING === (Placed on walkable Downtown Park path beside the pond — NOT in TILE_WATER!)
const RESCUE_LZ_TILE = { tx: 96, tz: 107, label: 'Downtown Park LZ' };
const rescueChopper = {
  state: 'waiting', // 'waiting' | 'descending' | 'landed' | 'departing' | 'departed'
  group: null,
  mainRotor: null,
  tailRotor: null,
  beaconMesh: null,
  pos: tileToWorld(RESCUE_LZ_TILE.tx, RESCUE_LZ_TILE.tz),
  alt: 36,
  landedAtGameSec: -1,
  departTimer: 0,
  boardedNames: []
};

function getRescueChopperState() {
  return rescueChopper;
}

function getActiveEventSummary() {
  return activeEventSummary;
}

function broadcastEventToAllSurvivors(summary) {
  activeEventSummary = summary;
  for (const s of survivors) {
    if (!s.dead && !s.extracted) recordMemoryEvent(s, `WORLD EVENT: ${summary}`);
  }
}

function buildRescueChopperMesh() {
  const g = new THREE.Group();
  const hullMat = new THREE.MeshStandardMaterial({ color: 0x3b5239, roughness: 0.52, metalness: 0.35 });
  const accentMat = new THREE.MeshStandardMaterial({ color: 0xf4b942, roughness: 0.4 });
  const glassMat = new THREE.MeshStandardMaterial({ color: 0x7ac7f0, roughness: 0.18, metalness: 0.2 });
  const darkMat = new THREE.MeshLambertMaterial({ color: 0x1d2229 });

  const body = new THREE.Mesh(new THREE.BoxGeometry(2.1, 1.45, 4.4), hullMat);
  body.position.y = 1.35;
  const nose = new THREE.Mesh(new THREE.BoxGeometry(1.75, 1.05, 1.15), glassMat);
  nose.position.set(0, 1.25, 2.45);
  const stripe = new THREE.Mesh(new THREE.BoxGeometry(2.18, 0.24, 4.46), accentMat);
  stripe.position.y = 1.2;
  const tailBoom = new THREE.Mesh(new THREE.BoxGeometry(0.48, 0.52, 3.6), hullMat);
  tailBoom.position.set(0, 1.55, -3.6);
  const tailFin = new THREE.Mesh(new THREE.BoxGeometry(0.18, 1.35, 0.85), accentMat);
  tailFin.position.set(0, 2.05, -5.2);

  // Skids
  for (const sx of [-0.92, 0.92]) {
    const skid = new THREE.Mesh(new THREE.BoxGeometry(0.14, 0.12, 3.6), darkMat);
    skid.position.set(sx, 0.16, 0.2);
    const strutA = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.65, 0.1), darkMat);
    strutA.position.set(sx * 0.82, 0.48, 1.1);
    const strutB = strutA.clone();
    strutB.position.z = -0.8;
    g.add(skid, strutA, strutB);
  }

  // Spinning Main Rotor
  const mainRotor = new THREE.Group();
  mainRotor.position.set(0, 2.38, 0.1);
  const mast = new THREE.Mesh(new THREE.CylinderGeometry(0.12, 0.14, 0.52, 8), darkMat);
  mast.position.y = -0.18;
  const b1 = new THREE.Mesh(new THREE.BoxGeometry(7.2, 0.06, 0.28), darkMat);
  const b2 = new THREE.Mesh(new THREE.BoxGeometry(0.28, 0.06, 7.2), darkMat);
  mainRotor.add(mast, b1, b2);

  // Tail Rotor
  const tailRotor = new THREE.Group();
  tailRotor.position.set(0.22, 2.05, -5.25);
  const tb = new THREE.Mesh(new THREE.BoxGeometry(0.06, 1.35, 0.14), darkMat);
  tailRotor.add(tb);

  // Glowing green landing beacon on the ground
  const lzRing = new THREE.Mesh(
    new THREE.RingGeometry(3.4, 4.1, 24),
    new THREE.MeshBasicMaterial({ color: 0x52f29c, side: THREE.DoubleSide, transparent: true, opacity: 0.72, depthWrite: false })
  );
  lzRing.rotation.x = -Math.PI / 2;
  lzRing.position.set(rescueChopper.pos.x, 0.12, rescueChopper.pos.z);
  worldGroup.add(lzRing);

  const beaconMesh = new THREE.Mesh(
    new THREE.CylinderGeometry(0.22, 0.55, 11, 10, 1, true),
    new THREE.MeshBasicMaterial({ color: 0x52f29c, transparent: true, opacity: 0.26, side: THREE.DoubleSide, depthWrite: false })
  );
  beaconMesh.position.set(rescueChopper.pos.x, 5.5, rescueChopper.pos.z);
  worldGroup.add(beaconMesh);

  g.add(body, nose, stripe, tailBoom, tailFin, mainRotor, tailRotor);
  g.position.set(rescueChopper.pos.x, rescueChopper.alt, rescueChopper.pos.z);
  worldGroup.add(g);

  rescueChopper.group = g;
  rescueChopper.mainRotor = mainRotor;
  rescueChopper.tailRotor = tailRotor;
  rescueChopper.beaconMesh = beaconMesh;
}

function triggerRescueHelicopterArrival() {
  if (rescueChopper.state !== 'waiting') return;
  rescueChopper.state = 'descending';
  rescueChopper.alt = 32;
  buildRescueChopperMesh();

  const msg = `RESCUE HELICOPTER ARRIVING at ${RESCUE_LZ_TILE.label} (tile ${RESCUE_LZ_TILE.tx},${RESCUE_LZ_TILE.tz})! Reach the LZ before 18:00 to escape!`;
  broadcastEventToAllSurvivors(msg);
  for (const s of survivors) {
    if (!s.dead && !s.extracted) {
      recordKnownPlace(s, 'Downtown Park LZ', `Rescue Helicopter LZ (tile ${RESCUE_LZ_TILE.tx},${RESCUE_LZ_TILE.tz}) — BOARD BEFORE 18:00 TO ESCAPE!`);
      recordKnownPlace(s, 'Rescue Helicopter', `Downtown Park LZ (tile ${RESCUE_LZ_TILE.tx},${RESCUE_LZ_TILE.tz}) — BOARD BEFORE 18:00 TO ESCAPE!`);
      interruptSurvivorAI(s, 'RESCUE HELICOPTER arriving at Downtown Park LZ!', { keepPath: false, hardBreak: true });
    }
  }
  emitNoise(rescueChopper.pos.x, rescueChopper.pos.z, 'airdrop', 65, 'rescue helicopter rotors');
  playSound('flare');
  logEvent(`🚁 ${msg}`, 'flare');
  // === FIX_2_HELICOPTER_SHOT === (Descending chopper camera event)
  reportDirectorEvent('helicopter', 95, {
    targetPos: rescueChopper.pos,
    holdSec: 4.5,
    captionTitle: '🚁 RESCUE HELICOPTER',
    captionSub: 'Descending onto Downtown Park LZ — reach it before 18:00!'
  });
}

function triggerSupplyAirdrop() {
  const dropSpots = [
    { tx: 78, tz: 92, label: 'Main Avenue South' },
    { tx: 96, tz: 107, label: 'Downtown Park' },
    { tx: 44, tz: 88, label: 'West Road near Police Station' },
    { tx: 78, tz: 62, label: 'Downtown Intersection' }
  ];
  const spot = pick(dropSpots);
  const pos = tileToWorld(spot.tx, spot.tz);

  const g = new THREE.Group();
  g.position.set(pos.x, 0.06, pos.z);
  const crate = new THREE.Mesh(
    new THREE.BoxGeometry(0.95, 0.72, 0.95),
    new THREE.MeshStandardMaterial({ color: 0x4b6340, roughness: 0.7 })
  );
  crate.position.y = 0.36;
  const stripe = new THREE.Mesh(
    new THREE.BoxGeometry(0.99, 0.16, 0.99),
    new THREE.MeshBasicMaterial({ color: 0xffa630 })
  );
  stripe.position.y = 0.44;
  const beacon = new THREE.Mesh(
    new THREE.CylinderGeometry(0.18, 0.45, 7.5, 8, 1, true),
    new THREE.MeshBasicMaterial({ color: 0xff9f40, transparent: true, opacity: 0.28, side: THREE.DoubleSide, depthWrite: false })
  );
  beacon.position.y = 3.8;
  g.add(crate, stripe, beacon);
  worldGroup.add(g);
  airdropBeacons.push({ group: g, life: 95 });

  // === FIX_V0915_1_AIRDROP_PLACE === (Register temporary named Airdrop place with walkable tile & add to all survivors' DISCOVERED PLACES!)
  const dropName = `Airdrop (${spot.label})`;
  const gunType = rng() < 0.5 ? 'shotgun' : 'rifle';
  const dropItems = [
    spawnSupplyDropAt(spot.tx, spot.tz, 'steel', dropName),
    spawnSupplyDropAt(spot.tx + 1, spot.tz, 'antibiotics', dropName),
    spawnSupplyDropAt(spot.tx - 1, spot.tz, 'ammo_rifle', dropName),
    spawnSupplyDropAt(spot.tx, spot.tz + 1, gunType, dropName)
  ].filter(Boolean);
  const walkGoal = isWalkable(spot.tx, spot.tz, false)
    ? { tx: spot.tx, tz: spot.tz }
    : (getAdjacentWalkableTile(spot.tx, spot.tz, spot.tx, spot.tz, false) || { tx: spot.tx, tz: spot.tz });
  activeAirdrops.push({
    id: ++airdropSeq,
    name: dropName,
    spotLabel: spot.label,
    tx: walkGoal.tx,
    tz: walkGoal.tz,
    items: dropItems
  });
  for (const s of survivors) {
    if (!s.dead && !s.extracted) {
      recordKnownPlace(s, dropName, `Supply Airdrop (tile ${walkGoal.tx},${walkGoal.tz}) — steel, antibiotics, ammo & ${gunType}!`);
    }
  }

  emitNoise(pos.x, pos.z, 'airdrop', 55, `loud supply airdrop at ${spot.label}`);
  playSound('flare');
  const msg = `Supply Airdrop landed at ${dropName} (tile ${walkGoal.tx},${walkGoal.tz}) — Steel, Antibiotics & weapons inside (loud)!`;
  broadcastEventToAllSurvivors(msg);
  logEvent(`EVENT: ${msg}`, 'flare');
  reportDirectorEvent('build_done', 86, { targetPos: pos, captionTitle: 'SUPPLY AIRDROP', captionSub: `Crate landed at ${spot.label} — loud!` });
}

function triggerRadioMessage() {
  const hints = [
    'Emergency Radio: "St. Jude Hospital in the northwest still holds ANTIBIOTICS — the only cure for zombie bites."',
    'Military Radio: "Fort Echo Army Base far northeast holds STEEL plates, rifles, shotguns & military armour — heavy soldier horde!"',
    'Police Dispatch: "Police Precinct northeast of Maple Suburb has pistols, vests & steel inside a locked armoury."',
    'Town Broadcast: "Hardware Store & Town Mall downtown have Fire Axes for chopping trees and Concrete Bags for heavy walls."'
  ];
  const msg = pick(hints);
  broadcastEventToAllSurvivors(msg);
  logEvent(`RADIO: ${msg}`, 'build');
  playSound('upgrade');
  reportDirectorEvent('dawn_dusk', 66, { captionTitle: 'RADIO BROADCAST', captionSub: msg.slice(0, 72) });
}

function triggerStrangerArrives() {
  const stranger = spawnStrangerSurvivor();
  if (!stranger) {
    triggerRadioMessage();
    return;
  }
  const msg = `A stranger named ${stranger.name} arrived near Maple Suburb!`;
  broadcastEventToAllSurvivors(msg);
  logEvent(`EVENT: ${msg}`, 'loot');
  playSound('upgrade');
  reportDirectorEvent('social_chat', 84, { subject: stranger, captionTitle: 'STRANGER ARRIVES', captionSub: `${stranger.name} enters Maple Suburb!` });
}

// === FIX_V0911_1_MIGRATION_GATE === (Horde Migration only from Day 6+, scaled by day number, leftovers cleaned up at dawn!)
function triggerHordeMigration(dayNum = MIGRATION_MIN_DAY) {
  const startTx = rng() < 0.5 ? 10 : 148;
  const startTz = 78;
  const waveCount = Math.min(14, Math.max(5, Math.round(4 + Math.max(1, dayNum - MIGRATION_MIN_DAY + 1) * 0.75)));
  let spawned = 0;
  for (let i = 0; i < waveCount; i++) {
    const pos = tileToWorld(startTx + randInt(-3, 3), startTz + randInt(-4, 4));
    const z = spawnZombieAtWorld(pos.x, pos.z, i % 4 === 0 ? 'brute' : 'fast');
    if (z) {
      z.isGarrison = false;
      z.homeGuardPos = null;
      spawned++;
    }
  }
  const dirStr = startTx < 50 ? 'west' : 'east';
  const msg = `Horde Migration (Day ${dayNum}): ${spawned} roaming zombies are marching through town from the ${dirStr}!`;
  broadcastEventToAllSurvivors(msg);
  logEvent(`EVENT: ${msg}`, 'warn');
  playSound('groan');
  const centerPos = tileToWorld(startTx < 50 ? 28 : 132, 78);
  reportDirectorEvent('horde_wall', 88, { targetPos: centerPos, captionTitle: 'HORDE MIGRATION', captionSub: `${spawned} zombies sweeping through town!` });
}

function checkRandomDayEvent(dayNum) {
  if (dayNum === RUN_LENGTH_DAYS) {
    triggerRescueHelicopterArrival();
    return;
  }
  if (dayNum < nextEventDay) return;
  nextEventDay = dayNum + randInt(2, 4);
  // === FIX_V0911_1_MIGRATION_GATE === (Days 1-5 stay calm in daytime: roll only non-horde events until Day 6+!)
  const maxRoll = dayNum >= MIGRATION_MIN_DAY ? 3 : 2;
  const roll = randInt(0, maxRoll);
  if (roll === 0) triggerSupplyAirdrop();
  else if (roll === 1) triggerRadioMessage();
  else if (roll === 2) triggerStrangerArrives();
  else triggerHordeMigration(dayNum);
}

function updateEvents(dt, dayNum = 1, hour = 8) {
  pruneEmptyAirdrops();
  for (let i = airdropBeacons.length - 1; i >= 0; i--) {
    airdropBeacons[i].life -= dt;
    if (airdropBeacons[i].life <= 0) {
      worldGroup.remove(airdropBeacons[i].group);
      airdropBeacons.splice(i, 1);
    }
  }

  // Trigger Rescue Helicopter automatically if starting directly on Day 30 (e.g. ?day=30)
  if (dayNum >= RUN_LENGTH_DAYS && hour >= 6 && rescueChopper.state === 'waiting') {
    triggerRescueHelicopterArrival();
  }

  if (rescueChopper.group) {
    if (rescueChopper.mainRotor) rescueChopper.mainRotor.rotation.y += dt * 18;
    if (rescueChopper.tailRotor) rescueChopper.tailRotor.rotation.x += dt * 24;

    if (rescueChopper.state === 'descending') {
      rescueChopper.alt = Math.max(0.08, rescueChopper.alt - dt * 5.2);
      rescueChopper.group.position.y = rescueChopper.alt;
      if (rescueChopper.alt <= 0.1) {
        rescueChopper.state = 'landed';
        rescueChopper.landedAtGameSec = dayNum * 86400 + hour * 3600;
        logEvent('🚁 Rescue Helicopter has TOUCHED DOWN at Downtown Park LZ! Boarding now!', 'flare');
        reportDirectorEvent('helicopter', 96, {
          targetPos: rescueChopper.pos,
          holdSec: 4.5,
          captionTitle: '🚁 CHOPPER TOUCHED DOWN',
          captionSub: 'Downtown Park LZ — boarding until 18:00!'
        });
      }
    } else if (rescueChopper.state === 'landed') {
      // Check if any alive un-extracted survivor reaches the chopper LZ!
      for (const s of survivors) {
        if (s.dead || s.extracted) continue;
        const d = Math.hypot(s.x - rescueChopper.pos.x, s.z - rescueChopper.pos.z);
        if (d <= 5.5) {
          s.extracted = true;
          setSurvivorAction(s, null, ACTION_PRIORITY.REFLEX, 'extracted', { clearQueue: true });
          if (s.rig?.root) s.rig.root.visible = false;
          rescueChopper.boardedNames.push(s.name);
          logEvent(`🚁 ${s.name} BOARDED THE RESCUE HELICOPTER!`, 'build');
          playSound('upgrade');
          reportDirectorEvent('helicopter', 99, {
            targetPos: rescueChopper.pos,
            holdSec: 3.6,
            captionTitle: `🚁 ${s.name} BOARDED!`,
            captionSub: `${rescueChopper.boardedNames.length} survivor(s) aboard the Rescue Chopper!`
          });
        }
      }

      const aliveRemaining = survivors.filter((s) => !s.dead && !s.extracted);
      if (aliveRemaining.length === 0 || hour >= 18.0 || dayNum > RUN_LENGTH_DAYS) {
        rescueChopper.state = 'departing';
        rescueChopper.departTimer = 3.8;
        if (rescueChopper.beaconMesh) rescueChopper.beaconMesh.visible = false;
        logEvent(`🚁 Rescue Helicopter LIFTING OFF with ${rescueChopper.boardedNames.length} survivor(s)!`, 'flare');
        playSound('flare');
        reportDirectorEvent('helicopter', 99, {
          targetPos: rescueChopper.pos,
          holdSec: 4.2,
          captionTitle: '🚁 CHOPPER DEPARTING!',
          captionSub: `Lifting off with ${rescueChopper.boardedNames.length} survivor(s)!`
        });
      }
    } else if (rescueChopper.state === 'departing') {
      rescueChopper.alt += dt * 7.5;
      rescueChopper.group.position.y = rescueChopper.alt;
      rescueChopper.departTimer -= dt;
      if (rescueChopper.departTimer <= 0) {
        rescueChopper.state = 'departed';
      }
    }
  }
}

export { RESCUE_LZ_TILE, checkRandomDayEvent, findActiveAirdropByQuery, getActiveAirdrops, getActiveEventSummary, getRescueChopperState, pruneEmptyAirdrops, updateEvents };
