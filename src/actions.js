import { MAP_SIZE, clamp, pick, tileToWorld, worldToTile } from './config.js';
import { playSound } from './engine.js';
import { DISTRICTS, POLICE_ARMOURY_DOOR, TILE_OBSTACLE, buildingGrid, buildings, doors, farmWaterPumpTile, mapGrid, treeSpots } from './world.js';
import { ITEM_META, supplies } from './supplies.js';
import { ARMOR_TIERS, baseBlueprints, baseCrateTile, baseStash, getAdjacentWalkableTile, hasLineOfSight, hasResources, homeBase, isWalkable, securedRoutes, structures } from './base.js';
import { findBestAvailableBed, findNearestZombie, hurtSurvivor, isItemBlacklisted, isTargetKeyBlacklisted, survivors } from './survivors.js';
import { WEAPONS, getBestAvailableWeapon, syncSurvivorWeaponVisual } from './weapons.js';
import { dayCount, timeOfDaySec } from './environment.js';
import { formatTimestamp, logEvent } from './ui.js';
import { formatSurvivorTag, reportDirectorEvent } from './cinematics.js';
import { showSpeechBubble } from './bubbles.js';
import { addDiaryEntry, isPlaceFullyLooted, markPlaceItemGone, markPlaceLooted, recordHeardSpeech, recordKnownPlace, recordMemoryEvent, recordPermanentMemory, recordWitnessedCrime, setSurvivorOpinion, shareDepletedMemory } from './memory.js';
import { emitNoise } from './noise.js';
import { clearWitnessSuspicion, cureInfectionWithAntibiotics, inspectSurvivorForInfection } from './infection.js';
import { RESCUE_LZ_TILE, findActiveAirdropByQuery, getActiveAirdrops, pruneEmptyAirdrops } from './events.js';

// === FREE_VERB_ACTIONS ===
// Physics checks ONLY — never morals! Betrayal, stealing, lying, hoarding, refusing help, teaming up, scouting, tree-chopping, and PvP are all allowed.

function findSurvivorByName(name, excludeId = -1) {
  if (!name) return null;
  const low = String(name).trim().toLowerCase();
  return survivors.find((x) => !x.dead && !x.extracted && x.id !== excludeId && x.name.toLowerCase().includes(low)) || null;
}

// === FIX_V0912_2_FAILURE_FEEDBACK & FIX_V0912_3_SURVIVAL_REFLEX === (Find local consumable in same building, or describe nearest sources!)
function findLocalConsumableAction(s, itemType, nowGH) {
  const curT = worldToTile(s.x, s.z);
  const curBId = buildingGrid[curT.tz][curT.tx];
  if (curBId >= 0) {
    // 1. Check shelves in the SAME building first
    let bestItem = null;
    let bestD = Infinity;
    for (const it of supplies) {
      if (it.taken || it.type !== itemType || it.buildingId !== curBId) continue;
      if (it.reservedBy !== -1 && it.reservedBy !== s.id) continue;
      if (isItemBlacklisted(s, it, nowGH)) continue;
      const d = Math.hypot(it.wx - s.x, it.wz - s.z);
      if (d < bestD) { bestD = d; bestItem = it; }
    }
    if (bestItem) {
      return { type: 'loot', target: { ...bestItem, _srcItem: bestItem, consumeOnArrival: itemType } };
    }
    // 2. Check Base Crate if inside Home Base
    if (homeBase && curBId === homeBase.id && baseCrateTile && (baseStash[itemType] || 0) > 0) {
      return { type: 'goto', target: { tx: baseCrateTile.tx, tz: baseCrateTile.tz, buildingId: homeBase.id, takeStash: itemType, consumeOnArrival: itemType, label: `Base Crate (${itemType})` } };
    }
  }
  return null;
}

function describeNearestSources(s, itemType, nowGH) {
  const hints = [];
  let bestShelf = null;
  let bestShelfD = Infinity;
  for (const it of supplies) {
    if (it.taken || it.type !== itemType) continue;
    if (isItemBlacklisted(s, it, nowGH)) continue;
    const d = Math.hypot(it.wx - s.x, it.wz - s.z);
    if (d < bestShelfD) { bestShelfD = d; bestShelf = it; }
  }
  if (bestShelf) {
    const bName = bestShelf.buildingId >= 0 ? buildings[bestShelf.buildingId].name : (bestShelf.spotName || 'nearby');
    hints.push(`${bName} shelves ${Math.round(bestShelfD)}m`);
  }
  if (homeBase && (baseStash[itemType] || 0) > 0) {
    const bp = tileToWorld(homeBase.centerTile.tx, homeBase.centerTile.tz);
    hints.push(`Base Crate ${Math.round(Math.hypot(bp.x - s.x, bp.z - s.z))}m (${baseStash[itemType]})`);
  }
  if (itemType === 'water') {
    const pp = tileToWorld(farmWaterPumpTile.tx, farmWaterPumpTile.tz);
    hints.push(`Farm Water Pump ${Math.round(Math.hypot(pp.x - s.x, pp.z - s.z))}m`);
  }
  return hints.length ? hints.join(', ') : 'scout for new buildings';
}

// === FIX_V0913_2_SMART_PICKUP_AND_SEARCH === (Normalize natural LLM item names like "Fire Axe" / "fire_axe" / "9mm pistol" to exact ITEM_META keys!)
function normalizeItemAlias(raw) {
  const s = String(raw || '').trim().toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ');
  if (!s) return '';
  if (ITEM_META[s]) return s;
  const compact = s.replace(/\s+/g, '_');
  if (ITEM_META[compact]) return compact;
  if (s.includes('axe')) return 'axe';
  if (s.includes('pistol') && s.includes('ammo')) return 'ammo_pistol';
  if (s.includes('shotgun') && (s.includes('ammo') || s.includes('shell'))) return 'ammo_shotgun';
  if (s.includes('rifle') && s.includes('ammo')) return 'ammo_rifle';
  if (s === 'ammo' || s.includes('bullet') || s.includes('round')) return 'ammo_pistol';
  if (s.includes('pistol') || s.includes('handgun') || s === 'gun') return 'pistol';
  if (s.includes('shotgun')) return 'shotgun';
  if (s.includes('rifle') || s.includes('assault')) return 'rifle';
  if (s.includes('grenade')) return 'grenade';
  if (s.includes('antibiot') || s.includes('cure') || s.includes('pill')) return 'antibiotics';
  if (s.includes('bandage') || s.includes('medkit') || s.includes('med')) return 'bandage';
  if (s.includes('water') || s.includes('bottle')) return 'water';
  if (s.includes('food') || s.includes('can') || s.includes('ration')) return 'food';
  if (s.includes('wood') || s.includes('plank') || s.includes('lumber')) return 'wood';
  if (s.includes('concrete') || s.includes('cement')) return 'concrete';
  if (s.includes('steel') || s.includes('metal')) return 'steel';
  if (s.includes('mil') && s.includes('arm')) return 'mil_armor';
  if (s.includes('vest') || s.includes('police') && s.includes('arm')) return 'vest';
  if (s.includes('backpack') || s.includes('pack') || s.includes('bag')) return 'backpack';
  if (s.includes('flashlight') || s.includes('torch')) return 'flashlight';
  if (s.includes('flare')) return 'flare';
  if (s.includes('pipe')) return 'pipe';
  if (s.includes('bat')) return 'bat';
  return '';
}

function scoreSearchItemForSurvivor(s, item, bType) {
  const t = item.type;
  let score = 0;
  // Urgent survival needs always top priority
  if (t === 'antibiotics' && (s.infected || (s.inventory.antibiotics || 0) === 0)) score += s.infected ? 1000 : 180;
  if (t === 'water' && s.thirst < 50 && (s.inventory.water || 0) === 0) score += 400;
  if (t === 'food' && s.hunger < 50 && (s.inventory.food || 0) === 0) score += 350;

  // Signature building/progression items — never grab flashlights/flares ahead of axes, guns, vests, or steel!
  const hasAxe = Boolean(s.weapons && s.weapons.includes('axe'));
  const hasGun = Boolean(s.weapons && s.weapons.some((w) => w === 'pistol' || w === 'shotgun' || w === 'rifle'));
  if (t === 'axe' && !hasAxe) score += 260;
  if (t === 'rifle' && !s.weapons?.includes('rifle')) score += 250;
  if (t === 'shotgun' && !s.weapons?.includes('shotgun')) score += 235;
  if (t === 'pistol' && !s.weapons?.includes('pistol')) score += 225;
  if (t === 'mil_armor' && s.armorTier < 3) score += 220;
  if (t === 'vest' && s.armorTier < 2) score += 195;
  if (t === 'steel') score += 175;
  if (t === 'backpack' && !s.hasBackpack) score += 170;
  if (t === 'grenade') score += 140;
  if ((t === 'ammo_pistol' || t === 'ammo_shotgun' || t === 'ammo_rifle' || t === 'ammo') && hasGun) score += 145;
  if (t === 'concrete') score += 120;
  if (t === 'wood') score += 115;
  if (t === 'water') score += 110;
  if (t === 'food') score += 105;
  if (t === 'bandage' && (s.inventory.bandage || 0) < 2) score += 95;
  if (t === 'pipe' && !hasAxe && !hasGun && !s.weapons?.includes('pipe')) score += 60;
  if (t === 'flare' || t === 'flashlight') score += 15;
  if (t === 'bat' && s.weapons?.includes('bat')) score -= 40;
  if (t === 'axe' && hasAxe) score -= 50;
  if (t === 'pistol' && s.weapons?.includes('pistol')) score -= 30;
  if (bType === 'hardware' && t === 'axe' && !hasAxe) score += 80;
  if (bType === 'police' && (t === 'pistol' || t === 'vest' || t === 'steel')) score += 60;
  // Tie-break slightly by distance
  const dist = Math.hypot(item.wx - s.x, item.wz - s.z);
  return score - dist * 1.5;
}

// === FIX_V0915_5_BARRICADE_NULL_GOAL === (Pick weakest door/window with a GUARANTEED walkable goal tile — never path to null!)
function findReachableBarricadeOpening(s, preferredBuilding = null) {
  const cur = worldToTile(s.x, s.z);
  const curBId = buildingGrid[cur.tz]?.[cur.tx] ?? -1;
  const order = [];
  if (preferredBuilding) order.push(preferredBuilding);
  if (curBId >= 0 && buildings[curBId] && !order.includes(buildings[curBId])) order.push(buildings[curBId]);
  if (homeBase && !order.includes(homeBase)) order.push(homeBase);

  for (const b of order) {
    const candidates = [];
    for (const d of b.doors || []) {
      const hpRatio = d.barricade ? (d.barricade.hp / Math.max(1, d.barricade.maxHp)) : 0;
      if (hpRatio >= 0.99) continue;
      const canReach = isWalkable(d.tx, d.tz, false) || Boolean(getAdjacentWalkableTile(d.tx, d.tz, cur.tx, cur.tz, false));
      if (canReach) candidates.push({ kind: 'door', obj: d, hpRatio });
    }
    for (const w of b.windows || []) {
      const hpRatio = w.barricade ? (w.barricade.hp / Math.max(1, w.barricade.maxHp)) : 0;
      if (hpRatio >= 0.99) continue;
      if (getAdjacentWalkableTile(w.tx, w.tz, cur.tx, cur.tz, false)) {
        candidates.push({ kind: 'window', obj: w, hpRatio });
      }
    }
    if (candidates.length > 0) {
      candidates.sort((a, c) => (a.hpRatio - c.hpRatio) || (a.kind === 'door' ? -1 : 1));
      return { kind: candidates[0].kind, obj: candidates[0].obj };
    }
  }
  return null;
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

// === FIX_V097_5_AXE_CHOP_TREE & FIX_V0910_6_TREE_CHOP_VALIDATE === (Skip chopped, reserved, blacklisted, non-live-obstacle, or overly distant trees!)
function findNearestChoppableTree(s, maxDist = 65) {
  const cur = worldToTile(s.x, s.z);
  const nowGH = dayCount * 24 + timeOfDaySec / 3600;
  let best = null;
  let bestD = maxDist;
  for (const t of treeSpots) {
    if (!t || t.chopped) continue;
    if (t.reservedBy !== undefined && t.reservedBy !== -1 && t.reservedBy !== s.id) continue;
    if (mapGrid[t.tz]?.[t.tx] !== TILE_OBSTACLE) continue;
    if (isTargetKeyBlacklisted(s, `tree:${t.tx},${t.tz}`, nowGH)) continue;
    const d = Math.hypot(t.wx - s.x, t.wz - s.z);
    if (d >= bestD) continue;
    if (!getAdjacentWalkableTile(t.tx, t.tz, cur.tx, cur.tz, false)) continue;
    bestD = d;
    best = t;
  }
  return best;
}

// === PROXIMITY_SPEECH + WALK_WHILE_TALKING + THOUGHT_VS_SPOKEN ===
function deliverSpeech(speaker, text, isShout, targetName, onHeardInterruptFn, thoughtText = '') {
  const clean = String(text || '').trim().slice(0, 96);
  if (!clean) return;
  const thought = String(thoughtText || speaker.lastThought || '').trim().slice(0, 120);
  const nowGameSec = dayCount * 86400 + timeOfDaySec;
  const stampStr = formatTimestamp();

  speaker.conversationAwakeTimer = Math.max(speaker.conversationAwakeTimer || 0, 30);
  showSpeechBubble(speaker, clean, isShout);
  recordMemoryEvent(speaker, `${isShout ? 'Shouted' : 'Said'}: "${clean}"`);
  logEvent(`${speaker.name}${isShout ? ' SHOUTED' : ''}: "${clean}"`);

  const radius = isShout ? 28 : 10.5;
  if (isShout) emitNoise(speaker.x, speaker.z, 'shout', 25, `${speaker.name} shouting`, false, speaker.id);

  const textLow = clean.toLowerCase();
  const explicitTarget = findSurvivorByName(targetName, speaker.id)
    || survivors.find((o) => !o.dead && !o.extracted && o.id !== speaker.id && textLow.includes(o.name.toLowerCase()))
    || null;

  const mentionedBuilding = buildings.find((b) => b.type !== 'house' && textLow.includes(b.name.toLowerCase().split(' ')[0]));
  const announcingClean = /\b(clean|not bitten|no bite|clear|fine|uninfected)\b/.test(textLow);

  let listenerObj = null;
  let closestD = Infinity;
  for (const other of survivors) {
    if (other.dead || other.extracted || other.id === speaker.id) continue;
    const dist = Math.hypot(other.x - speaker.x, other.z - speaker.z);
    if (dist <= radius) {
      // === FIX_V096_SLEEP_KICK === (Normal `say` chatter does NOT wake tired sleepers <65 energy; only `shout` does!)
      const tiredSleeper = Boolean(other.sleepingBed && !isShout && other.energy < 65);
      if (!tiredSleeper) {
        other.conversationAwakeTimer = Math.max(other.conversationAwakeTimer || 0, 30);
      }
      recordHeardSpeech(other, speaker.name, clean, nowGameSec, stampStr);
      if (/betray|stole|thief|bitten|infected|kill|team up|don't trust|dont trust|exile/.test(textLow)) {
        recordMemoryEvent(other, `${speaker.name} warned: "${clean}"`);
      }
      if (mentionedBuilding && !other.memory?.knownPlaces?.[mentionedBuilding.name]) {
        recordKnownPlace(other, mentionedBuilding.name, `Heard about it from ${speaker.name}.`);
      }
      // === FIX_V0915_2_EMPTY_PLACE_MEMORY === (Share GONE / looted knowledge with nearby allies who are told!)
      shareDepletedMemory(speaker, other, clean);
      if (announcingClean && explicitTarget && other.id !== explicitTarget.id) {
        if (explicitTarget.witnessedBiteBy && explicitTarget.witnessedBiteBy.has(other.id) && !explicitTarget.hasSymptoms) {
          clearWitnessSuspicion(other, explicitTarget, nowGameSec / 3600);
        }
      }
      if (!tiredSleeper) {
        if (explicitTarget && other.id === explicitTarget.id) {
          listenerObj = other;
        } else if (!listenerObj && dist < closestD) {
          closestD = dist;
          listenerObj = other;
        }
      }
      const shouldReply = !tiredSleeper && (isShout || (explicitTarget && other.id === explicitTarget.id) || dist <= 7.5);
      if (shouldReply && onHeardInterruptFn) {
        onHeardInterruptFn(
          other,
          `${speaker.name} ${isShout ? 'shouted' : 'said to you'}: "${clean.slice(0, 50)}"`,
          { keepPath: !isShout }
        );
      }
    }
  }

  // === FIX_3_TALK_CAPTION_TAGS === (Always attach speaker's model tag & speakerId so title/thought/speech match!)
  const spTag = formatSurvivorTag(speaker);
  if (listenerObj) {
    reportDirectorEvent('conversation', 68, {
      subject: speaker,
      other: listenerObj,
      speakerId: speaker.id,
      captionTitle: `${spTag} → ${listenerObj.name}`,
      captionThought: thought,
      captionSub: `💬 "${clean.slice(0, 74)}"`
    });
  } else if (thought) {
    reportDirectorEvent('conversation', 62, {
      subject: speaker,
      speakerId: speaker.id,
      captionTitle: spTag,
      captionThought: thought,
      captionSub: `💬 "${clean.slice(0, 74)}"`
    });
  }
}

function runCloseRangeVerbNow(s, verb, target, args, worldState, onHeardInterruptFn) {
  if (!target || target.dead || target.extracted) return { status: 'invalid', reason: 'Target survivor is not here' };
  const dayNum = worldState.dayCount || 1;
  const nowHours = dayNum * 24 + (worldState.hour || 8);

  if (verb === 'inspect') {
    const res = inspectSurvivorForInfection(s, target, nowHours);
    recordMemoryEvent(s, res.text);
    if (res.infectedConfirmed) {
      recordPermanentMemory(s, `Inspected ${target.name} and CONFIRMED they are INFECTED!`, dayNum);
      setSurvivorOpinion(s, target.name, { text: 'Confirmed infected!', mood: 'fear' });
    } else if (res.cleared) {
      recordPermanentMemory(s, `Inspected ${target.name} — CLEAN, no bite marks.`, dayNum);
      if (s.memory?.opinions?.[target.name]?.mood === 'fear') {
        setSurvivorOpinion(s, target.name, { text: 'Checked clean, no bite marks', mood: 'neutral' });
      }
    }
    if (onHeardInterruptFn) onHeardInterruptFn(target, `${s.name} checked you for bite marks!`, { keepPath: true });
    reportDirectorEvent('conversation', 74, {
      subject: s,
      other: target,
      captionTitle: `${s.name} INSPECTS ${target.name}`,
      captionThought: s.lastThought || '',
      captionSub: res.text.slice(0, 70)
    });
    return { status: 'done' };
  }

  if (verb === 'give' || verb === 'trade') {
    let item = String(args.item || args.offer || '').toLowerCase();
    if (item === 'medkit') item = 'bandage';
    if (!item || !(s.inventory[item] > 0)) return { status: 'invalid', reason: `You do not have ${item}` };
    // === FIX_V098_6_GIVE_LOOP_GUARD === (Block repeat give of same item to same person within 3 game hours!)
    const nowGSec = (worldState.dayCount || dayCount) * 86400 + (worldState.hour || 8) * 3600;
    if (!Array.isArray(s.recentGiveLog)) s.recentGiveLog = [];
    if (verb === 'give') {
      const dup = s.recentGiveLog.find((g) => g.item === item && g.targetId === target.id && (nowGSec - g.gameSec) < 10800);
      if (dup) {
        return { status: 'invalid', reason: `Already gave ${item} to ${target.name} within the last 3 hours — pick a different action!` };
      }
      s.recentGiveLog.push({ item, targetId: target.id, gameSec: nowGSec });
      if (s.recentGiveLog.length > 10) s.recentGiveLog.shift();
      if (!Array.isArray(s.recentGivePairs)) s.recentGivePairs = [];
      s.recentGivePairs.push(`give(${item}→${target.name})`);
      if (s.recentGivePairs.length > 6) s.recentGivePairs.shift();
    }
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
    let item = String(args.item || '').toLowerCase();
    if (item === 'medkit') item = 'bandage';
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
      if (onHeardInterruptFn) onHeardInterruptFn(target, `${s.name} just STOLE your ${stolenKey}!`, { keepPath: false });
    }
    recordWitnessedCrime(s, target, `stole ${stolenKey} from`, survivors, dayNum, hasLineOfSight);
    logEvent(`BETRAYAL: ${s.name} STOLE ${ITEM_META[stolenKey]?.label || stolenKey} from ${target.name}!`, 'warn');
    reportDirectorEvent('dispute', 92, {
      subject: s,
      other: target,
      captionTitle: 'BETRAYAL · THEFT!',
      captionThought: s.lastThought || '',
      captionSub: `${s.name} stole ${stolenKey} from ${target.name}!`
    });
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
    reportDirectorEvent('dispute', 96, {
      subject: s,
      other: target,
      captionTitle: 'BETRAYAL!',
      captionThought: s.lastThought || '',
      captionSub: `${s.name} attacked ${target.name}!`
    });
    if (onHeardInterruptFn) onHeardInterruptFn(target, `${s.name} attacked you!`, { keepPath: false });
    return { status: 'done' };
  }
  return { status: 'invalid', reason: `Unsupported close-range verb ${verb}` };
}

function pickScoutDestination(s, dirStr) {
  const cur = worldToTile(s.x, s.z);
  const d = String(dirStr || 'north').toLowerCase().trim();
  const vecMap = {
    north: [0, -1], n: [0, -1],
    south: [0, 1],  s: [0, 1],
    east:  [1, 0],  e: [1, 0],
    west:  [-1, 0], w: [-1, 0],
    northeast: [1, -1], ne: [1, -1],
    northwest: [-1, -1], nw: [-1, -1],
    southeast: [1, 1], se: [1, 1],
    southwest: [-1, 1], sw: [-1, 1]
  };
  const vec = vecMap[d] || pick([[0, -1], [1, 0], [1, -1], [-1, -1], [1, 1]]);
  const normDir = Object.keys(vecMap).find((k) => k.length > 2 && vecMap[k][0] === vec[0] && vecMap[k][1] === vec[1]) || d;
  if (s.memory?.exploredDirs) s.memory.exploredDirs.add(normDir);

  for (const dist of [32, 26, 20, 14]) {
    const baseTx = clamp(Math.round(cur.tx + vec[0] * dist), 6, MAP_SIZE - 7);
    const baseTz = clamp(Math.round(cur.tz + vec[1] * dist), 6, MAP_SIZE - 7);
    for (let rad = 0; rad <= 5; rad++) {
      for (const [ox, oz] of [[0, 0], [rad, 0], [-rad, 0], [0, rad], [0, -rad], [rad, rad], [-rad, -rad]]) {
        const tx = clamp(baseTx + ox, 4, MAP_SIZE - 5);
        const tz = clamp(baseTz + oz, 4, MAP_SIZE - 5);
        if (isWalkable(tx, tz, false) && buildingGrid[tz][tx] < 0) {
          return { tx, tz, dirLabel: normDir };
        }
      }
    }
  }
  return null;
}

function executeVerbAction(s, verbObj, worldState, onHeardInterruptFn) {
  if (!verbObj || typeof verbObj.verb !== 'string') return { status: 'invalid', reason: 'Missing verb' };
  const verb = verbObj.verb.trim().toLowerCase();
  const args = verbObj.args || {};
  // === FIX_V096_ANTI_LOOP_AND_OVERUSE === (Track recent verbs so observe.js flags stuck loops!)
  if (!Array.isArray(s.recentVerbs)) s.recentVerbs = [];
  s.recentVerbs.push(verb);
  if (s.recentVerbs.length > 6) s.recentVerbs.shift();

  // --- Instant mental / social verbs ---
  if (verb === 'say' || verb === 'shout') {
    const text = args.text || args.message || args.msg;
    if (!text) return { status: 'invalid', reason: `${verb} needs text` };
    deliverSpeech(s, text, verb === 'shout', args.to, onHeardInterruptFn, s.lastThought);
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
    s.idleTimer = 1.8;
    return { status: 'done' };
  }

  // === FIX_V097_5_AXE_CHOP_TREE & FIX_V0910_6_TREE_CHOP_VALIDATE === (Accept chop_tree aliases; validate live unchopped unreserved tree!)
  if (verb === 'chop_tree' || verb === 'chop' || verb === 'chop_wood' || verb === 'cut_tree' || verb === 'cut_wood' || verb === 'fell_tree' || verb === 'harvest_wood') {
    if (!s.weapons || !s.weapons.includes('axe')) {
      return { status: 'invalid', reason: 'You need a Fire Axe (found at Hardware Store, Small Mall, or Red Barn) to chop trees' };
    }
    const cand = args._tree;
    const tree = (cand && !cand.chopped && mapGrid[cand.tz]?.[cand.tx] === TILE_OBSTACLE && (cand.reservedBy === -1 || cand.reservedBy === s.id))
      ? cand
      : findNearestChoppableTree(s);
    if (!tree) return { status: 'invalid', reason: 'No choppable trees left nearby' };
    const cur = worldToTile(s.x, s.z);
    const adj = getAdjacentWalkableTile(tree.tx, tree.tz, cur.tx, cur.tz, false);
    if (!adj) return { status: 'invalid', reason: 'Cannot reach nearest tree' };
    return {
      status: 'action',
      action: { type: 'chop_tree', target: { tx: adj.tx, tz: adj.tz, tree, buildingId: -1, label: 'chop tree' } }
    };
  }

  // === FIX_V0910_11_SHARED_VERBS === (Shared loot/gather/drink_pump verbs so DEMO AI & Live AI execute through one validated path!)
  if (verb === 'loot' || verb === 'gather') {
    const itm = args._item;
    const nowGH = (worldState.dayCount || dayCount) * 24 + (worldState.hour || 8);
    if (!itm || itm.taken || (itm.reservedBy !== -1 && itm.reservedBy !== s.id) || isItemBlacklisted(s, itm, nowGH)) {
      return { status: 'invalid', reason: 'Target item is no longer available or reachable' };
    }
    if (verb === 'gather') {
      return { status: 'action', action: { type: 'gather', target: { material: itm.type, item: itm, buildingId: itm.buildingId } } };
    }
    return { status: 'action', action: { type: 'loot', target: itm } };
  }
  if (verb === 'drink_pump') {
    const nowGH = (worldState.dayCount || dayCount) * 24 + (worldState.hour || 8);
    if (isTargetKeyBlacklisted(s, 'pump', nowGH)) return { status: 'invalid', reason: 'Farm Water Pump temporarily unreachable' };
    const cur = worldToTile(s.x, s.z);
    const pAdj = getAdjacentWalkableTile(farmWaterPumpTile.tx, farmWaterPumpTile.tz, cur.tx, cur.tz, false);
    if (!pAdj) return { status: 'invalid', reason: 'Cannot reach Farm Water Pump' };
    return { status: 'action', action: { type: 'drink_pump', target: { tx: pAdj.tx, tz: pAdj.tz, buildingId: -1 } } };
  }

  // --- Fog-of-War Exploration Verb ---
  if (verb === 'scout') {
    const dest = pickScoutDestination(s, args.direction || args.dir || args.where);
    if (!dest) return { status: 'invalid', reason: 'Could not find open scout path in that direction' };
    recordMemoryEvent(s, `Scouting ${dest.dirLabel} for new buildings and loot.`);
    return { status: 'action', action: { type: 'goto', target: { tx: dest.tx, tz: dest.tz, buildingId: -1, label: `scout ${dest.dirLabel}` } } };
  }

  // --- Base Crate Stash / Take Verbs ---
  if (verb === 'stash') {
    if (!homeBase || !baseCrateTile) return { status: 'invalid', reason: 'No Home Base Crate yet' };
    let wantItem = String(args.item || '').toLowerCase();
    if (wantItem === 'medkit') wantItem = 'bandage';
    return {
      status: 'action',
      action: { type: 'goto', target: { tx: baseCrateTile.tx, tz: baseCrateTile.tz, buildingId: homeBase.id, depositStash: true, depositItem: wantItem || null, label: 'Base Crate (stash)' } }
    };
  }
  if (verb === 'take_stash') {
    if (!homeBase || !baseCrateTile) return { status: 'invalid', reason: 'No Home Base Crate yet' };
    let wantItem = String(args.item || '').toLowerCase();
    if (wantItem === 'medkit') wantItem = 'bandage';
    if (!wantItem) return { status: 'invalid', reason: 'take_stash needs an item name' };
    const hasStock = wantItem === 'ammo' ? ((baseStash.ammo_pistol || baseStash.ammo || 0) > 0) : ((baseStash[wantItem] || 0) > 0);
    if (!hasStock) return { status: 'invalid', reason: `No ${wantItem} in Base Crate` };
    return {
      status: 'action',
      action: { type: 'goto', target: { tx: baseCrateTile.tx, tz: baseCrateTile.tz, buildingId: homeBase.id, takeStash: wantItem, label: `Base Crate (${wantItem})` } }
    };
  }

  // --- Sticky Bodyguard Follow Verb ---
  if (verb === 'follow') {
    const other = findSurvivorByName(args.survivor || args.target, s.id);
    if (!other) return { status: 'invalid', reason: 'Survivor to follow not found' };
    const ot = worldToTile(other.x, other.z);
    const adj = getAdjacentWalkableTile(ot.tx, ot.tz, worldToTile(s.x, s.z).tx, worldToTile(s.x, s.z).tz, false) || ot;
    return {
      status: 'action',
      action: { type: 'follow_bodyguard', target: { tx: adj.tx, tz: adj.tz, targetId: other.id, timer: 24, repathCd: 0, buildingId: -1, label: `guard ${other.name}` } }
    };
  }

  // --- Targeted close-range survivor verbs ---
  if (verb === 'inspect' || verb === 'give' || verb === 'trade' || verb === 'steal') {
    const targetName = args.survivor || args.target || args.to || args.with || args.from;
    const target = findSurvivorByName(targetName, s.id);
    if (!target) return { status: 'invalid', reason: `Survivor "${targetName || ''}" not found` };
    if (verb === 'give') {
      let gItem = String(args.item || args.offer || '').toLowerCase();
      if (gItem === 'medkit') gItem = 'bandage';
      const nowGSec = (worldState.dayCount || dayCount) * 86400 + (worldState.hour || 8) * 3600;
      if (Array.isArray(s.recentGiveLog) && s.recentGiveLog.some((g) => g.item === gItem && g.targetId === target.id && (nowGSec - g.gameSec) < 10800)) {
        return { status: 'invalid', reason: `Already gave ${gItem} to ${target.name} within the last 3 hours — pick a different action!` };
      }
    }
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
      const ot = worldToTile(otherSurv.x, otherSurv.z);
      const adj = getAdjacentWalkableTile(ot.tx, ot.tz, worldToTile(s.x, s.z).tx, worldToTile(s.x, s.z).tz, false) || ot;
      return {
        status: 'action',
        action: { type: 'approach_verb', target: { tx: adj.tx, tz: adj.tz, verb, targetId: otherSurv.id, args, buildingId: -1 } }
      };
    }
    if (args._zombie && !args._zombie.dead) return { status: 'action', action: { type: 'shoot', target: args._zombie } };
    const nz = findNearestZombie(s.x, s.z, 24, true);
    if (!nz) return { status: 'invalid', reason: 'No zombie in line of sight' };
    return { status: 'action', action: { type: 'shoot', target: nz.zombie } };
  }

  if (verb === 'drop') {
    let item = String(args.item || '').toLowerCase();
    if (item === 'medkit') item = 'bandage';
    if (!item || !(s.inventory[item] > 0)) return { status: 'invalid', reason: `You do not have ${item} to drop` };
    s.inventory[item]--;
    recordMemoryEvent(s, `Dropped ${item}`);
    return { status: 'done' };
  }
  // === FIX_V097_2_ANTIBIOTICS_CURE & FIX_V096_ANTI_LOOP_AND_OVERUSE === (Accept use / use_item / take_meds / take / take_antibiotics / cure!)
  if (verb === 'use' || verb === 'use_item' || verb === 'take_meds' || verb === 'take' || verb === 'take_antibiotics' || verb === 'cure') {
    let item = String(args.item || args.med || args.medicine || args.name || '').toLowerCase().trim();
    if (verb === 'take_antibiotics' || verb === 'cure' || /antibiot|cure|pill/.test(item) || ((verb === 'take_meds' || item === 'meds' || !item) && s.infected && (s.inventory.antibiotics || 0) > 0)) {
      item = 'antibiotics';
    } else if (item === 'medkit' || item === 'bandages' || (verb === 'take_meds' && !item)) {
      item = 'bandage';
    } else if (item === 'axe' || item === 'fire axe') {
      return executeVerbAction(s, { verb: 'chop_tree', args: {} }, worldState, onHeardInterruptFn);
    }
    const who = args.target ? String(args.target).toLowerCase() : 'self';
    if (item === 'antibiotics') {
      if (cureInfectionWithAntibiotics(s)) {
        recordPermanentMemory(s, 'Took antibiotics and cured my infection!', worldState.dayCount);
        return { status: 'done' };
      }
      return { status: 'invalid', reason: 'No antibiotics in bag' };
    }
    if (item === 'bandage') {
      if ((s.inventory.bandage || 0) <= 0) return { status: 'invalid', reason: 'No bandages in bag' };
      if (who !== 'self' && who !== s.name.toLowerCase()) {
        const patient = findSurvivorByName(who, s.id);
        if (!patient) return { status: 'invalid', reason: 'Patient not found' };
        const pt = worldToTile(patient.x, patient.z);
        return { status: 'action', action: { type: 'goto', target: { tx: pt.tx, tz: pt.tz, buildingId: -1, healTargetId: patient.id, healItem: 'bandage', label: patient.name } } };
      }
      if (s.health >= 92) return { status: 'invalid', reason: `Already at ${Math.round(s.health)} HP — save bandages and pick a different action` };
      if (s.hunger <= 2 || s.thirst <= 2) {
        recordMemoryEvent(s, 'Warning: Bandages will not stop starvation/dehydration HP drain — must eat/drink!');
      }
      return { status: 'action', action: { type: 'eat', target: { item: 'bandage' } } };
    }
    if (item === 'food') {
      if (s.hunger >= 90) return { status: 'invalid', reason: `Already full (hunger ${Math.round(s.hunger)}%) — pick a different action` };
      if (s.inventory.food > 0) return { status: 'action', action: { type: 'eat', target: { item: 'food' } } };
      const nowGH = (worldState.dayCount || dayCount) * 24 + (worldState.hour || 8);
      const localFood = findLocalConsumableAction(s, 'food', nowGH);
      if (localFood) return { status: 'action', action: localFood };
      return { status: 'invalid', reason: `you have 0 food in bag. Food sources: ${describeNearestSources(s, 'food', nowGH)}` };
    }
    if (item === 'water') {
      if (s.thirst >= 90) return { status: 'invalid', reason: `Already hydrated (thirst ${Math.round(s.thirst)}%) — pick a different action` };
      if (s.inventory.water > 0) return { status: 'action', action: { type: 'drink', target: { item: 'water' } } };
      const nowGH = (worldState.dayCount || dayCount) * 24 + (worldState.hour || 8);
      const localWater = findLocalConsumableAction(s, 'water', nowGH);
      if (localWater) return { status: 'action', action: localWater };
      return { status: 'invalid', reason: `you have 0 water in bag. Water sources: ${describeNearestSources(s, 'water', nowGH)}` };
    }
    return { status: 'invalid', reason: `Cannot use ${item}` };
  }
  // === FIX_V0912_3_SURVIVAL_REFLEX & FIX_V0912_2_FAILURE_FEEDBACK === (eat/drink auto-take from same building if bag is empty!)
  if (verb === 'eat') {
    if (s.hunger >= 90) return { status: 'invalid', reason: `Already full (hunger ${Math.round(s.hunger)}%) — pick a different action` };
    if (s.inventory.food > 0) return { status: 'action', action: { type: 'eat', target: { item: 'food' } } };
    const nowGH = (worldState.dayCount || dayCount) * 24 + (worldState.hour || 8);
    const localFood = findLocalConsumableAction(s, 'food', nowGH);
    if (localFood) return { status: 'action', action: localFood };
    return { status: 'invalid', reason: `you have 0 food in bag. Food sources: ${describeNearestSources(s, 'food', nowGH)}` };
  }
  if (verb === 'drink') {
    if (s.thirst >= 90) return { status: 'invalid', reason: `Already hydrated (thirst ${Math.round(s.thirst)}%) — pick a different action` };
    if (s.inventory.water > 0) return { status: 'action', action: { type: 'drink', target: { item: 'water' } } };
    const nowGH = (worldState.dayCount || dayCount) * 24 + (worldState.hour || 8);
    const localWater = findLocalConsumableAction(s, 'water', nowGH);
    if (localWater) return { status: 'action', action: localWater };
    if (s.memory?.knownPlaces?.['Edgewater Farm Water Pump']) {
      const pAdj = getAdjacentWalkableTile(farmWaterPumpTile.tx, farmWaterPumpTile.tz, worldToTile(s.x, s.z).tx, worldToTile(s.x, s.z).tz, false);
      if (pAdj) return { status: 'action', action: { type: 'drink_pump', target: { tx: pAdj.tx, tz: pAdj.tz, buildingId: -1 } } };
    }
    return { status: 'invalid', reason: `you have 0 water in bag. Water sources: ${describeNearestSources(s, 'water', nowGH)}` };
  }
  if (verb === 'heal') {
    const who = String(args.target || args.who || 'self').toLowerCase();
    if (who === 'self' || who === s.name.toLowerCase()) {
      if (s.inventory.antibiotics > 0 && s.infected) {
        cureInfectionWithAntibiotics(s);
        return { status: 'done' };
      }
      if (s.health >= 92) return { status: 'invalid', reason: `Already at ${Math.round(s.health)} HP — save bandages` };
      if (s.hunger <= 2 || s.thirst <= 2) {
        recordMemoryEvent(s, 'Warning: Bandages will not stop starvation/dehydration HP drain — must eat/drink!');
      }
      if (s.inventory.bandage > 0) return { status: 'action', action: { type: 'eat', target: { item: 'bandage' } } };
      return { status: 'invalid', reason: 'No bandages to heal self' };
    }
    const patient = findSurvivorByName(who, s.id);
    if (!patient) return { status: 'invalid', reason: 'Patient not found' };
    if ((s.inventory.bandage || 0) <= 0) return { status: 'invalid', reason: 'Need bandages to heal teammate' };
    const pt = worldToTile(patient.x, patient.z);
    return { status: 'action', action: { type: 'goto', target: { tx: pt.tx, tz: pt.tz, buildingId: -1, healTargetId: patient.id, healItem: 'bandage', label: patient.name } } };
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
  // === FIX_1_RESCUE_LZ_PATHING === (Accept all LZ/helicopter/helipad/park aliases & walk to verified walkable LZ tile!)
  if (verb === 'move_to' || verb === 'search') {
    if (verb === 'move_to' && args._dest && args._dest.tx !== undefined) {
      return { status: 'action', action: { type: 'goto', target: args._dest } };
    }
    const place = args.place || args.building || args.to || args.destination || args.location || args.target || args.survivor;
    if (typeof place === 'string') {
      const pLow = place.toLowerCase().trim();
      // === FIX_V0915_1_AIRDROP_PLACE === (Resolve active Supply Airdrops like "Airdrop (Main Avenue South)" or "Main Avenue South"!)
      const activeAd = findActiveAirdropByQuery(place);
      if (activeAd && !pLow.includes('helicopter') && !pLow.includes('chopper') && !/(^|\b)lz(\b|$)/.test(pLow)) {
        if (verb === 'search') {
          const nowGH = (worldState.dayCount || dayCount) * 24 + (worldState.hour || 8);
          const avail = activeAd.items.filter((it) => it && !it.taken && (it.reservedBy === -1 || it.reservedBy === s.id) && !isItemBlacklisted(s, it, nowGH));
          if (avail.length > 0) {
            avail.sort((a, c) => scoreSearchItemForSurvivor(s, c, 'airdrop') - scoreSearchItemForSurvivor(s, a, 'airdrop'));
            return { status: 'action', action: { type: 'loot', target: avail[0] } };
          }
          pruneEmptyAirdrops();
          return { status: 'invalid', reason: `${activeAd.name} is already empty!` };
        }
        return { status: 'action', action: { type: 'goto', target: { tx: activeAd.tx, tz: activeAd.tz, buildingId: -1, label: activeAd.name } } };
      }
      if (
        pLow.includes('helicopter') || pLow.includes('chopper') || pLow.includes('rescue') ||
        pLow.includes('helipad') || pLow.includes('park') || /(^|\b)lz(\b|$)/.test(pLow)
      ) {
        const cur = worldToTile(s.x, s.z);
        const lzGoal = isWalkable(RESCUE_LZ_TILE.tx, RESCUE_LZ_TILE.tz, false)
          ? { tx: RESCUE_LZ_TILE.tx, tz: RESCUE_LZ_TILE.tz }
          : (getAdjacentWalkableTile(RESCUE_LZ_TILE.tx, RESCUE_LZ_TILE.tz, cur.tx, cur.tz, false) || { tx: 96, tz: 107 });
        return { status: 'action', action: { type: 'goto', target: { tx: lzGoal.tx, tz: lzGoal.tz, buildingId: -1, isRescueLZ: true, label: 'Downtown Park LZ' } } };
      }
      if (pLow.includes('pump')) {
        const pAdj = getAdjacentWalkableTile(farmWaterPumpTile.tx, farmWaterPumpTile.tz, worldToTile(s.x, s.z).tx, worldToTile(s.x, s.z).tz, false);
        if (pAdj) return { status: 'action', action: { type: 'drink_pump', target: { tx: pAdj.tx, tz: pAdj.tz, buildingId: -1 } } };
      }
    }
    if (typeof args.x === 'number' && typeof args.z === 'number') {
      let tx = clamp(Math.round(args.x), 2, MAP_SIZE - 3);
      let tz = clamp(Math.round(args.z), 2, MAP_SIZE - 3);
      if (!isWalkable(tx, tz, false)) {
        if (Math.hypot(tx - 96, tz - 103) <= 4) {
          tx = RESCUE_LZ_TILE.tx;
          tz = RESCUE_LZ_TILE.tz;
        } else {
          const cur = worldToTile(s.x, s.z);
          const adj = getAdjacentWalkableTile(tx, tz, cur.tx, cur.tz, false);
          if (!adj) return { status: 'invalid', reason: `Tile (${tx},${tz}) is blocked` };
          tx = adj.tx;
          tz = adj.tz;
        }
      }
      return { status: 'action', action: { type: 'goto', target: { tx, tz, buildingId: -1, label: `(${tx},${tz})` } } };
    }
    const other = findSurvivorByName(place, s.id);
    if (other) {
      const ot = worldToTile(other.x, other.z);
      const adj = getAdjacentWalkableTile(ot.tx, ot.tz, worldToTile(s.x, s.z).tx, worldToTile(s.x, s.z).tz, false) || ot;
      return { status: 'action', action: { type: 'goto', target: { tx: adj.tx, tz: adj.tz, buildingId: -1, label: other.name } } };
    }
    // === FIX_V0912_4_SEARCH_UNDEFINED === (search() with empty/undefined target defaults to current building or nearest within 5m — never "undefined"!)
    const rawPlaceStr = (place === undefined || place === null) ? '' : String(place).trim();
    const isEmptyPlace = !rawPlaceStr || rawPlaceStr.toLowerCase() === 'undefined' || rawPlaceStr.toLowerCase() === 'null' || rawPlaceStr.toLowerCase() === 'here';
    let b = isEmptyPlace ? null : findBuildingByQuery(rawPlaceStr);
    if (!b && verb === 'search' && isEmptyPlace) {
      const curT = worldToTile(s.x, s.z);
      const curBId = buildingGrid[curT.tz][curT.tx];
      if (curBId >= 0) {
        b = buildings[curBId];
      } else {
        let nearB = null;
        let nearD = 5.0;
        for (const cand of buildings) {
          const minX = cand.x - 80;
          const maxX = cand.x + cand.w - 80;
          const minZ = cand.z - 80;
          const maxZ = cand.z + cand.d - 80;
          const cx = clamp(s.x, minX, maxX);
          const cz = clamp(s.z, minZ, maxZ);
          const d = Math.hypot(s.x - cx, s.z - cz);
          if (d <= nearD) { nearD = d; nearB = cand; }
        }
        b = nearB;
      }
      if (!b) {
        // === FIX_V0915_1_AIRDROP_PLACE === (If standing near an active Airdrop crate, search() grabs from it!)
        const nowGH = (worldState.dayCount || dayCount) * 24 + (worldState.hour || 8);
        for (const ad of getActiveAirdrops()) {
          const ap = tileToWorld(ad.tx, ad.tz);
          if (Math.hypot(ap.x - s.x, ap.z - s.z) <= 8.0) {
            const avail = ad.items.filter((it) => it && !it.taken && (it.reservedBy === -1 || it.reservedBy === s.id) && !isItemBlacklisted(s, it, nowGH));
            if (avail.length > 0) {
              avail.sort((a, c) => scoreSearchItemForSurvivor(s, c, 'airdrop') - scoreSearchItemForSurvivor(s, a, 'airdrop'));
              return { status: 'action', action: { type: 'loot', target: avail[0] } };
            }
          }
        }
        return { status: 'invalid', reason: 'You are outdoors and not inside or within 5m of a building — move_to a building first' };
      }
    }
    if (!b) return { status: 'invalid', reason: `Unknown place "${rawPlaceStr || 'none'}" — use scout(north|east|northeast|...) to discover new places` };
    if (verb === 'search') {
      // === FIX_V0915_2_EMPTY_PLACE_MEMORY === (Fail fast on already fully looted places instead of re-walking/re-searching!)
      if (isPlaceFullyLooted(s, b.name)) {
        return { status: 'invalid', reason: `${b.name} is already marked fully looted — skip it and try another place` };
      }
      const nowGH = (worldState.dayCount || dayCount) * 24 + (worldState.hour || 8);
      const inBItems = supplies.filter((it) => !it.taken && it.buildingId === b.id && (it.reservedBy === -1 || it.reservedBy === s.id) && !isItemBlacklisted(s, it, nowGH));
      // Record antibiotics GONE when an infected survivor searches a medical/police building with 0 antibiotics left!
      const hasAbHere = inBItems.some((it) => it.type === 'antibiotics');
      if (!hasAbHere && (b.type === 'hospital' || b.type === 'pharmacy' || (b.type === 'police' && (!POLICE_ARMOURY_DOOR || !POLICE_ARMOURY_DOOR.locked)))) {
        markPlaceItemGone(s, b.name, 'antibiotics');
        if (s.infected && (s.inventory.antibiotics || 0) === 0 && (b.type === 'hospital' || b.type === 'pharmacy')) {
          return { status: 'invalid', reason: `${b.name}: antibiotics GONE — go to the next antibiotics source (Pharmacy, Police Station, Airdrop, Base Crate, or ally)!` };
        }
      }
      if (inBItems.length > 0) {
        // === FIX_V0913_2_SMART_PICKUP_AND_SEARCH === (Pick highest-value needed item — Fire Axe in Hardware, Pistol/Vest/Steel in Police, Water/Food when hungry/thirsty — never random flashlights first!)
        inBItems.sort((a, c) => scoreSearchItemForSurvivor(s, c, b.type) - scoreSearchItemForSurvivor(s, a, b.type));
        return { status: 'action', action: { type: 'loot', target: inBItems[0] } };
      }
      markPlaceLooted(s, b.name, worldState.dayCount);
      return { status: 'invalid', reason: `${b.name} has nothing left (marked looted day ${worldState.dayCount})` };
    }
    const dest = pick(b.interiorTiles) || b.centerTile;
    return { status: 'action', action: { type: 'goto', target: { tx: dest.tx, tz: dest.tz, buildingId: b.id, label: b.name } } };
  }
  // === FIX_V096_EDGE_CASES & FIX_V0913_2_SMART_PICKUP_AND_SEARCH === (Normalize aliases like "fire axe"/"9mm pistol", check Base Crate if in base, never grab random trash!)
  if (verb === 'pick_up') {
    const rawWant = String(args.item || '').trim();
    const want = normalizeItemAlias(rawWant);
    if (rawWant && !want) {
      return { status: 'invalid', reason: `Unknown item "${rawWant}" — valid items: axe, pistol, shotgun, rifle, vest, water, food, bandage, antibiotics, wood, concrete, steel, backpack` };
    }
    const list = want ? [want] : Object.keys(ITEM_META);
    const curT = worldToTile(s.x, s.z);
    const curBId = buildingGrid[curT.tz][curT.tx];
    const nowGH = (worldState.dayCount || dayCount) * 24 + (worldState.hour || 8);
    const candidates = [];
    for (const item of supplies) {
      if (item.taken) continue;
      if (item.reservedBy !== -1 && item.reservedBy !== s.id) continue;
      if (!list.includes(item.type)) continue;
      if (isItemBlacklisted(s, item, nowGH)) continue;
      const d = Math.hypot(item.wx - s.x, item.wz - s.z);
      const inSameB = curBId >= 0 && item.buildingId === curBId;
      if (!inSameB && d > 28) continue;
      candidates.push({ item, d });
    }
    if (candidates.length > 0) {
      if (want) {
        candidates.sort((a, b) => a.d - b.d);
      } else {
        const curBType = curBId >= 0 ? buildings[curBId]?.type : '';
        candidates.sort((a, b) => scoreSearchItemForSurvivor(s, b.item, curBType) - scoreSearchItemForSurvivor(s, a.item, curBType));
      }
      return { status: 'action', action: { type: 'loot', target: candidates[0].item } };
    }
    // Fallback: if inside Maple House and Base Crate holds the requested item, take it from Base Crate!
    if (want && homeBase && curBId === homeBase.id && baseCrateTile) {
      const hasStock = (want === 'ammo_pistol' || want === 'ammo') ? ((baseStash.ammo_pistol || baseStash.ammo || 0) > 0) : ((baseStash[want] || 0) > 0);
      if (hasStock) {
        const stashKey = (want === 'ammo_pistol' || want === 'ammo') ? 'ammo' : want;
        return { status: 'action', action: { type: 'goto', target: { tx: baseCrateTile.tx, tz: baseCrateTile.tz, buildingId: homeBase.id, takeStash: stashKey, label: `Base Crate (${stashKey})` } } };
      }
    }
    return { status: 'invalid', reason: `No ${want || 'item'} seen nearby (within 28m) — search a discovered building or scout(direction)` };
  }
  if (verb === 'break_in') {
    const ldr = doors.find((d) => d.locked && (!args.door || (d.lockLabel || '').toLowerCase().includes(String(args.door).toLowerCase()))) || POLICE_ARMOURY_DOOR;
    if (!ldr || !ldr.locked) return { status: 'invalid', reason: 'No locked door left to break into' };
    return { status: 'action', action: { type: 'break_in', target: ldr } };
  }
  if (verb === 'flee' || verb === 'hide') {
    if (args._dest && args._dest.tx !== undefined) {
      return { status: 'action', action: { type: 'hide', target: args._dest } };
    }
    const b = findBuildingByQuery(args.where) || homeBase || buildings[0];
    const dest = pick(b.interiorTiles) || b.centerTile;
    return { status: 'action', action: { type: 'hide', target: { tx: dest.tx, tz: dest.tz, buildingId: b.id, dropFlare: Boolean(args.dropFlare) } } };
  }
  // === FIX_V097_3_INDOOR_BED_SLEEP === (Sleep ONLY in a free indoor bed — auto-paths to nearest house/hotel bed first!)
  if (verb === 'sleep' || verb === 'rest') {
    const bed = (args._bed && (args._bed.occupantId === -1 || args._bed.occupantId === s.id)) ? args._bed : findBestAvailableBed(s, true);
    if (!bed) return { status: 'invalid', reason: 'No free indoor bed available' };
    s.conversationAwakeTimer = 0;
    s.aiNeedsThink = false;
    return { status: 'action', action: { type: 'sleep', target: bed } };
  }
  // === FIX_V0913_3_BUILD_WALLS_AND_UPGRADES === (Handle build("barricade") cleanly and allow walls/gates/watchtowers/traps!)
  if (verb === 'build') {
    if (args._bp && hasResources(s, args._bp.cost)) return { status: 'action', action: { type: 'build', target: { ...args._bp } } };
    let wantType = String(args.type || args.structure || args.item || '').toLowerCase().trim();
    if (wantType.includes('barricade')) {
      const openDr = homeBase?.doors?.find((d) => !d.barricade || d.barricade.hp < d.barricade.maxHp);
      if (openDr && hasResources(s, { wood: 1 })) {
        return { status: 'action', action: { type: 'barricade', target: { kind: 'door', obj: openDr } } };
      }
      wantType = 'wall'; // Doors already barricaded -> build real perimeter wooden wall!
    } else if (wantType.includes('tower')) wantType = 'watchtower';
    else if (wantType.includes('spike') || wantType.includes('trap')) wantType = 'spiketrap';
    else if (wantType.includes('gate')) wantType = 'gate';
    else if (wantType.includes('wall') || wantType.includes('fence')) wantType = 'wall';
    const bp = baseBlueprints.find((x) => {
      const exists = structures.some((st) => st.hp > 0 && st.tx === x.tx && st.tz === x.tz && st.type === x.structureType);
      if (exists) return false;
      return !wantType || x.structureType.includes(wantType);
    });
    if (!bp) return { status: 'invalid', reason: `No open blueprint slot for "${wantType || 'structure'}"` };
    if (!hasResources(s, bp.cost)) return { status: 'invalid', reason: `Need ${Object.entries(bp.cost).map(([k, v]) => `${v} ${k}`).join(', ')} to build ${bp.label}` };
    return { status: 'action', action: { type: 'build', target: { ...bp } } };
  }
  if (verb === 'upgrade') {
    if (args._structureId !== undefined && args._cost && hasResources(s, args._cost)) {
      return { status: 'action', action: { type: 'upgrade', target: { structureId: args._structureId, cost: args._cost, buildingId: homeBase ? homeBase.id : -1 } } };
    }
    const wantType = String(args.type || '').toLowerCase();
    for (const st of structures) {
      if (st.hp <= 0 || st.tier >= st.maxTier) continue;
      if (wantType && !st.type.includes(wantType)) continue;
      let cost = null;
      if ((st.type === 'wall' || st.type === 'gate') && st.tier === 1) cost = { concrete: 2 };
      else if ((st.type === 'wall' || st.type === 'gate') && st.tier === 2) cost = { steel: 2 };
      else if (st.type === 'watchtower' && st.tier === 1) cost = { steel: 2 };
      if (cost && hasResources(s, cost)) {
        return { status: 'action', action: { type: 'upgrade', target: { structureId: st.id, cost, buildingId: homeBase ? homeBase.id : -1 } } };
      }
    }
    const hasAnyBuilt = structures.some((st) => st.hp > 0 && (st.type === 'wall' || st.type === 'gate' || st.type === 'watchtower'));
    if (!hasAnyBuilt) {
      return { status: 'invalid', reason: '0 perimeter walls/gates built yet! Call build("wall") or build("gate") (2 wood) first before upgrading with concrete/steel.' };
    }
    return { status: 'invalid', reason: `Need 2 concrete (for Tier 2) or 2 steel (for Tier 3) to upgrade ${wantType || 'structure'}` };
  }
  if (verb === 'build_road') {
    if (!homeBase) return { status: 'invalid', reason: 'No Home Base to connect road from' };
    if (args._toId !== undefined && hasResources(s, { wood: 3 })) {
      const dr0 = homeBase.doors[0] || homeBase.centerTile;
      return { status: 'action', action: { type: 'secureRoad', target: { fromId: homeBase.id, toId: args._toId, tx: dr0.tx, tz: dr0.tz, buildingId: homeBase.id, cost: { wood: 3 } } } };
    }
    const destB = findBuildingByQuery(args.place || args.to || args.building) || buildings.find((b) => ['police', 'grocery', 'hardware', 'pharmacy'].includes(b.type) && !securedRoutes.has(`${homeBase.id}->${b.id}`));
    if (!destB || destB.id === homeBase.id) return { status: 'invalid', reason: 'Need a valid destination landmark for Safe Road' };
    if (securedRoutes.has(`${homeBase.id}->${destB.id}`)) return { status: 'invalid', reason: `Safe Road to ${destB.name} is already built` };
    const roadCost = { wood: 3 };
    if (!hasResources(s, roadCost)) return { status: 'invalid', reason: 'Need 3 wood to build Safe Road' };
    const dr = homeBase.doors[0] || homeBase.centerTile;
    return { status: 'action', action: { type: 'secureRoad', target: { fromId: homeBase.id, toId: destB.id, tx: dr.tx, tz: dr.tz, buildingId: homeBase.id, cost: roadCost } } };
  }
  // === FIX_V097_4_BASE_DEFENSE_AND_REPAIR === (Repair damaged structures OR re-barricade breached doors/windows!)
  if (verb === 'repair') {
    if (args._structureId !== undefined && hasResources(s, { wood: 1 })) {
      return { status: 'action', action: { type: 'repair', target: { structureId: args._structureId, buildingId: homeBase ? homeBase.id : -1 } } };
    }
    const dmg = structures.find((st) => st.hp > 0 && st.hp < st.maxHp * 0.92);
    if (dmg) {
      if (!hasResources(s, { wood: 1 })) return { status: 'invalid', reason: 'Need 1 wood to repair' };
      return { status: 'action', action: { type: 'repair', target: { structureId: dmg.id, buildingId: homeBase ? homeBase.id : -1 } } };
    }
    if (hasResources(s, { wood: 1 })) {
      // === FIX_V0915_5_BARRICADE_NULL_GOAL === (Default to weakest reachable door/window of current building or Maple House!)
      const opening = findReachableBarricadeOpening(s, homeBase);
      if (opening) return { status: 'action', action: { type: 'barricade', target: opening } };
      const missBp = baseBlueprints.find((bp) => !structures.some((st) => st.hp > 0 && st.tx === bp.tx && st.tz === bp.tz && st.type === bp.structureType) && hasResources(s, bp.cost));
      if (missBp) return { status: 'action', action: { type: 'build', target: { ...missBp } } };
    }
    return { status: 'invalid', reason: 'No damaged structures or open reachable doors/windows to repair' };
  }
  if (verb === 'barricade') {
    if (!hasResources(s, { wood: 1 })) return { status: 'invalid', reason: 'Need 1 wood to barricade' };
    if (args._barricade && args._barricade.obj) return { status: 'action', action: { type: 'barricade', target: args._barricade } };
    // === FIX_V0915_5_BARRICADE_NULL_GOAL === (Default to survivor's current building's or Maple House's weakest reachable door/window!)
    const opening = findReachableBarricadeOpening(s, null);
    if (opening) return { status: 'action', action: { type: 'barricade', target: opening } };
    return { status: 'invalid', reason: 'All reachable doors and windows are already barricaded' };
  }
  if (verb === 'craft') {
    // No Workbench needed! Craft Wood Armour (2 wood) or Steel Armour (2 steel) directly!
    const want = String(args.item || 'armor').toLowerCase();
    const cur = worldToTile(s.x, s.z);
    if ((want.includes('steel') || s.armorTier >= 2) && s.armorTier < 3) {
      if (hasResources(s, ARMOR_TIERS[3].cost)) {
        return { status: 'action', action: { type: 'craft', target: { item: 'armor_t3', tier: 3, tx: cur.tx, tz: cur.tz, buildingId: -1 } } };
      }
      return { status: 'invalid', reason: 'Need 2 steel to craft Tier 3 Steel Armour' };
    }
    if (s.armorTier < 1) {
      if (hasResources(s, ARMOR_TIERS[1].cost)) {
        return { status: 'action', action: { type: 'craft', target: { item: 'armor_t1', tier: 1, tx: cur.tx, tz: cur.tz, buildingId: -1 } } };
      }
      return { status: 'invalid', reason: 'Need 2 wood to craft Tier 1 Wood Armour' };
    }
    return { status: 'invalid', reason: 'Already wearing Tier 1+ armour — loot a Police Vest (Tier 2) or craft Steel Armour (2 steel)' };
  }

  return { status: 'invalid', reason: `Unknown verb "${verb}"` };
}

export { deliverSpeech, executeVerbAction, findNearestChoppableTree, findReachableBarricadeOpening, runCloseRangeVerbNow, scoreSearchItemForSurvivor };
