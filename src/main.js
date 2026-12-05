import { DEBUG_MODE, FIXED_DT, SEED, START_DAY } from './config.js';
import { camera, ensureAudio, playSound, renderer, scene } from './engine.js';
import { STARTER_BASE_NAME, buildings, doors, updateBuildingRoofs, updateDistrictChunks, updateGasCanopyFade } from './world.js';
import { supplies } from './supplies.js';
import { activeFlares, barricades, baseStash, claimHomeBase, homeBase, safeRoadGrid, setBaseSignVisible, structures, updateArmorDebris, updateFlares, updateSparks, updateStructures } from './base.js';
import { survivors, updateProjectiles, updateSurvivors } from './survivors.js';
import { clearSurvivorAction, summarizeNightAllSurvivors, tickAIBrain, updateAIStatusHUD } from './ai.js';
import { getTotalZombieKills, spawnDistrictGarrisons, spawnZombieAtEdge, spawnZombieAtWorld, updateZombies, zombies } from './zombies.js';
import { camState, currentLampPower, dayCount, setOnDawnCallback, timeOfDaySec, updateCamera, updateDayNight } from './environment.js';
import { logEvent } from './ui.js';
import { preloadAllModels, updateModelMixers } from './modelLoader.js';
import { directorState, showDayTitleCard, simTimeScale, slowMoTimer, storyMode, updateStoryDirector } from './cinematics.js';
import { updateSpeechBubbles } from './bubbles.js';
import { initDiariesDrawerUI, updateOpinionIcons } from './memory.js';
import { updateInfections } from './infection.js';
import { checkEpisodeEnd, isEpisodeEnded, showEpisodeDawnCard } from './overlay.js';
import { checkRandomDayEvent, getActiveEventSummary, updateEvents } from './events.js';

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

// === DEBUG PANEL TOGGLE (?debug=1) ===
if (DEBUG_MODE) {
  const dbgPanel = document.getElementById('ai-debug-panel');
  if (dbgPanel) dbgPanel.classList.add('open');
}

// === DAWN HOOK (Nightly diaries/memory summary, Episode Dawn Card, Random World Events!) ===
setOnDawnCallback(async (newDay) => {
  await summarizeNightAllSurvivors(newDay - 1);
  const aliveCount = survivors.filter((s) => !s.dead).length;
  if (!checkEpisodeEnd(newDay, survivors, getTotalZombieKills())) {
    showEpisodeDawnCard(newDay, aliveCount, showDayTitleCard);
    checkRandomDayEvent(newDay);
  }
});

// === SIMULATION & RENDER LOOP ===
let accumulator = 0;
let lastFrameMs = performance.now();

function stepSim(dt) {
  if (isEpisodeEnded()) return;
  const hour = updateDayNight(dt);
  const worldState = {
    buildings, doors, supplies, barricades, structures, baseStash,
    safeRoadGrid, homeBase, zombies, activeFlares, hour, dayCount,
    activeEventSummary: getActiveEventSummary()
  };
  tickAIBrain(dt, worldState);
  updateSurvivors(dt, worldState);
  updateZombies(dt, worldState);
  updateStructures(dt, currentLampPower);
  updateProjectiles(dt);
  updateFlares(dt);
  updateSparks(dt);
  updateArmorDebris(dt);
  updateInfections(dt, survivors, spawnZombieAtWorld, (s) => clearSurvivorAction(s));
  updateEvents(dt);

  // Check if all survivors died mid-day
  if (survivors.every((s) => s.dead)) {
    checkEpisodeEnd(dayCount, survivors, getTotalZombieKills());
  }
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
  updateSpeechBubbles(frameDt);

  const activeFollow = storyMode ? directorState.subject : (camState.followIndex >= 0 ? survivors[camState.followIndex] : null);
  const focusX = storyMode ? directorState.curLook.x : camState.target.x;
  const focusZ = storyMode ? directorState.curLook.z : camState.target.z;
  const viewState = {
    activeFollow,
    focusX,
    focusZ,
    camDist: storyMode ? camera.position.distanceTo(directorState.curLook) : camState.distance
  };
  setBaseSignVisible(!storyMode);
  updateOpinionIcons(survivors, activeFollow);
  updateDistrictChunks(focusX, focusZ);
  updateBuildingRoofs(frameDt, viewState);
  updateGasCanopyFade(frameDt, viewState);
  renderer.render(scene, camera);
}

async function startSimulation() {
  document.body.classList.add('story-mode');
  initDiariesDrawerUI();
  updateAIStatusHUD();
  logEvent(`Zombie Survival Sim v0.9 — 160x160 Map + AI Brain (seed ${SEED}, Day ${START_DAY}).`);
  logEvent('Starter Base: Maple House (Suburb). Police Station ~31m NE · Hospital NW · Army Base far NE.', 'build');

  // Await model preloading ONCE at startup before spawning entities!
  await preloadAllModels();

  const starterBase = buildings.find((b) => b.name === STARTER_BASE_NAME) || buildings[0];
  claimHomeBase(starterBase, 'Team', true);

  // Garrison Army Base (Soldier Zombies +50% HP), Hospital, Police Station + edge roamers!
  spawnDistrictGarrisons();
  for (let i = 0; i < 4; i++) spawnZombieAtEdge();

  lastFrameMs = performance.now();
  requestAnimationFrame(animate);
}
startSimulation();
