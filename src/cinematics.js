import * as THREE from 'three';
import { clamp, pick, rng, tileToWorld, worldToTile } from './config.js';
import { camera, ensureAudio, playSound, renderer } from './engine.js';
import { buildingGrid } from './world.js';
import { homeBase, raycastWalls, structures } from './base.js';
import { damp, isSurvivorInSafeBase, survivors } from './survivors.js';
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
    directorState.shotElapsed = 99; // pick a fresh opening shot immediately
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

// === FIX_OPEN_INDOOR_CAM_CLIP === (Raycast target -> camera against walls & pull/elevate cleanly indoors!)
function resolveCameraObstruction(tx, ty, tz, desiredX, desiredY, desiredZ) {
  const dx = desiredX - tx;
  const dz = desiredZ - tz;
  const horizDist = Math.hypot(dx, dz);
  if (horizDist < 0.8) return { x: desiredX, y: desiredY, z: desiredZ };

  const targetTile = worldToTile(tx, tz);
  const indoors = buildingGrid[targetTile.tz][targetTile.tx] >= 0;
  const hit = raycastWalls(tx, tz, desiredX, desiredZ, false);

  if (hit.hit && hit.dist < horizDist - 0.28) {
    const safeDist = Math.max(1.35, hit.dist - 0.62);
    const pullRatio = clamp(safeDist / horizDist, 0.22, 0.94);
    const lift = indoors ? 1.05 : 0.55;
    return {
      x: tx + dx * pullRatio,
      y: Math.max(1.55, ty + (desiredY - ty) * pullRatio + lift),
      z: tz + dz * pullRatio
    };
  }
  // Even without a direct wall hit, raise indoor follow-cam slightly for a clear dollhouse view!
  if (indoors && desiredY < 2.6) {
    return { x: desiredX, y: Math.min(3.4, desiredY + 0.65), z: desiredZ };
  }
  return { x: desiredX, y: desiredY, z: desiredZ };
}

const directorState = {
  shotType: 'establishingWide',
  lastShotType: '',
  shotElapsed: 0,
  minShotDur: 3.5,
  maxShotDur: 8.5,
  subject: null,
  other: null,
  targetPos: new THREE.Vector3(0, 1.0, 0),
  priority: 0,
  eventType: 'idle',
  pendingEvent: null,
  sliceIndex: 0,
  socialCooldown: 14,
  curPos: new THREE.Vector3(18, 16, 18),
  curLook: new THREE.Vector3(0, 1.0, 0),
  curRoll: 0,
  hardCut: false,
  captionTitle: 'PINEVIEW TOWN',
  captionSub: 'Establishing the safe zone'
};

function reportDirectorEvent(type, priority, data = {}) {
  const ev = { type, priority, time: performance.now(), ...data };
  if (!directorState.pendingEvent || priority >= directorState.pendingEvent.priority) {
    directorState.pendingEvent = ev;
  }
  // Auto-trigger highlight clip recorder on high-priority moments!
  if (priority >= 72) {
    triggerAutoHighlight(type, data.captionSub || type);
  }
}

// --- CINEMATIC SHOT LIBRARY (each a separate named function) ---
function getSubjectPos(s, fallback) {
  if (s && s.rig && s.rig.root) {
    return { x: s.rig.root.position.x, y: s.dead ? 0.25 : 0.95, z: s.rig.root.position.z, facing: s.facing || 0 };
  }
  return { x: fallback.x, y: fallback.y || 1.0, z: fallback.z, facing: 0 };
}

function shotEstablishingWide(ctx, t) {
  const c = homeBase ? tileToWorld(homeBase.centerTile.tx, homeBase.centerTile.tz) : { x: 0, z: 0 };
  const ang = t * 0.16 + ctx.sliceIndex * 1.1;
  const r = 22;
  return {
    pos: new THREE.Vector3(c.x + Math.sin(ang) * r, 15.5 + Math.sin(t * 0.4) * 1.2, c.z + Math.cos(ang) * r),
    look: new THREE.Vector3(c.x, 1.2, c.z),
    roll: 0
  };
}

function shotOverTheShoulder(ctx, t) {
  const p = getSubjectPos(ctx.subject, ctx.targetPos);
  const aimAng = ctx.other && ctx.other.x !== undefined ? Math.atan2(ctx.other.x - p.x, ctx.other.z - p.z) : p.facing;
  const backX = -Math.sin(aimAng);
  const backZ = -Math.cos(aimAng);
  const sideX = Math.cos(aimAng);
  const sideZ = -Math.sin(aimAng);
  return {
    pos: new THREE.Vector3(p.x + backX * 3.1 + sideX * 0.95, p.y + 1.05, p.z + backZ * 3.1 + sideZ * 0.95),
    look: ctx.other && ctx.other.x !== undefined
      ? new THREE.Vector3((p.x + ctx.other.x) * 0.5, 0.95, (p.z + ctx.other.z) * 0.5)
      : new THREE.Vector3(p.x + Math.sin(aimAng) * 5, 0.95, p.z + Math.cos(aimAng) * 5),
    roll: 0
  };
}

function shotLowAngleHero(ctx, t) {
  const p = getSubjectPos(ctx.subject, ctx.targetPos);
  const ang = p.facing + 0.55 + Math.sin(t * 0.35) * 0.25;
  return {
    pos: new THREE.Vector3(p.x + Math.sin(ang) * 3.4, 0.65, p.z + Math.cos(ang) * 3.4),
    look: new THREE.Vector3(p.x, p.y + 0.42, p.z),
    roll: 0
  };
}

function shotCloseUpFace(ctx, t) {
  const p = getSubjectPos(ctx.subject, ctx.targetPos);
  const ang = p.facing + Math.sin(t * 0.6) * 0.18;
  return {
    pos: new THREE.Vector3(p.x + Math.sin(ang) * 2.15, p.y + 0.28, p.z + Math.cos(ang) * 2.15),
    look: new THREE.Vector3(p.x, p.y + 0.08, p.z),
    roll: 0
  };
}

function shotTrackingSide(ctx, t) {
  const p = getSubjectPos(ctx.subject, ctx.targetPos);
  const sideAng = p.facing + Math.PI * 0.5;
  return {
    pos: new THREE.Vector3(p.x + Math.sin(sideAng) * 4.8 + Math.sin(p.facing) * 1.4, 2.35, p.z + Math.cos(sideAng) * 4.8 + Math.cos(p.facing) * 1.4),
    look: new THREE.Vector3(p.x + Math.sin(p.facing) * 1.1, p.y + 0.15, p.z + Math.cos(p.facing) * 1.1),
    roll: 0
  };
}

function shotDutchChaos(ctx, t) {
  const p = ctx.subject ? getSubjectPos(ctx.subject, ctx.targetPos) : { x: ctx.targetPos.x, y: 1.0, z: ctx.targetPos.z, facing: 0 };
  const shakeX = Math.sin(t * 23) * 0.14;
  const shakeY = Math.cos(t * 19) * 0.10;
  const ang = t * 0.35;
  return {
    pos: new THREE.Vector3(p.x + Math.sin(ang) * 5.8 + shakeX, 3.2 + shakeY, p.z + Math.cos(ang) * 5.8),
    look: new THREE.Vector3(p.x + shakeX * 0.4, p.y + 0.2, p.z),
    roll: 0.19 + Math.sin(t * 6) * 0.04
  };
}

function shotDollyBuild(ctx, t) {
  const progress = clamp(ctx.shotElapsed / 5.5, 0, 1);
  const dist = 7.8 - progress * 3.8;
  const ang = 0.7 + progress * 0.45;
  return {
    pos: new THREE.Vector3(ctx.targetPos.x + Math.sin(ang) * dist, 3.8 - progress * 1.3, ctx.targetPos.z + Math.cos(ang) * dist),
    look: new THREE.Vector3(ctx.targetPos.x, 1.1, ctx.targetPos.z),
    roll: 0
  };
}

function shotTwoShot(ctx, t) {
  const a = getSubjectPos(ctx.subject, ctx.targetPos);
  const b = getSubjectPos(ctx.other, ctx.targetPos);
  const midX = (a.x + b.x) * 0.5;
  const midZ = (a.z + b.z) * 0.5;
  const dx = b.x - a.x;
  const dz = b.z - a.z;
  const perpAng = Math.atan2(dx, dz) + Math.PI / 2 + Math.sin(t * 0.35) * 0.15;
  const dist = clamp(Math.hypot(dx, dz) * 1.35 + 2.8, 3.6, 8.5);
  return {
    pos: new THREE.Vector3(midX + Math.sin(perpAng) * dist, 2.05, midZ + Math.cos(perpAng) * dist),
    look: new THREE.Vector3(midX, 0.95, midZ),
    roll: 0
  };
}

function shotNightTorch(ctx, t) {
  const p = getSubjectPos(ctx.subject, ctx.targetPos);
  const ang = p.facing - 0.65;
  return {
    pos: new THREE.Vector3(p.x + Math.sin(ang) * 3.2, 1.55, p.z + Math.cos(ang) * 3.2),
    look: new THREE.Vector3(p.x + Math.sin(p.facing) * 2.8, 0.75, p.z + Math.cos(p.facing) * 2.8),
    roll: 0.04
  };
}

const SHOT_LIBRARY = {
  establishingWide: shotEstablishingWide,
  overTheShoulder:  shotOverTheShoulder,
  lowAngleHero:     shotLowAngleHero,
  closeUpFace:      shotCloseUpFace,
  trackingSide:     shotTrackingSide,
  dutchChaos:       shotDutchChaos,
  dollyBuild:       shotDollyBuild,
  twoShot:          shotTwoShot,
  nightTorch:       shotNightTorch
};

function pickShotForEvent(eventType, lastShot) {
  const prefs = {
    death:       ['closeUpFace', 'lowAngleHero', 'dutchChaos'],
    dispute:     ['twoShot', 'closeUpFace', 'dutchChaos'],
    near_death:  ['closeUpFace', 'dutchChaos', 'trackingSide'],
    wall_break:  ['dutchChaos', 'dollyBuild', 'establishingWide'],
    horde_wall:  ['dutchChaos', 'establishingWide', 'lowAngleHero'],
    combat:      ['overTheShoulder', 'lowAngleHero', 'dutchChaos'],
    kill:        ['overTheShoulder', 'lowAngleHero', 'closeUpFace'],
    build_done:  ['dollyBuild', 'lowAngleHero', 'establishingWide'],
    armor_equip: ['lowAngleHero', 'closeUpFace', 'dollyBuild'],
    conversation:['twoShot', 'closeUpFace'],
    social_chat: ['twoShot', 'lowAngleHero'],
    night_sneak: ['nightTorch', 'trackingSide', 'overTheShoulder'],
    dawn_dusk:   ['establishingWide', 'lowAngleHero'],
    slice:       ['trackingSide', 'lowAngleHero', 'overTheShoulder', 'closeUpFace', 'establishingWide']
  };
  const list = prefs[eventType] || prefs.slice;
  const filtered = list.filter((s) => s !== lastShot);
  return filtered.length ? pick(filtered) : list[0];
}

function scanAmbientStoryEvents(dt, hour) {
  const isNight = hour >= 20 || hour < 5.5;
  directorState.socialCooldown -= dt;

  // Check for two survivors meeting at base (cute trade/talk OR rare hungry dispute!)
  if (directorState.socialCooldown <= 0) {
    const alive = survivors.filter((s) => !s.dead && !s.sleepingBed);
    for (let i = 0; i < alive.length; i++) {
      for (let j = i + 1; j < alive.length; j++) {
        const a = alive[i], b = alive[j];
        if (Math.hypot(a.x - b.x, a.z - b.z) < 3.2) {
          directorState.socialCooldown = 22;
          if ((a.hunger < 45 || a.ammo < 6) && rng() < 0.35) {
            reportDirectorEvent('dispute', 92, {
              subject: a, other: b,
              captionTitle: `${a.name} vs ${b.name}`,
              captionSub: 'arguing over scarce supplies!'
            });
          } else {
            reportDirectorEvent('social_chat', 52, {
              subject: a, other: b,
              captionTitle: `${a.name} & ${b.name}`,
              captionSub: 'checking in & sharing supplies'
            });
          }
          return;
        }
      }
    }
  }

  // Lone survivor sneaking outside at night with headlamp/flare
  if (isNight) {
    for (const s of survivors) {
      if (!s.dead && !s.sleepingBed && !isSurvivorInSafeBase(s)) {
        reportDirectorEvent('night_sneak', 48, {
          subject: s,
          captionTitle: s.name,
          captionSub: 'sneaking alone in the dark'
        });
        break;
      }
    }
  }
}

function cutToDirectorShot(ev) {
  const ds = directorState;
  ds.lastShotType = ds.shotType;
  ds.shotType = pickShotForEvent(ev.type, ds.lastShotType);
  ds.shotElapsed = 0;
  ds.priority = ev.priority;
  ds.eventType = ev.type;
  ds.subject = ev.subject || null;
  ds.other = ev.other || null;
  if (ev.targetPos) {
    ds.targetPos.set(ev.targetPos.x, 1.0, ev.targetPos.z);
  } else if (ds.subject) {
    ds.targetPos.set(ds.subject.x, 1.0, ds.subject.z);
  } else if (homeBase) {
    const c = tileToWorld(homeBase.centerTile.tx, homeBase.centerTile.tz);
    ds.targetPos.set(c.x, 1.0, c.z);
  }
  ds.captionTitle = ev.captionTitle || (ds.subject ? ds.subject.name : 'PINEVIEW TOWN');
  ds.captionSub = ev.captionSub || 'Surviving the outbreak';
  ds.hardCut = true;

  ltTitleEl.textContent = ds.captionTitle;
  ltSubEl.textContent = ds.captionSub;
  lowerThirdEl.classList.add('visible');
}

function updateStoryDirector(dt, hour) {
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

  scanAmbientStoryEvents(dt, hour);
  const ds = directorState;
  ds.shotElapsed += dt;

  // Decide whether to cut to a pending dramatic event or cycle to next slice-of-life shot
  const pe = ds.pendingEvent;
  const urgentInterrupt = pe && (pe.priority >= 85) && pe.priority > ds.priority;
  const readyForBetter = pe && ds.shotElapsed >= ds.minShotDur && pe.priority >= ds.priority;
  const shotExpired = ds.shotElapsed >= ds.maxShotDur;

  if (urgentInterrupt || readyForBetter) {
    cutToDirectorShot(pe);
    ds.pendingEvent = null;
  } else if (shotExpired) {
    if (pe) {
      cutToDirectorShot(pe);
      ds.pendingEvent = null;
    } else {
      // Slice-of-life cycle: alternate each alive survivor & wide establishing town shot
      const alive = survivors.filter((s) => !s.dead);
      const slot = ds.sliceIndex++ % (alive.length + 1);
      if (slot === alive.length || alive.length === 0) {
        const zCount = zombies.filter((z) => !z.dead).length;
        const stCount = structures.filter((st) => st.hp > 0).length;
        cutToDirectorShot({
          type: 'dawn_dusk',
          priority: 10,
          captionTitle: `DAY ${dayCount} · BASE OVERVIEW`,
          captionSub: `${stCount} structures built · ${zCount} zombies nearby`
        });
      } else {
        const s = alive[slot];
        const actLabel = s.sleepingBed ? 'resting safely' : (s.action ? s.action.type : 'scouting');
        cutToDirectorShot({
          type: 'slice',
          priority: 15,
          subject: s,
          captionTitle: `${s.name} [${s.roleLabel}]`,
          captionSub: `${actLabel} · HP ${Math.round(s.health)} · Armor T${s.armorTier}`
        });
      }
    }
  }

  // Evaluate current shot function + wall anti-clipping raycast!
  const shotFn = SHOT_LIBRARY[ds.shotType] || shotEstablishingWide;
  const tNow = performance.now() * 0.001;
  const desired = shotFn(ds, tNow, dt);
  const safe = resolveCameraObstruction(
    desired.look.x, desired.look.y, desired.look.z,
    clamp(desired.pos.x, -84, 84), Math.max(0.55, desired.pos.y), clamp(desired.pos.z, -84, 84)
  );

  if (ds.hardCut) {
    ds.curPos.set(safe.x, safe.y, safe.z);
    ds.curLook.copy(desired.look);
    ds.curRoll = desired.roll || 0;
    ds.hardCut = false;
  } else {
    const ease = Math.min(1, dt * 4.5);
    ds.curPos.lerp(new THREE.Vector3(safe.x, safe.y, safe.z), ease);
    ds.curLook.lerp(desired.look, ease);
    ds.curRoll = damp(ds.curRoll, desired.roll || 0, 5, dt);
  }

  camera.position.copy(ds.curPos);
  camera.up.set(Math.sin(ds.curRoll), Math.cos(ds.curRoll), 0);
  camera.lookAt(ds.curLook);
}

// === HIGHLIGHT_RECORDER ===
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
