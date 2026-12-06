import { clamp, tileToWorld, worldToTile } from './config.js';
import { DISTRICTS, buildingGrid, buildings, getDistrictAtTile, treeSpots } from './world.js';
import { ARMOR_TIERS, baseBlueprints, baseStash, getBaseRepairTargets, hasLineOfSight, hasResources, homeBase, isStarterBaseShellReady, structures } from './base.js';
import { getInventoryCount, survivors } from './survivors.js';
import { getEquippedWeapon } from './weapons.js';
import { compassDirection, getHeardNoisesFor } from './noise.js';
import { getLootedPlacesList, getRecentHeardLines, isPlaceItemGone } from './memory.js';
import { RUN_LENGTH_DAYS } from './overlay.js';
import { RESCUE_LZ_TILE, getActiveAirdrops, getRescueChopperState } from './events.js';

// === PURE_SANDBOX_OBSERVATION === (3 Materials: Wood/Concrete/Steel, Bandages/Antibiotics, Fog-of-War, Rescue Chopper!)
function formatCarriedItems(s) {
  const parts = [];
  for (const [k, v] of Object.entries(s.inventory || {})) {
    if (v > 0) parts.push(`${k}:${v}`);
  }
  return parts.length ? parts.join(', ') : 'none';
}


// === FIX_V097_5_AXE_CHOP_TREE & FIX_V098_2_GUARANTEED_AXES_AND_HINT ===
function getAxeLocationsInfo(s) {
  const hw = buildings.find((b) => b.type === 'hardware');
  const mall = buildings.find((b) => b.type === 'mall');
  const hwPos = hw ? tileToWorld(hw.centerTile.tx, hw.centerTile.tz) : null;
  const mallPos = mall ? tileToWorld(mall.centerTile.tx, mall.centerTile.tz) : null;
  const hwDist = hwPos ? Math.round(Math.hypot(hwPos.x - s.x, hwPos.z - s.z)) : null;
  const mallDist = mallPos ? Math.round(Math.hypot(mallPos.x - s.x, mallPos.z - s.z)) : null;
  const teamHasAxe = survivors.some((o) => !o.dead && !o.extracted && o.weapons && o.weapons.includes('axe'));
  return { teamHasAxe, hwDist, mallDist };
}

function buildAxeAndTreeLine(s) {
  const hasAxe = Boolean(s.weapons && s.weapons.includes('axe'));
  let nearestTreeDist = Infinity;
  for (const t of treeSpots) {
    if (t.chopped) continue;
    const d = Math.hypot(t.wx - s.x, t.wz - s.z);
    if (d < nearestTreeDist) nearestTreeDist = d;
  }
  if (hasAxe) {
    const distTxt = Number.isFinite(nearestTreeDist) ? `${Math.round(nearestTreeDist)}m` : 'nearby';
    return `chop_tree available (nearest tree ${distTxt}) — send action {"verb":"chop_tree","args":{}} to chop it for +3 wood!`;
  }
  const { teamHasAxe, hwDist, mallDist } = getAxeLocationsInfo(s);
  if (!teamHasAxe) {
    return `NO AXE YET: Hardware Store (${hwDist !== null ? hwDist + 'm' : 'downtown'}) and Small Mall (${mallDist !== null ? mallDist + 'm' : 'east'}) (plus Red Barn & Edgewater Farmhouse) have Fire Axes — go get one before Day 2!`;
  }
  const kp = s.memory?.knownPlaces || {};
  const axePlaces = ['Hardware Store', 'Small Mall', 'Red Barn', 'Edgewater Farmhouse'].filter((n) => kp[n]);
  if (axePlaces.length > 0) {
    return `AXE HINT: Fire Axes for chop_tree can be found at your discovered spot(s): ${axePlaces.join(', ')}.`;
  }
  return '';
}

// === FIX_8_CAN_BUILD_NOW_PROMPT === (Live affordable builds from survivor bag + Base Crate!)
function buildCanBuildNowLine(s) {
  const canDo = [];
  if (homeBase && hasResources(s, { wood: 1 })) {
    const openDoor = homeBase.doors.find((d) => !d.barricade || d.barricade.hp < d.barricade.maxHp);
    if (openDoor) canDo.push('barricade (1🪵)');
  }
  const seenTypes = new Set();
  for (const bp of baseBlueprints) {
    if (seenTypes.has(bp.structureType)) continue;
    const exists = structures.some((st) => st.hp > 0 && st.tx === bp.tx && st.tz === bp.tz && st.type === bp.structureType);
    if (exists) continue;
    if (hasResources(s, bp.cost)) {
      seenTypes.add(bp.structureType);
      const w = bp.cost.wood || 0;
      // === FIX_V0913_3_BUILD_WALLS_AND_UPGRADES === (Show exact callable JSON verb so LLMs actually build outer walls/gates/watchtowers!)
      canDo.push(`build("${bp.structureType}") (${w}🪵)`);
    }
  }
  // Check upgrades (Concrete -> Steel)
  const canConc = structures.some((st) => st.hp > 0 && (st.type === 'wall' || st.type === 'gate') && st.tier === 1) && hasResources(s, { concrete: 2 });
  const canSteel = structures.some((st) => st.hp > 0 && (((st.type === 'wall' || st.type === 'gate') && st.tier === 2) || (st.type === 'watchtower' && st.tier === 1))) && hasResources(s, { steel: 2 });
  if (canConc) canDo.push('upgrade("wall") to Concrete (2🧱)');
  if (canSteel) canDo.push('upgrade("wall") to Steel (2🔩)');
  // Check armour crafting
  if (s.armorTier < 1 && hasResources(s, ARMOR_TIERS[1].cost)) canDo.push('wood armour (2🪵)');
  if (s.armorTier < 3 && hasResources(s, ARMOR_TIERS[3].cost)) canDo.push('steel armour (2🔩)');
  return canDo.length ? `CAN BUILD NOW (bag + Base Crate): ${canDo.join(', ')}.` : '';
}


// === FIX_V096_NEED_WEIGHTS === (Bodily pressure scores 0-100 so AI knows what to prioritize without forcing actions!)
function buildPriorityWeightsLine(s, worldState, visZ, closestZ, closestZD, chopper) {
  const { hour, dayCount } = worldState;
  const isNight = hour >= 20 || hour < 5.5;
  const daysLeft = Math.max(0, RUN_LENGTH_DAYS - dayCount);
  const pressures = [];

  // 1. Rescue Helicopter Extraction (Day 30)
  if (chopper && (chopper.state === 'descending' || chopper.state === 'landed')) {
    pressures.push({ w: 99, text: `CRITICAL (99): RESCUE CHOPPER at Downtown Park LZ — move_to("Downtown Park LZ") before 18:00!` });
  }

  // 2. Immediate Combat Threat
  if (visZ > 0 && closestZ && closestZD < 8) {
    pressures.push({ w: 98, text: `CRITICAL (98): ${closestZ.zType} zombie ${Math.round(closestZD)}m away — fight or flee!` });
  }

  // === FIX_V097_2_ANTIBIOTICS_CURE === (Always warn loudly if infected and holding unused antibiotics!)
  if (s.infected) {
    const remH = Math.max(0, 24 - (s.infectionHours || 0));
    if ((s.inventory.antibiotics || 0) > 0) {
      pressures.push({ w: 99, text: `CRITICAL (99): YOU ARE INFECTED — antibiotics in bag NOT used yet! Call use("antibiotics") NOW!` });
    } else {
      // === FIX_V0914_2_INFECTION_OVERRIDES_DUSK & FIX_V0915_2_EMPTY_PLACE_MEMORY === (List NEXT available antibiotics source if St. Jude Hospital is marked GONE!)
      const infW = remH < 8 ? 99 : 98;
      const nextSources = [];
      if ((baseStash.antibiotics || 0) > 0) nextSources.push('Base Crate (take_stash("antibiotics"))');
      const allyWithAb = survivors.find((o) => !o.dead && !o.extracted && o.id !== s.id && (o.inventory?.antibiotics || 0) > 0);
      if (allyWithAb) nextSources.push(`${allyWithAb.name} (carrying antibiotics — ask/trade)`);
      const dropWithAb = getActiveAirdrops().find((ad) => ad.items.some((it) => it && !it.taken && it.type === 'antibiotics'));
      if (dropWithAb) nextSources.push(`${dropWithAb.name}`);
      if (!isPlaceItemGone(s, 'St. Jude Hospital', 'antibiotics')) nextSources.push('St. Jude Hospital');
      if (!isPlaceItemGone(s, 'Pharmacy', 'antibiotics')) nextSources.push('Pharmacy');
      if (!isPlaceItemGone(s, 'Police Station', 'antibiotics')) nextSources.push('Police Station (armoury)');
      const abHint = nextSources.length > 0
        ? `Go to ${nextSources[0]} -> search -> use("antibiotics") NOW (other sources: ${nextSources.slice(1).join(', ') || 'none'})!`
        : 'All known medical spots empty — check Base Crate, ask allies, or watch for Supply Airdrop!';
      pressures.push({ w: infW, text: `CRITICAL (${infW}): INFECTED (${remH.toFixed(0)}h left) — ${abHint}` });
    }
  }

  // 4. Dehydration (with explicit HP-drain cause-and-effect!)
  const dehydratingHP = s.thirst <= 2;
  if (s.thirst < 50) {
    const w = dehydratingHP ? 96 : Math.round(clamp((50 - s.thirst) * 1.9, 20, 94));
    const fixHint = (s.inventory.water || 0) > 0
      ? 'drink your water NOW'
      : 'get water (Base Crate, stores, or Farm Water Pump)';
    const hpNote = dehydratingHP ? ' — LOSING HP EVERY SECOND! Drinking stops this; bandages WILL NOT.' : '';
    pressures.push({ w, text: `${w >= 88 ? 'CRITICAL' : w >= 60 ? 'HIGH' : 'MED'} (${w}): THIRST ${Math.round(s.thirst)}%${hpNote} — ${fixHint}.` });
  }

  // 5. Starvation (with explicit HP-drain cause-and-effect!)
  const starvingHP = s.hunger <= 2;
  if (s.hunger < 50) {
    const w = starvingHP ? 96 : Math.round(clamp((50 - s.hunger) * 1.9, 20, 94));
    const fixHint = (s.inventory.food || 0) > 0
      ? 'eat your food NOW'
      : 'get food (Base Crate or Grocery/houses)';
    const hpNote = starvingHP ? ' — LOSING HP EVERY SECOND! Eating stops this; bandages WILL NOT.' : '';
    pressures.push({ w, text: `${w >= 88 ? 'CRITICAL' : w >= 60 ? 'HIGH' : 'MED'} (${w}): HUNGER ${Math.round(s.hunger)}%${hpNote} — ${fixHint}.` });
  }

  // 6. Exhaustion / Sleep (+20 weight at night so survivors actually rest at night instead of wandering at 0 energy!)
  if (s.energy < 48 || (isNight && s.energy < 65)) {
    let w = s.energy < 48 ? Math.round(clamp((48 - s.energy) * 1.9, 15, 88)) : 28;
    if (isNight) w = Math.min(92, w + 20);
    if (s.energy <= 10) w = Math.max(w, 90);
    const eHint = s.energy <= 10
      ? 'EXHAUSTED (half speed, weak attacks, risk of collapse) — return to Maple House and sleep!'
      : isNight
        ? 'Night & tired — return to Maple House and sleep in a bed.'
        : 'Low energy — plan to sleep soon.';
    pressures.push({ w, text: `${w >= 85 ? 'HIGH' : 'MED'} (${w}): ENERGY ${Math.round(s.energy)}% — ${eHint}` });
  }

  // 7. Injury / HP
  if (s.health < 75) {
    let w = Math.round(clamp((75 - s.health) * 1.35, 25, 90));
    if (starvingHP || dehydratingHP) {
      w = Math.min(w, 72); // Fix starvation/dehydration ABOVE bandaging!
      pressures.push({ w, text: `MED (${w}): HP ${Math.round(s.health)}/100 dropping from starvation/dehydration — eat/drink FIRST, bandages alone won't stop drain.` });
    } else {
      const bHint = (s.inventory.bandage || 0) > 0 ? 'use("bandage")' : 'find bandages (Base Crate / Pharmacy)';
      pressures.push({ w, text: `${w >= 75 ? 'HIGH' : 'MED'} (${w}): WOUNDED (HP ${Math.round(s.health)}/100) — ${bHint}.` });
    }
  }

  // === FIX_V098_5_SHARE_ANTIBIOTICS === (If I hold antibiotics and a teammate is infected, share immediately!)
  if ((s.inventory.antibiotics || 0) > 0) {
    const infMate = survivors.find((o) => !o.dead && !o.extracted && o.id !== s.id && o.infected);
    if (infMate) {
      pressures.push({ w: 95, text: `CRITICAL (95): ${infMate.name} is INFECTED — give antibiotics to ${infMate.name} now!` });
    }
  }

  // === FIX_V098_1_RETURN_BEFORE_DUSK === (Real distance-aware departure timer: hoursToBase = dist / 34 tiles/h!)
  const curT = worldToTile(s.x, s.z);
  const inHomeBase = Boolean(homeBase && buildingGrid[curT.tz][curT.tx] === homeBase.id);
  // === FIX_V0914_2_INFECTION_OVERRIDES_DUSK === (Never pull an infected survivor away from getting antibiotics at dusk!)
  if (homeBase && !inHomeBase && !s.infected) {
    const bPos = tileToWorld(homeBase.centerTile.tx, homeBase.centerTile.tz);
    const distToBase = Math.hypot(s.x - bPos.x, s.z - bPos.z);
    const hoursToBase = distToBase / 34;
    if ((hour + hoursToBase) >= 17.5 && hour < 22.0) {
      pressures.push({ w: 96, text: `CRITICAL (96): Maple House is ${hoursToBase.toFixed(1)}h (${Math.round(distToBase)}m) away — leave NOW or you will be caught outside at dusk!` });
    } else if (hour >= 18.0 || hour < 5.0) {
      pressures.push({ w: 83, text: `HIGH (83): Dusk/Night — gather inside Maple House base and prepare to sleep!` });
    }
  }

  // === FIX_V098_2_GUARANTEED_AXES_AND_HINT === (Push grabbing a Fire Axe on Day 1 afternoon if nobody holds one!)
  const axeInfo = getAxeLocationsInfo(s);
  if (!axeInfo.teamHasAxe && dayCount === 1 && hour >= 12 && hour < 17) {
    pressures.push({ w: 80, text: `HIGH (80): NO AXE YET — Hardware Store (${axeInfo.hwDist !== null ? axeInfo.hwDist + 'm' : 'downtown'}) / Small Mall / Red Barn have Fire Axes; go get one before Day 2!` });
  }

  // === FIX_V098_3_REPAIR_WOOD_CHECK & FIX_V097_4_BASE_DEFENSE_AND_REPAIR === (Only push REPAIR when wood >= 1; otherwise GATHER WOOD!)
  const repairList = getBaseRepairTargets();
  if (repairList.length > 0) {
    const rep = repairList[0];
    const availWood = (s.inventory.wood || 0) + (baseStash.wood || 0);
    if (availWood >= 1) {
      pressures.push({ w: 85, text: `HIGH (85): REPAIR ${rep.name} — use repair!` });
    } else {
      pressures.push({ w: 84, text: `GATHER WOOD (84): need wood to repair ${rep.name} — loot planks or chop_tree!` });
    }
  }
  if (homeBase && dayCount === 1 && hour >= 16 && hour < 21) {
    const openDoorOrWin = homeBase.doors.some((d) => !d.barricade) || homeBase.windows.some((w) => !w.barricade);
    if (openDoorOrWin) {
      pressures.push({ w: 84, text: `HIGH (84): Before dusk: barricade Maple House doors/windows (use barricade / build wall)!` });
    }
  }

  // === FIX_V0910_2_UPGRADE_GOAL & FIX_V0913_3_BUILD_WALLS_AND_UPGRADES === (Push building outer walls/gates first, then upgrading with concrete/steel!)
  const alivePerimeter = structures.filter((st) => st.hp > 0 && (st.type === 'wall' || st.type === 'gate' || st.type === 'watchtower')).length;
  const totalWoodAvail = (s.inventory.wood || 0) + (baseStash.wood || 0);
  const totalConcAvail = (s.inventory.concrete || 0) + (baseStash.concrete || 0);
  const hasWoodWall = structures.some((st) => st.hp > 0 && (st.type === 'wall' || st.type === 'gate') && st.tier === 1);
  if (hasWoodWall && totalConcAvail >= 2) {
    pressures.push({ w: 82, text: `HIGH (82): You have ${totalConcAvail} concrete — call upgrade("wall") or upgrade("gate") NOW before RAID night!` });
  } else if (alivePerimeter < 4 && (dayCount >= 2 || totalWoodAvail >= 2 || totalConcAvail >= 2)) {
    const buildHint = totalWoodAvail >= 2
      ? `You have ${totalWoodAvail} wood — call build("wall") or build("gate") NOW (barricading windows is NOT enough for raids)!`
      : `Chop trees with an axe for wood, then call build("wall") and build("gate") around Maple House (you have ${alivePerimeter} outer structures)!`;
    pressures.push({ w: 78, text: `HIGH (78): FORTIFY BASE PERIMETER — ${buildHint}` });
  } else if (!isNight && (isStarterBaseShellReady() || dayCount >= 3) && hasWoodWall) {
    pressures.push({ w: 68, text: `MED (68): Upgrade wood walls/gates with concrete (Construction Yard/Hardware) & steel (Police Armoury/Fort Echo) before next RAID night!` });
  }
  if (!isNight && (baseStash.antibiotics || 0) < 2 && (s.inventory.antibiotics || 0) === 0) {
    pressures.push({ w: 64, text: `MED (64): Stockpile antibiotics from St. Jude Hospital / Pharmacy in daytime so bites never kill the team at night.` });
  }

  // 8. Base Defense / Gear / Exploration baseline (rises to 75 during Final 5 Days!)
  const prepW = daysLeft <= 4 ? 75 : 42;
  pressures.push({
    w: prepW,
    text: `${prepW >= 70 ? 'HIGH' : 'LOW'} (${prepW}): ${daysLeft <= 4 ? 'FINAL SIEGE — fortify walls, repair & hold until Day 30 chopper!' : 'Stable survival — build/upgrade defenses, loot better gear, or scout.'}`
  });

  pressures.sort((a, b) => b.w - a.w);
  return `PRIORITIES NOW (highest weight first): ${pressures.slice(0, 3).map((p) => p.text).join(' | ')}`;
}

// === FIX_V096_ANTI_LOOP_AND_OVERUSE ===
function buildAntiLoopNotice(s) {
  const rv = s.recentVerbs || [];
  if (rv.length < 3) return '';
  const tail = rv.slice(-4);
  const counts = {};
  for (const v of tail) counts[v] = (counts[v] || 0) + 1;
  const stuck = Object.entries(counts).find(([v, c]) => c >= 3 && !['move_to', 'scout', 'attack', 'shoot', 'search', 'build'].includes(v));
  if (stuck) {
    return `ANTI-LOOP NOTICE: You repeated "${stuck[0]}" ${stuck[1]} times recently — break the loop and take a different productive action!`;
  }
  // === FIX_V098_6_GIVE_LOOP_GUARD === (Detect give ping-pong of the same item to the same target!)
  const gp = s.recentGivePairs || [];
  if (gp.length >= 2) {
    const lastKey = gp[gp.length - 1];
    const sameCnt = gp.filter((k) => k === lastKey).length;
    if (sameCnt >= 2) {
      return `ANTI-LOOP NOTICE: You already did "${lastKey}" ${sameCnt} times — stop trading the same item back and forth and do something else!`;
    }
  }
  return '';
}

function buildObservationReport(s, worldState) {
  const { hour, dayCount, zombies, activeEventSummary } = worldState;
  const hh = String(Math.floor(hour)).padStart(2, '0');
  const mm = String(Math.floor((hour % 1) * 60)).padStart(2, '0');
  const phase = (hour >= 20 || hour < 5.5) ? 'night' : (hour >= 17.5 ? 'dusk' : (hour < 8 ? 'dawn' : 'day'));
  const nowGameSec = dayCount * 86400 + hour * 3600;
  const daysLeft = Math.max(0, RUN_LENGTH_DAYS - dayCount);

  const curTile = worldToTile(s.x, s.z);
  const dId = getDistrictAtTile(curTile.tx, curTile.tz);
  const dObj = DISTRICTS.find((d) => d.id === dId);
  const bId = buildingGrid[curTile.tz][curTile.tx];
  const baseDistNote = homeBase && bId !== homeBase.id
    ? (() => {
        const bp = tileToWorld(homeBase.centerTile.tx, homeBase.centerTile.tz);
        const dBase = Math.round(Math.hypot(s.x - bp.x, s.z - bp.z));
        return ` · Maple House ${dBase}m (${(dBase / 34).toFixed(1)}h) away`;
      })()
    : '';
  const locStr = `${dObj ? dObj.name : dId}${bId >= 0 ? ` inside ${buildings[bId].name}` : ' outdoors'}${baseDistNote}`;

  const injuries = s.health < 35 ? 'critical wounds' : s.health < 70 ? 'wounded' : 'none';
  const infectLine = s.infected
    ? ((s.inventory.antibiotics || 0) > 0
      ? `YES (${s.infectionHours.toFixed(1)}h) — YOU ARE INFECTED — antibiotics in bag NOT used yet!`
      : `YES (${s.infectionHours.toFixed(1)}h since bite! Turns at 24h without antibiotics!)`)
    : 'no';
  const wDef = getEquippedWeapon(s);
  const ammoStr = `pistol:${s.ammoByType?.pistol || 0}, shotgun:${s.ammoByType?.shotgun || 0}, rifle:${s.ammoByType?.rifle || 0}`;
  const weaponsOwned = (s.weapons || []).join(',');
  const armorNames = ['none', 'Wood Armour', 'Police Vest', 'Steel/Mil Armour'];
  const armorStr = s.armor > 0 ? `${armorNames[s.armorTier] || 'Armour'} (${Math.round(s.armor)} dur)` : 'none';

  const chopper = getRescueChopperState();

  let visZ = 0;
  let closestZ = null;
  let closestZD = 999;
  for (const z of zombies) {
    if (z.dead) continue;
    const d = Math.hypot(z.x - s.x, z.z - s.z);
    if (d <= 26 && hasLineOfSight(s.x, s.z, z.x, z.z, false)) {
      visZ++;
      if (d < closestZD) { closestZD = d; closestZ = z; }
    }
  }
  const zLine = visZ > 0
    ? `${visZ} visible (closest ${closestZ.zType} ${Math.round(closestZD)}m ${compassDirection(s.x, s.z, closestZ.x, closestZ.z)})`
    : 'none visible';

  const nearSurv = [];
  for (const o of survivors) {
    if (o.dead || o.extracted || o.id === s.id) continue;
    const d = Math.hypot(o.x - s.x, o.z - s.z);
    if (d <= 28) {
      const oAct = o.sleepingBed ? 'sleeping' : (o.action ? o.action.type : 'idle');
      const oHold = getEquippedWeapon(o).name;
      const flags = [];
      if (o.health < 65) flags.push('injured');
      const sawBite = o.witnessedBiteBy && o.witnessedBiteBy.has(s.id);
      const inspectedInf = o.knownInfectedBy && o.knownInfectedBy.has(s.id);
      const checkedClean = o.checkedCleanBy && o.checkedCleanBy.has(s.id) && !o.hasSymptoms;
      if (inspectedInf) flags.push('CONFIRMED INFECTED');
      else if ((sawBite && !checkedClean) || (o.hasSymptoms && d < 8)) flags.push('bitten?/coughing');
      else if (checkedClean) flags.push('checked clean');
      const flagStr = flags.length ? ` [${flags.join(', ')}]` : '';
      const talkTag = d <= 10.5 ? 'talk range' : 'shout range';
      nearSurv.push(`${o.name} (${Math.round(d)}m ${compassDirection(s.x, s.z, o.x, o.z)}, ${talkTag}, holds ${oHold}, ${oAct}${flagStr})`);
    }
  }

  const noises = getHeardNoisesFor(s);
  const aliveStructs = structures.filter((st) => st.hp > 0);
  const damagedStructs = aliveStructs.filter((st) => st.hp < st.maxHp * 0.75).length;

  const basePos = homeBase ? tileToWorld(homeBase.centerTile.tx, homeBase.centerTile.tz) : null;
  const nearBase = Boolean(homeBase && (bId === homeBase.id || (basePos && Math.hypot(s.x - basePos.x, s.z - basePos.z) <= 14)));
  const liveStashSummary = `wood:${baseStash.wood || 0}, concrete:${baseStash.concrete || 0}, steel:${baseStash.steel || 0}, food:${baseStash.food || 0}, water:${baseStash.water || 0}, bandage:${baseStash.bandage || 0}, antibiotics:${baseStash.antibiotics || 0}, ammoP:${baseStash.ammo_pistol || 0}`;
  const mem = s.memory || { longTerm: '', plan: '', events: [], keyEvents: [], recentHeard: [], opinions: {}, knownPlaces: {} };
  if (nearBase && s.memory) {
    s.memory.lastBaseStashNote = `D${dayCount} ${hh}:${mm} -> ${liveStashSummary}`;
  }
  const baseLine = nearBase
    ? `BASE (${homeBase.name}, you are here): ${aliveStructs.length} structures (${damagedStructs} damaged). Live Crate: ${liveStashSummary}.`
    : `BASE (${homeBase ? homeBase.name : 'none'}, away): Last seen Crate: ${mem.lastBaseStashNote || 'unknown'}.`;

  const allDirs = ['north', 'east', 'northeast', 'northwest', 'southeast'];
  const exp = mem.exploredDirs || new Set();
  const unexp = allDirs.filter((dir) => !exp.has(dir));
  const exploreHint = unexp.length
    ? `Unexplored directions: ${unexp.join(', ')}. Suburb houses only have basic scraps — bigger, rarer loot (axes, concrete, guns, cures, steel & military gear) lies further out.`
    : 'You have scouted widely — gather Concrete/Steel and firearms for the Final 5 Days siege.';

  const opStr = Object.entries(mem.opinions || {})
    .map(([k, v]) => `${k} [${v.mood.toUpperCase()}]: ${v.text}`)
    .join(' | ') || 'none yet';
  const keyHist = (mem.keyEvents || []).slice(-6).join(' | ') || 'none yet';
  const knownStr = Object.entries(mem.knownPlaces || {})
    .slice(0, 8)
    .map(([k, v]) => `${k}: ${v}`)
    .join(' ; ') || 'Maple House only (use scout to discover town!)';
  const last5 = (mem.events || []).slice(-5).join(' | ') || 'none';
  const heardFresh = getRecentHeardLines(s, nowGameSec, 7200).join(' | ') || 'none';

  const chopperTopAlert = (chopper.state === 'landed' || chopper.state === 'descending')
    ? `CHOPPER LANDED at Downtown Park LZ (tile ${RESCUE_LZ_TILE.tx},${RESCUE_LZ_TILE.tz}) — leaves 18:00! Use move_to("Downtown Park LZ") NOW to board and escape!`
    : '';
  const priorityLine = buildPriorityWeightsLine(s, worldState, visZ, closestZ, closestZD, chopper);
  const antiLoopLine = buildAntiLoopNotice(s);
  const axeTreeLine = buildAxeAndTreeLine(s);
  const canBuildLine = buildCanBuildNowLine(s);

  // === FIX_V0912_2_FAILURE_FEEDBACK === (Surface LAST PLAN RESULT, recent 3 step outcomes, and plain BAG counts at the VERY TOP!)
  const invNow = s.inventory || {};
  const bagPlainLine = `BAG NOW: water ${invNow.water || 0}, food ${invNow.food || 0}, bandage ${invNow.bandage || 0}, antibiotics ${invNow.antibiotics || 0} (total ${getInventoryCount(s)}/${s.capacity}).`;
  const lastPlanLine = s.lastPlanResult
    ? `LAST PLAN RESULT: ${s.lastPlanResult}`
    : (s.lastActionError ? `LAST PLAN RESULT: FAILED — ${s.lastActionError}` : '');
  const recentStepsLine = Array.isArray(s.recentStepResults) && s.recentStepResults.length > 0
    ? `RECENT STEPS: ${s.recentStepResults.slice(-3).join(' | ')}`
    : '';

  const lines = [
    ...(chopperTopAlert ? [chopperTopAlert] : []),
    ...(lastPlanLine ? [lastPlanLine] : []),
    ...(recentStepsLine ? [recentStepsLine] : []),
    bagPlainLine,
    priorityLine,
    ...(antiLoopLine ? [antiLoopLine] : []),
    `IDENTITY: YOU ARE ${s.name}. You have NO preset job — choose your own survival strategy.`,
    `RESCUE GOAL: Rescue Helicopter lands Day ${RUN_LENGTH_DAYS} dawn at Downtown Park LZ (${daysLeft} days left). Hordes escalate weekly; Final 5 Days siege destroys weak wood walls.`,
    `TIME: Day ${dayCount}, ${hh}:${mm} (${phase}). LOC: ${locStr} (tile ${curTile.tx},${curTile.tz}).${activeEventSummary ? ` EVENT: ${activeEventSummary}` : ''}`,
    `BODY: HP ${Math.round(s.health)}/100, Hunger ${Math.round(s.hunger)}/100, Thirst ${Math.round(s.thirst)}/100, Energy ${Math.round(s.energy)}/100, Injuries: ${injuries}, Infected: ${infectLine}.`,
    `GEAR: Equipped ${wDef.name} (owned: ${weaponsOwned}); Ammo [${ammoStr}]; Armour: ${armorStr}; Bag (${getInventoryCount(s)}/${s.capacity}): ${formatCarriedItems(s)}.`,
    ...(canBuildLine ? [canBuildLine] : []),
    ...(axeTreeLine ? [axeTreeLine] : []),
    `CRAFT/BUILD: Barricade=1 wood; Wall/Gate/Trap/Wood Armour=2 wood; Watchtower/Road=3 wood; Upgrade Concrete=2 concrete; Upgrade Steel/Steel Armour=2 steel.`,
    `SENSES: Zombies: ${zLine}. Survivors nearby (talk <=10.5m, shout <=28m): ${nearSurv.length ? nearSurv.join('; ') : 'none'}. Noises: ${noises.length ? noises.join('; ') : 'quiet'}.`,
    baseLine,
    `EXPLORATION: ${exploreHint}`,
    `DISCOVERED PLACES: ${knownStr}`,
    `LOOTED PLACES (skip): ${getLootedPlacesList(s).join(', ') || 'none yet'}`,
    `PERMANENT HISTORY (NEVER FORGET): ${keyHist}`,
    `ALLIES & ENEMIES (OPINIONS): ${opStr}`,
    `MEMORY: ${mem.longTerm.slice(0, 150)}`,
    `PLAN: ${mem.plan || 'none'}`,
    `LAST EVENTS: ${last5}`,
    `RECENTLY SPOKEN TO YOU (last 2h): ${heardFresh}`
  ];
  if (s.lastActionError) {
    lines.push(`LAST ACTION FAILED: ${s.lastActionError}`);
  }
  return lines.join('\n');
}

export { buildObservationReport };
