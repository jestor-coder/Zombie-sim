import { tileToWorld, worldToTile } from './config.js';
import { DISTRICTS, buildingGrid, buildings, getDistrictAtTile, treeSpots } from './world.js';
import { ARMOR_TIERS, baseBlueprints, baseStash, hasLineOfSight, hasResources, homeBase, structures } from './base.js';
import { getInventoryCount, survivors } from './survivors.js';
import { getEquippedWeapon } from './weapons.js';
import { compassDirection, getHeardNoisesFor } from './noise.js';
import { getLootedPlacesList, getRecentHeardLines } from './memory.js';
import { RUN_LENGTH_DAYS } from './overlay.js';
import { RESCUE_LZ_TILE, getRescueChopperState } from './events.js';

// === PURE_SANDBOX_OBSERVATION === (3 Materials: Wood/Concrete/Steel, Bandages/Antibiotics, Fog-of-War, Rescue Chopper!)
function formatCarriedItems(s) {
  const parts = [];
  for (const [k, v] of Object.entries(s.inventory || {})) {
    if (v > 0) parts.push(`${k}:${v}`);
  }
  return parts.length ? parts.join(', ') : 'none';
}


// === FIX_7_AXE_AND_CHOP_TREE ===
function buildAxeAndTreeLine(s) {
  const hasAxe = Boolean(s.weapons && s.weapons.includes('axe'));
  let nearestTreeDist = Infinity;
  for (const t of treeSpots) {
    if (t.chopped) continue;
    const d = Math.hypot(t.wx - s.x, t.wz - s.z);
    if (d < nearestTreeDist) nearestTreeDist = d;
  }
  if (hasAxe) {
    return nearestTreeDist <= 10
      ? `CHOP_TREE AVAILABLE NOW: you hold Fire Axe and a tree is ${Math.round(nearestTreeDist)}m away — use chop_tree (+3 wood)!`
      : `AXE READY: you hold Fire Axe (nearest tree ${Number.isFinite(nearestTreeDist) ? Math.round(nearestTreeDist) + 'm' : 'far'} away — move outdoors and use chop_tree for +3 wood).`;
  }
  const kp = s.memory?.knownPlaces || {};
  const axePlaces = ['Hardware Store', 'Small Mall', 'Red Barn'].filter((n) => kp[n]);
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
      const lbl = bp.structureType === 'spiketrap' ? 'spike trap' : bp.structureType;
      canDo.push(`${lbl} (${w}🪵)`);
    }
  }
  // Check upgrades (Concrete -> Steel)
  const canConc = structures.some((st) => st.hp > 0 && (st.type === 'wall' || st.type === 'gate') && st.tier === 1) && hasResources(s, { concrete: 2 });
  const canSteel = structures.some((st) => st.hp > 0 && (((st.type === 'wall' || st.type === 'gate') && st.tier === 2) || (st.type === 'watchtower' && st.tier === 1))) && hasResources(s, { steel: 2 });
  if (canConc) canDo.push('upgrade concrete (2🧱)');
  if (canSteel) canDo.push('upgrade steel (2🔩)');
  // Check armour crafting
  if (s.armorTier < 1 && hasResources(s, ARMOR_TIERS[1].cost)) canDo.push('wood armour (2🪵)');
  if (s.armorTier < 3 && hasResources(s, ARMOR_TIERS[3].cost)) canDo.push('steel armour (2🔩)');
  return canDo.length ? `CAN BUILD NOW (bag + Base Crate): ${canDo.join(', ')}.` : '';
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
  const locStr = `${dObj ? dObj.name : dId}${bId >= 0 ? ` inside ${buildings[bId].name}` : ' outdoors'}`;

  const injuries = s.health < 35 ? 'critical wounds' : s.health < 70 ? 'wounded' : 'none';
  const infectLine = s.infected
    ? `YES (${s.infectionHours.toFixed(1)}h since bite! Turns at 24h without antibiotics!)`
    : 'no';
  const wDef = getEquippedWeapon(s);
  const ammoStr = `pistol:${s.ammoByType?.pistol || 0}, shotgun:${s.ammoByType?.shotgun || 0}, rifle:${s.ammoByType?.rifle || 0}`;
  const weaponsOwned = (s.weapons || []).join(',');
  const armorNames = ['none', 'Wood Armour', 'Police Vest', 'Steel/Mil Armour'];
  const armorStr = s.armor > 0 ? `${armorNames[s.armorTier] || 'Armour'} (${Math.round(s.armor)} dur)` : 'none';

  const urgentNeeds = [];
  if (s.thirst < 38) {
    urgentNeeds.push(s.inventory.water > 0
      ? 'DEHYDRATING: drink your water now!'
      : 'DEHYDRATING: find water (check Base Crate, nearby buildings, or scout for stores/farm pump)!');
  }
  if (s.hunger < 35) {
    urgentNeeds.push(s.inventory.food > 0 ? 'STARVING: eat food now!' : 'STARVING: find food soon!');
  }
  const chopper = getRescueChopperState();
  if (chopper.state === 'descending' || chopper.state === 'landed') {
    urgentNeeds.push(`🚁 RESCUE HELICOPTER IS AT ${RESCUE_LZ_TILE.label} (tile ${RESCUE_LZ_TILE.tx},${RESCUE_LZ_TILE.tz}) — move_to("Rescue Helicopter") before 18:00 to escape!`);
  }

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
  const axeTreeLine = buildAxeAndTreeLine(s);
  const canBuildLine = buildCanBuildNowLine(s);

  const lines = [
    ...(chopperTopAlert ? [chopperTopAlert] : []),
    `IDENTITY: YOU ARE ${s.name}. You have NO preset job — choose your own survival strategy.`,
    `RESCUE GOAL: Rescue Helicopter lands Day ${RUN_LENGTH_DAYS} dawn at Downtown Park LZ (${daysLeft} days left). Hordes escalate weekly; Final 5 Days siege destroys weak wood walls.`,
    `TIME: Day ${dayCount}, ${hh}:${mm} (${phase}). LOC: ${locStr} (tile ${curTile.tx},${curTile.tz}).${activeEventSummary ? ` EVENT: ${activeEventSummary}` : ''}`,
    `BODY: HP ${Math.round(s.health)}/100, Hunger ${Math.round(s.hunger)}/100, Thirst ${Math.round(s.thirst)}/100, Energy ${Math.round(s.energy)}/100, Injuries: ${injuries}, Infected: ${infectLine}.`,
    ...(urgentNeeds.length ? [`URGENT: ${urgentNeeds.join(' ')}`] : []),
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
