import { FIXED_DT, SEED } from './config.js';
import { camera, ensureAudio, playSound, renderer, scene } from './engine.js';
import { buildings, doors, updateBuildingRoofs, updateGasCanopyFade } from './world.js';
import { supplies } from './supplies.js';
import { activeFlares, barricades, baseStash, claimHomeBase, homeBase, safeRoadGrid, structures, updateArmorDebris, updateFlares, updateSparks, updateStructures } from './base.js';
import { survivors, updateProjectiles, updateSurvivors } from './survivors.js';
import { tickAIBrain } from './ai.js';
import { spawnZombieAtEdge, updateZombies, zombies } from './zombies.js';
import { camState, currentLampPower, dayCount, timeOfDaySec, updateCamera, updateDayNight } from './environment.js';
import { logEvent } from './ui.js';
import { preloadAllModels, updateModelMixers } from './modelLoader.js';
import { directorState, simTimeScale, slowMoTimer, storyMode, updateStoryDirector } from './cinematics.js';

// === FIX_7_SPEED_CONTROL === (1x / 2x / 4x simulation speed toggle)
const SPEED_STEPS = [1, 2, 4];
let speedStepIdx = 0;
let userSpeedMul = 1;
const speedBtnEl = document.getElementById('speed-btn');
const storySpeedBtnEl = document.getElementById('story-speed-btn');

function cycleSimSpeed() {
  ensureAudio();
  speedStepIdx = (speedStepIdx + 1) % SPEED_STEPS.length;
  userSpeedMul = SPEED_STEPS[speedStepIdx];
  const label = `${userSpeedMul}x`;
  if (speedBtnEl) speedBtnEl.textContent = label;
  if (storySpeedBtnEl) storySpeedBtnEl.textContent = label;
  playSound('loot');
}
if (speedBtnEl) speedBtnEl.addEventListener('click', cycleSimSpeed);
if (storySpeedBtnEl) storySpeedBtnEl.addEventListener('click', cycleSimSpeed);

// === SIMULATION & RENDER LOOP ===
let accumulator = 0;
let lastFrameMs = performance.now();

function stepSim(dt) {
  const hour = updateDayNight(dt);
  const worldState = { buildings, doors, supplies, barricades, structures, baseStash, safeRoadGrid, homeBase, zombies, activeFlares, hour, dayCount };
  tickAIBrain(dt, worldState);
  updateSurvivors(dt, worldState);
  updateZombies(dt, worldState);
  updateStructures(dt, currentLampPower);
  updateProjectiles(dt);
  updateFlares(dt);
  updateSparks(dt);
  updateArmorDebris(dt);
}

function animate(nowMs) {
  requestAnimationFrame(animate);
  const frameDt = Math.min(0.1, (nowMs - lastFrameMs) / 1000);
  lastFrameMs = nowMs;

  // Slow-mo temporarily overrides userSpeedMul so dramatic 0.3x kills stay cinematic even at 4x!
  const effectiveSpeed = slowMoTimer > 0 ? simTimeScale : (simTimeScale * userSpeedMul);
  const simDt = frameDt * effectiveSpeed;
  accumulator = Math.min(accumulator + simDt, FIXED_DT * 6);
  while (accumulator >= FIXED_DT) {
    stepSim(FIXED_DT);
    accumulator -= FIXED_DT;
  }

  updateModelMixers(simDt);
  updateCamera(frameDt);
  updateStoryDirector(frameDt, timeOfDaySec / 3600);
  const viewState = {
    activeFollow: storyMode ? directorState.subject : (camState.followIndex >= 0 ? survivors[camState.followIndex] : null),
    focusX: storyMode ? directorState.curLook.x : camState.target.x,
    focusZ: storyMode ? directorState.curLook.z : camState.target.z,
    camDist: storyMode ? camera.position.distanceTo(directorState.curLook) : camState.distance
  };
  updateBuildingRoofs(frameDt, viewState);
  updateGasCanopyFade(frameDt, viewState);
  renderer.render(scene, camera);
}

async function startSimulation() {
  document.body.classList.add('story-mode');
  logEvent(`Zombie Survival Sim v0.8 Modular App (seed ${SEED}).`);
  logEvent('Team split: Rex [GUN] weapons, Maya [MED] food & meds, Cole [BLD] base fortifications.', 'build');
  // Await model preloading ONCE at startup before spawning entities!
  await preloadAllModels();

  const startHotel = buildings.find((b) => b.type === 'hotel') || buildings[0];
  claimHomeBase(startHotel, 'Team', true);

  for (let i = 0; i < 3; i++) spawnZombieAtEdge();

  lastFrameMs = performance.now();
  requestAnimationFrame(animate);
}
startSimulation();
