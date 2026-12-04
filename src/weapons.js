import { clamp } from './config.js';

// === WEAPONS_SYSTEM ===
// Standard zombie HP is ~100 (Army Base Soldier zombies have +50% HP = ~150).
// Melee: 3-5 hits | Pistol: 3-4 body / 1-2 head | Shotgun: 1-2 close, weak far | Rifle: 2 body / 1 head
const WEAPONS = {
  fists: {
    id: 'fists', name: 'Fists', kind: 'melee', ammoType: null,
    damage: 14, headshotMult: 1.0, range: 1.7, cooldown: 0.72,
    noise: 4, jamChance: 0, pellets: 1, color: 0xffd1b3
  },
  bat: {
    id: 'bat', name: 'Baseball Bat', kind: 'melee', ammoType: null,
    damage: 24, headshotMult: 1.15, range: 1.9, cooldown: 0.78,
    noise: 6, jamChance: 0, pellets: 1, color: 0xb8844c
  },
  pipe: {
    id: 'pipe', name: 'Lead Pipe', kind: 'melee', ammoType: null,
    damage: 28, headshotMult: 1.15, range: 1.9, cooldown: 0.80,
    noise: 6, jamChance: 0, pellets: 1, color: 0x7b8794
  },
  axe: {
    id: 'axe', name: 'Fire Axe', kind: 'melee', ammoType: null,
    damage: 35, headshotMult: 1.25, range: 2.0, cooldown: 0.88,
    noise: 7, jamChance: 0, pellets: 1, color: 0xc94238
  },
  pistol: {
    id: 'pistol', name: '9mm Pistol', kind: 'gun', ammoType: 'pistol',
    damage: 30, headshotDamage: 64, range: 13.5, cooldown: 0.62,
    noise: 35, jamChance: 0.015, pellets: 1,
    hsNear: 0.44, hsFar: 0.12, color: 0x3b424d
  },
  shotgun: {
    id: 'shotgun', name: 'Pump Shotgun', kind: 'gun', ammoType: 'shotgun',
    damage: 88, farDamage: 24, closeRange: 5.5, range: 10.5, cooldown: 1.05,
    noise: 45, jamChance: 0.022, pellets: 3,
    hsNear: 0.30, hsFar: 0.06, color: 0x524136
  },
  rifle: {
    id: 'rifle', name: 'Assault Rifle', kind: 'gun', ammoType: 'rifle',
    damage: 54, headshotDamage: 118, range: 21.0, cooldown: 0.52,
    noise: 50, jamChance: 0.012, pellets: 1,
    hsNear: 0.50, hsFar: 0.24, color: 0x2a332d
  },
  grenade: {
    id: 'grenade', name: 'Frag Grenade', kind: 'explosive', ammoType: null,
    damage: 120, radius: 3.8, range: 11.5, cooldown: 1.6,
    noise: 65, jamChance: 0, pellets: 1, color: 0x4b5e40
  }
};

const WEAPON_POWER_RANK = ['rifle', 'shotgun', 'pistol', 'axe', 'pipe', 'bat', 'fists'];

function getWeaponDef(weaponId) {
  return WEAPONS[weaponId] || WEAPONS.fists;
}

function isGunWeapon(weaponId) {
  return getWeaponDef(weaponId).kind === 'gun';
}

function isMeleeWeapon(weaponId) {
  return getWeaponDef(weaponId).kind === 'melee';
}

function getAmmoForWeapon(survivor, weaponId) {
  const def = getWeaponDef(weaponId);
  if (!def.ammoType) return Infinity;
  return (survivor.ammoByType && survivor.ammoByType[def.ammoType]) || 0;
}

function consumeWeaponAmmo(survivor, weaponId) {
  const def = getWeaponDef(weaponId);
  if (!def.ammoType || !survivor.ammoByType) return true;
  if ((survivor.ammoByType[def.ammoType] || 0) <= 0) return false;
  survivor.ammoByType[def.ammoType]--;
  survivor.ammo = getTotalAmmo(survivor);
  return true;
}

function getTotalAmmo(survivor) {
  if (!survivor.ammoByType) return 0;
  return (survivor.ammoByType.pistol || 0) + (survivor.ammoByType.shotgun || 0) + (survivor.ammoByType.rifle || 0);
}

function getEquippedWeapon(survivor) {
  return getWeaponDef(survivor.equippedWeapon || 'fists');
}

function getBestAvailableWeapon(survivor, targetDist = 8) {
  const owned = survivor.weapons || ['fists'];
  // Prefer shotgun if very close and loaded!
  if (targetDist <= 5.5 && owned.includes('shotgun') && getAmmoForWeapon(survivor, 'shotgun') > 0) {
    return 'shotgun';
  }
  for (const wId of WEAPON_POWER_RANK) {
    if (!owned.includes(wId)) continue;
    const def = WEAPONS[wId];
    if (def.kind === 'gun') {
      if (getAmmoForWeapon(survivor, wId) > 0) return wId;
    } else {
      return wId;
    }
  }
  return 'fists';
}

function getCombatRange(survivor, watchBonus = 0) {
  const bestId = getBestAvailableWeapon(survivor, 10);
  const def = getWeaponDef(bestId);
  const lvlBonus = (survivor.weaponLevel - 1) * 1.6;
  if (def.kind === 'gun') return def.range + lvlBonus + watchBonus;
  return def.range + 0.35;
}

function computeWeaponShot(weaponId, dist, weaponLevel, rngFn) {
  const def = getWeaponDef(weaponId);
  const lvlMul = 1 + (Math.max(1, weaponLevel || 1) - 1) * 0.16;

  // Rare gun jam check
  if (def.kind === 'gun' && def.jamChance > 0 && rngFn() < def.jamChance) {
    return { jammed: true, damage: 0, isHeadshot: false, noise: 5, pellets: 0 };
  }

  if (def.kind === 'melee') {
    const hs = rngFn() < 0.16;
    const dmg = Math.round(def.damage * (hs ? def.headshotMult : 1.0) * lvlMul);
    return { jammed: false, damage: dmg, isHeadshot: hs, noise: def.noise, pellets: 1 };
  }

  if (weaponId === 'shotgun') {
    const t = clamp((dist - def.closeRange) / Math.max(0.5, def.range - def.closeRange), 0, 1);
    const baseDmg = def.damage * (1 - t) + def.farDamage * t;
    const hsChance = def.hsNear * (1 - t) + def.hsFar * t;
    const hs = rngFn() < hsChance;
    return {
      jammed: false,
      damage: Math.round(baseDmg * (hs ? 1.25 : 1.0) * lvlMul),
      isHeadshot: hs,
      noise: def.noise,
      pellets: def.pellets
    };
  }

  // Pistol & Rifle: headshot chance depends on distance
  const distRatio = clamp((dist - 3.5) / Math.max(1, def.range - 3.5), 0, 1);
  const hsChance = def.hsNear * (1 - distRatio) + def.hsFar * distRatio;
  const hs = rngFn() < hsChance;
  const base = hs ? def.headshotDamage : def.damage;
  return {
    jammed: false,
    damage: Math.round(base * lvlMul),
    isHeadshot: hs,
    noise: def.noise,
    pellets: 1
  };
}

function syncSurvivorWeaponVisual(survivor) {
  const r = survivor.rig;
  if (!r || !r.gunGroup) return;
  const w = getEquippedWeapon(survivor);
  if (r.meleeGroup) {
    r.meleeGroup.visible = w.kind === 'melee' && w.id !== 'fists';
    if (r.meleeShaftMat) r.meleeShaftMat.color.setHex(w.color);
    if (r.axeBlade) r.axeBlade.visible = w.id === 'axe';
  }
  if (r.gunBarrel) {
    const isRifle = w.id === 'rifle';
    const isShotgun = w.id === 'shotgun';
    const barrelScale = isRifle ? 1.35 : isShotgun ? 1.18 : 0.65;
    r.gunBarrel.scale.set(isShotgun ? 1.35 : 1.0, barrelScale + (survivor.weaponLevel - 1) * 0.25, isShotgun ? 1.35 : 1.0);
    r.gunBarrel.position.z = isRifle ? 0.36 : isShotgun ? 0.33 : 0.24;
  }
}

export {
  WEAPONS, WEAPON_POWER_RANK, computeWeaponShot, consumeWeaponAmmo,
  getAmmoForWeapon, getBestAvailableWeapon, getCombatRange,
  getEquippedWeapon, getTotalAmmo, getWeaponDef, isGunWeapon,
  isMeleeWeapon, syncSurvivorWeaponVisual
};
