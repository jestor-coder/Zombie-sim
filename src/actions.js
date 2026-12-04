import { MAP_SIZE, clamp, pick, tileToWorld, worldToTile } from './config.js';
import { playSound } from './engine.js';
import { DISTRICTS, POLICE_ARMOURY_DOOR, buildings, doors } from './world.js';
import { ITEM_META, supplies } from './supplies.js';
import { ARMOR_TIERS, baseBlueprints, baseCrateTile, baseWorkbench, findPath, getAdjacentWalkableTile, hasResources, homeBase, isWalkable, lockedDoorGrid, structures } from './base.js';
import { findBestAvailableBed, findNearestSupply, findNearestZombie, hurtSurvivor, survivors } from './survivors.js';
import { WEAPONS, getBestAvailableWeapon, syncSurvivorWeaponVisual } from './weapons.js';
import { logEvent } from './ui.js';
import { reportDirectorEvent } from './cinematics.js';
import { showSpeechBubble } from './bubbles.js';
import { addDiaryEntry, markPlaceLooted, recordHeardSpeech, recordMemoryEvent, setSurvivorOpinion } from './memory.js';
import { emitNoise } from './noise.js';
import { cureInfectionWithAntibiotics, inspectSurvivorForInfection } from './infection.js';

// === FREE_VERB_ACTIONS ===
// Supported verbs:
// move_to, say, shout, pick_up, drop, give, steal, use, eat, drink, heal, equip,
// craft, build, repair, barricade, attack, shoot, flee, hide, sleep, follow,
// trade, search, break_in, inspect, set_plan, write_diary, set_opinion, wait
// Physics checks ONLY (range, ammo, items exist, path possible) — never morals!

function findSurvivorByName(name, excludeId = -1) {
  if (!name) return null;
  const low = String(name).trim().toLowerCase();
  return survivors.find((x) => !x.dead && x.id !== excludeId && x.name.toLowerCase().includes(low)) || null;
}

function findBuildingByQuery(placeStr) {
  if (!placeStr) return null;
  const low = String(placeStr).trim().toLowerCase();
  if (low === 'base' || low === 'home' || low === 'home base') return homeBase || buildings[0];
  let match = buildings.find((b) => b.name.toLowerCase().includes(low) || b.type.toLowerCase().includes(low));
  if (match) return match;
  // Match district name -> pick first building in that district
  const d = DISTRICTS.find((dt) => dt.id.includes(low) || dt.name.toLowerCase().includes(low));
  if (d) {
    match = buildings.find((b) => b.district === d.id);
    if (match) return match;
  }
  return null;
}

function deliverSpeech(speaker, text, isShout, targetName, onHeardInterruptFn) {
  const clean = String(text || '').trim().slice(0, 96);
  if (!clean) return;
  showSpeechBubble(speaker, clean, isShout);
  recordMemoryEvent(speaker, `${isShout ? 'Shouted' : 'Said'}: "${clean}"`);
  logEvent(`${speaker.name}${isShout ? ' SHOUTED' : ''}: "${clean}"`);

  const radius = isShout ? 28 : 14;
  if (isShout) emitNoise(speaker.x, speaker.z, 'shout', 22, `${speaker.name} shouting`, false, speaker.id);

  let listenerObj = null;
  for (const other of survivors) {
    if (other.dead || other.id === speaker.id) continue;
    const dist = Math.hypot(other.x - speaker.x, other.z - speaker.z);
    if (dist <= radius) {
      recordHeardSpeech(other, speaker.name, clean);
      if (!listenerObj || (targetName && other.name.toLowerCase().includes(String(targetName).toLowerCase()))) {
        listenerObj = other;
      }
      if (onHeardInterruptFn) onHeardInterruptFn(other, `${speaker.name} spoke to you`);
    }
  }
  // Story Director treats a conversation as a two-shot cinematic event!
  if (listenerObj) {
    reportDirectorEvent('conversation', 68, {
      subject: speaker,
      other: listenerObj,
      captionTitle: `${speaker.name} → ${listenerObj.name}`,
      captionSub: `"${clean.slice(0, 64)}"`
    });
  }
}

// Executes an instantaneous verb immediately OR returns a physical sim action object for assignActionPath()!
function executeVerbAction(s, verbObj, worldState, onHeardInterruptFn) {
  if (!verbObj || typeof verbObj.verb !== 'string') return { status: 'invalid', reason: 'Missing verb' };
  const verb = verbObj.verb.trim().toLowerCase();
  const args = verbObj.args || {};

  // --- Instant mental / social verbs (complete immediately, no travel needed) ---
  if (verb === 'say' || verb === 'shout') {
    const text = args.text || args.message || args.msg;
    if (!text) return { status: 'invalid', reason: `${verb} needs text` };
    deliverSpeech(s, text, verb === 'shout', args.to, onHeardInterruptFn);
    return { status: 'done' };
  }
  if (verb === 'set_plan') {
    const plan = String(args.text || args.plan || '').trim().slice(0, 120);
    if (plan && s.memory) s.memory.plan = plan;
    return { status: 'done' };
  }
  if (verb === 'write_diary') {
    const txt = String(args.text || args.entry || '').trim();
    if (!txt) return { status: 'invalid', reason: 'write_diary needs text' };
    addDiaryEntry(s, worldState.dayCount, txt);
    return { status: 'done' };
  }
  if (verb === 'set_opinion') {
    const who = args.survivor || args.target || args.name;
    const txt = args.text || args.opinion;
    if (!who || !txt) return { status: 'invalid', reason: 'set_opinion needs survivor and text' };
    setSurvivorOpinion(s, who, { text: txt, mood: args.mood });
    return { status: 'done' };
  }
  if (verb === 'wait') {
    s.idleTimer = 1.6;
    return { status: 'done' };
  }

  // --- Instant inventory / self-action verbs (physics checked) ---
  if (verb === 'drop') {
    const item = String(args.item || '').toLowerCase();
    if (!item || !(s.inventory[item] > 0)) return { status: 'invalid', reason: `You do not have ${item} to drop` };
    s.inventory[item]--;
    recordMemoryEvent(s, `Dropped ${item}`);
    return { status: 'done' };
  }
  if (verb === 'give' || verb === 'trade') {
    const item = String(args.item || args.offer || '').toLowerCase();
    const target = findSurvivorByName(args.to || args.with || args.survivor, s.id);
    if (!target) return { status: 'invalid', reason: 'Target survivor not found' };
    if (Math.hypot(target.x - s.x, target.z - s.z) > 4.5) return { status: 'invalid', reason: `${target.name} is too far away (>4.5m)` };
    if (!item || !(s.inventory[item] > 0)) return { status: 'invalid', reason: `You do not have ${item}` };
    s.inventory[item]--;
    target.inventory[item] = (target.inventory[item] || 0) + 1;
    recordMemoryEvent(s, `Gave ${item} to ${target.name}`);
    recordMemoryEvent(target, `${s.name} gave you ${item}`);
    logEvent(`${s.name} gave ${ITEM_META[item]?.label || item} to ${target.name}.`, 'loot');
    playSound('loot');
    return { status: 'done' };
  }
  if (verb === 'steal') {
    // Allowed! Physics only: must be close and target must hold item.
    const item = String(args.item || '').toLowerCase();
    const victim = findSurvivorByName(args.from || args.target || args.survivor, s.id);
    if (!victim) return { status: 'invalid', reason: 'Target survivor not found' };
    if (Math.hypot(victim.x - s.x, victim.z - s.z) > 3.2) return { status: 'invalid', reason: `${victim.name} is too far away to steal from` };
    let stolenKey = item;
    if (!stolenKey || !(victim.inventory[stolenKey] > 0)) {
      stolenKey = Object.keys(victim.inventory).find((k) => victim.inventory[k] > 0) || '';
    }
    if (!stolenKey) return { status: 'invalid', reason: `${victim.name} has nothing to steal` };
    victim.inventory[stolenKey]--;
    s.inventory[stolenKey] = (s.inventory[stolenKey] || 0) + 1;
    recordMemoryEvent(s, `Stole ${stolenKey} from ${victim.name}`);
    if (!victim.sleepingBed) {
      recordMemoryEvent(victim, `${s.name} STOLE my ${stolenKey}!`);
      setSurvivorOpinion(victim, s.name, { text: `Stole my ${stolenKey}!`, mood: 'grudge' });
      if (onHeardInterruptFn) onHeardInterruptFn(victim, `${s.name} stole your ${stolenKey}!`);
    }
    logEvent(`${s.name} STOLE ${ITEM_META[stolenKey]?.label || stolenKey} from ${victim.name}!`, 'warn');
    reportDirectorEvent('dispute', 90, { subject: s, other: victim, captionTitle: 'THEFT!', captionSub: `${s.name} stole ${stolenKey} from ${victim.name}!` });
    return { status: 'done' };
  }
  if (verb === 'inspect') {
    const target = findSurvivorByName(args.survivor || args.target, s.id);
    if (!target) return { status: 'invalid', reason: 'Target survivor not found to inspect' };
    const result = inspectSurvivorForInfection(s, target);
    recordMemoryEvent(s, result);
    if (result.includes('INFECTED')) {
      setSurvivorOpinion(s, target.name, { text: 'Bitten & infected!', mood: 'fear' });
    }
    return { status: 'done' };
  }
  if (verb === 'use') {
    const item = String(args.item || '').toLowerCase();
    if (item === 'antibiotics') {
      if (cureInfectionWithAntibiotics(s)) {
        recordMemoryEvent(s, 'Took antibiotics and cured infection!');
        return { status: 'done' };
      }
      return { status: 'invalid', reason: 'No antibiotics in bag' };
    }
    if (item === 'medkit' || item === 'bandage') {
      if ((s.inventory[item] || 0) <= 0) return { status: 'invalid', reason: `No ${item} in bag` };
      return { status: 'action', action: { type: 'eat', target: { item } } };
    }
    if (item === 'food') return (s.inventory.food > 0) ? { status: 'action', action: { type: 'eat', target: { item: 'food' } } } : { status: 'invalid', reason: 'No food in bag' };
    if (item === 'water') return (s.inventory.water > 0) ? { status: 'action', action: { type: 'drink', target: { item: 'water' } } } : { status: 'invalid', reason: 'No water in bag' };
    return { status: 'invalid', reason: `Cannot use ${item}` };
  }
  if (verb === 'eat') {
    if (s.inventory.food > 0) return { status: 'action', action: { type: 'eat', target: { item: 'food' } } };
    return { status: 'invalid', reason: 'No food in bag' };
  }
  if (verb === 'drink') {
    if (s.inventory.water > 0) return { status: 'action', action: { type: 'drink', target: { item: 'water' } } };
    return { status: 'invalid', reason: 'No water in bag' };
  }
  if (verb === 'heal') {
    const who = String(args.target || args.who || 'self').toLowerCase();
    if (who === 'self' || who === s.name.toLowerCase()) {
      if (s.inventory.antibiotics > 0 && s.infected) {
        cureInfectionWithAntibiotics(s);
        return { status: 'done' };
      }
      if (s.inventory.medkit > 0) return { status: 'action', action: { type: 'eat', target: { item: 'medkit' } } };
      if (s.inventory.bandage > 0) return { status: 'action', action: { type: 'eat', target: { item: 'bandage' } } };
      return { status: 'invalid', reason: 'No medkit or bandage to heal self' };
    }
    const patient = findSurvivorByName(who, s.id);
    if (!patient) return { status: 'invalid', reason: 'Patient not found' };
    if ((s.inventory.medkit || 0) <= 0) return { status: 'invalid', reason: 'Need a medkit to heal teammate' };
    const pt = worldToTile(patient.x, patient.z);
    return { status: 'action', action: { type: 'goto', target: { tx: pt.tx, tz: pt.tz, buildingId: -1, healTargetId: patient.id, label: patient.name } } };
  }
  if (verb === 'equip') {
    const item = String(args.item || '').toLowerCase();
    if (WEAPONS[item] && s.weapons && s.weapons.includes(item)) {
      s.equippedWeapon = item;
      syncSurvivorWeaponVisual(s);
      recordMemoryEvent(s, `Equipped ${WEAPONS[item].name}`);
      return { status: 'done' };
    }
    if (s.pendingEquipArmorTier > s.armorTier) {
      return { status: 'action', action: { type: 'equip', target: { tier: s.pendingEquipArmorTier } } };
    }
    return { status: 'invalid', reason: `Cannot equip ${item} (not owned)` };
  }

  // --- Combat & PvP (physics only — attacking other survivors IS allowed!) ---
  if (verb === 'attack' || verb === 'shoot') {
    const targetName = String(args.target || 'zombie').toLowerCase();
    const otherSurv = findSurvivorByName(targetName, s.id);
    if (otherSurv) {
      const dist = Math.hypot(otherSurv.x - s.x, otherSurv.z - s.z);
      if (dist > 14) return { status: 'invalid', reason: `${otherSurv.name} is too far to attack` };
      const bestW = getBestAvailableWeapon(s, dist);
      const wDef = WEAPONS[bestW] || WEAPONS.fists;
      if (wDef.kind === 'melee' && dist > 2.4) return { status: 'invalid', reason: `Too far for melee attack on ${otherSurv.name}` };
      hurtSurvivor(otherSurv, wDef.kind === 'gun' ? 28 : 16, `an attack by ${s.name}`);
      recordMemoryEvent(s, `Attacked ${otherSurv.name} with ${wDef.name}!`);
      recordMemoryEvent(otherSurv, `${s.name} ATTACKED ME with ${wDef.name}!`);
      setSurvivorOpinion(otherSurv, s.name, { text: 'Tried to kill me!', mood: 'grudge' });
      emitNoise(s.x, s.z, wDef.kind === 'gun' ? wDef.id : 'melee', wDef.noise, `${s.name} attacking ${otherSurv.name}`, false, s.id);
      logEvent(`CONFLICT: ${s.name} attacked ${otherSurv.name} with ${wDef.name}!`, 'warn');
      reportDirectorEvent('dispute', 96, { subject: s, other: otherSurv, captionTitle: 'BETRAYAL!', captionSub: `${s.name} attacked ${otherSurv.name}!` });
      if (onHeardInterruptFn) onHeardInterruptFn(otherSurv, `${s.name} attacked you!`);
      return { status: 'done' };
    }
    const nz = findNearestZombie(s.x, s.z, 24, true);
    if (!nz) return { status: 'invalid', reason: 'No zombie in line of sight' };
    return { status: 'action', action: { type: 'shoot', target: nz.zombie } };
  }

  // --- Movement & world-interaction verbs ---
  if (verb === 'move_to' || verb === 'search') {
    const place = args.place || args.building || args.to || args.survivor;
    if (typeof args.x === 'number' && typeof args.z === 'number') {
      const tx = clamp(Math.round(args.x), 2, MAP_SIZE - 3);
      const tz = clamp(Math.round(args.z), 2, MAP_SIZE - 3);
      if (!isWalkable(tx, tz, false)) return { status: 'invalid', reason: `Tile (${tx},${tz}) is blocked` };
      return { status: 'action', action: { type: 'goto', target: { tx, tz, buildingId: -1, label: `(${tx},${tz})` } } };
    }
    const other = findSurvivorByName(place, s.id);
    if (other) {
      const ot = worldToTile(other.x, other.z);
      const adj = getAdjacentWalkableTile(ot.tx, ot.tz, worldToTile(s.x, s.z).tx, worldToTile(s.x, s.z).tz, false) || ot;
      return { status: 'action', action: { type: 'goto', target: { tx: adj.tx, tz: adj.tz, buildingId: -1, label: other.name } } };
    }
    const b = findBuildingByQuery(place);
    if (!b) return { status: 'invalid', reason: `Unknown place "${place}"` };
    if (verb === 'search') {
      const itemInB = supplies.find((it) => !it.taken && it.buildingId === b.id && (it.reservedBy === -1 || it.reservedBy === s.id));
      if (itemInB) return { status: 'action', action: { type: 'loot', target: itemInB } };
      // No un-taken supplies left -> mark building looted so AI stops repeating searches!
      markPlaceLooted(s, b.name, worldState.dayCount);
      return { status: 'invalid', reason: `${b.name} has nothing left (marked looted day ${worldState.dayCount})` };
    }
    const dest = pick(b.interiorTiles) || b.centerTile;
    return { status: 'action', action: { type: 'goto', target: { tx: dest.tx, tz: dest.tz, buildingId: b.id, label: b.name } } };
  }
  if (verb === 'follow') {
    const other = findSurvivorByName(args.survivor || args.target, s.id);
    if (!other) return { status: 'invalid', reason: 'Survivor to follow not found' };
    const ot = worldToTile(other.x, other.z);
    const adj = getAdjacentWalkableTile(ot.tx, ot.tz, worldToTile(s.x, s.z).tx, worldToTile(s.x, s.z).tz, false) || ot;
    return { status: 'action', action: { type: 'goto', target: { tx: adj.tx, tz: adj.tz, buildingId: -1, label: `follow ${other.name}` } } };
  }
  if (verb === 'pick_up') {
    const want = String(args.item || '').toLowerCase();
    const list = want && ITEM_META[want] ? [want] : Object.keys(ITEM_META);
    const itm = findNearestSupply(s, list, []);
    if (!itm) return { status: 'invalid', reason: `No ${want || 'item'} available nearby` };
    return { status: 'action', action: { type: 'loot', target: itm } };
  }
  if (verb === 'break_in') {
    const ldr = doors.find((d) => d.locked && (!args.door || (d.lockLabel || '').toLowerCase().includes(String(args.door).toLowerCase()))) || POLICE_ARMOURY_DOOR;
    if (!ldr || !ldr.locked) return { status: 'invalid', reason: 'No locked door left to break into' };
    return { status: 'action', action: { type: 'break_in', target: ldr } };
  }
  if (verb === 'flee' || verb === 'hide') {
    const b = findBuildingByQuery(args.where) || homeBase || buildings[0];
    const dest = pick(b.interiorTiles) || b.centerTile;
    return { status: 'action', action: { type: 'hide', target: { tx: dest.tx, tz: dest.tz, buildingId: b.id } } };
  }
  if (verb === 'sleep') {
    const bed = findBestAvailableBed(s);
    if (!bed) return { status: 'invalid', reason: 'No free bed available' };
    return { status: 'action', action: { type: 'sleep', target: bed } };
  }
  if (verb === 'build') {
    const wantType = String(args.type || '').toLowerCase();
    const bp = baseBlueprints.find((x) => {
      const exists = structures.some((st) => st.hp > 0 && st.tx === x.tx && st.tz === x.tz && st.type === x.structureType);
      if (exists) return false;
      return !wantType || x.structureType.includes(wantType);
    });
    if (!bp) return { status: 'invalid', reason: `No blueprint slot for "${wantType || 'structure'}"` };
    if (!hasResources(s, bp.cost)) return { status: 'invalid', reason: `Missing materials to build ${bp.label}` };
    return { status: 'action', action: { type: 'build', target: { ...bp } } };
  }
  if (verb === 'repair') {
    const dmg = structures.find((st) => st.hp > 0 && st.hp < st.maxHp * 0.9);
    if (!dmg) return { status: 'invalid', reason: 'No damaged structures to repair' };
    if (!hasResources(s, { wood: 1 })) return { status: 'invalid', reason: 'Need 1 wood to repair' };
    return { status: 'action', action: { type: 'repair', target: { structureId: dmg.id, buildingId: homeBase ? homeBase.id : -1 } } };
  }
  if (verb === 'barricade') {
    if (!homeBase || (s.inventory.wood || 0) <= 0) return { status: 'invalid', reason: 'Need wood and a home base to barricade' };
    const dr = homeBase.doors.find((d) => !d.barricade || d.barricade.hp < d.barricade.maxHp);
    if (!dr) return { status: 'invalid', reason: 'All base doors already barricaded' };
    return { status: 'action', action: { type: 'barricade', target: { kind: 'door', obj: dr } } };
  }
  if (verb === 'craft') {
    if (!baseWorkbench || baseWorkbench.hp <= 0) return { status: 'invalid', reason: 'Build a Base Workbench first' };
    const want = String(args.item || 'armor').toLowerCase();
    if (want.includes('weapon') && s.inventory.tools > 0 && s.weaponLevel < 3) {
      return { status: 'action', action: { type: 'craft', target: { item: 'weapon', tx: baseWorkbench.tx, tz: baseWorkbench.tz, buildingId: homeBase.id } } };
    }
    const nextTier = Math.min(3, s.armorTier + 1);
    const rec = ARMOR_TIERS[nextTier];
    if (rec && hasResources(s, rec.cost)) {
      return { status: 'action', action: { type: 'craft', target: { item: `armor_t${nextTier}`, tier: nextTier, tx: baseWorkbench.tx, tz: baseWorkbench.tz, buildingId: homeBase.id } } };
    }
    return { status: 'invalid', reason: `Missing materials to craft ${want}` };
  }

  return { status: 'invalid', reason: `Unknown verb "${verb}"` };
}

export { deliverSpeech, executeVerbAction };
