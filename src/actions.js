import { MAP_SIZE, clamp, pick, tileToWorld, worldToTile } from './config.js';
import { playSound } from './engine.js';
import { DISTRICTS, POLICE_ARMOURY_DOOR, buildings, doors, farmWaterPumpTile } from './world.js';
import { ITEM_META, supplies } from './supplies.js';
import { ARMOR_TIERS, baseBlueprints, baseWorkbench, getAdjacentWalkableTile, hasLineOfSight, hasResources, homeBase, isWalkable, structures } from './base.js';
import { findBestAvailableBed, findNearestSupply, findNearestZombie, hurtSurvivor, survivors } from './survivors.js';
import { WEAPONS, getBestAvailableWeapon, syncSurvivorWeaponVisual } from './weapons.js';
import { logEvent } from './ui.js';
import { reportDirectorEvent } from './cinematics.js';
import { showSpeechBubble } from './bubbles.js';
import { addDiaryEntry, markPlaceLooted, recordHeardSpeech, recordMemoryEvent, recordPermanentMemory, recordWitnessedCrime, setSurvivorOpinion } from './memory.js';
import { emitNoise } from './noise.js';
import { cureInfectionWithAntibiotics, inspectSurvivorForInfection } from './infection.js';

// === FREE_VERB_ACTIONS ===
// Physics checks ONLY — never morals! Betrayal, stealing, lying, refusing help, teaming up against someone, and PvP attacks are all allowed.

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
  const d = DISTRICTS.find((dt) => dt.id.includes(low) || dt.name.toLowerCase().includes(low));
  if (d) {
    match = buildings.find((b) => b.district === d.id);
    if (match) return match;
  }
  return null;
}

// === PROXIMITY_SPEECH === (say = 10m local area, shout = 28m wide circle + 25m loud noise; matches actual addressee!)
function deliverSpeech(speaker, text, isShout, targetName, onHeardInterruptFn) {
  const clean = String(text || '').trim().slice(0, 96);
  if (!clean) return;
  showSpeechBubble(speaker, clean, isShout);
  recordMemoryEvent(speaker, `${isShout ? 'Shouted' : 'Said'}: "${clean}"`);
  logEvent(`${speaker.name}${isShout ? ' SHOUTED' : ''}: "${clean}"`);

  const radius = isShout ? 28 : 10.5;
  if (isShout) emitNoise(speaker.x, speaker.z, 'shout', 25, `${speaker.name} shouting`, false, speaker.id);

  // Detect explicit addressee by args.to OR by name mentioned in the spoken text!
  const textLow = clean.toLowerCase();
  const explicitTarget = findSurvivorByName(targetName, speaker.id)
    || survivors.find((o) => !o.dead && o.id !== speaker.id && textLow.includes(o.name.toLowerCase()))
    || null;

  let listenerObj = null;
  let closestD = Infinity;
  for (const other of survivors) {
    if (other.dead || other.id === speaker.id) continue;
    const dist = Math.hypot(other.x - speaker.x, other.z - speaker.z);
    if (dist <= radius) {
      recordHeardSpeech(other, speaker.name, clean);
      // Pin accusations/warnings about betrayals or bites into listener's memory so rumors stick!
      if (/betray|stole|thief|bitten|infected|kill|team up|don't trust|dont trust|exile/.test(textLow)) {
        recordMemoryEvent(other, `${speaker.name} warned: "${clean}"`);
      }
      if (explicitTarget && other.id === explicitTarget.id) {
        listenerObj = other;
      } else if (!listenerObj && dist < closestD) {
        closestD = dist;
        listenerObj = other;
      }
      // Interrupt direct addressee (or anyone hearing a shout) for natural back-and-forth conversation!
      const shouldReply = isShout || (explicitTarget && other.id === explicitTarget.id) || dist <= 7.5;
      if (shouldReply && onHeardInterruptFn) {
        onHeardInterruptFn(other, `${speaker.name} ${isShout ? 'shouted' : 'said to you'}: "${clean.slice(0, 50)}"`);
      }
    }
  }

  // Story Director frames the speaker & actual addressee cleanly in a two-shot!
  if (listenerObj) {
    reportDirectorEvent('conversation', 68, {
      subject: speaker,
      other: listenerObj,
      captionTitle: `${speaker.name} → ${listenerObj.name}`,
      captionSub: `"${clean.slice(0, 64)}"`
    });
  }
}

// Executes close-range targeted verbs once survivor is standing next to the target!
function runCloseRangeVerbNow(s, verb, target, args, worldState, onHeardInterruptFn) {
  if (!target || target.dead) return { status: 'invalid', reason: 'Target survivor is no longer alive' };
  const dayNum = worldState.dayCount || 1;

  if (verb === 'inspect') {
    const result = inspectSurvivorForInfection(s, target);
    recordMemoryEvent(s, result);
    if (result.includes('INFECTED')) {
      recordPermanentMemory(s, `Inspected ${target.name} and CONFIRMED they are INFECTED!`, dayNum);
      setSurvivorOpinion(s, target.name, { text: 'Confirmed infected!', mood: 'fear' });
    }
    if (onHeardInterruptFn) onHeardInterruptFn(target, `${s.name} checked you for bite marks!`);
    reportDirectorEvent('conversation', 74, { subject: s, other: target, captionTitle: `${s.name} INSPECTS ${target.name}`, captionSub: result.slice(0, 64) });
    return { status: 'done' };
  }

  if (verb === 'give' || verb === 'trade') {
    const item = String(args.item || args.offer || '').toLowerCase();
    if (!item || !(s.inventory[item] > 0)) return { status: 'invalid', reason: `You do not have ${item}` };
    s.inventory[item]--;
    target.inventory[item] = (target.inventory[item] || 0) + 1;
    recordPermanentMemory(s, `Shared ${item} with ${target.name}.`, dayNum);
    recordPermanentMemory(target, `${s.name} gave me ${item} when I needed it!`, dayNum);
    setSurvivorOpinion(target, s.name, { text: `Shared ${item} with me`, mood: 'trust' });
    logEvent(`${s.name} gave ${ITEM_META[item]?.label || item} to ${target.name}.`, 'loot');
    playSound('loot');
    return { status: 'done' };
  }

  if (verb === 'steal') {
    const item = String(args.item || '').toLowerCase();
    let stolenKey = item;
    if (!stolenKey || !(target.inventory[stolenKey] > 0)) {
      stolenKey = Object.keys(target.inventory).find((k) => target.inventory[k] > 0) || '';
    }
    if (!stolenKey) return { status: 'invalid', reason: `${target.name} has nothing to steal` };
    target.inventory[stolenKey]--;
    s.inventory[stolenKey] = (s.inventory[stolenKey] || 0) + 1;
    recordPermanentMemory(s, `Stole ${stolenKey} from ${target.name}.`, dayNum);
    if (!target.sleepingBed) {
      recordPermanentMemory(target, `BETRAYAL: ${s.name} STOLE my ${stolenKey}!`, dayNum);
      setSurvivorOpinion(target, s.name, { text: `Betrayed me & stole my ${stolenKey}!`, mood: 'grudge' });
      if (onHeardInterruptFn) onHeardInterruptFn(target, `${s.name} just STOLE your ${stolenKey}!`);
    }
    recordWitnessedCrime(s, target, `stole ${stolenKey} from`, survivors, dayNum, hasLineOfSight);
    logEvent(`BETRAYAL: ${s.name} STOLE ${ITEM_META[stolenKey]?.label || stolenKey} from ${target.name}!`, 'warn');
    reportDirectorEvent('dispute', 92, { subject: s, other: target, captionTitle: 'BETRAYAL · THEFT!', captionSub: `${s.name} stole ${stolenKey} from ${target.name}!` });
    return { status: 'done' };
  }

  if (verb === 'attack' || verb === 'shoot') {
    const dist = Math.hypot(target.x - s.x, target.z - s.z);
    const bestW = getBestAvailableWeapon(s, dist);
    const wDef = WEAPONS[bestW] || WEAPONS.fists;
    if (wDef.kind === 'melee' && dist > 3.0) return { status: 'invalid', reason: `Too far for melee attack on ${target.name}` };
    hurtSurvivor(target, wDef.kind === 'gun' ? 28 : 18, `an attack by ${s.name}`);
    recordPermanentMemory(s, `Attacked ${target.name} with ${wDef.name}!`, dayNum);
    recordPermanentMemory(target, `BETRAYAL: ${s.name} ATTACKED ME with ${wDef.name}!`, dayNum);
    setSurvivorOpinion(target, s.name, { text: 'Tried to kill me!', mood: 'grudge' });
    recordWitnessedCrime(s, target, `attacked`, survivors, dayNum, hasLineOfSight);
    emitNoise(s.x, s.z, wDef.kind === 'gun' ? wDef.id : 'melee', wDef.noise, `${s.name} attacking ${target.name}`, false, s.id);
    logEvent(`CONFLICT: ${s.name} attacked ${target.name} with ${wDef.name}!`, 'warn');
    reportDirectorEvent('dispute', 96, { subject: s, other: target, captionTitle: 'BETRAYAL!', captionSub: `${s.name} attacked ${target.name}!` });
    if (onHeardInterruptFn) onHeardInterruptFn(target, `${s.name} attacked you!`);
    return { status: 'done' };
  }
  return { status: 'invalid', reason: `Unsupported close-range verb ${verb}` };
}

// Executes an instantaneous verb OR returns a physical sim action for assignActionPath()!
function executeVerbAction(s, verbObj, worldState, onHeardInterruptFn) {
  if (!verbObj || typeof verbObj.verb !== 'string') return { status: 'invalid', reason: 'Missing verb' };
  const verb = verbObj.verb.trim().toLowerCase();
  const args = verbObj.args || {};

  // --- Instant mental / social verbs ---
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

  // --- Targeted survivor verbs (walk right up to execute the AI's OWN chosen verb — inspect, steal, give, trade, or attack!) ---
  if (verb === 'inspect' || verb === 'give' || verb === 'trade' || verb === 'steal') {
    const targetName = args.survivor || args.target || args.to || args.with || args.from;
    const target = findSurvivorByName(targetName, s.id);
    if (!target) return { status: 'invalid', reason: `Survivor "${targetName || ''}" not found` };
    const dist = Math.hypot(target.x - s.x, target.z - s.z);
    if (dist <= 3.4) {
      return runCloseRangeVerbNow(s, verb, target, args, worldState, onHeardInterruptFn);
    }
    const ot = worldToTile(target.x, target.z);
    const adj = getAdjacentWalkableTile(ot.tx, ot.tz, worldToTile(s.x, s.z).tx, worldToTile(s.x, s.z).tz, false) || ot;
    return {
      status: 'action',
      action: { type: 'approach_verb', target: { tx: adj.tx, tz: adj.tz, verb, targetId: target.id, args, buildingId: -1 } }
    };
  }

  // --- Combat & PvP ---
  if (verb === 'attack' || verb === 'shoot') {
    const targetName = String(args.target || 'zombie').toLowerCase();
    const otherSurv = findSurvivorByName(targetName, s.id);
    if (otherSurv) {
      const dist = Math.hypot(otherSurv.x - s.x, otherSurv.z - s.z);
      const bestW = getBestAvailableWeapon(s, dist);
      const wDef = WEAPONS[bestW] || WEAPONS.fists;
      const inRange = wDef.kind === 'gun' ? dist <= 14 : dist <= 2.8;
      if (inRange) {
        return runCloseRangeVerbNow(s, verb, otherSurv, args, worldState, onHeardInterruptFn);
      }
      // Walk into range to carry out the betrayal/attack!
      const ot = worldToTile(otherSurv.x, otherSurv.z);
      const adj = getAdjacentWalkableTile(ot.tx, ot.tz, worldToTile(s.x, s.z).tx, worldToTile(s.x, s.z).tz, false) || ot;
      return {
        status: 'action',
        action: { type: 'approach_verb', target: { tx: adj.tx, tz: adj.tz, verb, targetId: otherSurv.id, args, buildingId: -1 } }
      };
    }
    const nz = findNearestZombie(s.x, s.z, 24, true);
    if (!nz) return { status: 'invalid', reason: 'No zombie in line of sight' };
    return { status: 'action', action: { type: 'shoot', target: nz.zombie } };
  }

  if (verb === 'drop') {
    const item = String(args.item || '').toLowerCase();
    if (!item || !(s.inventory[item] > 0)) return { status: 'invalid', reason: `You do not have ${item} to drop` };
    s.inventory[item]--;
    recordMemoryEvent(s, `Dropped ${item}`);
    return { status: 'done' };
  }
  if (verb === 'use') {
    const item = String(args.item || '').toLowerCase();
    if (item === 'antibiotics') {
      if (cureInfectionWithAntibiotics(s)) {
        recordPermanentMemory(s, 'Took antibiotics and cured my infection!', worldState.dayCount);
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
    return { status: 'invalid', reason: 'No food in bag — go to Grocery Store or Farm' };
  }
  if (verb === 'drink') {
    if (s.inventory.water > 0) return { status: 'action', action: { type: 'drink', target: { item: 'water' } } };
    // If out of water, automatically route to the Farm Water Pump!
    const pAdj = getAdjacentWalkableTile(farmWaterPumpTile.tx, farmWaterPumpTile.tz, worldToTile(s.x, s.z).tx, worldToTile(s.x, s.z).tz, false);
    if (pAdj) return { status: 'action', action: { type: 'drink_pump', target: { tx: pAdj.tx, tz: pAdj.tz, buildingId: -1 } } };
    return { status: 'invalid', reason: 'No water in bag — go to Grocery Store or Edgewater Farm Water Pump' };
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

  // --- Movement & world-interaction verbs ---
  if (verb === 'move_to' || verb === 'search') {
    const place = args.place || args.building || args.to || args.survivor;
    if (typeof place === 'string' && place.toLowerCase().includes('pump')) {
      const pAdj = getAdjacentWalkableTile(farmWaterPumpTile.tx, farmWaterPumpTile.tz, worldToTile(s.x, s.z).tx, worldToTile(s.x, s.z).tz, false);
      if (pAdj) return { status: 'action', action: { type: 'drink_pump', target: { tx: pAdj.tx, tz: pAdj.tz, buildingId: -1 } } };
    }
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

export { deliverSpeech, executeVerbAction, runCloseRangeVerbNow };
