import { worldToTile } from './config.js';
import { DISTRICTS, buildingGrid, buildings, getDistrictAtTile } from './world.js';
import { baseStash, hasLineOfSight, homeBase, structures } from './base.js';
import { getInventoryCount, survivors } from './survivors.js';
import { getEquippedWeapon } from './weapons.js';
import { compassDirection, getHeardNoisesFor } from './noise.js';
import { getLootedPlacesList } from './memory.js';

// === AI_OBSERVATION_REPORT === (Plain text under ~380 words; private infection info ONLY for self!)
function formatCarriedItems(s) {
  const parts = [];
  for (const [k, v] of Object.entries(s.inventory || {})) {
    if (v > 0) parts.push(`${k}:${v}`);
  }
  return parts.length ? parts.join(', ') : 'none';
}

function buildObservationReport(s, worldState) {
  const { hour, dayCount, zombies, activeEventSummary } = worldState;
  const hh = String(Math.floor(hour)).padStart(2, '0');
  const mm = String(Math.floor((hour % 1) * 60)).padStart(2, '0');
  const phase = (hour >= 20 || hour < 5.5) ? 'night' : (hour >= 17.5 ? 'dusk' : (hour < 8 ? 'dawn' : 'day'));

  const curTile = worldToTile(s.x, s.z);
  const dId = getDistrictAtTile(curTile.tx, curTile.tz);
  const dObj = DISTRICTS.find((d) => d.id === dId);
  const bId = buildingGrid[curTile.tz][curTile.tx];
  const locStr = `${dObj ? dObj.name : dId}${bId >= 0 ? ` inside ${buildings[bId].name}` : ' outdoors'}`;

  // Body FACTS (ONLY self sees hidden infection status!)
  const injuries = s.health < 35 ? 'critical wounds' : s.health < 70 ? 'wounded' : 'none';
  const infectLine = s.infected
    ? `YES (${s.infectionHours.toFixed(1)}h since bite! Turns at 24h without antibiotics!)`
    : 'no';
  const wDef = getEquippedWeapon(s);
  const ammoStr = `pistol:${s.ammoByType?.pistol || 0}, shotgun:${s.ammoByType?.shotgun || 0}, rifle:${s.ammoByType?.rifle || 0}`;
  const weaponsOwned = (s.weapons || []).join(',');
  const armorStr = s.armor > 0 ? `Tier ${s.armorTier} (${Math.round(s.armor)} dur)` : 'none';

  // Urgent survival needs callout so survivors NEVER forget they are dehydrating!
  const urgentNeeds = [];
  if (s.thirst < 38) {
    urgentNeeds.push(s.inventory.water > 0
      ? 'DEHYDRATING: drink your water now!'
      : 'DEHYDRATING: go to Grocery Store or Edgewater Farm Water Pump (unlimited water) or pick_up(water)!');
  }
  if (s.hunger < 35) {
    urgentNeeds.push(s.inventory.food > 0 ? 'STARVING: eat food now!' : 'STARVING: get food at Grocery Store / Farm!');
  }

  // Visible zombies (line-of-sight within 26 tiles)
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

  // Nearby survivors (NO hidden infection! Only visible symptoms if close, or if they witnessed bite / inspected)
  const nearSurv = [];
  for (const o of survivors) {
    if (o.dead || o.id === s.id) continue;
    const d = Math.hypot(o.x - s.x, o.z - s.z);
    if (d <= 28) {
      const oAct = o.sleepingBed ? 'sleeping' : (o.action ? o.action.type : 'idle');
      const oHold = getEquippedWeapon(o).name;
      const flags = [];
      if (o.health < 65) flags.push('injured');
      const sawBite = o.witnessedBiteBy && o.witnessedBiteBy.has(s.id);
      const inspectedInf = o.knownInfectedBy && o.knownInfectedBy.has(s.id);
      if (inspectedInf) flags.push('CONFIRMED INFECTED');
      else if (sawBite || (o.hasSymptoms && d < 8)) flags.push('bitten?/coughing');
      const flagStr = flags.length ? ` [${flags.join(', ')}]` : '';
      const talkTag = d <= 10 ? 'in talk range' : 'shout range';
      nearSurv.push(`${o.name} (${Math.round(d)}m ${compassDirection(s.x, s.z, o.x, o.z)}, ${talkTag}, holds ${oHold}, ${oAct}${flagStr})`);
    }
  }

  const noises = getHeardNoisesFor(s);
  const aliveStructs = structures.filter((st) => st.hp > 0);
  const damagedStructs = aliveStructs.filter((st) => st.hp < st.maxHp * 0.75).length;
  const stashSummary = `food:${baseStash.food}, water:${baseStash.water}, meds:${baseStash.medkit}, wood:${baseStash.wood}, scrap:${baseStash.scrap}, nails:${baseStash.nails}, ammoP:${baseStash.ammo_pistol || 0}`;

  const mem = s.memory || { longTerm: '', plan: '', events: [], keyEvents: [], recentHeard: [], opinions: {}, knownPlaces: {} };
  const opStr = Object.entries(mem.opinions || {})
    .map(([k, v]) => `${k} [${v.mood.toUpperCase()}]: ${v.text}`)
    .join(' | ') || 'none yet';
  const keyHist = (mem.keyEvents || []).slice(-6).join(' | ') || 'none yet';
  const knownStr = Object.entries(mem.knownPlaces || {})
    .slice(0, 6)
    .map(([k, v]) => `${k}: ${v}`)
    .join(' ; ');
  const last5 = (mem.events || []).slice(-5).join(' | ') || 'none';
  const heard4 = (mem.recentHeard || []).slice(-4).join(' | ') || 'none';

  const lines = [
    `IDENTITY: YOU ARE ${s.name} (${s.role}). Never greet yourself or repeat another person's greeting.`,
    `TIME: Day ${dayCount}, ${hh}:${mm} (${phase}). LOC: ${locStr} (tile ${curTile.tx},${curTile.tz}).${activeEventSummary ? ` EVENT: ${activeEventSummary}` : ''}`,
    `BODY: HP ${Math.round(s.health)}/100, Hunger ${Math.round(s.hunger)}/100, Thirst ${Math.round(s.thirst)}/100, Energy ${Math.round(s.energy)}/100, Injuries: ${injuries}, Infected: ${infectLine}.`,
    ...(urgentNeeds.length ? [`URGENT SURVIVAL: ${urgentNeeds.join(' ')}`] : []),
    `GEAR: Equipped ${wDef.name} (owned: ${weaponsOwned}); Ammo [${ammoStr}]; Armour: ${armorStr}; Bag (${getInventoryCount(s)}/${s.capacity}): ${formatCarriedItems(s)}.`,
    `SENSES: Zombies: ${zLine}. Survivors nearby (talk <=10m, shout <=28m): ${nearSurv.length ? nearSurv.join('; ') : 'none'}. Noises: ${noises.length ? noises.join('; ') : 'quiet'}.`,
    `BASE (${homeBase ? homeBase.name : 'none'}): ${aliveStructs.length} structures (${damagedStructs} damaged). Stash: ${stashSummary}.`,
    `KNOWN PLACES: ${knownStr}`,
    `LOOTED PLACES (skip): ${getLootedPlacesList(s).join(', ') || 'none yet'}`,
    `PERMANENT HISTORY (NEVER FORGET — betrayals, thefts, saves, witnesses): ${keyHist}`,
    `ALLIES & ENEMIES (OPINIONS): ${opStr}`,
    `MEMORY: ${mem.longTerm.slice(0, 160)}`,
    `PLAN: ${mem.plan || 'none'}`,
    `LAST EVENTS: ${last5}`,
    `RECENTLY SPOKEN TO YOU: ${heard4}`
  ];
  if (s.lastActionError) {
    lines.push(`LAST ACTION FAILED: ${s.lastActionError}`);
  }
  return lines.join('\n');
}

export { buildObservationReport };
