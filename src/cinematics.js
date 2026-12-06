import * as THREE from 'three';
import { clamp, rng, tileToWorld, worldToTile } from './config.js';
import { camera, ensureAudio, playSound, renderer } from './engine.js';
import { TILE_WALL, buildingGrid, mapGrid, updateIndoorCutaway } from './world.js';
import { homeBase, raycastWalls } from './base.js';
import { damp, survivors } from './survivors.js';
import { zombies } from './zombies.js';
import { applyFreeCamera, camState, dayCount, refreshStatsPanelFor, timeOfDaySec } from './environment.js';
import { formatTimestamp, getSurvivorAIConfig } from './ui.js';
import { getRescueChopperState } from './events.js';

// === STORY_DIRECTOR ===
let storyMode = true;
let simTimeScale = 1.0;
let slowMoTimer = 0;

const startOverlayEl = document.getElementById('start-overlay');
const startStoryBtn = document.getElementById('start-story-btn');
const startFreeBtn = document.getElementById('start-free-btn');
const modeBtnEl = document.getElementById('mode-btn');
const cleanBtnEl = document.getElementById('clean-btn');
const cleanRestoreEl = document.getElementById('clean-restore-hotspot');
const lowerThirdEl = document.getElementById('lower-third');
const ltTitleEl = document.getElementById('lt-title');
const ltThoughtEl = document.getElementById('lt-thought');
const ltSubEl = document.getElementById('lt-sub');
const dayTitleCardEl = document.getElementById('day-title-card');
const dayTitleMainEl = document.getElementById('day-title-main');
const dayTitleSubEl = document.getElementById('day-title-sub');
const dayTitleQuoteEl = document.getElementById('day-title-quote');
const recToastEl = document.getElementById('rec-toast');

let dayTitleHideTimer = 0;
let toastHideTimer = 0;

function showToast(msg, dur = 3.2, actionClip = null) {
  if (!recToastEl) return;
  if (actionClip) {
    recToastEl.innerHTML = '';
    const span = document.createElement('span');
    span.textContent = `${msg} `;
    const link = document.createElement('a');
    link.href = actionClip.url;
    link.download = actionClip.filename;
    link.textContent = 'Tap to Save';
    link.className = 'rec-toast-save';
    link.addEventListener('click', () => {
      actionClip.saved = true;
      renderClipsDrawer();
    });
    recToastEl.appendChild(span);
    recToastEl.appendChild(link);
    recToastEl.classList.add('clickable');
  } else {
    recToastEl.textContent = msg;
    recToastEl.classList.remove('clickable');
  }
  recToastEl.classList.add('show');
  toastHideTimer = dur;
}

function showDayTitleCard(mainText, subText, quoteText = '') {
  if (!storyMode) return;
  dayTitleMainEl.textContent = mainText;
  dayTitleSubEl.textContent = subText;
  if (dayTitleQuoteEl) {
    dayTitleQuoteEl.textContent = quoteText || '';
    dayTitleQuoteEl.style.display = quoteText ? 'block' : 'none';
  }
  dayTitleCardEl.classList.add('show');
  dayTitleHideTimer = quoteText ? 5.0 : 3.6;
}

function triggerSlowMo(durationSec = 1.4) {
  if (!storyMode) return;
  slowMoTimer = Math.max(slowMoTimer, durationSec);
  simTimeScale = 0.3;
}

function setStoryMode(enabled) {
  storyMode = enabled;
  document.body.classList.toggle('story-mode', enabled);
  modeBtnEl.textContent = enabled ? 'Story Mode' : 'Free Cam';
  modeBtnEl.classList.toggle('active', enabled);
  if (!enabled) {
    document.body.classList.remove('clean-record');
    camera.up.set(0, 1, 0);
    simTimeScale = 1.0;
    slowMoTimer = 0;
    dayTitleCardEl.classList.remove('show');
    if (camState.followIndex === -1) {
      updateIndoorCutaway(0, 0, 0, 0, -1);
      applyFreeCamera();
    }
  } else {
    directorState.shotElapsed = 99;
    showDayTitleCard(`DAY ${dayCount}`, 'STORY MODE');
  }
}

startStoryBtn.addEventListener('click', () => {
  ensureAudio();
  startOverlayEl.style.display = 'none';
  setStoryMode(true);
});
startFreeBtn.addEventListener('click', () => {
  ensureAudio();
  startOverlayEl.style.display = 'none';
  setStoryMode(false);
});
modeBtnEl.addEventListener('click', () => {
  ensureAudio();
  setStoryMode(!storyMode);
  playSound('loot');
});
// === FIX_V0910_8_RECORDING === (Clean View toggle hides all HUD/menus/lower-third while keeping 3D name tags & tiny unobtrusive controls!)
function setCleanView(enabled) {
  document.body.classList.toggle('clean-record', Boolean(enabled));
  if (cleanBtnEl) {
    cleanBtnEl.classList.toggle('active', Boolean(enabled));
    cleanBtnEl.textContent = enabled ? 'Clean View: ON' : 'Clean View';
  }
  if (enabled) {
    const dr = document.getElementById('controls-drawer');
    const mb = document.getElementById('menu-toggle-btn');
    if (dr) dr.classList.remove('open');
    if (mb) mb.textContent = '☰';
  }
}
if (cleanBtnEl) {
  cleanBtnEl.addEventListener('click', () => {
    setCleanView(!document.body.classList.contains('clean-record'));
  });
}
if (cleanRestoreEl) {
  cleanRestoreEl.addEventListener('click', () => setCleanView(false));
}
const cleanExitMiniBtn = document.getElementById('clean-exit-btn');
if (cleanExitMiniBtn) cleanExitMiniBtn.addEventListener('click', () => setCleanView(false));
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' || e.key.toLowerCase() === 'h') {
    setCleanView(false);
  }
});

// === FIX_V0910_7_CAMERA_NO_CLIP === (Raycast look-at -> desired camera and pull XZ cleanly in front of wall/building hit — zero backfaces/black screens!)
function raycastCameraBuilding(x1, z1, x2, z2, ignoreBId = -1) {
  const dx = x2 - x1;
  const dz = z2 - z1;
  const totalDist = Math.hypot(dx, dz);
  if (totalDist < 0.1) return { hit: false, dist: totalDist };
  const stepSize = 0.20;
  const steps = Math.ceil(totalDist / stepSize);
  const startT = worldToTile(x1, z1);
  for (let i = 1; i <= steps; i++) {
    const dist = Math.min(totalDist, i * stepSize);
    const rx = x1 + (dx / totalDist) * dist;
    const rz = z1 + (dz / totalDist) * dist;
    const tile = worldToTile(rx, rz);
    if (tile.tx === startT.tx && tile.tz === startT.tz) continue;
    const isWall = mapGrid[tile.tz][tile.tx] === TILE_WALL;
    const bId = buildingGrid[tile.tz][tile.tx];
    const inOtherB = bId >= 0 && bId !== ignoreBId;
    if ((ignoreBId < 0 && (isWall || bId >= 0)) || (ignoreBId >= 0 && inOtherB)) {
      return { hit: true, dist };
    }
  }
  return { hit: false, dist: totalDist };
}

function isCameraPosInsideWallOrBuilding(x, z, ignoreBId = -1) {
  const t = worldToTile(x, z);
  if (mapGrid[t.tz][t.tx] === TILE_WALL) return true;
  const bId = buildingGrid[t.tz][t.tx];
  return bId >= 0 && bId !== ignoreBId;
}

function resolveCameraObstruction(tx, ty, tz, desiredX, desiredY, desiredZ, keepOutdoorLow = false) {
  const dx = desiredX - tx;
  const dz = desiredZ - tz;
  const horizDist = Math.hypot(dx, dz);
  if (horizDist < 0.6) return { x: desiredX, y: desiredY, z: desiredZ };

  const ux = dx / horizDist;
  const uz = dz / horizDist;
  const targetTile = worldToTile(tx, tz);
  const targetBId = buildingGrid[targetTile.tz][targetTile.tx];
  const indoors = targetBId >= 0;

  if (indoors) {
    // Indoors dollhouse (~5.8m above 2.4m walls): also pull XZ forward if desired point lands inside a neighboring building!
    let sx = desiredX;
    let sz = desiredZ;
    const hitAdj = raycastCameraBuilding(tx, tz, desiredX, desiredZ, targetBId);
    if (hitAdj.hit) {
      const pullD = Math.max(2.2, hitAdj.dist - 0.72);
      sx = tx + ux * pullD;
      sz = tz + uz * pullD;
    }
    return nudgeOutOfWallTile(tx, tz, sx, Math.max(desiredY, 5.8), sz, targetBId);
  }

  // Outdoors (including keepOutdoorLow 1.3m fight cam!): raycast from subject to camera and pull forward before any wall/building!
  const hitWall = raycastWalls(tx, tz, desiredX, desiredZ, false);
  const hitBldg = raycastCameraBuilding(tx, tz, desiredX, desiredZ, -1);
  let blockDist = Infinity;
  if (hitWall.hit) blockDist = Math.min(blockDist, hitWall.dist);
  if (hitBldg.hit) blockDist = Math.min(blockDist, hitBldg.dist);

  let safeX = desiredX;
  let safeZ = desiredZ;
  let safeY = keepOutdoorLow ? 1.3 : desiredY;

  if (Number.isFinite(blockDist) || isCameraPosInsideWallOrBuilding(desiredX, desiredZ, -1)) {
    const rawPull = Number.isFinite(blockDist) ? (blockDist - 0.75) : (horizDist - 1.2);
    const pullD = Math.max(1.8, Math.min(horizDist, rawPull));
    safeX = tx + ux * pullD;
    safeZ = tz + uz * pullD;
    // Double-check the pulled point isn't still clipped inside a wall/corner; if so, pull closer or safely elevate above wall height!
    if (isCameraPosInsideWallOrBuilding(safeX, safeZ, -1)) {
      const tighterD = Math.max(1.25, pullD - 0.85);
      const tx2 = tx + ux * tighterD;
      const tz2 = tz + uz * tighterD;
      if (!isCameraPosInsideWallOrBuilding(tx2, tz2, -1)) {
        safeX = tx2;
        safeZ = tz2;
      } else {
        safeY = Math.max(safeY, 5.2);
      }
    }
  }
  // === FIX_V0911_2_CAMERA_WALL === (Guarantee final camera tile is NEVER TILE_WALL — nudge toward target or nearest open neighbor!)
  return nudgeOutOfWallTile(tx, tz, safeX, safeY, safeZ, indoors ? targetBId : -1);
}

// === FIX_V0911_2_CAMERA_WALL === (Post-lerp wall clamp so smooth damping NEVER drags camera onto a wall tile or inside a building!)
function nudgeOutOfWallTile(lookX, lookZ, camX, camY, camZ, ignoreBId = -1) {
  const ct = worldToTile(camX, camZ);
  if (mapGrid[ct.tz]?.[ct.tx] !== TILE_WALL && (ignoreBId >= 0 || buildingGrid[ct.tz]?.[ct.tx] < 0)) {
    return { x: camX, y: camY, z: camZ };
  }
  const dx = camX - lookX;
  const dz = camZ - lookZ;
  const dist = Math.hypot(dx, dz);
  if (dist > 0.3) {
    const ux = dx / dist;
    const uz = dz / dist;
    for (let step = 0.55; step < dist - 0.5; step += 0.45) {
      const nx = camX - ux * step;
      const nz = camZ - uz * step;
      const nt = worldToTile(nx, nz);
      if (mapGrid[nt.tz]?.[nt.tx] !== TILE_WALL && (ignoreBId >= 0 || buildingGrid[nt.tz]?.[nt.tx] < 0)) {
        return { x: nx, y: camY, z: nz };
      }
    }
  }
  // Fallback: step to nearest cardinal/diagonal non-wall neighbor tile center
  const offsets = [[1,0],[-1,0],[0,1],[0,-1],[1,1],[-1,1],[1,-1],[-1,-1]];
  let best = null;
  let bestD = Infinity;
  for (const [ox, oz] of offsets) {
    const ntx = ct.tx + ox;
    const ntz = ct.tz + oz;
    if (ntx < 1 || ntz < 1 || ntx >= mapGrid[0].length - 1 || ntz >= mapGrid.length - 1) continue;
    if (mapGrid[ntz][ntx] === TILE_WALL) continue;
    if (ignoreBId < 0 && buildingGrid[ntz][ntx] >= 0) continue;
    const wp = tileToWorld(ntx, ntz);
    const d = Math.hypot(wp.x - camX, wp.z - camZ);
    if (d < bestD) { bestD = d; best = wp; }
  }
  if (best) return { x: best.x, y: camY, z: best.z };
  return { x: camX, y: Math.max(camY, 5.8), z: camZ };
}

function clampCameraOutOfWalls(lookX, lookY, lookZ, camX, camY, camZ, keepOutdoorLow = false) {
  const res = resolveCameraObstruction(lookX, lookY, lookZ, camX, camY, camZ, keepOutdoorLow);
  const tTile = worldToTile(lookX, lookZ);
  const tBId = buildingGrid[tTile.tz]?.[tTile.tx] ?? -1;
  return nudgeOutOfWallTile(lookX, lookZ, res.x, res.y, res.z, tBId);
}

// === STORY_MODE_CAMERA_RULES ===
const IDLE_ROTATE_SEC = 8.0;
const FIGHT_HOLD_AFTER_SEC = 2.0;

const directorState = {
  shotType: 'thirdPersonFollow',
  shotElapsed: 0,
  subject: null,
  other: null,
  targetPos: new THREE.Vector3(-46.5, 1.0, 44.5),
  eventType: 'idle',
  eventHoldTimer: 0,
  fightHoldTimer: 0,
  fightSideSign: 1,
  fightYaw: 0,
  fightIndoorYaw: null,
  lastCutawayBId: -1,
  lastFightMid: new THREE.Vector3(-46.5, 0.95, 44.5),
  lastFightDist: 6.0,
  lastFightIndoors: false,
  pendingEvent: null,
  rotationCursor: 0,
  followYaw: Math.PI / 4,
  curPos: new THREE.Vector3(-40, 6.2, 52),
  curLook: new THREE.Vector3(-46.5, 1.0, 44.5),
  hardCut: false,
  captionSpeakerId: -1,
  captionTitle: 'STORY MODE',
  captionSub: 'Maple Suburb'
};

function isSurvivorAwake(s) {
  return Boolean(s && !s.dead && !s.extracted && !s.sleepingBed && !(s.action && s.action.type === 'sleep'));
}

function isSurvivorOutdoors(s) {
  if (!s) return false;
  const t = worldToTile(s.x, s.z);
  return buildingGrid[t.tz][t.tx] < 0;
}

function shortModelBadge(modelName) {
  const m = String(modelName || '').toLowerCase();
  if (m.includes('120b')) return '120B';
  if (m.includes('70b')) return '70B';
  if (m.includes('27b')) return '27B';
  if (m.includes('20b')) return '20B';
  if (m.includes('8b')) return '8B';
  if (m.includes('lite')) return 'Lite';
  if (m.includes('flash')) return 'Flash';
  if (m.includes('pro')) return 'Pro';
  return '';
}

function formatSurvivorTag(s) {
  const sAi = getSurvivorAIConfig(s.name);
  if (sAi.enabled || sAi.apiKey.length >= 8) {
    const mb = shortModelBadge(sAi.model);
    return `${s.name} [${sAi.shortLabel}${mb ? ' ' + mb : ''}]`;
  }
  return s.name;
}

// Strict rotation Rex -> Maya -> Cole -> repeat: prefers OUTDOORS awake survivors; uses dollhouse indoors ONLY if nobody awake is outside!
function getNextAwakeSurvivorInOrder(excludeId = -1) {
  if (!survivors.length) return null;
  const awakeList = survivors.filter((s) => isSurvivorAwake(s));
  if (!awakeList.length) return null;

  const outdoorAwake = awakeList.filter((s) => isSurvivorOutdoors(s));
  const pool = outdoorAwake.length > 0 ? outdoorAwake : awakeList;

  // Advance cursor strictly through survivors in order Rex -> Maya -> Cole -> repeat
  let fallbackCandidate = null;
  for (let tries = 0; tries < survivors.length; tries++) {
    const idx = directorState.rotationCursor % survivors.length;
    directorState.rotationCursor = (idx + 1) % survivors.length;
    const s = survivors[idx];
    if (!pool.includes(s)) continue;
    if (s.id === excludeId && pool.length > 1) {
      if (!fallbackCandidate) fallbackCandidate = s;
      continue;
    }
    return s;
  }
  return fallbackCandidate || pool[0];
}

function findActiveFightPair() {
  for (const s of survivors) {
    if (!isSurvivorAwake(s)) continue;
    if (s.action && s.action.type === 'shoot' && s.action.target && !s.action.target.dead) {
      return { survivor: s, zombie: s.action.target };
    }
    let closestZ = null;
    let closestD = 5.2;
    for (const z of zombies) {
      if (z.dead) continue;
      const d = Math.hypot(z.x - s.x, z.z - s.z);
      if (d < closestD) { closestD = d; closestZ = z; }
    }
    if (closestZ) return { survivor: s, zombie: closestZ };
  }
  return null;
}

function reportDirectorEvent(type, priority, data = {}) {
  // === FIX_V0910_8_RECORDING === (Feed short story event captions — raid warnings, breaches, deaths, chopper — into recorded minimal overlay!)
  if (data && (data.captionTitle || data.captionSub) && (type === 'horde_wall' || type === 'wall_break' || type === 'death' || type === 'helicopter' || type === 'dawn_dusk' || priority >= 78)) {
    setRecEventCaption(data.captionTitle || '', data.captionSub || '');
  }
  if (type === 'dawn_dusk' || type === 'slice') return;
  if (data.subject && !isSurvivorAwake(data.subject) && type !== 'death') return;

  const ev = { type, priority, time: performance.now(), ...data };
  if (!directorState.pendingEvent || priority >= directorState.pendingEvent.priority) {
    directorState.pendingEvent = ev;
  }
  // Auto-save highlight clips for fights, building/roads, betrayals, and conversations!
  if (priority >= 68) {
    triggerAutoHighlight(type, data.captionSub || data.captionTitle || type);
  }
}

function getSubjectPos(s, fallback) {
  if (s && s.rig && s.rig.root) {
    return { x: s.rig.root.position.x, y: s.dead ? 0.35 : 0.95, z: s.rig.root.position.z, facing: s.facing || 0 };
  }
  return { x: fallback.x, y: fallback.y || 1.0, z: fallback.z, facing: 0 };
}

const INDOOR_DIAGONAL_YAWS = [Math.PI * 0.25, Math.PI * 0.75, -Math.PI * 0.75, -Math.PI * 0.25];

function pickClearestIndoorDiagonalYaw(midX, midZ, sx, sz, zx, zz, dist) {
  let bestYaw = INDOOR_DIAGONAL_YAWS[0];
  let bestScore = Infinity;
  for (const yaw of INDOOR_DIAGONAL_YAWS) {
    const cx = midX + Math.sin(yaw) * dist;
    const cz = midZ + Math.cos(yaw) * dist;
    let score = 0;
    // Prefer camera looking cleanly into the room with fewest walls between camera and BOTH survivor + zombie
    const hitS = raycastWalls(sx, sz, cx, cz, false);
    const hitZ = raycastWalls(zx, zz, cx, cz, false);
    if (hitS.hit) score += 2.0 + (1.0 - clamp(hitS.dist / Math.max(1, dist), 0, 1));
    if (hitZ.hit) score += 2.0 + (1.0 - clamp(hitZ.dist / Math.max(1, dist), 0, 1));
    const ct = worldToTile(cx, cz);
    if (mapGrid[ct.tz][ct.tx] === TILE_WALL) score += 1.5;
    if (score < bestScore) {
      bestScore = score;
      bestYaw = yaw;
    }
  }
  return bestYaw;
}

function shotFightMidLow(ctx) {
  const s = ctx.subject;
  const z = ctx.other;
  if (s && z && !z.dead) {
    const sx = s.rig.root.position.x;
    const sz = s.rig.root.position.z;
    const zx = z.rig.root.position.x;
    const zz = z.rig.root.position.z;
    const midX = (sx + zx) * 0.5;
    const midZ = (sz + zz) * 0.5;
    const dx = zx - sx;
    const dz = zz - sz;
    const gap = Math.hypot(dx, dz);
    // === FIX_V097_7_OUTDOOR_FIGHT_13M === (Check fight midpoint ONLY — if midpoint is outdoors, ALWAYS use mid-low 1.3m!)
    const mt = worldToTile(midX, midZ);
    const indoors = buildingGrid[mt.tz][mt.tx] >= 0;
    ctx.lastFightIndoors = indoors;

    ctx.lastFightMid.set(midX, 0.95, midZ);

    if (indoors) {
      // Indoor fight: 5.8m dollhouse height, aim at midpoint, lock clearest of 4 diagonal yaws for entire fight!
      const dist = clamp(gap * 1.45 + 3.2, 5.2, 9.2);
      if (ctx.fightIndoorYaw === null) {
        ctx.fightIndoorYaw = pickClearestIndoorDiagonalYaw(midX, midZ, sx, sz, zx, zz, dist);
      }
      ctx.lastFightDist = dist;
      ctx.fightYaw = ctx.fightIndoorYaw;
      return {
        pos: new THREE.Vector3(midX + Math.sin(ctx.fightIndoorYaw) * dist, 5.8, midZ + Math.cos(ctx.fightIndoorYaw) * dist),
        look: new THREE.Vector3(midX, 0.95, midZ)
      };
    }

    // === FIX_5_OUTDOOR_FIGHT_CAM === (Outdoor fight: ALWAYS ~1.3m mid-low, pick clearer side, hold BOTH in frame!)
    const dist = clamp(gap * 1.75 + 2.4, 4.8, 11.2);
    const lineAng = Math.atan2(dx, dz);
    let sideAng = lineAng + (Math.PI * 0.5) * ctx.fightSideSign;
    const cxA = midX + Math.sin(sideAng) * dist;
    const czA = midZ + Math.cos(sideAng) * dist;
    const hitA = raycastWalls(midX, midZ, cxA, czA, false);
    const tA = worldToTile(cxA, czA);
    if (hitA.hit || buildingGrid[tA.tz][tA.tx] >= 0) {
      const altAng = lineAng - (Math.PI * 0.5) * ctx.fightSideSign;
      const cxB = midX + Math.sin(altAng) * dist;
      const czB = midZ + Math.cos(altAng) * dist;
      const hitB = raycastWalls(midX, midZ, cxB, czB, false);
      const tB = worldToTile(cxB, czB);
      if (!hitB.hit && buildingGrid[tB.tz][tB.tx] < 0) {
        ctx.fightSideSign = -ctx.fightSideSign;
        sideAng = altAng;
      }
    }
    ctx.lastFightDist = dist;
    ctx.fightYaw = sideAng;
    return {
      pos: new THREE.Vector3(midX + Math.sin(sideAng) * dist, 1.3, midZ + Math.cos(sideAng) * dist),
      look: new THREE.Vector3(midX, 0.95, midZ)
    };
  }
  const p = getSubjectPos(s, ctx.lastFightMid);
  const indoors = Boolean(ctx.lastFightIndoors);
  const dist = clamp(ctx.lastFightDist, 4.4, 8.2);
  return {
    pos: new THREE.Vector3(p.x + Math.sin(ctx.fightYaw) * dist, indoors ? 5.8 : 1.3, p.z + Math.cos(ctx.fightYaw) * dist),
    look: new THREE.Vector3(p.x, 0.95, p.z)
  };
}

function shotThirdPersonFollow(ctx, dt) {
  const p = getSubjectPos(ctx.subject, ctx.targetPos);
  const tTile = worldToTile(p.x, p.z);
  const indoors = buildingGrid[tTile.tz][tTile.tx] >= 0;

  // Indoors: lock a steady diagonal dollhouse yaw (no spinning when blob turns inside rooms!)
  // Outdoors: gently follow behind the survivor's back!
  const desiredYaw = indoors ? Math.PI * 0.25 : (p.facing + Math.PI);
  let yawDiff = desiredYaw - ctx.followYaw;
  while (yawDiff > Math.PI) yawDiff -= Math.PI * 2;
  while (yawDiff < -Math.PI) yawDiff += Math.PI * 2;
  ctx.followYaw += yawDiff * Math.min(1, dt * 2.6);

  const followDist = indoors ? 6.6 : 7.0;
  const followPitch = indoors ? 0.78 : 0.48;
  const horiz = Math.cos(followPitch) * followDist;
  const camY = 1.25 + Math.sin(followPitch) * followDist;
  return {
    pos: new THREE.Vector3(p.x + Math.sin(ctx.followYaw) * horiz, camY, p.z + Math.cos(ctx.followYaw) * horiz),
    look: new THREE.Vector3(p.x, 1.0, p.z)
  };
}

function shotTwoShot(ctx) {
  const a = getSubjectPos(ctx.subject, ctx.targetPos);
  const b = getSubjectPos(ctx.other, ctx.targetPos);
  const midX = (a.x + b.x) * 0.5;
  const midZ = (a.z + b.z) * 0.5;
  const tTile = worldToTile(midX, midZ);
  const indoors = buildingGrid[tTile.tz][tTile.tx] >= 0;
  const dx = b.x - a.x;
  const dz = b.z - a.z;
  const perpAng = indoors ? Math.PI * 0.25 : (Math.atan2(dx, dz) + Math.PI * 0.5);
  const dist = clamp(Math.hypot(dx, dz) * 1.35 + 3.4, 4.4, 8.8);
  return {
    pos: new THREE.Vector3(midX + Math.sin(perpAng) * dist, indoors ? 5.9 : 2.35, midZ + Math.cos(perpAng) * dist),
    look: new THREE.Vector3(midX, 0.95, midZ)
  };
}

function shotNightBaseWide(t) {
  const c = homeBase ? tileToWorld(homeBase.centerTile.tx, homeBase.centerTile.tz) : { x: -46.5, z: 44.5 };
  const ang = t * 0.08;
  const r = 24;
  return {
    pos: new THREE.Vector3(c.x + Math.sin(ang) * r, 17.5, c.z + Math.cos(ang) * r),
    look: new THREE.Vector3(c.x, 1.2, c.z)
  };
}

// === FIX_2_HELICOPTER_SHOT === (Locked wide shot of Rescue Helicopter & Downtown Park LZ on descend, land, boarding, departure!)
function shotHelicopter(ctx, t) {
  const ch = getRescueChopperState();
  const lx = ch?.pos?.x ?? ctx.targetPos.x;
  const lz = ch?.pos?.z ?? ctx.targetPos.z;
  const lookY = clamp((ch?.alt ?? 1.2) * 0.55 + 1.2, 1.2, 14.0);
  const ang = Math.PI * 0.25 + Math.sin(t * 0.12) * 0.14;
  const dist = 16.5;
  return {
    pos: new THREE.Vector3(lx + Math.sin(ang) * dist, lookY + 6.8, lz + Math.cos(ang) * dist),
    look: new THREE.Vector3(lx, lookY, lz)
  };
}

// === FIX_3_TALK_CAPTION_TAGS === (Lock captionSpeakerId so title, thought, and spoken text ALWAYS belong to the same speaker!)
function setCaption(title, sub, thought = '', speakerId = -1) {
  directorState.captionTitle = title;
  directorState.captionSub = sub;
  directorState.captionSpeakerId = speakerId;
  ltTitleEl.textContent = title;
  if (ltThoughtEl) {
    const cleanT = String(thought || '').trim();
    ltThoughtEl.textContent = cleanT ? `💭 "${cleanT}"` : '';
    ltThoughtEl.style.display = cleanT ? 'block' : 'none';
  }
  ltSubEl.textContent = sub;
  lowerThirdEl.classList.add('visible');
}

function setLiveThoughtFor(s, thoughtText) {
  if (!storyMode || !s || !thoughtText) return;
  const ds = directorState;
  // Never overwrite another speaker's active conversation or helicopter caption!
  if (ds.shotType === 'helicopter') return;
  if (ds.shotType === 'twoShot' && ds.captionSpeakerId !== s.id) return;
  if (ds.subject && ds.subject.id === s.id) {
    const cleanT = String(thoughtText).trim().slice(0, 120);
    if (ltThoughtEl && (ds.captionSpeakerId === -1 || ds.captionSpeakerId === s.id)) {
      ltThoughtEl.textContent = cleanT ? `💭 "${cleanT}"` : '';
      ltThoughtEl.style.display = cleanT ? 'block' : 'none';
      lowerThirdEl.classList.add('visible');
    }
    refreshStatsPanelFor(s);
  }
}

function switchToFollowSurvivor(s, titleOverride = null, subOverride = null) {
  const ds = directorState;
  ds.shotType = 'thirdPersonFollow';
  ds.eventType = 'follow';
  ds.subject = s;
  ds.other = null;
  ds.shotElapsed = 0;
  const tTile = worldToTile(s.x, s.z);
  ds.followYaw = buildingGrid[tTile.tz][tTile.tx] >= 0 ? Math.PI * 0.25 : ((s.facing || 0) + Math.PI);
  ds.hardCut = true;
  const actLabel = s.action ? s.action.type : 'scouting';
  setCaption(
    titleOverride || formatSurvivorTag(s),
    subOverride || `${actLabel} · HP ${Math.round(s.health)} · Water ${Math.round(s.thirst)}%`,
    s.lastThought || '',
    s.id
  );
  refreshStatsPanelFor(s);
}

function updateStoryDirector(dt) {
  if (dayTitleHideTimer > 0) {
    dayTitleHideTimer -= dt;
    if (dayTitleHideTimer <= 0) dayTitleCardEl.classList.remove('show');
  }
  if (toastHideTimer > 0) {
    toastHideTimer -= dt;
    if (toastHideTimer <= 0) recToastEl.classList.remove('show');
  }
  if (slowMoTimer > 0) {
    slowMoTimer -= dt;
    if (slowMoTimer <= 0) simTimeScale = 1.0;
  } else {
    simTimeScale = damp(simTimeScale, 1.0, 5, dt);
  }

  if (!storyMode) return;

  const ds = directorState;
  ds.shotElapsed += dt;
  if (ds.eventHoldTimer > 0) ds.eventHoldTimer -= dt;

  const activeFight = findActiveFightPair();
  const pe = ds.pendingEvent;
  const pendingFight = pe && (pe.type === 'combat' || pe.type === 'kill') && pe.subject && isSurvivorAwake(pe.subject);

  if (ds.shotType === 'fightMidLow') {
    const curS = ds.subject;
    const curZ = ds.other;
    const stillFighting = curS && isSurvivorAwake(curS) && (
      (curZ && !curZ.dead && Math.hypot(curZ.x - curS.x, curZ.z - curS.z) < 14) ||
      (curS.action && curS.action.type === 'shoot' && curS.action.target && !curS.action.target.dead)
    );
    if (stillFighting) {
      if (curS.action && curS.action.type === 'shoot' && curS.action.target && !curS.action.target.dead) {
        ds.other = curS.action.target;
      } else if (!curZ || curZ.dead) {
        const rePair = findActiveFightPair();
        if (rePair && rePair.survivor.id === curS.id) ds.other = rePair.zombie;
      }
      ds.fightHoldTimer = FIGHT_HOLD_AFTER_SEC;
      if (pendingFight) ds.pendingEvent = null;
    } else {
      ds.fightHoldTimer -= dt;
      if (ds.fightHoldTimer <= 0) {
        ds.fightIndoorYaw = null;
        const nextAwake = getNextAwakeSurvivorInOrder(curS ? curS.id : -1);
        if (nextAwake) switchToFollowSurvivor(nextAwake);
        else {
          ds.shotType = 'nightBaseWide';
          ds.subject = null;
          ds.other = null;
          ds.hardCut = true;
          setCaption(`NIGHT ${dayCount}`, 'All survivors asleep inside base');
        }
      }
    }
  } else if (activeFight || pendingFight) {
    const fSub = activeFight ? activeFight.survivor : pe.subject;
    const fZmb = activeFight ? activeFight.zombie : pe.other;
    ds.shotType = 'fightMidLow';
    ds.eventType = 'combat';
    ds.subject = fSub;
    ds.other = fZmb || null;
    ds.fightHoldTimer = FIGHT_HOLD_AFTER_SEC;
    ds.fightSideSign = rng() < 0.5 ? 1 : -1;
    ds.fightIndoorYaw = null;
    ds.shotElapsed = 0;
    ds.hardCut = true;
    setCaption(
      (pe && pe.captionTitle) || `${formatSurvivorTag(fSub)} · COMBAT`,
      (pe && pe.captionSub) || 'Engaging zombie threat'
    );
    refreshStatsPanelFor(fSub);
    ds.pendingEvent = null;
  } else if (pe && (pe.type === 'helicopter' || ds.eventHoldTimer <= 0)) {
    ds.pendingEvent = null;
    if (pe.type === 'helicopter') {
      // === FIX_2_HELICOPTER_SHOT === (Wide chopper/LZ shot beats idle follow; live fights still win!)
      ds.shotType = 'helicopter';
      ds.eventType = 'helicopter';
      ds.subject = null;
      ds.other = null;
      if (pe.targetPos) ds.targetPos.set(pe.targetPos.x, 1.5, pe.targetPos.z);
      ds.shotElapsed = 0;
      ds.eventHoldTimer = pe.holdSec || 4.2;
      ds.hardCut = true;
      setCaption(pe.captionTitle || '🚁 RESCUE HELICOPTER', pe.captionSub || 'Downtown Park LZ', '', -1);
    } else if ((pe.type === 'conversation' || pe.type === 'social_chat' || pe.type === 'dispute') && pe.subject && pe.other && isSurvivorAwake(pe.subject) && isSurvivorAwake(pe.other)) {
      ds.shotType = 'twoShot';
      ds.eventType = pe.type;
      ds.subject = pe.subject;
      ds.other = pe.other;
      ds.shotElapsed = 0;
      ds.eventHoldTimer = 4.6;
      ds.hardCut = true;
      const capTitle = pe.captionTitle || `${formatSurvivorTag(pe.subject)} → ${pe.other.name}`;
      setCaption(capTitle, pe.captionSub || 'Talking', pe.captionThought || pe.subject.lastThought || '', pe.speakerId !== undefined ? pe.speakerId : pe.subject.id);
      refreshStatsPanelFor(pe.subject);
    } else if (pe.subject && (isSurvivorAwake(pe.subject) || pe.type === 'death')) {
      switchToFollowSurvivor(pe.subject, pe.captionTitle, pe.captionSub);
      if (pe.captionThought) setLiveThoughtFor(pe.subject, pe.captionThought);
      ds.eventHoldTimer = pe.type === 'death' ? 4.5 : 4.2;
    }
  } else {
    const currentValid = ds.shotType === 'thirdPersonFollow' && isSurvivorAwake(ds.subject);
    if (ds.shotType === 'helicopter') {
      if (ds.eventHoldTimer <= 0) {
        const nextS = getNextAwakeSurvivorInOrder();
        if (nextS) switchToFollowSurvivor(nextS);
        else {
          ds.shotType = 'nightBaseWide';
          ds.subject = null;
          ds.other = null;
          setCaption(`DAY ${dayCount}`, 'Waiting at Downtown Park LZ');
        }
      }
    } else if (ds.shotType === 'twoShot') {
      if (ds.eventHoldTimer <= 0 || !isSurvivorAwake(ds.subject)) {
        const nextS = getNextAwakeSurvivorInOrder();
        if (nextS) switchToFollowSurvivor(nextS);
        else {
          ds.shotType = 'nightBaseWide';
          ds.subject = null;
          ds.other = null;
          setCaption(`NIGHT ${dayCount}`, 'All survivors asleep inside base');
        }
      }
    } else if (!currentValid || ds.shotElapsed >= IDLE_ROTATE_SEC) {
      const nextS = getNextAwakeSurvivorInOrder(ds.subject ? ds.subject.id : -1);
      if (nextS) {
        switchToFollowSurvivor(nextS);
      } else if (ds.shotType !== 'nightBaseWide') {
        ds.shotType = 'nightBaseWide';
        ds.subject = null;
        ds.other = null;
        ds.shotElapsed = 0;
        ds.hardCut = true;
        setCaption(`NIGHT ${dayCount}`, 'All survivors asleep inside base');
      }
    }
  }

  // Evaluate desired preset ONCE and apply smooth damping — NO fighting double-raycast bounce!
  const tNow = performance.now() * 0.001;
  let desired;
  if (ds.shotType === 'fightMidLow') desired = shotFightMidLow(ds);
  else if (ds.shotType === 'helicopter') desired = shotHelicopter(ds, tNow);
  else if (ds.shotType === 'twoShot') desired = shotTwoShot(ds);
  else if (ds.shotType === 'nightBaseWide') desired = shotNightBaseWide(tNow);
  else desired = shotThirdPersonFollow(ds, dt);

  const keepOutdoorLow = ds.shotType === 'fightMidLow';
  const safe = ds.shotType === 'helicopter'
    ? { x: clamp(desired.pos.x, -84, 84), y: Math.max(2.0, desired.pos.y), z: clamp(desired.pos.z, -84, 84) }
    : resolveCameraObstruction(
        desired.look.x, desired.look.y, desired.look.z,
        clamp(desired.pos.x, -84, 84), Math.max(1.0, desired.pos.y), clamp(desired.pos.z, -84, 84),
        keepOutdoorLow
      );

  const lookTile = worldToTile(desired.look.x, desired.look.z);
  const activeBId = (ds.shotType === 'nightBaseWide' || ds.shotType === 'helicopter') ? -1 : buildingGrid[lookTile.tz][lookTile.tx];
  if (ds.hardCut) {
    ds.curPos.set(safe.x, safe.y, safe.z);
    ds.curLook.copy(desired.look);
    ds.lastCutawayBId = activeBId;
    updateIndoorCutaway(safe.x, safe.z, desired.look.x, desired.look.z, activeBId, true);
    ds.hardCut = false;
  } else {
    if (activeBId !== ds.lastCutawayBId) {
      ds.lastCutawayBId = activeBId;
      updateIndoorCutaway(safe.x, safe.z, desired.look.x, desired.look.z, activeBId, true);
    }
    const ease = Math.min(1, dt * 4.2);
    ds.curPos.x += (safe.x - ds.curPos.x) * ease;
    ds.curPos.y += (safe.y - ds.curPos.y) * Math.min(1, dt * 3.4);
    ds.curPos.z += (safe.z - ds.curPos.z) * ease;
    ds.curLook.lerp(desired.look, Math.min(1, dt * 5.2));
    // === FIX_V0911_2_CAMERA_WALL === (Re-clamp post-lerp position so smooth damping never drags camera through a wall tile!)
    if (ds.shotType !== 'helicopter') {
      const clamped = clampCameraOutOfWalls(ds.curLook.x, ds.curLook.y, ds.curLook.z, ds.curPos.x, ds.curPos.y, ds.curPos.z, keepOutdoorLow);
      ds.curPos.set(clamped.x, clamped.y, clamped.z);
    }
  }

  camera.position.copy(ds.curPos);
  camera.up.set(0, 1, 0);
  camera.lookAt(ds.curLook);
}

// === HIGHLIGHT_RECORDER & FIX_V0910_8_RECORDING ===
// (a) Rolling 30s/60s Clip button + manual start/stop Rec
// (b) Mobile Chrome reliable stop/download (single reused composited stream, body-attached anchor, 1-tap Save toast, no early revoke)
// (c) Episode-end / death finalization before reload
// (d) Offscreen 2D composite burning ONLY Day/HH:MM + alive colour dots + short event captions (keeping 3D name tags, ZERO HUD clutter)
const recStoryBtn = document.getElementById('rec-story-btn');
const clipSaveBtn = document.getElementById('clip-save-btn');
const clipDurBtn = document.getElementById('clip-dur-btn');
const cleanRecMiniBtn = document.getElementById('clean-rec-btn');
const cleanClipMiniBtn = document.getElementById('clean-clip-btn');
const clipsBtn = document.getElementById('clips-btn');
const clipsDrawerEl = document.getElementById('clips-drawer');
const clipsListEl = document.getElementById('clips-list');
const dlAllClipsBtn = document.getElementById('dl-all-clips-btn');

const savedClips = [];
let clipIdCounter = 1;
let fullRecorder = null;
let fullRecState = 'idle'; // 'idle' | 'recording' | 'stopping'
let fullChunks = [];
let highlightRecorder = null;
let highlightChunks = [];
let highlightStopTimer = null;

// Rolling clip buffer state (30s or 60s segments — every saved clip has a valid WebM EBML header!)
let clipDurationSec = 30;
let rollingRecorder = null;
let rollingChunks = [];
let rollingStartMs = 0;
let rollingPrevBlob = null;
let rollingPrevDurSec = 0;
let rollingRotateTimer = null;
let rollingSavingNow = false;

// Offscreen 2D composite canvas + single reused captureStream for mobile Chrome stability
let recCanvas = null;
let recCtx = null;
let sharedRecStream = null;
let recCaptionTitle = '';
let recCaptionSub = '';
let recCaptionTimer = 0;
let recCaptionMax = 3.8;

function setRecEventCaption(title, sub = '', dur = 3.8) {
  const t = String(title || '').trim();
  const s = String(sub || '').trim();
  if (!t && !s) return;
  recCaptionTitle = t.slice(0, 48);
  recCaptionSub = s.slice(0, 74);
  recCaptionMax = dur;
  recCaptionTimer = dur;
}

function ensureRecCanvasAndStream() {
  if (typeof MediaRecorder === 'undefined') return null;
  if (!recCanvas) {
    recCanvas = document.createElement('canvas');
    recCtx = recCanvas.getContext('2d');
  }
  const srcEl = renderer.domElement;
  const maxW = 1280;
  const rawW = Math.max(320, srcEl.width || window.innerWidth || 860);
  const rawH = Math.max(240, srcEl.height || window.innerHeight || 480);
  const scale = rawW > maxW ? (maxW / rawW) : 1;
  const w = Math.max(320, Math.round(rawW * scale) & ~1);
  const h = Math.max(240, Math.round(rawH * scale) & ~1);
  if (recCanvas.width !== w || recCanvas.height !== h) {
    recCanvas.width = w;
    recCanvas.height = h;
  }
  if (!sharedRecStream && recCanvas.captureStream) {
    sharedRecStream = recCanvas.captureStream(30);
  }
  return sharedRecStream;
}

function updateRecordingComposite(frameDt = 0.033) {
  if (recCaptionTimer > 0) recCaptionTimer = Math.max(0, recCaptionTimer - frameDt);
  const anyActive = Boolean(
    (fullRecorder && fullRecorder.state === 'recording') ||
    (highlightRecorder && highlightRecorder.state === 'recording') ||
    (rollingRecorder && rollingRecorder.state === 'recording')
  );
  if (!anyActive) return;

  const stream = ensureRecCanvasAndStream();
  if (!stream || !recCtx || !recCanvas) return;

  const w = recCanvas.width;
  const h = recCanvas.height;
  // 1. Draw live 3D WebGL frame (includes 3D survivor name tags; zero HTML HUD!)
  recCtx.drawImage(renderer.domElement, 0, 0, w, h);

  // 2. Minimal viewer overlay: small top-left Day/time + alive colour dots (NO names, NO HP bars!)
  const hour = timeOfDaySec / 3600;
  const hh = String(Math.floor(hour)).padStart(2, '0');
  const mm = String(Math.floor((timeOfDaySec % 3600) / 60)).padStart(2, '0');
  const clockStr = `Day ${dayCount} · ${hh}:${mm}`;
  const aliveSurvs = survivors.filter((s) => !s.dead);

  const fontSize = Math.max(13, Math.round(h * 0.028));
  recCtx.font = `700 ${fontSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif`;
  const textW = recCtx.measureText(clockStr).width;
  const dotR = Math.max(4, Math.round(fontSize * 0.30));
  const dotGap = dotR * 2 + 5;
  const dotsW = aliveSurvs.length > 0 ? (12 + aliveSurvs.length * dotGap) : 0;
  const pillW = Math.round(textW + dotsW + 24);
  const pillH = Math.round(fontSize + 14);
  const px = 14;
  const py = 12;

  recCtx.save();
  recCtx.fillStyle = 'rgba(10, 14, 24, 0.72)';
  recCtx.beginPath();
  if (recCtx.roundRect) recCtx.roundRect(px, py, pillW, pillH, pillH * 0.5);
  else recCtx.rect(px, py, pillW, pillH);
  recCtx.fill();
  recCtx.strokeStyle = 'rgba(255, 255, 255, 0.18)';
  recCtx.lineWidth = 1.2;
  recCtx.stroke();

  recCtx.fillStyle = '#f4f7fc';
  recCtx.textAlign = 'left';
  recCtx.textBaseline = 'middle';
  recCtx.fillText(clockStr, px + 12, py + pillH * 0.5 + 0.5);

  let dx = px + 12 + textW + 12 + dotR;
  for (const s of aliveSurvs) {
    recCtx.fillStyle = s.def?.hex || '#6ee09a';
    recCtx.beginPath();
    recCtx.arc(dx, py + pillH * 0.5, dotR, 0, Math.PI * 2);
    recCtx.fill();
    dx += dotGap;
  }

  // 3. Brief story event captions (raid warning, breach, death, chopper) that fade cleanly
  if (recCaptionTimer > 0 && (recCaptionTitle || recCaptionSub)) {
    const alpha = clamp(recCaptionTimer < 0.7 ? recCaptionTimer / 0.7 : 1.0, 0, 1);
    recCtx.globalAlpha = alpha;
    const capTitleSize = Math.max(13, Math.round(h * 0.027));
    const capSubSize = Math.max(11, Math.round(h * 0.022));
    recCtx.font = `800 ${capTitleSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif`;
    const tw = recCtx.measureText(recCaptionTitle).width;
    recCtx.font = `600 ${capSubSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif`;
    const sw = recCtx.measureText(recCaptionSub).width;
    const boxW = Math.min(w - 32, Math.max(tw, sw) + 28);
    const boxH = recCaptionSub ? Math.round(capTitleSize + capSubSize + 20) : Math.round(capTitleSize + 16);
    const bx = 18;
    const by = h - boxH - 18;

    recCtx.fillStyle = 'rgba(10, 14, 24, 0.78)';
    recCtx.fillRect(bx, by, boxW, boxH);
    recCtx.fillStyle = '#ffd166';
    recCtx.fillRect(bx, by, 4, boxH);

    recCtx.font = `800 ${capTitleSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif`;
    recCtx.fillStyle = '#ffe399';
    recCtx.textBaseline = 'top';
    recCtx.fillText(recCaptionTitle, bx + 12, by + 7, boxW - 20);
    if (recCaptionSub) {
      recCtx.font = `600 ${capSubSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif`;
      recCtx.fillStyle = '#eef4fc';
      recCtx.fillText(recCaptionSub, bx + 12, by + 9 + capTitleSize, boxW - 20);
    }
  }
  recCtx.restore();
}

function pickSupportedMimeType() {
  if (typeof MediaRecorder === 'undefined') return null;
  for (const mt of ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm']) {
    if (MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(mt)) return mt;
  }
  return '';
}

function triggerClipDownload(clip) {
  if (!clip || !clip.url) return;
  try {
    const a = document.createElement('a');
    a.href = clip.url;
    a.download = clip.filename;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { if (a.parentNode) a.parentNode.removeChild(a); }, 1500);
  } catch { /* mobile Chrome user can still tap Save in toast or Clips drawer */ }
}

function syncRecButtonsUI(isRecording) {
  if (recStoryBtn) {
    recStoryBtn.classList.toggle('recording', isRecording);
    recStoryBtn.textContent = isRecording ? '■ Stop' : '● Rec';
  }
  if (cleanRecMiniBtn) {
    cleanRecMiniBtn.classList.toggle('recording', isRecording);
    cleanRecMiniBtn.textContent = isRecording ? '■' : '●';
  }
}

function renderClipsDrawer() {
  if (clipsBtn) clipsBtn.textContent = `Clips (${savedClips.length})`;
  if (!clipsListEl) return;
  if (!savedClips.length) {
    clipsListEl.innerHTML = '<div style="font-size:11px;color:#9fb3cc;">Tap ● Rec, ✂ Clip, or let key moments auto-save here.</div>';
    return;
  }
  clipsListEl.innerHTML = '';
  for (const clip of savedClips) {
    const row = document.createElement('div');
    row.className = 'cd-item';
    const info = document.createElement('div');
    info.innerHTML = `<div style="font-weight:700;color:#eef4fc;">${clip.name}${clip.saved ? ' ✓' : ''}</div><div style="color:#9fb3cc;font-size:10px;">${clip.meta}</div>`;
    const link = document.createElement('a');
    link.href = clip.url;
    link.download = clip.filename;
    link.textContent = clip.saved ? 'Saved' : 'Save';
    link.addEventListener('click', () => {
      clip.saved = true;
      renderClipsDrawer();
    });
    row.appendChild(info);
    row.appendChild(link);
    clipsListEl.appendChild(row);
  }
}

function addSavedClip(blob, label, meta) {
  if (!blob || blob.size === 0) return null;
  const url = URL.createObjectURL(blob);
  const safeName = label.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 28) || 'clip';
  const id = clipIdCounter++;
  const filename = `zombie-clip-d${dayCount}-${safeName}-${id}.webm`;
  const clip = { id, name: label, meta, url, filename, saved: false, size: blob.size };
  savedClips.unshift(clip);
  // Never revoke unsaved clip URLs; only prune oldest ALREADY-SAVED clips above 25!
  if (savedClips.length > 25) {
    for (let i = savedClips.length - 1; i >= 0; i--) {
      if (savedClips[i].saved) {
        URL.revokeObjectURL(savedClips[i].url);
        savedClips.splice(i, 1);
        break;
      }
    }
  }
  renderClipsDrawer();
  return clip;
}

function hasUnsavedClips() {
  return savedClips.some((c) => !c.saved);
}

function getLatestSavedClip() {
  return savedClips[0] || null;
}

// Rolling 30s / 60s background buffer (always ready for one-tap Clip even when Rec is OFF!)
function startRollingClipBuffer() {
  if (rollingRecorder && rollingRecorder.state === 'recording') return;
  const mimeType = pickSupportedMimeType();
  if (mimeType === null) return;
  const stream = ensureRecCanvasAndStream();
  if (!stream) return;
  try {
    rollingChunks = [];
    rollingStartMs = performance.now();
    const rec = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
    rollingRecorder = rec;
    rec.ondataavailable = (e) => { if (e.data && e.data.size > 0) rollingChunks.push(e.data); };
    rec.onstop = () => {
      const durSec = Math.max(1, Math.round((performance.now() - rollingStartMs) / 1000));
      const chunksCopy = rollingChunks.slice();
      rollingChunks = [];
      rollingRecorder = null;
      const blob = chunksCopy.length ? new Blob(chunksCopy, { type: mimeType || 'video/webm' }) : null;
      if (rollingSavingNow) {
        rollingSavingNow = false;
        const chosenBlob = (blob && (durSec >= 6 || !rollingPrevBlob)) ? blob : (rollingPrevBlob || blob);
        const chosenDur = (chosenBlob === rollingPrevBlob && rollingPrevBlob) ? rollingPrevDurSec : durSec;
        if (chosenBlob && chosenBlob.size > 0) {
          const clip = addSavedClip(chosenBlob, `Clip (last ${chosenDur}s)`, `${formatTimestamp()} · ${(chosenBlob.size / 1048576).toFixed(1)} MB`);
          if (clip) {
            triggerClipDownload(clip);
            showToast(`Clip saved (${chosenDur}s)!`, 6.0, clip);
          }
        } else {
          showToast('Clip buffer warming up — try again in a few seconds.', 3.2);
        }
      } else if (blob && blob.size > 0) {
        rollingPrevBlob = blob;
        rollingPrevDurSec = durSec;
      }
      // Restart rolling buffer automatically unless episode ended
      if (!window.__zombieSimEpisodeEnded) {
        setTimeout(startRollingClipBuffer, 150);
      }
    };
    rec.start(1000);
    clearTimeout(rollingRotateTimer);
    rollingRotateTimer = setTimeout(() => {
      if (rollingRecorder === rec && rec.state === 'recording' && !rollingSavingNow) {
        try { rec.stop(); } catch { /* ignore */ }
      }
    }, clipDurationSec * 1000);
  } catch {
    rollingRecorder = null;
  }
}

function saveRollingClipNow() {
  const mimeType = pickSupportedMimeType();
  if (mimeType === null) {
    showToast('Clip recording not supported in this browser.', 4.0);
    return;
  }
  if (rollingRecorder && rollingRecorder.state === 'recording') {
    if (rollingSavingNow) return;
    rollingSavingNow = true;
    clearTimeout(rollingRotateTimer);
    showToast(`Saving last ${clipDurationSec}s clip...`, 2.5);
    try {
      rollingRecorder.stop();
    } catch {
      rollingSavingNow = false;
    }
    return;
  }
  if (rollingPrevBlob && rollingPrevBlob.size > 0) {
    const clip = addSavedClip(rollingPrevBlob, `Clip (last ${rollingPrevDurSec}s)`, `${formatTimestamp()} · ${(rollingPrevBlob.size / 1048576).toFixed(1)} MB`);
    if (clip) {
      triggerClipDownload(clip);
      showToast(`Clip saved (${rollingPrevDurSec}s)!`, 6.0, clip);
    }
    return;
  }
  startRollingClipBuffer();
  showToast('Rolling clip buffer started — tap Clip again after a few seconds!', 3.6);
}

function toggleFullStoryRecording() {
  if (fullRecState === 'stopping') {
    showToast('Finalizing previous recording, please wait...', 2.5);
    return;
  }
  if (fullRecState === 'recording' && fullRecorder && fullRecorder.state === 'recording') {
    fullRecState = 'stopping';
    syncRecButtonsUI(false);
    showToast('Finalizing recording...');
    try {
      fullRecorder.stop();
    } catch {
      fullRecState = 'idle';
      fullRecorder = null;
    }
    return;
  }

  const mimeType = pickSupportedMimeType();
  if (mimeType === null) {
    showToast('Recording not supported in this browser.', 4.0);
    return;
  }
  const stream = ensureRecCanvasAndStream();
  if (!stream) {
    showToast('Canvas captureStream not supported in this browser.', 4.0);
    return;
  }
  try {
    fullChunks = [];
    const rec = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
    fullRecorder = rec;
    fullRecState = 'recording';
    const startStamp = formatTimestamp();
    rec.ondataavailable = (e) => { if (e.data && e.data.size > 0) fullChunks.push(e.data); };
    rec.onstop = () => {
      const chunksCopy = fullChunks.slice();
      fullChunks = [];
      fullRecorder = null;
      fullRecState = 'idle';
      syncRecButtonsUI(false);
      if (chunksCopy.length > 0) {
        const blob = new Blob(chunksCopy, { type: mimeType || 'video/webm' });
        const clip = addSavedClip(blob, 'Full Story Recording', `${startStamp} · ${(blob.size / 1048576).toFixed(1)} MB`);
        if (clip) {
          triggerClipDownload(clip);
          showToast('Recording ready in Clips!', 7.5, clip);
        }
      } else {
        showToast('Recording was empty — try again.', 3.2);
      }
    };
    rec.start(1000);
    syncRecButtonsUI(true);
    showToast('Recording (.webm with minimal overlay)...');
  } catch {
    fullRecorder = null;
    fullRecState = 'idle';
    syncRecButtonsUI(false);
    showToast('Could not start MediaRecorder on this device.', 4.0);
  }
}

function triggerAutoHighlight(eventType, label) {
  if (!storyMode) return;
  if (highlightRecorder && highlightRecorder.state === 'recording') return;
  const mimeType = pickSupportedMimeType();
  if (mimeType === null) return;
  const stream = ensureRecCanvasAndStream();
  if (!stream) return;

  try {
    highlightChunks = [];
    const stamp = formatTimestamp();
    const rec = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
    highlightRecorder = rec;
    rec.ondataavailable = (e) => { if (e.data && e.data.size > 0) highlightChunks.push(e.data); };
    rec.onstop = () => {
      const chunksCopy = highlightChunks.slice();
      highlightChunks = [];
      highlightRecorder = null;
      if (chunksCopy.length) {
        const blob = new Blob(chunksCopy, { type: mimeType || 'video/webm' });
        addSavedClip(blob, label || eventType, `${stamp} · ~7s highlight`);
      }
    };
    rec.start(500);
    clearTimeout(highlightStopTimer);
    highlightStopTimer = setTimeout(() => {
      if (highlightRecorder === rec && rec.state === 'recording') {
        try { rec.stop(); } catch { /* ignore */ }
      }
    }, 7000);
  } catch { /* skip if browser restricts concurrent recorders */ }
}

// === FIX_V0910_8_RECORDING (c) === (Finalize & save any active Rec/highlight/rolling clip when all survivors die or episode ends!)
function finalizeRecordingsOnEpisodeEnd(endReason = 'Episode End', onReadyCb = null) {
  window.__zombieSimEpisodeEnded = true;
  clearTimeout(highlightStopTimer);
  clearTimeout(rollingRotateTimer);

  const waitStop = (rec, getChunksFn, label, extraMeta) => new Promise((resolve) => {
    if (!rec || rec.state !== 'recording') { resolve(null); return; }
    const origOnStop = rec.onstop;
    rec.onstop = (ev) => {
      if (typeof origOnStop === 'function') {
        try { origOnStop(ev); } catch { /* ignore */ }
      }
      resolve(getLatestSavedClip());
    };
    try { rec.stop(); } catch { resolve(null); }
  });

  const tasks = [];
  if (fullRecorder && fullRecorder.state === 'recording') {
    fullRecState = 'stopping';
    syncRecButtonsUI(false);
    tasks.push(waitStop(fullRecorder, () => fullChunks, `Full Run (${endReason})`));
  }
  if (highlightRecorder && highlightRecorder.state === 'recording') {
    tasks.push(waitStop(highlightRecorder, () => highlightChunks, `Ending (${endReason})`));
  }
  if (rollingRecorder && rollingRecorder.state === 'recording') {
    // Only convert rolling buffer into a saved clip if fullRecorder wasn't already recording
    if (tasks.length === 0) rollingSavingNow = true;
    tasks.push(waitStop(rollingRecorder, () => rollingChunks, `Final Clip (${endReason})`));
  }

  if (tasks.length === 0) {
    if (onReadyCb) onReadyCb(getLatestSavedClip());
    return Promise.resolve(getLatestSavedClip());
  }
  return Promise.all(tasks).then(() => {
    const latest = getLatestSavedClip();
    if (onReadyCb) onReadyCb(latest);
    return latest;
  });
}

if (recStoryBtn) recStoryBtn.addEventListener('click', toggleFullStoryRecording);
if (cleanRecMiniBtn) cleanRecMiniBtn.addEventListener('click', toggleFullStoryRecording);
if (clipSaveBtn) clipSaveBtn.addEventListener('click', saveRollingClipNow);
if (cleanClipMiniBtn) cleanClipMiniBtn.addEventListener('click', saveRollingClipNow);
if (clipDurBtn) {
  clipDurBtn.addEventListener('click', () => {
    clipDurationSec = clipDurationSec === 30 ? 60 : 30;
    clipDurBtn.textContent = `${clipDurationSec}s`;
    if (clipSaveBtn) clipSaveBtn.textContent = `✂ Clip ${clipDurationSec}s`;
    showToast(`Rolling clip length set to ${clipDurationSec}s.`);
  });
}
if (clipsBtn) {
  clipsBtn.addEventListener('click', () => {
    const cd = document.getElementById('controls-drawer');
    const mb = document.getElementById('menu-toggle-btn');
    if (cd) cd.classList.remove('open');
    if (mb) mb.textContent = '☰';
    clipsDrawerEl.classList.toggle('open');
  });
}
if (dlAllClipsBtn) {
  dlAllClipsBtn.addEventListener('click', () => {
    if (!savedClips.length) { showToast('No clips recorded yet.'); return; }
    savedClips.forEach((clip, idx) => {
      setTimeout(() => {
        triggerClipDownload(clip);
        clip.saved = true;
        if (idx === savedClips.length - 1) renderClipsDrawer();
      }, idx * 250);
    });
    showToast(`Downloading ${savedClips.length} clip(s)...`);
  });
}

export {
  clampCameraOutOfWalls, directorState, finalizeRecordingsOnEpisodeEnd, formatSurvivorTag, getLatestSavedClip, hasUnsavedClips,
  reportDirectorEvent, resolveCameraObstruction, setLiveThoughtFor, showDayTitleCard, simTimeScale,
  slowMoTimer, startRollingClipBuffer, storyMode, triggerClipDownload, triggerSlowMo,
  updateRecordingComposite, updateStoryDirector
};
