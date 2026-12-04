import * as THREE from 'three';
import { clamp, rng, tileToWorld, worldToTile } from './config.js';
import { camera, ensureAudio, playSound, renderer } from './engine.js';
import { TILE_WALL, buildingGrid, mapGrid } from './world.js';
import { homeBase, raycastWalls } from './base.js';
import { damp, survivors } from './survivors.js';
import { zombies } from './zombies.js';
import { applyFreeCamera, camState, dayCount } from './environment.js';
import { formatTimestamp } from './ui.js';

// === STORY_DIRECTOR ===
let storyMode = true; // Default for recording (chosen on Start Screen)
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
    if (camState.followIndex === -1) applyFreeCamera();
  } else {
    directorState.shotElapsed = 99; // pick a fresh awake survivor immediately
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
});
cleanRestoreEl.addEventListener('click', () => {
  document.body.classList.remove('clean-record');
});
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' || e.key.toLowerCase() === 'h') {
    document.body.classList.remove('clean-record');
  }
});

// === FIX_OPEN_INDOOR_CAM_CLIP === (Raycast target -> camera + per-frame final position check so camera NEVER sits inside a wall or roof!)
function isCameraTileBlocked(cx, cz, cy, targetBId) {
  const ct = worldToTile(cx, cz);
  const tile = mapGrid[ct.tz][ct.tx];
  if (tile === TILE_WALL) return true;
  const camBId = buildingGrid[ct.tz][ct.tx];
  // Never place camera inside a different building or under a low roof when subject is outside
  if (camBId >= 0 && camBId !== targetBId && cy < 4.2) return true;
  return false;
}

function resolveCameraObstruction(tx, ty, tz, desiredX, desiredY, desiredZ) {
  const dx = desiredX - tx;
  const dz = desiredZ - tz;
  const horizDist = Math.hypot(dx, dz);
  if (horizDist < 0.8) return { x: desiredX, y: desiredY, z: desiredZ };

  const targetTile = worldToTile(tx, tz);
  const targetBId = buildingGrid[targetTile.tz][targetTile.tx];
  const indoors = targetBId >= 0;

  let outX = desiredX;
  let outY = desiredY;
  let outZ = desiredZ;

  // 1. Raycast from subject to camera against walls
  const hit = raycastWalls(tx, tz, desiredX, desiredZ, false);
  if (hit.hit && hit.dist < horizDist - 0.25) {
    const safeDist = Math.max(1.4, hit.dist - 0.65);
    const pullRatio = clamp(safeDist / horizDist, 0.22, 0.92);
    const lift = indoors ? 1.15 : 0.65;
    outX = tx + dx * pullRatio;
    outY = Math.max(1.65, ty + (desiredY - ty) * pullRatio + lift);
    outZ = tz + dz * pullRatio;
  } else if (indoors && desiredY < 2.8) {
    // Keep indoor view slightly elevated so roofs fade cleanly and walls don't block view
    outY = Math.min(3.5, desiredY + 0.75);
  }

  // 2. Final-position safety check every frame: if still inside a wall/building shell, pull closer or lift clear above roof!
  for (let step = 0; step < 6; step++) {
    if (!isCameraTileBlocked(outX, outZ, outY, targetBId)) break;
    outX = tx + (outX - tx) * 0.72;
    outZ = tz + (outZ - tz) * 0.72;
    outY = Math.min(6.2, outY + 0.75);
  }
  if (isCameraTileBlocked(outX, outZ, outY, targetBId)) {
    outY = Math.max(outY, 4.8);
  }
  return { x: outX, y: outY, z: outZ };
}

// === STORY_MODE_CAMERA_RULES ===
// Fixed deterministic rules — NO random shots, NO dutch tilt, NO sleeping survivors, NO empty interiors or "BASE OVERVIEW":
//  a) Zombie engagement/fight/shooting -> fixed "fightMidLow" side-on shot (1.2m height, dist = clamp(gap*1.6, 4, 10)), held entire fight + 2s after!
//  b) Idle -> third-person follow rotating Rex -> Maya -> Cole -> repeat (8s each), skipping anyone sleeping or dead.
//  c) If ALL alive survivors are asleep -> slow high wide shot outside over the base at night.
//  d) Other events (death, build, armour) -> third-person follow on the involved survivor (twoShot for conversation).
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
  lastFightMid: new THREE.Vector3(-46.5, 0.95, 44.5),
  lastFightDist: 6.0,
  pendingEvent: null,
  rotationCursor: 0,
  followYaw: Math.PI / 4,
  curPos: new THREE.Vector3(-40, 6, 52),
  curLook: new THREE.Vector3(-46.5, 1.0, 44.5),
  hardCut: false,
  captionTitle: 'STORY MODE',
  captionSub: 'Maple Suburb'
};

function isSurvivorAwake(s) {
  return Boolean(s && !s.dead && !s.sleepingBed && !(s.action && s.action.type === 'sleep'));
}

function getNextAwakeSurvivorInOrder() {
  if (!survivors.length) return null;
  for (let tries = 0; tries < survivors.length; tries++) {
    const idx = directorState.rotationCursor % survivors.length;
    directorState.rotationCursor = (idx + 1) % survivors.length;
    const s = survivors[idx];
    if (isSurvivorAwake(s)) return s;
  }
  return null;
}

function findActiveFightPair() {
  for (const s of survivors) {
    if (!isSurvivorAwake(s)) continue;
    if (s.action && s.action.type === 'shoot' && s.action.target && !s.action.target.dead) {
      return { survivor: s, zombie: s.action.target };
    }
    // Also detect close active zombie engagement (within 5m)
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
  // Ignore generic base/dawn overview cuts & sleeping subjects
  if (type === 'dawn_dusk' || type === 'slice') return;
  if (data.subject && !isSurvivorAwake(data.subject) && type !== 'death') return;

  const ev = { type, priority, time: performance.now(), ...data };
  if (!directorState.pendingEvent || priority >= directorState.pendingEvent.priority) {
    directorState.pendingEvent = ev;
  }
  // Keep auto-highlight clip recorder working on high-priority moments!
  if (priority >= 72) {
    triggerAutoHighlight(type, data.captionSub || type);
  }
}

function getSubjectPos(s, fallback) {
  if (s && s.rig && s.rig.root) {
    return { x: s.rig.root.position.x, y: s.dead ? 0.35 : 0.95, z: s.rig.root.position.z, facing: s.facing || 0 };
  }
  return { x: fallback.x, y: fallback.y || 1.0, z: fallback.z, facing: 0 };
}

// Preset 1: Fixed mid-low side-on combat camera keeping BOTH survivor and zombie fully in frame!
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
    const dist = clamp(gap * 1.6, 4.0, 10.0);
    // Side-on perpendicular to line between survivor and zombie (locked sideSign so it doesn't flip mid-fight!)
    const lineAng = Math.atan2(dx, dz);
    const sideAng = lineAng + (Math.PI * 0.5) * ctx.fightSideSign;
    ctx.lastFightMid.set(midX, 0.95, midZ);
    ctx.lastFightDist = dist;
    ctx.fightYaw = sideAng;
    return {
      pos: new THREE.Vector3(midX + Math.sin(sideAng) * dist, 1.25, midZ + Math.cos(sideAng) * dist),
      look: new THREE.Vector3(midX, 0.95, midZ)
    };
  }
  // 2s post-fight hold: stay smoothly on the exact same side-on angle focused on the survivor!
  const p = getSubjectPos(s, ctx.lastFightMid);
  const dist = clamp(ctx.lastFightDist, 4.2, 8.0);
  return {
    pos: new THREE.Vector3(p.x + Math.sin(ctx.fightYaw) * dist, 1.25, p.z + Math.cos(ctx.fightYaw) * dist),
    look: new THREE.Vector3(p.x, 0.95, p.z)
  };
}

// Preset 2: Smooth third-person follow (behind & above the shoulder, like Follow Cam)
function shotThirdPersonFollow(ctx, dt) {
  const p = getSubjectPos(ctx.subject, ctx.targetPos);
  const desiredYaw = p.facing + Math.PI;
  let yawDiff = desiredYaw - ctx.followYaw;
  while (yawDiff > Math.PI) yawDiff -= Math.PI * 2;
  while (yawDiff < -Math.PI) yawDiff += Math.PI * 2;
  ctx.followYaw += yawDiff * Math.min(1, dt * 3.8);

  const followDist = 6.8;
  const followPitch = 0.46;
  const horiz = Math.cos(followPitch) * followDist;
  const camY = 1.25 + Math.sin(followPitch) * followDist;
  return {
    pos: new THREE.Vector3(p.x + Math.sin(ctx.followYaw) * horiz, camY, p.z + Math.cos(ctx.followYaw) * horiz),
    look: new THREE.Vector3(p.x + Math.sin(p.facing) * 1.1, 1.05, p.z + Math.cos(p.facing) * 1.1)
  };
}

// Preset 3: Two-shot for conversations / disputes (zero dutch tilt)
function shotTwoShot(ctx) {
  const a = getSubjectPos(ctx.subject, ctx.targetPos);
  const b = getSubjectPos(ctx.other, ctx.targetPos);
  const midX = (a.x + b.x) * 0.5;
  const midZ = (a.z + b.z) * 0.5;
  const dx = b.x - a.x;
  const dz = b.z - a.z;
  const perpAng = Math.atan2(dx, dz) + Math.PI * 0.5;
  const dist = clamp(Math.hypot(dx, dz) * 1.4 + 3.0, 4.0, 8.5);
  return {
    pos: new THREE.Vector3(midX + Math.sin(perpAng) * dist, 2.0, midZ + Math.cos(perpAng) * dist),
    look: new THREE.Vector3(midX, 0.95, midZ)
  };
}

// Preset 4: Slow high wide shot outside over the base — ONLY when every alive survivor is asleep!
function shotNightBaseWide(t) {
  const c = homeBase ? tileToWorld(homeBase.centerTile.tx, homeBase.centerTile.tz) : { x: -46.5, z: 44.5 };
  const ang = t * 0.08;
  const r = 24;
  return {
    pos: new THREE.Vector3(c.x + Math.sin(ang) * r, 17.5, c.z + Math.cos(ang) * r),
    look: new THREE.Vector3(c.x, 1.2, c.z)
  };
}

function setCaption(title, sub) {
  directorState.captionTitle = title;
  directorState.captionSub = sub;
  ltTitleEl.textContent = title;
  ltSubEl.textContent = sub;
  lowerThirdEl.classList.add('visible');
}

function switchToFollowSurvivor(s, titleOverride = null, subOverride = null) {
  const ds = directorState;
  ds.shotType = 'thirdPersonFollow';
  ds.eventType = 'follow';
  ds.subject = s;
  ds.other = null;
  ds.shotElapsed = 0;
  ds.followYaw = (s.facing || 0) + Math.PI;
  ds.hardCut = true;
  const actLabel = s.action ? s.action.type : 'scouting';
  setCaption(
    titleOverride || `${s.name} [${s.roleLabel}]`,
    subOverride || `${actLabel} · HP ${Math.round(s.health)} · Armor T${s.armorTier}`
  );
}

function updateStoryDirector(dt) {
  // Update UI fade timers regardless of mode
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

  // --- RULE A: Active Fight / Shooting -> Hold ONE fixed fightMidLow angle for the whole fight + 2s after! ---
  const activeFight = findActiveFightPair();
  const pe = ds.pendingEvent;
  const pendingFight = pe && (pe.type === 'combat' || pe.type === 'kill') && pe.subject && isSurvivorAwake(pe.subject);

  if (ds.shotType === 'fightMidLow') {
    // Check if current fight is still going
    const curS = ds.subject;
    const curZ = ds.other;
    const stillFighting = curS && isSurvivorAwake(curS) && (
      (curZ && !curZ.dead && Math.hypot(curZ.x - curS.x, curZ.z - curS.z) < 14) ||
      (curS.action && curS.action.type === 'shoot' && curS.action.target && !curS.action.target.dead)
    );
    if (stillFighting) {
      if (curS.action && curS.action.type === 'shoot' && curS.action.target && !curS.action.target.dead) {
        ds.other = curS.action.target;
      }
      ds.fightHoldTimer = FIGHT_HOLD_AFTER_SEC;
      if (pendingFight) ds.pendingEvent = null;
    } else {
      ds.fightHoldTimer -= dt;
      if (ds.fightHoldTimer <= 0) {
        // 2s post-fight hold finished -> return cleanly to follow rotation!
        const nextAwake = isSurvivorAwake(curS) ? curS : getNextAwakeSurvivorInOrder();
        if (nextAwake) switchToFollowSurvivor(nextAwake);
        else ds.shotType = 'nightBaseWide';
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
    ds.shotElapsed = 0;
    ds.hardCut = true;
    setCaption(
      (pe && pe.captionTitle) || `${fSub.name} IN COMBAT`,
      (pe && pe.captionSub) || 'Engaging zombie threat'
    );
    ds.pendingEvent = null;
  } else if (pe && ds.eventHoldTimer <= 0) {
    // --- RULE D: Other Events (death, build_done, armor_equip, conversation/dispute) ---
    ds.pendingEvent = null;
    if ((pe.type === 'conversation' || pe.type === 'social_chat' || pe.type === 'dispute') && pe.subject && pe.other && isSurvivorAwake(pe.subject) && isSurvivorAwake(pe.other)) {
      ds.shotType = 'twoShot';
      ds.eventType = pe.type;
      ds.subject = pe.subject;
      ds.other = pe.other;
      ds.shotElapsed = 0;
      ds.eventHoldTimer = 4.5;
      ds.hardCut = true;
      setCaption(pe.captionTitle || `${pe.subject.name} & ${pe.other.name}`, pe.captionSub || 'Talking');
    } else if (pe.subject && (isSurvivorAwake(pe.subject) || pe.type === 'death')) {
      switchToFollowSurvivor(pe.subject, pe.captionTitle, pe.captionSub);
      ds.eventHoldTimer = pe.type === 'death' ? 4.5 : 3.5;
    }
  } else {
    // --- RULE B & C: Idle third-person follow rotating Rex -> Maya -> Cole (8s each), skipping sleepers! ---
    const currentValid = ds.shotType === 'thirdPersonFollow' && isSurvivorAwake(ds.subject);
    if (ds.shotType === 'twoShot') {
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
      const nextS = getNextAwakeSurvivorInOrder();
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

  // Evaluate fixed preset shot + per-frame anti-clipping raycast & final-position wall/roof check!
  const tNow = performance.now() * 0.001;
  let desired;
  if (ds.shotType === 'fightMidLow') desired = shotFightMidLow(ds);
  else if (ds.shotType === 'twoShot') desired = shotTwoShot(ds);
  else if (ds.shotType === 'nightBaseWide') desired = shotNightBaseWide(tNow);
  else desired = shotThirdPersonFollow(ds, dt);

  const safe = resolveCameraObstruction(
    desired.look.x, desired.look.y, desired.look.z,
    clamp(desired.pos.x, -84, 84), Math.max(0.85, desired.pos.y), clamp(desired.pos.z, -84, 84)
  );

  if (ds.hardCut) {
    ds.curPos.set(safe.x, safe.y, safe.z);
    ds.curLook.copy(desired.look);
    ds.hardCut = false;
  } else {
    const ease = Math.min(1, dt * 5.0);
    ds.curPos.lerp(new THREE.Vector3(safe.x, safe.y, safe.z), ease);
    ds.curLook.lerp(desired.look, ease);
    // Final frame safety check even during lerp so camera NEVER clips through a wall/roof mid-transition!
    const finalSafe = resolveCameraObstruction(
      ds.curLook.x, ds.curLook.y, ds.curLook.z,
      ds.curPos.x, ds.curPos.y, ds.curPos.z
    );
    ds.curPos.set(finalSafe.x, finalSafe.y, finalSafe.z);
  }

  camera.position.copy(ds.curPos);
  camera.up.set(0, 1, 0); // Strictly zero dutch tilt!
  camera.lookAt(ds.curLook);
}

// === HIGHLIGHT_RECORDER === (Kept intact!)
const recStoryBtn = document.getElementById('rec-story-btn');
const clipsBtn = document.getElementById('clips-btn');
const clipsDrawerEl = document.getElementById('clips-drawer');
const clipsListEl = document.getElementById('clips-list');
const dlAllClipsBtn = document.getElementById('dl-all-clips-btn');

const savedClips = []; // { id, name, meta, url, filename }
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
    clipsListEl.innerHTML = '<div style="font-size:11px;color:#9fb3cc;">High-action events auto-save here (6–10s .webm).</div>';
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
  } catch {
    // Gracefully skip auto-highlight if browser restricts concurrent captureStream
  }
}

recStoryBtn.addEventListener('click', toggleFullStoryRecording);
clipsBtn.addEventListener('click', () => clipsDrawerEl.classList.toggle('open'));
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

export { directorState, reportDirectorEvent, resolveCameraObstruction, showDayTitleCard, simTimeScale, slowMoTimer, storyMode, triggerSlowMo, updateStoryDirector };
