import * as THREE from 'three';
import { pick, randInt, rng, tileToWorld } from './config.js';
import { playSound, scene } from './engine.js';
import { worldGroup } from './world.js';
import { spawnSupplyDropAt } from './supplies.js';
import { spawnStrangerSurvivor, survivors } from './survivors.js';
import { spawnZombieAtWorld } from './zombies.js';
import { logEvent } from './ui.js';
import { reportDirectorEvent } from './cinematics.js';
import { recordMemoryEvent } from './memory.js';
import { emitNoise } from './noise.js';

// === RANDOM_WORLD_EVENTS === (One random event every 2-4 days to shake things up!)
let nextEventDay = randInt(2, 4);
let activeEventSummary = '';
const airdropBeacons = [];

function getActiveEventSummary() {
  return activeEventSummary;
}

function broadcastEventToAllSurvivors(summary) {
  activeEventSummary = summary;
  for (const s of survivors) {
    if (!s.dead) recordMemoryEvent(s, `WORLD EVENT: ${summary}`);
  }
}

function triggerSupplyAirdrop() {
  const dropSpots = [
    { tx: 78, tz: 92, label: 'Main Avenue South' },
    { tx: 96, tz: 103, label: 'Downtown Park' },
    { tx: 44, tz: 88, label: 'West Road near Police Station' },
    { tx: 78, tz: 62, label: 'Downtown Intersection' }
  ];
  const spot = pick(dropSpots);
  const pos = tileToWorld(spot.tx, spot.tz);

  // Visible military airdrop crate + glowing orange smoke flare beacon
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

  // Spawn rich loot around the airdrop!
  spawnSupplyDropAt(spot.tx, spot.tz, 'food', 'Supply Airdrop');
  spawnSupplyDropAt(spot.tx + 1, spot.tz, 'antibiotics', 'Supply Airdrop');
  spawnSupplyDropAt(spot.tx - 1, spot.tz, 'ammo_rifle', 'Supply Airdrop');
  spawnSupplyDropAt(spot.tx, spot.tz + 1, rng() < 0.5 ? 'shotgun' : 'rifle', 'Supply Airdrop');

  emitNoise(pos.x, pos.z, 'airdrop', 55, `loud supply airdrop at ${spot.label}`);
  playSound('flare');
  const msg = `Supply Airdrop landed at ${spot.label} (tile ${spot.tx},${spot.tz}) — loud crash attracting zombies!`;
  broadcastEventToAllSurvivors(msg);
  logEvent(`EVENT: ${msg}`, 'flare');
  reportDirectorEvent('build_done', 86, { targetPos: pos, captionTitle: 'SUPPLY AIRDROP', captionSub: `Crate landed at ${spot.label} — loud!` });
}

function triggerRadioMessage() {
  const hints = [
    'Emergency Radio: "St. Jude Hospital NW lab still holds ANTIBIOTICS — the only cure for bites!"',
    'Military Radio: "Fort Echo Army Base in the far NE has rifles, shotguns & military armour — heavy soldier horde!"',
    'Police Dispatch: "Precinct armoury near Maple Suburb still sealed — pistols & vests inside."'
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
  const msg = `A stranger named ${stranger.name} arrived near Maple Suburb asking to join the group!`;
  broadcastEventToAllSurvivors(msg);
  logEvent(`EVENT: ${msg}`, 'loot');
  playSound('upgrade');
  reportDirectorEvent('social_chat', 84, { subject: stranger, captionTitle: 'STRANGER ARRIVES', captionSub: `${stranger.name} enters town asking to join!` });
}

function triggerHordeMigration() {
  const startTx = rng() < 0.5 ? 10 : 148;
  const startTz = 78;
  let spawned = 0;
  for (let i = 0; i < 11; i++) {
    const pos = tileToWorld(startTx + randInt(-3, 3), startTz + randInt(-4, 4));
    const z = spawnZombieAtWorld(pos.x, pos.z, i % 4 === 0 ? 'brute' : 'fast');
    if (z) spawned++;
  }
  const dirStr = startTx < 50 ? 'west' : 'east';
  const msg = `Horde Migration: ${spawned} roaming zombies are marching through town from the ${dirStr}!`;
  broadcastEventToAllSurvivors(msg);
  logEvent(`EVENT: ${msg}`, 'warn');
  playSound('groan');
  const centerPos = tileToWorld(startTx < 50 ? 28 : 132, 78);
  reportDirectorEvent('horde_wall', 88, { targetPos: centerPos, captionTitle: 'HORDE MIGRATION', captionSub: `${spawned} zombies sweeping through town!` });
}

function checkRandomDayEvent(dayNum) {
  if (dayNum < nextEventDay) return;
  nextEventDay = dayNum + randInt(2, 4);
  const roll = randInt(0, 3);
  if (roll === 0) triggerSupplyAirdrop();
  else if (roll === 1) triggerRadioMessage();
  else if (roll === 2) triggerStrangerArrives();
  else triggerHordeMigration();
}

function updateEvents(dt) {
  for (let i = airdropBeacons.length - 1; i >= 0; i--) {
    airdropBeacons[i].life -= dt;
    if (airdropBeacons[i].life <= 0) {
      worldGroup.remove(airdropBeacons[i].group);
      airdropBeacons.splice(i, 1);
    }
  }
}

export { checkRandomDayEvent, getActiveEventSummary, updateEvents };
