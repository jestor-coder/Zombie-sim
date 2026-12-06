import * as THREE from 'three';
import { DAWN_HOUR, GAME_SECONDS_PER_REAL_SEC, HIGH_QUALITY, START_DAY, START_HOUR, clamp, rng, tileToWorld, worldToTile } from './config.js';
import { camera, ensureAudio, playSound, renderer, scene } from './engine.js';
import { DISTRICTS, bedsideLampMat, buildingGrid, buildingRoomLights, bulbMat, getDistrictAtTile, intersectionLights, lightPoolMat, roomGlowMats, updateIndoorCutaway, windowMat } from './world.js';
import { getAmmoForWeapon, getEquippedWeapon } from './weapons.js';
import { baseStash, homeBase } from './base.js';
import { damp, getInventoryCount, survivors } from './survivors.js';
import { zombies } from './zombies.js';
import { clockTextEl, countsPillEl, logEvent, phaseDotEl } from './ui.js';
import { clampCameraOutOfWalls, formatSurvivorTag, reportDirectorEvent, resolveCameraObstruction, showDayTitleCard, storyMode } from './cinematics.js';

// === DAY/NIGHT ===
const hemiLight = new THREE.HemisphereLight(0xbbe0ff, 0x3b4a33, 0.75);
scene.add(hemiLight);

const sunLight = new THREE.DirectionalLight(0xfff5e0, 1.05);
sunLight.position.set(28, 42, 18);
if (HIGH_QUALITY) {
  sunLight.castShadow = true;
  sunLight.shadow.mapSize.set(1024, 1024);
  sunLight.shadow.camera.near = 5;
  sunLight.shadow.camera.far = 120;
  const sd = 42;
  sunLight.shadow.camera.left = -sd;
  sunLight.shadow.camera.right = sd;
  sunLight.shadow.camera.top = sd;
  sunLight.shadow.camera.bottom = -sd;
  sunLight.shadow.bias = -0.001;
}
scene.add(sunLight);

const starCount = 260;
const starPositions = new Float32Array(starCount * 3);
for (let i = 0; i < starCount; i++) {
  const theta = rng() * Math.PI * 2;
  const phi = Math.acos(0.18 + rng() * 0.82);
  const r = 115;
  starPositions[i * 3] = r * Math.sin(phi) * Math.cos(theta);
  starPositions[i * 3 + 1] = r * Math.cos(phi);
  starPositions[i * 3 + 2] = r * Math.sin(phi) * Math.sin(theta);
}
const starGeo = new THREE.BufferGeometry();
starGeo.setAttribute('position', new THREE.BufferAttribute(starPositions, 3));
const starMat = new THREE.PointsMaterial({ color: 0xeef5ff, size: 1.15, transparent: true, opacity: 0, fog: false });
const starField = new THREE.Points(starGeo, starMat);
scene.add(starField);

// === FIX_10_NIGHT_BRIGHTNESS === (Brighter moonlit night sky & readable ambient/moon light!)
const SKY_NIGHT = new THREE.Color(0x1f365c);
const SKY_SUNRISE = new THREE.Color(0xf4a882);
const SKY_DAY = new THREE.Color(0x9bd6f7);
const SKY_SUNSET = new THREE.Color(0xe87b64);
const curSky = new THREE.Color();

let dayCount = START_DAY;
let onDawnCallback = null;
function setOnDawnCallback(fn) { onDawnCallback = fn; }
let timeOfDaySec = START_HOUR * 3600;
let currentLampPower = 0;
// === FIX_V0910_1_SPAWN_AND_DAWN_CLEANUP === (Fire "Day N has dawned" & dawn cleanup at real dawn 06:00, not midnight!)
let lastDawnTriggeredDay = START_HOUR >= DAWN_HOUR ? START_DAY : START_DAY - 1;

function updateDayNight(dt) {
  timeOfDaySec += dt * GAME_SECONDS_PER_REAL_SEC;
  if (timeOfDaySec >= 86400) {
    timeOfDaySec -= 86400;
    dayCount++;
  }

  const hour = timeOfDaySec / 3600;
  if (hour >= DAWN_HOUR && lastDawnTriggeredDay < dayCount) {
    lastDawnTriggeredDay = dayCount;
    if ((baseStash.ammo_pistol || 0) < 12) baseStash.ammo_pistol = (baseStash.ammo_pistol || 0) + 8;
    logEvent(`Day ${dayCount} has dawned.`);
    if (onDawnCallback) {
      onDawnCallback(dayCount);
    } else {
      showDayTitleCard(`DAY ${dayCount}`, 'FIRST LIGHT');
    }
    reportDirectorEvent('dawn_dusk', 48, { captionTitle: `DAY ${dayCount}`, captionSub: 'Dawn breaks over the town' });
  }
  if (hour >= 5 && hour < 7) curSky.lerpColors(SKY_NIGHT, SKY_SUNRISE, (hour - 5) / 2);
  else if (hour >= 7 && hour < 9) curSky.lerpColors(SKY_SUNRISE, SKY_DAY, (hour - 7) / 2);
  else if (hour >= 9 && hour < 17) curSky.copy(SKY_DAY);
  else if (hour >= 17 && hour < 19) curSky.lerpColors(SKY_DAY, SKY_SUNSET, (hour - 17) / 2);
  else if (hour >= 19 && hour < 21) curSky.lerpColors(SKY_SUNSET, SKY_NIGHT, (hour - 19) / 2);
  else curSky.copy(SKY_NIGHT);

  scene.background.copy(curSky);
  scene.fog.color.copy(curSky);

  const sunAngle = ((hour - 6) / 24) * Math.PI * 2;
  const elev = Math.sin(sunAngle);
  sunLight.position.set(Math.cos(sunAngle) * 48, Math.max(8, Math.abs(elev) * 48), 22);

  const isDay = elev > 0;
  const daylight = clamp((elev + 0.1) / 0.55, 0, 1);
  // Brighter moonlit night so night scenes stay crisp & readable on phones
  sunLight.intensity = isDay ? 0.38 + daylight * 0.82 : 0.44;
  sunLight.color.setHex(isDay ? (hour > 16.5 || hour < 8 ? 0xffc088 : 0xfff6e5) : 0x9fc2ff);
  hemiLight.intensity = 0.50 + daylight * 0.42;

  const nightFactor = clamp(1 - daylight * 1.4, 0, 1);
  starMat.opacity = nightFactor * 0.94;
  starField.rotation.y += dt * 0.004;

  const lampsOn = hour >= 18.5 || hour < 6.0;
  const lampPower = lampsOn ? Math.min(1, nightFactor + 0.35) : 0;
  currentLampPower = lampPower;
  bulbMat.emissiveIntensity = lampPower * 1.9;
  windowMat.emissiveIntensity = 0.12 + lampPower * 1.65;
  bedsideLampMat.emissiveIntensity = 0.25 + lampPower * 1.75;
  lightPoolMat.opacity = lampPower * 0.30;
  for (const gm of roomGlowMats) gm.opacity = lampPower * 0.55;
  for (const rl of buildingRoomLights) rl.intensity = lampPower * 2.8;
  for (const pl of intersectionLights) pl.intensity = lampPower * 2.2;
  if (homeBase && homeBase.watchtowerLight) {
    homeBase.watchtowerLight.intensity = lampPower * 3.8;
  }

  const hh = String(Math.floor(hour)).padStart(2, '0');
  const mm = String(Math.floor((timeOfDaySec % 3600) / 60)).padStart(2, '0');
  clockTextEl.textContent = `Day ${dayCount} · ${hh}:${mm}`;
  phaseDotEl.style.background = lampsOn ? '#7ea8ff' : (hour < 8 || hour > 17.5 ? '#ff9f68' : '#ffd166');
  phaseDotEl.style.boxShadow = `0 0 8px ${phaseDotEl.style.background}`;

  const aliveS = survivors.filter((s) => !s.dead).length;
  const aliveZ = zombies.filter((z) => !z.dead).length;
  countsPillEl.textContent = `${aliveS} Alive · ${aliveZ} Z`;

  return hour;
}

// === CAMERA ===
// Modes: -1 = Free Cam, 0 = Rex, 1 = Maya, 2 = Cole (over-the-head 3rd-person follow)
const camState = {
  followIndex: -1,
  target: new THREE.Vector3(-46.5, 0, 44.5),
  lookTarget: new THREE.Vector3(-46.5, 0, 44.5),
  yaw: Math.PI / 4,
  pitch: 0.78,
  distance: 32,
  minDist: 4.0,
  maxDist: 96,
  minPitch: 0.24,
  maxPitch: 1.42,
  bound: 78,
  // Over-the-head 3rd-person settings
  followDist: 7.2,
  followPitch: 0.48,
  followYawOffset: 0,
  curFollowYaw: Math.PI / 4
};

const camBtnEl = document.getElementById('cam-btn');
const statsPanelEl = document.getElementById('stats-panel');
const spNameEl = document.getElementById('sp-name');
const spActEl = document.getElementById('sp-act');
const spHpEl = document.getElementById('sp-hp');
const spHngEl = document.getElementById('sp-hng');
const spThrEl = document.getElementById('sp-thr');
const spEngEl = document.getElementById('sp-eng');
const spFerEl = document.getElementById('sp-fer');
const spGearEl = document.getElementById('sp-gear');
const spBagEl = document.getElementById('sp-bag');
const spMatsEl = document.getElementById('sp-mats');
const spThoughtEl = document.getElementById('sp-thought');

function refreshStatsPanelFor(s) {
  if (!s) return;
  const actName = s.extracted ? 'ESCAPED 🚁' : s.dead ? 'DECEASED' : (s.action ? s.action.type.toUpperCase() : 'IDLE');
  spNameEl.textContent = formatSurvivorTag(s);
  spHpEl.style.width = `${Math.round(clamp(s.health, 0, 100))}%`;
  spHngEl.style.width = `${Math.round(clamp(s.hunger, 0, 100))}%`;
  spThrEl.style.width = `${Math.round(clamp(s.thirst, 0, 100))}%`;
  spEngEl.style.width = `${Math.round(clamp(s.energy, 0, 100))}%`;
  spFerEl.style.width = `${Math.round(clamp(s.fear, 0, 100))}%`;
  const eqW = getEquippedWeapon(s);
  const eqAm = eqW.ammoType ? getAmmoForWeapon(s, eqW.id) : '∞';
  const curT = worldToTile(s.x, s.z);
  const dObj = DISTRICTS.find((d) => d.id === getDistrictAtTile(curT.tx, curT.tz));
  const infFlag = s.infected ? ` · ☣${s.infectionHours.toFixed(0)}h` : '';
  spGearEl.textContent = `${eqW.id.toUpperCase()}(${eqAm}) ARM:T${s.armorTier}${infFlag}`;
  spActEl.textContent = `${actName} · ${dObj ? dObj.id.toUpperCase() : ''}`;
  spMatsEl.textContent = `🪵${s.inventory.wood || 0}  🧱${s.inventory.concrete || 0}  🔩${s.inventory.steel || 0}  🩹${s.inventory.bandage || 0}  💊${s.inventory.antibiotics || 0}`;
  spBagEl.textContent = `BAG:${getInventoryCount(s)}/${s.capacity} BAT:${Math.round(s.battery)}%`;
  // === FIX_4_STORY_THOUGHT_PANEL === (Keep thought panel updated & toggle .has-thought for Story Mode!)
  if (spThoughtEl) {
    spThoughtEl.textContent = s.lastThought ? `💭 ${s.lastThought}` : '';
    spThoughtEl.style.display = s.lastThought ? 'block' : 'none';
  }
  if (statsPanelEl) {
    statsPanelEl.classList.toggle('has-thought', Boolean(s.lastThought));
  }
}

function setFollowMode(index) {
  camState.followIndex = index;
  camState.followYawOffset = 0;
  if (index === -1 || !survivors[index]) {
    camState.followIndex = -1;
    camBtnEl.textContent = 'Cam: Free';
    camBtnEl.classList.remove('locked');
    statsPanelEl.style.display = 'none';
    camState.distance = clamp(camState.distance, 12, 96);
    camState.pitch = clamp(camState.pitch, 0.45, 1.35);
    updateIndoorCutaway(0, 0, 0, 0, -1);
  } else {
    const s = survivors[index];
    camBtnEl.textContent = `Cam: ${s.name}`;
    camBtnEl.classList.add('locked');
    statsPanelEl.style.display = 'block';
    camState.followDist = 7.2;
    camState.followPitch = 0.48;
    camState.curFollowYaw = s.facing + Math.PI;
    camState.target.x = s.rig.root.position.x;
    camState.target.z = s.rig.root.position.z;
    refreshStatsPanelFor(s);
    const st = worldToTile(s.x, s.z);
    updateIndoorCutaway(camera.position.x, camera.position.z, s.x, s.z, buildingGrid[st.tz][st.tx], true);
  }
}

camBtnEl.addEventListener('click', () => {
  ensureAudio();
  const next = camState.followIndex + 1 >= survivors.length ? -1 : camState.followIndex + 1;
  setFollowMode(next);
  playSound('loot');
});

function applyFreeCamera() {
  camState.target.x = clamp(camState.target.x, -camState.bound, camState.bound);
  camState.target.z = clamp(camState.target.z, -camState.bound, camState.bound);
  camState.pitch = clamp(camState.pitch, camState.minPitch, camState.maxPitch);
  camState.distance = clamp(camState.distance, 6.0, camState.maxDist);

  const horiz = Math.cos(camState.pitch) * camState.distance;
  const y = Math.sin(camState.pitch) * camState.distance;
  camera.position.set(
    camState.target.x + Math.sin(camState.yaw) * horiz,
    Math.max(1.2, y),
    camState.target.z + Math.cos(camState.yaw) * horiz
  );
  camera.lookAt(camState.target.x, 0.35, camState.target.z);
}
applyFreeCamera();

function updateCamera(dt) {
  if (storyMode) return;
  if (camState.followIndex === -1) {
    return;
  }
  const s = survivors[camState.followIndex];
  if (!s) return;

  // Smoothly align yaw behind survivor's facing direction (plus any user look-around offset)
  const desiredYaw = s.facing + Math.PI + camState.followYawOffset;
  let yawDiff = desiredYaw - camState.curFollowYaw;
  while (yawDiff > Math.PI) yawDiff -= Math.PI * 2;
  while (yawDiff < -Math.PI) yawDiff += Math.PI * 2;
  camState.curFollowYaw += yawDiff * Math.min(1, dt * 4.2);

  // Follow survivor's actual rig position (including when lying on bed)
  const sx = s.rig.root.position.x;
  const sz = s.rig.root.position.z;
  const headY = s.dead ? 0.35 : (s.sleepingBed ? 0.85 : 1.25);

  camState.target.x = damp(camState.target.x, sx, 8, dt);
  camState.target.z = damp(camState.target.z, sz, 8, dt);
  camState.lookTarget.set(
    camState.target.x + Math.sin(s.facing) * 1.15,
    damp(camState.lookTarget.y || headY, headY, 8, dt),
    camState.target.z + Math.cos(s.facing) * 1.15
  );

  camState.followDist = clamp(camState.followDist, 3.6, 16.5);
  camState.followPitch = clamp(camState.followPitch, 0.28, 1.18);
  camState.distance = camState.followDist; // keeps zoom-sensitive HUD bars visible!

  const horiz = Math.cos(camState.followPitch) * camState.followDist;
  const camY = headY + Math.sin(camState.followPitch) * camState.followDist;
  const desiredCamX = camState.target.x + Math.sin(camState.curFollowYaw) * horiz;
  const desiredCamZ = camState.target.z + Math.cos(camState.curFollowYaw) * horiz;

  const safePos = resolveCameraObstruction(camState.target.x, headY, camState.target.z, clamp(desiredCamX, -84, 84), Math.max(1.8, camY), clamp(desiredCamZ, -84, 84));
  const nextX = damp(camera.position.x, safePos.x, 10, dt);
  const nextY = damp(camera.position.y, safePos.y, 10, dt);
  const nextZ = damp(camera.position.z, safePos.z, 10, dt);
  // === FIX_V0911_2_CAMERA_WALL === (Re-clamp post-damp camera so Follow Cam never drags through wall tiles!)
  const finalCam = clampCameraOutOfWalls(camState.target.x, headY, camState.target.z, nextX, nextY, nextZ, false);
  camera.position.set(finalCam.x, finalCam.y, finalCam.z);
  camera.up.set(0, 1, 0);
  camera.lookAt(camState.lookTarget);

  const curT = worldToTile(s.x, s.z);
  updateIndoorCutaway(camera.position.x, camera.position.z, s.x, s.z, buildingGrid[curT.tz][curT.tx]);
  refreshStatsPanelFor(s);
}

function panByPixels(dx, dy) {
  if (camState.followIndex !== -1) {
    // In 3rd-person follow mode, dragging gently orbits around the survivor's head!
    camState.followYawOffset -= dx * 0.0065;
    camState.followPitch = clamp(camState.followPitch + dy * 0.0045, 0.28, 1.18);
    return;
  }
  const scale = camState.distance * 0.00165;
  const sinY = Math.sin(camState.yaw);
  const cosY = Math.cos(camState.yaw);
  camState.target.x += (-dx * cosY - dy * sinY) * scale;
  camState.target.z += (dx * sinY - dy * cosY) * scale;
  applyFreeCamera();
}

const activePointers = new Map();
let lastPinchDist = null;
let lastTwistAngle = null;
let lastMidY = null;
let mouseButtonDown = -1;
let lastMouse = { x: 0, y: 0 };

const dom = renderer.domElement;
dom.addEventListener('contextmenu', (e) => e.preventDefault());

dom.addEventListener('pointerdown', (e) => {
  if (storyMode) return;
  dom.setPointerCapture(e.pointerId);
  if (e.pointerType === 'mouse') {
    mouseButtonDown = e.button;
    lastMouse = { x: e.clientX, y: e.clientY };
  } else {
    activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (activePointers.size === 2) {
      const pts = Array.from(activePointers.values());
      lastPinchDist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
      lastTwistAngle = Math.atan2(pts[1].y - pts[0].y, pts[1].x - pts[0].x);
      lastMidY = (pts[0].y + pts[1].y) * 0.5;
    }
  }
});

dom.addEventListener('pointermove', (e) => {
  if (e.pointerType === 'mouse') {
    if (mouseButtonDown === -1) return;
    const dx = e.clientX - lastMouse.x;
    const dy = e.clientY - lastMouse.y;
    lastMouse = { x: e.clientX, y: e.clientY };
    if (mouseButtonDown === 0 && !e.shiftKey) {
      panByPixels(dx, dy);
    } else if (mouseButtonDown === 2 || (mouseButtonDown === 0 && e.shiftKey)) {
      if (camState.followIndex !== -1) {
        camState.followYawOffset -= dx * 0.0065;
        camState.followPitch = clamp(camState.followPitch + dy * 0.005, 0.28, 1.18);
      } else {
        camState.yaw -= dx * 0.006;
        camState.pitch += dy * 0.005;
        applyFreeCamera();
      }
    }
    return;
  }

  if (!activePointers.has(e.pointerId)) return;
  const prev = activePointers.get(e.pointerId);
  const dx = e.clientX - prev.x;
  const dy = e.clientY - prev.y;
  activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

  if (activePointers.size === 1) {
    panByPixels(dx, dy);
  } else if (activePointers.size === 2) {
    const pts = Array.from(activePointers.values());
    const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
    const angle = Math.atan2(pts[1].y - pts[0].y, pts[1].x - pts[0].x);
    const midY = (pts[0].y + pts[1].y) * 0.5;

    if (lastPinchDist !== null && dist > 10) {
      if (camState.followIndex !== -1) camState.followDist *= lastPinchDist / dist;
      else camState.distance *= lastPinchDist / dist;
    }
    if (lastTwistAngle !== null) {
      let dAngle = angle - lastTwistAngle;
      while (dAngle > Math.PI) dAngle -= Math.PI * 2;
      while (dAngle < -Math.PI) dAngle += Math.PI * 2;
      if (camState.followIndex !== -1) camState.followYawOffset += dAngle * 1.1;
      else camState.yaw += dAngle * 1.15;
    }
    if (lastMidY !== null) {
      if (camState.followIndex !== -1) camState.followPitch += (midY - lastMidY) * 0.0035;
      else camState.pitch += (midY - lastMidY) * 0.0035;
    }
    lastPinchDist = dist;
    lastTwistAngle = angle;
    lastMidY = midY;
    if (camState.followIndex === -1) applyFreeCamera();
  }
});

function releasePointer(e) {
  if (e.pointerType === 'mouse') {
    mouseButtonDown = -1;
  } else {
    activePointers.delete(e.pointerId);
    if (activePointers.size < 2) {
      lastPinchDist = null;
      lastTwistAngle = null;
      lastMidY = null;
    }
  }
}
dom.addEventListener('pointerup', releasePointer);
dom.addEventListener('pointercancel', releasePointer);

dom.addEventListener('wheel', (e) => {
  if (storyMode) return;
  e.preventDefault();
  const factor = Math.exp(e.deltaY * 0.0012);
  if (camState.followIndex !== -1) {
    camState.followDist *= factor;
  } else {
    camState.distance *= factor;
    applyFreeCamera();
  }
}, { passive: false });

window.addEventListener('resize', () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
});

export { applyFreeCamera, camState, currentLampPower, dayCount, refreshStatsPanelFor, setOnDawnCallback, timeOfDaySec, updateCamera, updateDayNight };
