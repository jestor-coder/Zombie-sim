import * as THREE from 'three';
import { clamp, rng, tileToWorld, worldToTile } from './config.js';
import { camera, ensureAudio, playSound, renderer } from './engine.js';
import { TILE_WALL, buildingGrid, mapGrid, updateIndoorCutaway } from './world.js';
import { homeBase, raycastWalls } from './base.js';
import { damp, survivors } from './survivors.js';
import { zombies } from './zombies.js';
import { applyFreeCamera, camState, dayCount, refreshStatsPanelFor } from './environment.js';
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

function showToast(msg, dur = 3.2) {
  recToastEl.textContent = msg;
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
cleanBtnEl.addEventListener('click', () => {
  document.body.classList.add('clean-record');
  const dr = document.getElementById('controls-drawer');
  if (dr) dr.classList.remove('open');
});
cleanRestoreEl.addEventListener('click', () => {
  document.body.classList.remove('clean-record');
});
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' || e.key.toLowerCase() === 'h') {
    document.body.classList.remove('clean-record');
  }
});

// === SMOOTH_DOLLHOUSE_ANTI_CLIP ===
// Indoors: uses a steady elevated dollhouse height (~6.0m) well above 2.4m thin walls so the camera NEVER snaps or shakes!
// Outdoors: smoothly lifts over blocking exterior walls instead of snapping X/Z back and forth.
function resolveCameraObstruction(tx, ty, tz, desiredX, desiredY, desiredZ, keepOutdoorLow = false) {
  const dx = desiredX - tx;
  const dz = desiredZ - tz;
  const horizDist = Math.hypot(dx, dz);
  if (horizDist < 0.8) return { x: desiredX, y: desiredY, z: desiredZ };

  const targetTile = worldToTile(tx, tz);
  const targetBId = buildingGrid[targetTile.tz][targetTile.tx];
  const indoors = targetBId >= 0;

  if (indoors) {
    // Clean, rock-steady elevated dollhouse angle looking into the open-roof room — ZERO wall clipping, ZERO shake!
    return {
      x: desiredX,
      y: Math.max(desiredY, 5.8),
      z: desiredZ
    };
  }

  // === FIX_5_OUTDOOR_FIGHT_CAM === (Outdoor fights ALWAYS stay ~1.3m mid-low — 5.8m dollhouse is indoors only!)
  if (keepOutdoorLow) {
    return { x: desiredX, y: 1.3, z: desiredZ };
  }

  // Outdoors follow: check if an exterior wall or building sits between subject and camera -> gently elevate above roof height!
  const hit = raycastWalls(tx, tz, desiredX, desiredZ, false);
  const camTile = worldToTile(desiredX, desiredZ);
  const camInWall = mapGrid[camTile.tz][camTile.tx] === TILE_WALL || buildingGrid[camTile.tz][camTile.tx] >= 0;

  if ((hit.hit && hit.dist < horizDist - 0.3) || camInWall) {
    return {
      x: desiredX,
      y: Math.max(desiredY, 5.4),
      z: desiredZ
    };
  }
  return { x: desiredX, y: desiredY, z: desiredZ };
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
  }

  camera.position.copy(ds.curPos);
  camera.up.set(0, 1, 0);
  camera.lookAt(ds.curLook);
}

// === HIGHLIGHT_RECORDER === (Kept intact!)
const recStoryBtn = document.getElementById('rec-story-btn');
const clipsBtn = document.getElementById('clips-btn');
const clipsDrawerEl = document.getElementById('clips-drawer');
const clipsListEl = document.getElementById('clips-list');
const dlAllClipsBtn = document.getElementById('dl-all-clips-btn');

const savedClips = [];
let fullRecorder = null;
let fullChunks = [];
let highlightRecorder = null;
let highlightChunks = [];
let highlightStopTimer = null;

function pickSupportedMimeType() {
  if (typeof MediaRecorder === 'undefined') return null;
  for (const mt of ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm']) {
    if (MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(mt)) return mt;
  }
  return '';
}

function renderClipsDrawer() {
  clipsBtn.textContent = `Clips (${savedClips.length})`;
  if (!savedClips.length) {
    clipsListEl.innerHTML = '<div style="font-size:11px;color:#9fb3cc;">Key moments (fights, roads, building, betrayals) auto-save here.</div>';
    return;
  }
  clipsListEl.innerHTML = '';
  for (const clip of savedClips) {
    const row = document.createElement('div');
    row.className = 'cd-item';
    row.innerHTML = `<div><div style="font-weight:700;color:#eef4fc;">${clip.name}</div><div style="color:#9fb3cc;font-size:10px;">${clip.meta}</div></div><a href="${clip.url}" download="${clip.filename}">Save</a>`;
    clipsListEl.appendChild(row);
  }
}

function addSavedClip(blob, label, meta) {
  const url = URL.createObjectURL(blob);
  const safeName = label.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 28);
  const filename = `zombie-clip-d${dayCount}-${safeName}.webm`;
  savedClips.unshift({ id: savedClips.length + 1, name: label, meta, url, filename });
  if (savedClips.length > 10) {
    const removed = savedClips.pop();
    URL.revokeObjectURL(removed.url);
  }
  renderClipsDrawer();
}

function toggleFullStoryRecording() {
  if (fullRecorder && fullRecorder.state === 'recording') {
    fullRecorder.stop();
    recStoryBtn.classList.remove('recording');
    recStoryBtn.textContent = '● Rec';
    showToast('Saving Story Mode recording...');
    return;
  }

  const mimeType = pickSupportedMimeType();
  if (mimeType === null || !renderer.domElement.captureStream) {
    showToast('Recording not supported in this browser.', 4.0);
    return;
  }
  try {
    const stream = renderer.domElement.captureStream(30);
    fullChunks = [];
    fullRecorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
    fullRecorder.ondataavailable = (e) => { if (e.data && e.data.size > 0) fullChunks.push(e.data); };
    fullRecorder.onstop = () => {
      const blob = new Blob(fullChunks, { type: mimeType || 'video/webm' });
      addSavedClip(blob, 'Full Story Recording', `${formatTimestamp()} · ${(blob.size / 1048576).toFixed(1)} MB`);
      const a = document.createElement('a');
      a.href = savedClips[0].url;
      a.download = `zombie-story-day${dayCount}.webm`;
      a.click();
      showToast('Story video saved!');
    };
    fullRecorder.start(1000);
    recStoryBtn.classList.add('recording');
    recStoryBtn.textContent = '■ Stop';
    showToast('Recording Story Mode (.webm)...');
  } catch {
    showToast('Could not start MediaRecorder on this device.', 4.0);
  }
}

function triggerAutoHighlight(eventType, label) {
  if (!storyMode) return;
  if (highlightRecorder && highlightRecorder.state === 'recording') return;
  const mimeType = pickSupportedMimeType();
  if (mimeType === null || !renderer.domElement.captureStream) return;

  try {
    const stream = renderer.domElement.captureStream(30);
    highlightChunks = [];
    const stamp = formatTimestamp();
    highlightRecorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
    highlightRecorder.ondataavailable = (e) => { if (e.data && e.data.size > 0) highlightChunks.push(e.data); };
    highlightRecorder.onstop = () => {
      if (highlightChunks.length) {
        const blob = new Blob(highlightChunks, { type: mimeType || 'video/webm' });
        addSavedClip(blob, label || eventType, `${stamp} · ~7s highlight`);
      }
      highlightRecorder = null;
    };
    highlightRecorder.start(500);
    clearTimeout(highlightStopTimer);
    highlightStopTimer = setTimeout(() => {
      if (highlightRecorder && highlightRecorder.state === 'recording') {
        highlightRecorder.stop();
      }
    }, 7000);
  } catch { /* skip if browser restricts concurrent captureStream */ }
}

recStoryBtn.addEventListener('click', toggleFullStoryRecording);
clipsBtn.addEventListener('click', () => {
  const cd = document.getElementById('controls-drawer');
  const mb = document.getElementById('menu-toggle-btn');
  if (cd) cd.classList.remove('open');
  if (mb) mb.textContent = '☰';
  clipsDrawerEl.classList.toggle('open');
});
dlAllClipsBtn.addEventListener('click', () => {
  if (!savedClips.length) { showToast('No clips recorded yet.'); return; }
  savedClips.forEach((clip, idx) => {
    setTimeout(() => {
      const a = document.createElement('a');
      a.href = clip.url;
      a.download = clip.filename;
      a.click();
    }, idx * 250);
  });
  showToast(`Downloading ${savedClips.length} clip(s)...`);
});

export { directorState, formatSurvivorTag, reportDirectorEvent, resolveCameraObstruction, setLiveThoughtFor, showDayTitleCard, simTimeScale, slowMoTimer, storyMode, triggerSlowMo, updateStoryDirector };
