import { pick, worldToTile } from './config.js';
import { buildings } from './world.js';
import { MATERIAL_KEYS } from './supplies.js';
import { ARMOR_TIERS, activeFlares, baseBlueprints, baseCrateTile, baseStash, baseWorkbench, findPath, getAdjacentWalkableTile, getMissingMaterial, getWatchtowerVisionBonus, hasLineOfSight, hasResources, homeBase, isWalkable, securedRoutes, structures, throwFlare } from './base.js';
import { findBestAvailableBed, findNearestSupply, findNearestZombie, findTeammateNeedingHeal, findZombieAttackingBase, findZombieInsideBuilding, getInventoryCount, isSurvivorInSafeBase, survivorHasSurplusForBase, survivorNeedsFromBaseStash, survivors } from './survivors.js';
import { dayCount } from './environment.js';
import { getAISettings, logEvent } from './ui.js';

// === SURVIVOR DECISION FUNCTION (Single AI-replaceable entry point) ===
// Supported actions: goto, loot, gather, eat, drink, sleep, barricade, build, upgrade, repair, craft, equip, secureRoad, shoot, hide
function findDamagedStructure() {
  let best = null;
  let lowest = 0.78;
  for (const st of structures) {
    if (st.hp > 0 && st.hp / st.maxHp < lowest) {
      lowest = st.hp / st.maxHp;
      best = st;
    }
  }
  return best;
}

function findNextBlueprintToBuild(s) {
  for (const bp of baseBlueprints) {
    const existing = structures.find((st) => st.hp > 0 && st.tx === bp.tx && st.tz === bp.tz && st.type === bp.structureType);
    if (existing) continue;
    // Gate/workbench/barricades first; watchtower & farm after Day 2 or workbench exists
    if ((bp.structureType === 'watchtower' || bp.structureType === 'farm') && !baseWorkbench) continue;
    return bp;
  }
  return null;
}

function findUpgradeableStructure(s) {
  for (const st of structures) {
    if (st.hp <= 0 || st.tier >= st.maxTier) continue;
    if (st.type === 'wall' && st.tier === 1) {
      const cost = { scrap: 2, nails: 1 };
      if (hasResources(s, cost)) return { st, cost };
    } else if (st.type === 'wall' && st.tier === 2) {
      const cost = { concrete: 2, scrap: 1 };
      if (hasResources(s, cost)) return { st, cost };
    } else if (st.type === 'watchtower' && st.tier === 1) {
      const cost = { scrap: 2, nails: 2 };
      if (hasResources(s, cost)) return { st, cost };
    } else if (st.type === 'gate' && st.tier === 1) {
      const cost = { scrap: 2, nails: 1 };
      if (hasResources(s, cost)) return { st, cost };
    }
  }
  return null;
}

function findNextSafeRoadTarget() {
  if (!homeBase) return null;
  const targets = ['grocery', 'hardware', 'pharmacy'];
  for (const bType of targets) {
    const b = buildings.find((x) => x.type === bType);
    if (b && !securedRoutes.has(`${homeBase.id}->${b.id}`)) {
      return b;
    }
  }
  return null;
}

function chooseAction(survivor, worldState) {
  const { hour } = worldState;
  const isNight = hour >= 20 || hour < 5.5;
  const isDusk = hour >= 17.5 || hour < 5.5;
  const inv = survivor.inventory;
  const inBase = isSurvivorInSafeBase(survivor);

  // 1. Immediate visible zombie threat (strictly line-of-sight + Watchtower bonus!)
  const watchBonus = inBase ? getWatchtowerVisionBonus() : Math.floor(getWatchtowerVisionBonus() * 0.5);
  const gunRange = 9.5 + survivor.weaponLevel * 2.5 + watchBonus;
  const threat = findNearestZombie(survivor.x, survivor.z, gunRange, true);

  if (isNight && !inBase && inv.flare > 0 && survivor.flareCooldown <= 0 && activeFlares.length < 2) {
    if ((threat && threat.dist < 10) || survivor.battery <= 8) {
      const dest = homeBase ? pick(homeBase.interiorTiles) : { tx: 51, tz: 32 };
      return { type: 'hide', target: { tx: dest.tx, tz: dest.tz, buildingId: homeBase ? homeBase.id : -1, dropFlare: true } };
    }
  }

  if (threat) {
    if (survivor.ammo > 0 || threat.dist < 2.0) return { type: 'shoot', target: threat.zombie };
    if (threat.dist < 7 && homeBase) {
      const dest = pick(homeBase.interiorTiles);
      return { type: 'hide', target: { tx: dest.tx, tz: dest.tz, buildingId: homeBase.id } };
    }
  }

  // 1b. Defend Home Base interior or assaulted compound walls/gates!
  if (homeBase && inBase && survivor.ammo > 0) {
    const intruder = findZombieInsideBuilding(homeBase.id);
    if (intruder) {
      if (hasLineOfSight(survivor.x, survivor.z, intruder.x, intruder.z, false)) return { type: 'shoot', target: intruder };
      const it = worldToTile(intruder.x, intruder.z);
      return { type: 'goto', target: { tx: it.tx, tz: it.tz, buildingId: homeBase.id, label: 'defend the base' } };
    }
  }

  if (survivor.role === 'defender' && homeBase && survivor.ammo > 4 && survivor.health > 45) {
    const attacker = findZombieAttackingBase();
    if (attacker && attacker.targetBarricade) {
      const dr = attacker.targetBarricade;
      if (hasLineOfSight(survivor.x, survivor.z, attacker.x, attacker.z, false)) return { type: 'shoot', target: attacker };
      const doorAdj = getAdjacentWalkableTile(dr.tx, dr.tz, worldToTile(survivor.x, survivor.z).tx, worldToTile(survivor.x, survivor.z).tz, false);
      if (doorAdj) return { type: 'goto', target: { tx: doorAdj.tx, tz: doorAdj.tz, buildingId: homeBase.id, label: 'defend perimeter' } };
    }
  }

  // 2. Self-care (medkit, drink, eat, equip crafted armour)
  if (survivor.health < 74 && inv.medkit > 0) return { type: 'eat', target: { item: 'medkit' } };
  if (survivor.pendingEquipArmorTier > survivor.armorTier) {
    return { type: 'equip', target: { item: `armor_t${survivor.pendingEquipArmorTier}`, tier: survivor.pendingEquipArmorTier } };
  }
  if (survivor.thirst < 58 && inv.water > 0) return { type: 'drink', target: { item: 'water' } };
  if (survivor.hunger < 58 && inv.food > 0) return { type: 'eat', target: { item: 'food' } };

  // 2b. Maya heals wounded teammates
  if (survivor.role === 'medic' && inv.medkit > 0) {
    const patient = findTeammateNeedingHeal(survivor);
    if (patient) {
      const pt = worldToTile(patient.x, patient.z);
      return { type: 'goto', target: { tx: pt.tx, tz: pt.tz, buildingId: homeBase ? homeBase.id : -1, healTargetId: patient.id, label: patient.name } };
    }
  }

  // 2c. Apply optional Live AI high-level goal hint (set asynchronously by tickAIBrain when a local key is enabled!)
  if (survivor.aiHint && performance.now() < survivor.aiHint.expiresAt) {
    const hinted = resolveAIHintAction(survivor, worldState, survivor.aiHint.goal);
    survivor.aiHint = null;
    if (hinted) return hinted;
  }

  // 3. Craft Wearable Armour (Tier 1 -> 2 -> 3) or Weapon Upgrade at Base Workbench!
  if (baseWorkbench && baseWorkbench.hp > 0) {
    if (inv.tools > 0 && survivor.weaponLevel < 3) {
      return { type: 'craft', target: { item: 'weapon', tx: baseWorkbench.tx, tz: baseWorkbench.tz, buildingId: homeBase.id } };
    }
    const wantTier = survivor.armorTier < 3 ? survivor.armorTier + 1 : 0;
    if (wantTier > 0 && (!isNight || inBase)) {
      const recipe = ARMOR_TIERS[wantTier];
      if (hasResources(survivor, recipe.cost)) {
        return { type: 'craft', target: { item: `armor_t${wantTier}`, tier: wantTier, tx: baseWorkbench.tx, tz: baseWorkbench.tz, buildingId: homeBase.id } };
      }
    }
  }

  // 4. Claim Home Base if needed
  if (!homeBase) {
    const hotel = buildings.find((b) => b.type === 'hotel') || buildings[0];
    const dest = pick(hotel.interiorTiles);
    return { type: 'goto', target: { tx: dest.tx, tz: dest.tz, buildingId: hotel.id, claimBase: true, label: hotel.name } };
  }

  // 4b. Take needed items from Base Crate
  const stashNeed = survivorNeedsFromBaseStash(survivor);
  if (stashNeed && baseCrateTile && (inBase || isDusk || survivor.hunger < 45 || survivor.thirst < 45 || survivor.health < 60)) {
    return { type: 'goto', target: { tx: baseCrateTile.tx, tz: baseCrateTile.tz, buildingId: homeBase.id, takeStash: stashNeed, label: 'Base Crate' } };
  }

  // 5. Night or low energy -> repair damaged structures if safe, deposit materials, then sleep!
  if (isNight || survivor.energy < 26) {
    if (!inBase) {
      const dest = pick(homeBase.interiorTiles);
      return { type: 'goto', target: { tx: dest.tx, tz: dest.tz, buildingId: homeBase.id, label: homeBase.name } };
    }
    if (survivorHasSurplusForBase(survivor) && baseCrateTile) {
      return { type: 'goto', target: { tx: baseCrateTile.tx, tz: baseCrateTile.tz, buildingId: homeBase.id, depositStash: true, label: 'Base Crate' } };
    }
    if (survivor.sleepCooldown <= 0 && !findZombieInsideBuilding(homeBase.id)) {
      const bed = findBestAvailableBed(survivor);
      if (bed) return { type: 'sleep', target: bed };
    }
    const dest = pick(homeBase.interiorTiles);
    return { type: 'hide', target: { tx: dest.tx, tz: dest.tz, buildingId: homeBase.id } };
  }

  // 6. Repair damaged base walls / gates / traps first!
  const damaged = findDamagedStructure();
  if (damaged && (survivor.role === 'builder' || inBase) && hasResources(survivor, { wood: 1 })) {
    return { type: 'repair', target: { structureId: damaged.id, buildingId: homeBase.id } };
  }

  // 7. Visible Base Development (Cole leads, everyone contributes when materials are ready!)
  const nextBp = findNextBlueprintToBuild(survivor);
  if (nextBp && (survivor.role === 'builder' || nextBp.structureType === 'workbench' || inBase)) {
    if (hasResources(survivor, nextBp.cost)) {
      return { type: 'build', target: { ...nextBp } };
    }
  }

  // Upgrade Wood Barricade -> Scrap Wall -> Concrete Wall, or Wood Watchtower -> Metal Watchtower!
  const upg = findUpgradeableStructure(survivor);
  if (upg && (survivor.role === 'builder' || inBase)) {
    return { type: 'upgrade', target: { structureId: upg.st.id, cost: upg.cost, buildingId: homeBase.id } };
  }

  // Secure a Safe Road connecting Home Base to Grocery / Hardware / Pharmacy!
  const nextRoadDest = findNextSafeRoadTarget();
  if (nextRoadDest && baseWorkbench && (survivor.role === 'builder' || dayCount >= 2)) {
    const roadCost = { wood: 2, scrap: 1 };
    if (hasResources(survivor, roadCost)) {
      const dr = homeBase.doors[0] || homeBase.centerTile;
      return { type: 'secureRoad', target: { fromId: homeBase.id, toId: nextRoadDest.id, tx: dr.tx, tz: dr.tz, buildingId: homeBase.id, cost: roadCost } };
    }
  }

  // 7b. Dusk return to base & deposit materials
  if (isDusk && !inBase) {
    const dest = baseCrateTile && survivorHasSurplusForBase(survivor)
      ? { tx: baseCrateTile.tx, tz: baseCrateTile.tz, buildingId: homeBase.id, depositStash: true, label: 'Base Crate' }
      : { ...pick(homeBase.interiorTiles), buildingId: homeBase.id, label: homeBase.name };
    return { type: 'goto', target: dest };
  }

  const carryCount = getInventoryCount(survivor);
  if (carryCount >= survivor.capacity && survivorHasSurplusForBase(survivor) && baseCrateTile) {
    return { type: 'goto', target: { tx: baseCrateTile.tx, tz: baseCrateTile.tz, buildingId: homeBase.id, depositStash: true, label: 'Base Crate' } };
  }

  // 8. Scavenge Backpacks, Materials (gather) & Supplies (loot) by Team Role!
  if (!survivor.hasBackpack) {
    const bp = findNearestSupply(survivor, ['backpack'], ['house', 'hotel']);
    if (bp) return { type: 'loot', target: bp };
  }

  if (carryCount < survivor.capacity) {
    // If builder needs a specific material for next blueprint, explicitly call gather(material)!
    if (survivor.role === 'builder' && nextBp) {
      const missMat = getMissingMaterial(survivor, nextBp.cost);
      if (missMat) {
        const matItem = findNearestSupply(survivor, [missMat], ['hardware', 'gas']);
        if (matItem) return { type: 'gather', target: { material: missMat, item: matItem, buildingId: matItem.buildingId } };
      }
    }

    let desired = [];
    let preferBuildings = [];
    if (survivor.role === 'defender') {
      preferBuildings = ['gas', 'hardware', 'house'];
      if (survivor.weaponLevel < 3) desired.push('tools');
      if (survivor.ammo < 24) desired.push('ammo');
      if (survivor.armorTier < 3) desired.push('scrap', 'tyres', 'cloth');
      if (inv.flare === 0) desired.push('flare');
      if (desired.length === 0) desired = ['scrap', 'tyres', 'tools', 'ammo', 'concrete'];
    } else if (survivor.role === 'medic') {
      preferBuildings = ['pharmacy', 'grocery'];
      if (inv.medkit < 2 && baseStash.medkit < 4) desired.push('medkit', 'flare');
      if (inv.food < 2 || baseStash.food < 5) desired.push('food');
      if (inv.water < 2 || baseStash.water < 5) desired.push('water');
      if (survivor.armorTier < 2) desired.push('cloth', 'scrap');
      if (desired.length === 0) desired = ['food', 'water', 'medkit', 'cloth', 'flare'];
    } else {
      preferBuildings = ['hardware', 'gas', 'house'];
      desired = ['wood', 'nails', 'scrap', 'concrete', 'tyres'];
    }

    let pickItem = findNearestSupply(survivor, desired, preferBuildings);
    if (!pickItem) {
      pickItem = findNearestSupply(survivor, ['wood', 'scrap', 'nails', 'concrete', 'cloth', 'tyres', 'food', 'water', 'tools', 'medkit', 'ammo'], preferBuildings);
    }
    if (pickItem) {
      if (MATERIAL_KEYS.includes(pickItem.type)) {
        return { type: 'gather', target: { material: pickItem.type, item: pickItem, buildingId: pickItem.buildingId } };
      }
      return { type: 'loot', target: pickItem };
    }
  }

  const dest = pick(homeBase.interiorTiles);
  return { type: 'goto', target: { tx: dest.tx, tz: dest.tz, buildingId: homeBase.id, label: homeBase.name } };
}

function clearSurvivorAction(s) {
  if (s.action && s.action.type === 'loot' && s.action.target && s.action.target.reservedBy === s.id) {
    s.action.target.reservedBy = -1;
  }
  if (s.action && s.action.type === 'gather' && s.action.target && s.action.target.item && s.action.target.item.reservedBy === s.id) {
    s.action.target.item.reservedBy = -1;
  }
  if (s.sleepingBed) {
    s.sleepingBed.occupantId = -1;
    s.sleepingBed = null;
  }
  s.action = null;
  s.targetBuildingId = -1;
  s.path = [];
  s.pathIndex = 0;
  s.workTimer = 0;
}

function assignActionPath(s, act) {
  if (act.type === 'hide' && act.target.dropFlare && s.inventory.flare > 0) {
    s.inventory.flare--;
    s.flareCooldown = 30;
    throwFlare(s.x, s.z, s.name);
  }

  const cur = worldToTile(s.x, s.z);
  let goal = null;

  if (act.type === 'goto' || act.type === 'hide' || act.type === 'secureRoad') {
    goal = { tx: act.target.tx, tz: act.target.tz };
  } else if (act.type === 'loot') {
    act.target.reservedBy = s.id;
    goal = isWalkable(act.target.tx, act.target.tz, false)
      ? { tx: act.target.tx, tz: act.target.tz }
      : getAdjacentWalkableTile(act.target.tx, act.target.tz, cur.tx, cur.tz, false);
  } else if (act.type === 'gather') {
    const itm = act.target.item;
    itm.reservedBy = s.id;
    goal = isWalkable(itm.tx, itm.tz, false)
      ? { tx: itm.tx, tz: itm.tz }
      : getAdjacentWalkableTile(itm.tx, itm.tz, cur.tx, cur.tz, false);
  } else if (act.type === 'sleep') {
    goal = getAdjacentWalkableTile(act.target.tx, act.target.tz, cur.tx, cur.tz, false);
  } else if (act.type === 'barricade') {
    const obj = act.target.obj;
    goal = act.target.kind === 'door'
      ? { tx: obj.tx, tz: obj.tz }
      : getAdjacentWalkableTile(obj.tx, obj.tz, cur.tx, cur.tz, false);
  } else if (act.type === 'build' || act.type === 'craft') {
    goal = getAdjacentWalkableTile(act.target.tx, act.target.tz, cur.tx, cur.tz, false) || { tx: act.target.tx, tz: act.target.tz };
  } else if (act.type === 'repair' || (act.type === 'upgrade' && act.target.structureId !== undefined)) {
    const st = structures[act.target.structureId];
    if (!st || st.hp <= 0) return false;
    goal = getAdjacentWalkableTile(st.tx, st.tz, cur.tx, cur.tz, false) || { tx: st.tx, tz: st.tz };
  } else if (act.type === 'upgrade' && act.target.kind === 'base') {
    goal = pick(act.target.building.interiorTiles);
  } else {
    s.action = act;
    s.path = [];
    s.pathIndex = 0;
    s.workTimer = act.type === 'shoot' ? 0 : 0.55;
    return true;
  }

  if (!goal) return false;
  const path = findPath(cur.tx, cur.tz, goal.tx, goal.tz, false);
  if (!path) {
    if (act.type === 'loot') act.target.reservedBy = -1;
    if (act.type === 'gather' && act.target.item) act.target.item.reservedBy = -1;
    return false;
  }
  s.action = act;
  s.targetBuildingId = act.target && act.target.buildingId !== undefined ? act.target.buildingId : -1;
  s.path = path;
  s.pathIndex = 0;
  s.workTimer = 0;
  return true;
}


// === LIVE_LLM_BRAIN_HOOK === (Reads device-only key from localStorage via getAISettings(); strict cooldown + safe fallback)
let aiInFlight = false;
let aiNextGlobalMs = 0;
const aiSurvivorNextMs = new Map();

function resolveAIHintAction(survivor, worldState, goal) {
  if (!homeBase) return null;
  const carryCount = getInventoryCount(survivor);
  if (goal === 'return_base') {
    const dest = baseCrateTile && survivorHasSurplusForBase(survivor)
      ? { tx: baseCrateTile.tx, tz: baseCrateTile.tz, buildingId: homeBase.id, depositStash: true, label: 'Base Crate' }
      : { ...pick(homeBase.interiorTiles), buildingId: homeBase.id, label: homeBase.name };
    return { type: 'goto', target: dest };
  }
  if (goal === 'sleep') {
    const bed = findBestAvailableBed(survivor);
    if (bed) return { type: 'sleep', target: bed };
  }
  if (goal === 'build_base') {
    const bp = findNextBlueprintToBuild(survivor);
    if (bp && hasResources(survivor, bp.cost)) return { type: 'build', target: { ...bp } };
    const dmg = findDamagedStructure();
    if (dmg && hasResources(survivor, { wood: 1 })) return { type: 'repair', target: { structureId: dmg.id, buildingId: homeBase.id } };
  }
  if (goal === 'upgrade_base') {
    const upg = findUpgradeableStructure(survivor);
    if (upg) return { type: 'upgrade', target: { structureId: upg.st.id, cost: upg.cost, buildingId: homeBase.id } };
  }
  if (goal === 'secure_road') {
    const rd = findNextSafeRoadTarget();
    const cost = { wood: 2, scrap: 1 };
    if (rd && baseWorkbench && hasResources(survivor, cost)) {
      const dr = homeBase.doors[0] || homeBase.centerTile;
      return { type: 'secureRoad', target: { fromId: homeBase.id, toId: rd.id, tx: dr.tx, tz: dr.tz, buildingId: homeBase.id, cost } };
    }
  }
  if (goal === 'craft_armor' && baseWorkbench && baseWorkbench.hp > 0 && survivor.armorTier < 3) {
    const nextT = survivor.armorTier + 1;
    const recipe = ARMOR_TIERS[nextT];
    if (recipe && hasResources(survivor, recipe.cost)) {
      return { type: 'craft', target: { item: `armor_t${nextT}`, tier: nextT, tx: baseWorkbench.tx, tz: baseWorkbench.tz, buildingId: homeBase.id } };
    }
  }
  if (carryCount < survivor.capacity) {
    if (goal === 'gather_materials') {
      const mat = findNearestSupply(survivor, MATERIAL_KEYS, ['hardware', 'gas']);
      if (mat) return { type: 'gather', target: { material: mat.type, item: mat, buildingId: mat.buildingId } };
    }
    if (goal === 'loot_food_water') {
      const fw = findNearestSupply(survivor, ['food', 'water'], ['grocery']);
      if (fw) return { type: 'loot', target: fw };
    }
    if (goal === 'loot_meds') {
      const md = findNearestSupply(survivor, ['medkit', 'flare'], ['pharmacy']);
      if (md) return { type: 'loot', target: md };
    }
    if (goal === 'loot_ammo') {
      const am = findNearestSupply(survivor, ['ammo', 'tools'], ['gas', 'house']);
      if (am) return { type: 'loot', target: am };
    }
  }
  return null;
}

async function queryLLMForSurvivor(s, worldState, cfg) {
  const summary = {
    name: s.name,
    role: s.role,
    day: worldState.dayCount,
    hour: Math.floor(worldState.hour),
    hp: Math.round(s.health),
    food: Math.round(s.hunger),
    water: Math.round(s.thirst),
    energy: Math.round(s.energy),
    ammo: s.ammo,
    armorTier: s.armorTier,
    inBase: isSurvivorInSafeBase(s),
    zombiesAlive: worldState.zombies.filter((z) => !z.dead).length,
    baseStructures: structures.filter((st) => st.hp > 0).length
  };
  const prompt =
    `You control ${s.name} (${s.role}) in a zombie survival sim. State: ${JSON.stringify(summary)}. ` +
    `Pick ONE goal from: ["gather_materials","loot_food_water","loot_meds","loot_ammo","build_base","upgrade_base","craft_armor","secure_road","return_base","sleep"]. ` +
    `Reply ONLY valid JSON: {"goal":"...","reason":"max 6 words"}`;

  let rawText = '';
  if (cfg.provider === 'gemini') {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cfg.model)}:generateContent`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': cfg.apiKey },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { maxOutputTokens: 70, temperature: 0.4 }
      })
    });
    if (!res.ok) return null;
    const data = await res.json();
    rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
  } else {
    const url = cfg.provider === 'openrouter'
      ? 'https://openrouter.ai/api/v1/chat/completions'
      : 'https://api.openai.com/v1/chat/completions';
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` },
      body: JSON.stringify({
        model: cfg.model,
        max_tokens: 70,
        temperature: 0.4,
        messages: [{ role: 'user', content: prompt }]
      })
    });
    if (!res.ok) return null;
    const data = await res.json();
    rawText = data?.choices?.[0]?.message?.content || '';
  }

  const m = rawText.match(/\{[\s\S]*\}/);
  if (!m) return null;
  const parsed = JSON.parse(m[0]);
  if (typeof parsed.goal !== 'string') return null;
  return { goal: parsed.goal.trim(), reason: typeof parsed.reason === 'string' ? parsed.reason.trim().slice(0, 48) : '' };
}

function tickAIBrain(_dt, worldState) {
  const cfg = getAISettings();
  if (!cfg.enabled || cfg.apiKey.length < 8) return;
  const now = performance.now();
  if (aiInFlight || now < aiNextGlobalMs) return;

  const cooldownMs = Math.max(5000, (cfg.cooldownSec || 15) * 1000);
  const candidate = survivors.find((s) => !s.dead && !s.sleepingBed && !s.aiHint && now >= (aiSurvivorNextMs.get(s.id) || 0));
  if (!candidate) return;

  aiInFlight = true;
  aiNextGlobalMs = now + 4500;
  aiSurvivorNextMs.set(candidate.id, now + cooldownMs);

  queryLLMForSurvivor(candidate, worldState, cfg)
    .then((res) => {
      if (res && !candidate.dead) {
        candidate.aiHint = { goal: res.goal, reason: res.reason, expiresAt: performance.now() + 25000 };
        if (res.reason) {
          logEvent(`[AI] ${candidate.name}: ${res.reason}`);
        }
      }
    })
    .catch(() => {
      // Silent safe fallback to built-in chooseAction on rate limit or offline network
    })
    .finally(() => {
      aiInFlight = false;
    });
}

export { assignActionPath, chooseAction, clearSurvivorAction, tickAIBrain };
