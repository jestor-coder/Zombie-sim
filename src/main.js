import { DEBUG_MODE, FIXED_DT, SEED, START_DAY, worldToTile } from './config.js';
import { camera, ensureAudio, playSound, renderer, scene } from './engine.js';
import { STARTER_BASE_NAME, TILE_OBSTACLE, TILE_WALL, buildingGrid, buildings, doors, mapGrid, updateBuildingRoofs, updateDistrictChunks, updateGasCanopyFade } from './world.js';
import { TILE_WATER } from './map.js';
import { supplies } from './supplies.js';
import { activeFlares, barricades, baseStash, claimHomeBase, homeBase, safeRoadGrid, setBaseSignVisible, structureGrid, structures, updateArmorDebris, updateFlares, updateSparks, updateStructures } from './base.js';
import { survivors, updateProjectiles, updateSurvivors } from './survivors.js';
import { clearSurvivorAction, summarizeNightAllSurvivors, tickAIBrain, updateAIStatusHUD } from './ai.js';
import { getTotalZombieKills, performDawnCleanup, spawnDistrictGarrisons, spawnZombieAtEdge, spawnZombieAtWorld, updateZombies, zombies } from './zombies.js';
import { camState, currentLampPower, dayCount, setOnDawnCallback, timeOfDaySec, updateCamera, updateDayNight } from './environment.js';
import { getAISettings, getSurvivorAIConfig, logEvent } from './ui.js';
import { preloadAllModels, updateModelMixers } from './modelLoader.js';
import { directorState, showDayTitleCard, simTimeScale, slowMoTimer, startRollingClipBuffer, storyMode, updateRecordingComposite, updateStoryDirector } from './cinematics.js';
import { updateSpeechBubbles } from './bubbles.js';
import { initDiariesDrawerUI, updateOpinionIcons } from './memory.js';
import { updateInfections } from './infection.js';
import { checkEpisodeEnd, isEpisodeEnded, showEpisodeDawnCard } from './overlay.js';
import { checkRandomDayEvent, getActiveEventSummary, getRescueChopperState, updateEvents } from './events.js';
import { initTelemetryExportButton, registerLogContext, updateTelemetryFrame } from './telemetry.js';

// === SPEED_CONTROL === (1x / 2x / 4x simulation speed toggle)
const SPEED_STEPS = [1, 2, 4];
let speedStepIdx = 0;
let userSpeedMul = 1;
const speedBtnEl = document.getElementById('speed-btn');

function cycleSimSpeed() {
  ensureAudio();
  speedStepIdx = (speedStepIdx + 1) % SPEED_STEPS.length;
  userSpeedMul = SPEED_STEPS[speedStepIdx];
  if (speedBtnEl) speedBtnEl.textContent = `Speed: ${userSpeedMul}x`;
  playSound('loot');
}
if (speedBtnEl) speedBtnEl.addEventListener('click', cycleSimSpeed);

// === LIVE_MATERIALS_BAR === (Always-visible clean resource readout: Team Wood/Concrete/Steel + Active Survivor Bag!)
const matTotalsEl = document.getElementById('mat-totals');
const matCarryEl = document.getElementById('mat-carry');
let matRefreshAccum = 0;

function updateMaterialsBar(activeFollow) {
  if (!matTotalsEl) return;
  let wood = baseStash.wood || 0;
  let concrete = baseStash.concrete || 0;
  let steel = baseStash.steel || 0;
  for (const s of survivors) {
    if (s.dead || s.extracted) continue;
    wood += s.inventory.wood || 0;
    concrete += s.inventory.concrete || 0;
    steel += s.inventory.steel || 0;
  }
  matTotalsEl.textContent = `🪵 ${wood}  ·  🧱 ${concrete}  ·  🔩 ${steel}`;
  if (matCarryEl) {
    if (activeFollow && !activeFollow.dead && !activeFollow.extracted) {
      const inv = activeFollow.inventory;
      const axeTag = activeFollow.weapons?.includes('axe') ? ' 🪓' : '';
      matCarryEl.textContent = `${activeFollow.name}: 🪵${inv.wood || 0} 🧱${inv.concrete || 0} 🔩${inv.steel || 0} · 🩹${inv.bandage || 0} 💧${inv.water || 0}${axeTag}`;
      matCarryEl.style.display = 'block';
    } else {
      matCarryEl.style.display = 'none';
    }
  }
}

// === DEBUG PANEL TOGGLE (?debug=1) ===
if (DEBUG_MODE) {
  const dbgPanel = document.getElementById('ai-debug-panel');
  if (dbgPanel) dbgPanel.classList.add('open');
}

// === DAWN HOOK (Nightly diaries/memory summary, Episode Dawn Card, Random Events & Day 30 Rescue Chopper!) ===
setOnDawnCallback(async (newDay) => {
  // === FIX_V0910_1_SPAWN_AND_DAWN_CLEANUP === (Clear excess leftover night roamers at true 06:00 dawn!)
  performDawnCleanup(newDay);
  await summarizeNightAllSurvivors(newDay - 1);
  const aliveCount = survivors.filter((s) => !s.dead).length;
  const chopperDeparted = getRescueChopperState().state === 'departed';
  if (!checkEpisodeEnd(newDay, survivors, getTotalZombieKills(), chopperDeparted)) {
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
  updateEvents(dt, dayCount, hour);

  const chopperDeparted = getRescueChopperState().state === 'departed';
  if (chopperDeparted || survivors.every((s) => s.dead)) {
    checkEpisodeEnd(dayCount, survivors, getTotalZombieKills(), chopperDeparted);
  }
}

function animate(nowMs) {
  requestAnimationFrame(animate);
  const frameDt = Math.min(0.1, (nowMs - lastFrameMs) / 1000);
  lastFrameMs = nowMs;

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

  matRefreshAccum += frameDt;
  if (matRefreshAccum >= 0.25) {
    matRefreshAccum = 0;
    updateMaterialsBar(activeFollow);
  }

  // === FIX_V099_8_TELEMETRY ===
  updateTelemetryFrame(frameDt, dayCount, timeOfDaySec / 3600, userSpeedMul, survivors, zombies, getTotalZombieKills(), baseStash);
  renderer.render(scene, camera);
  // === FIX_V0910_8_RECORDING === (Composite minimal viewer overlay for Rec/Clip stream!)
  updateRecordingComposite(frameDt);
}

async function startSimulation() {
  document.body.classList.add('story-mode');
  initDiariesDrawerUI();
  // === FIX_V0911_3_LOG_EXPORT === (Register log/detector context before boot log & wire Download Log buttons!)
  registerLogContext({
    seed: SEED,
    getAISettings,
    getSurvivorAIConfig,
    getCameraPos: () => camera.position,
    mapGrid,
    buildingGrid,
    structureGrid,
    TILE_WALL,
    TILE_OBSTACLE,
    TILE_WATER,
    worldToTile,
    survivors,
    zombies
  });
  initTelemetryExportButton();
  updateAIStatusHUD();
  logEvent(`Zombie Survival Sim v0.9.15 — Pure AI Sandbox (seed ${SEED}, Day ${START_DAY}).`);
  logEvent('Goal: Survive until Day 30 Rescue Helicopter! Wood → Concrete → Steel.', 'build');

  await preloadAllModels();

  const starterBase = buildings.find((b) => b.name === STARTER_BASE_NAME) || buildings[0];
  claimHomeBase(starterBase, 'Team', true);

  spawnDistrictGarrisons();
  // === FIX_V098_9_DAY1_WARMUP === (Half Day 1 startup edge roamers: 2 instead of 4)
  for (let i = 0; i < 2; i++) spawnZombieAtEdge();
  updateMaterialsBar(survivors[0]);

  // === FIX_V0910_8_RECORDING === (Start rolling 30s Clip buffer once WebGL renders!)
  setTimeout(startRollingClipBuffer, 1200);
  lastFrameMs = performance.now();
  requestAnimationFrame(animate);
}
startSimulation();
