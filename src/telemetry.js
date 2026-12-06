// === FIX_V099_8_TELEMETRY & FIX_V0911_3_LOG_EXPORT === (Live window.__simStats + full .txt Download Log + anomaly detectors; zero imports, zero keys!)
const _nightBedSets = new Map();
const _nightOtherSets = new Map();
const _idleStreakBySurv = new Map();

// === FIX_V0911_3_LOG_EXPORT === (Always-on in-memory logs & anomaly trackers, works even without ?debug=1!)
const eventLogLines = [];
const aiDebugLines = [];
const detectorLogLines = [];
// === FIX_V0912_6_FULL_PROMPT_LOG === (Keep last 3 full untruncated SENT prompts per survivor, zero API keys!)
const fullPromptsBySurvivor = new Map();
let _logCtx = null;

// Per-entity detector trackers
const _stuckTracker = new Map();     // survName -> { x, z, gameSec, lastLogGameSec }
const _idleLongTracker = new Map();  // survName -> { idleGameSec, lastLogGameSec }
const _clipLastLogMs = new Map();    // entityKey -> ms
let _camWallRealSec = 0;
let _camWallLastLogMs = 0;
let _lastSimGameSec = -1;

const simStats = {
  version: 'v0.9.15',
  day: 1,
  gameHour: 8,
  realSeconds: 0,
  speed: 1,
  nightsSleptInBed: 0,
  nightsSleptElsewhere: 0,
  antibioticsUsed: 0,
  infectionsCured: 0,
  infectionsTurned: 0,
  chops: 0,
  woodGathered: 0,
  structuresBuilt: 0,
  structuresRepaired: 0,
  structuresUpgraded: 0,
  structuresDestroyed: 0,
  unreachableTargetSkips: 0,
  apiCalls: 0,
  api429Count: 0,
  fallbackBrainActions: 0,
  ruleBrainActions: 0,
  zombiesAlive: 0,
  zombieKills: 0,
  baseStash: {},
  minHP: {},
  deaths: [],
  survivors: {}
};

window.__simStats = simStats;

function fmtDayHour(day, hour) {
  const h = String(Math.floor(hour)).padStart(2, '0');
  const m = String(Math.floor((hour % 1) * 60)).padStart(2, '0');
  return `D${day} ${h}:${m}`;
}

function sanitizeNoKeys(str) {
  return String(str || '')
    .replace(/AIza[0-9A-Za-z_-]{20,}/g, '[REDACTED_KEY]')
    .replace(/gsk_[0-9A-Za-z_-]{16,}/g, '[REDACTED_KEY]')
    .replace(/sk-[0-9A-Za-z_-]{16,}/g, '[REDACTED_KEY]')
    .replace(/Bearer\s+[A-Za-z0-9._-]{16,}/gi, 'Bearer [REDACTED_KEY]');
}

function registerLogContext(ctx) {
  _logCtx = ctx;
}

function recordEventLogLine(stamp, msg, styleClass = '') {
  const tag = styleClass ? `[${styleClass.toUpperCase()}] ` : '';
  eventLogLines.push(`${stamp}  ${tag}${sanitizeNoKeys(msg)}`);
  if (eventLogLines.length > 2500) eventLogLines.shift();
}

function recordAIDebugLine(title, body = '') {
  const stamp = fmtDayHour(simStats.day, simStats.gameHour);
  const cleanBody = sanitizeNoKeys(String(body || '').replace(/\s+/g, ' ').trim()).slice(0, 320);
  const line = cleanBody ? `${stamp}  ${sanitizeNoKeys(title)} | ${cleanBody}` : `${stamp}  ${sanitizeNoKeys(title)}`;
  aiDebugLines.push(line);
  if (aiDebugLines.length > 1500) aiDebugLines.shift();
}

// === FIX_V0912_6_FULL_PROMPT_LOG === (Archive last 3 FULL prompts per survivor without truncation; keys redacted!)
function recordFullSentPrompt(survName, header, fullPrompt) {
  if (!survName) return;
  if (!fullPromptsBySurvivor.has(survName)) fullPromptsBySurvivor.set(survName, []);
  const list = fullPromptsBySurvivor.get(survName);
  list.push({
    stamp: fmtDayHour(simStats.day, simStats.gameHour),
    header: sanitizeNoKeys(header),
    prompt: sanitizeNoKeys(fullPrompt)
  });
  while (list.length > 3) list.shift();
}

function recordDetectorLine(kind, detail) {
  const stamp = fmtDayHour(simStats.day, simStats.gameHour);
  const line = `${stamp}  [${kind}] ${sanitizeNoKeys(detail)}`;
  detectorLogLines.push(line);
  if (detectorLogLines.length > 1200) detectorLogLines.shift();
  eventLogLines.push(line);
  if (eventLogLines.length > 2500) eventLogLines.shift();
}

function ensureSurvStat(name) {
  if (!name) return null;
  if (!simStats.survivors[name]) {
    simStats.survivors[name] = {
      nightsSleptInBed: 0,
      nightsSleptElsewhere: 0,
      antibioticsUsed: 0,
      infectionsCured: 0,
      infectionsTurned: 0,
      chops: 0,
      woodGathered: 0,
      structuresBuilt: 0,
      structuresRepaired: 0,
      structuresUpgraded: 0,
      idleSeconds: 0,
      longestIdleStreak: 0,
      unreachableTargetSkips: 0,
      ruleBrainActions: 0,
      fallbackBrainActions: 0,
      alive: true,
      extracted: false,
      hp: 100,
      energy: 100,
      hunger: 100,
      thirst: 100
    };
  }
  return simStats.survivors[name];
}

function incStat(field, survName = null, amount = 1) {
  if (typeof simStats[field] === 'number') simStats[field] += amount;
  const st = ensureSurvStat(survName);
  if (st && typeof st[field] === 'number') st[field] += amount;
}

function recordSleepNight(survName, nightNum, inBed) {
  const map = inBed ? _nightBedSets : _nightOtherSets;
  if (!map.has(survName)) map.set(survName, new Set());
  const set = map.get(survName);
  if (set.has(nightNum)) return;
  set.add(nightNum);
  const key = inBed ? 'nightsSleptInBed' : 'nightsSleptElsewhere';
  incStat(key, survName, 1);
}

function normalizeDeathCause(rawCause) {
  const c = String(rawCause || '').toLowerCase();
  if (c.includes('dehydrat')) return 'dehydration';
  if (c.includes('starv')) return 'starvation';
  if (c.includes('infect') || c.includes('turn')) return 'infection';
  if (c.includes('zombie') || c.includes('bite') || c.includes('soldier')) return 'zombie';
  return 'other';
}

function recordDeathStat(name, day, hour, rawCause, location) {
  if (simStats.deaths.some((d) => d.name === name)) return;
  simStats.deaths.push({
    name,
    day,
    hour: Number(hour.toFixed(2)),
    cause: normalizeDeathCause(rawCause),
    location: location || 'unknown'
  });
}

function runAnomalyDetectors(realDt, gameDtSec, nowGameSec, allSurvivors, allZombies) {
  if (!_logCtx || gameDtSec < 0) return;
  const { mapGrid, structureGrid, TILE_WALL, TILE_OBSTACLE, TILE_WATER, worldToTile, getCameraPos } = _logCtx;
  const nowMs = performance.now();

  // 1. CAMERA_IN_WALL (> 2 real seconds on a TILE_WALL tile)
  if (getCameraPos && mapGrid && worldToTile) {
    const cp = getCameraPos();
    if (cp) {
      const ct = worldToTile(cp.x, cp.z);
      const onWall = mapGrid[ct.tz]?.[ct.tx] === TILE_WALL;
      if (onWall) {
        _camWallRealSec += realDt;
        if (_camWallRealSec > 2.0 && nowMs - _camWallLastLogMs > 5000) {
          _camWallLastLogMs = nowMs;
          recordDetectorLine('CAMERA_IN_WALL', `camera on wall tile (${ct.tx},${ct.tz}) y=${cp.y.toFixed(1)} for ${_camWallRealSec.toFixed(1)}s`);
        }
      } else {
        _camWallRealSec = 0;
      }
    }
  }

  // 2. Survivor detectors: STUCK, CLIP, IDLE_LONG
  for (const s of allSurvivors) {
    if (s.dead || s.extracted) continue;
    const stTile = worldToTile(s.x, s.z);

    // CLIP: survivor standing on blocked/wall/fence tile (ignore while lying on bed)
    if (!s.sleepingBed) {
      const tVal = mapGrid[stTile.tz]?.[stTile.tx];
      const struct = structureGrid?.[stTile.tz]?.[stTile.tx];
      const clipped = (tVal === TILE_WALL || tVal === TILE_OBSTACLE || tVal === TILE_WATER || (struct && struct.hp > 0 && struct.blocksSurvivors));
      if (clipped) {
        const cKey = `s:${s.name}`;
        if (nowMs - (_clipLastLogMs.get(cKey) || 0) > 6000) {
          _clipLastLogMs.set(cKey, nowMs);
          const what = struct && struct.hp > 0 ? struct.name : (tVal === TILE_WALL ? 'WALL' : tVal === TILE_WATER ? 'WATER' : 'OBSTACLE');
          recordDetectorLine('CLIP', `${s.name} on blocked tile (${stTile.tx},${stTile.tz}) [${what}]`);
        }
      }
    }

    // STUCK: has an active movement path (trying to walk) but moved < 1m in 10 game-min (600 game-sec)
    const isWalking = Boolean(s.action && Array.isArray(s.path) && s.pathIndex < s.path.length && !s.sleepingBed && !s.collapsedAsleep);
    if (isWalking) {
      let tr = _stuckTracker.get(s.name);
      if (!tr) {
        tr = { x: s.x, z: s.z, gameSec: nowGameSec, lastLogGameSec: -9999 };
        _stuckTracker.set(s.name, tr);
      } else {
        const moved = Math.hypot(s.x - tr.x, s.z - tr.z);
        if (moved >= 1.0) {
          tr.x = s.x;
          tr.z = s.z;
          tr.gameSec = nowGameSec;
        } else if (nowGameSec - tr.gameSec >= 600 && nowGameSec - tr.lastLogGameSec >= 900) {
          tr.lastLogGameSec = nowGameSec;
          recordDetectorLine('STUCK', `${s.name} at (${stTile.tx},${stTile.tz}) action=${s.action.type} moved ${moved.toFixed(2)}m in >=10 game-min`);
        }
      }
    } else {
      _stuckTracker.delete(s.name);
    }

    // === FIX_V0912_5_DETECTOR_CLEANUP === (IDLE_LONG fires ONLY for awake daytime/outdoor idling — never while sleeping or waiting indoors at night!)
    const isNightWaitWindow = simStats.gameHour >= 19.5 || simStats.gameHour < 6.0;
    const inAnyBuilding = Boolean(_logCtx.buildingGrid && _logCtx.buildingGrid[stTile.tz]?.[stTile.tx] >= 0);
    const restingIndoors = Boolean(s.sleepingBed || s.collapsedAsleep || s.indoorRest || (isNightWaitWindow && inAnyBuilding));
    // === FIX_V0915_3_IDLE_DURING_AI_PAUSE === (Holding tasks are active work, never counted as IDLE_LONG!)
    const awakeIdle = !s.action && !restingIndoors && !(s.action && s.action._isHoldingTask);
    let idT = _idleLongTracker.get(s.name);
    if (!idT) {
      idT = { idleGameSec: 0, lastLogGameSec: -9999 };
      _idleLongTracker.set(s.name, idT);
    }
    if (awakeIdle) {
      idT.idleGameSec += gameDtSec;
      if (idT.idleGameSec >= 1800 && nowGameSec - idT.lastLogGameSec >= 1800) {
        idT.lastLogGameSec = nowGameSec;
        recordDetectorLine('IDLE_LONG', `${s.name} at (${stTile.tx},${stTile.tz}) idle for ${Math.round(idT.idleGameSec / 60)} game-min`);
      }
    } else {
      idT.idleGameSec = 0;
    }
  }

  // 3. Zombie CLIP detector (throttled per zombie)
  for (let i = 0; i < allZombies.length; i++) {
    const z = allZombies[i];
    if (z.dead) continue;
    const zt = worldToTile(z.x, z.z);
    const tVal = mapGrid[zt.tz]?.[zt.tx];
    const struct = structureGrid?.[zt.tz]?.[zt.tx];
    const zClipped = (tVal === TILE_WALL || tVal === TILE_OBSTACLE || tVal === TILE_WATER || (struct && struct.hp > 0 && struct.blocksZombies));
    if (zClipped) {
      const zKey = `z:${z.zType}:${zt.tx},${zt.tz}`;
      if (nowMs - (_clipLastLogMs.get(zKey) || 0) > 10000) {
        _clipLastLogMs.set(zKey, nowMs);
        const what = struct && struct.hp > 0 ? struct.name : (tVal === TILE_WALL ? 'WALL' : tVal === TILE_WATER ? 'WATER' : 'OBSTACLE');
        recordDetectorLine('CLIP', `zombie(${z.zType}) on blocked tile (${zt.tx},${zt.tz}) [${what}]`);
      }
    }
  }
}

function updateTelemetryFrame(realDt, day, hour, speed, allSurvivors, allZombies, zombieKills, stash) {
  simStats.day = day;
  simStats.gameHour = Number(hour.toFixed(2));
  simStats.realSeconds = Number((simStats.realSeconds + realDt).toFixed(2));
  simStats.speed = speed;
  simStats.zombiesAlive = allZombies.filter((z) => !z.dead).length;
  simStats.zombieKills = zombieKills;
  simStats.baseStash = {
    wood: stash.wood || 0,
    concrete: stash.concrete || 0,
    steel: stash.steel || 0,
    food: stash.food || 0,
    water: stash.water || 0,
    bandage: stash.bandage || 0,
    antibiotics: stash.antibiotics || 0
  };
  const dKey = String(day);
  let curMin = simStats.minHP[dKey] !== undefined ? simStats.minHP[dKey] : 100;
  for (const s of allSurvivors) {
    const st = ensureSurvStat(s.name);
    st.alive = !s.dead;
    st.extracted = Boolean(s.extracted);
    st.hp = Math.round(s.health);
    st.energy = Math.round(s.energy);
    st.hunger = Math.round(s.hunger);
    st.thirst = Math.round(s.thirst);
    if (!s.dead && !s.extracted) {
      if (s.health < curMin) curMin = Math.round(s.health);
      const isIdle = !s.action && !s.sleepingBed && !s.collapsedAsleep;
      if (isIdle) {
        st.idleSeconds = Number((st.idleSeconds + realDt).toFixed(2));
        const streak = (_idleStreakBySurv.get(s.name) || 0) + realDt;
        _idleStreakBySurv.set(s.name, streak);
        if (streak > st.longestIdleStreak) st.longestIdleStreak = Number(streak.toFixed(2));
      } else {
        _idleStreakBySurv.set(s.name, 0);
      }
    }
  }
  simStats.minHP[dKey] = curMin;

  const nowGameSec = day * 86400 + hour * 3600;
  const gameDtSec = _lastSimGameSec >= 0 ? Math.max(0, Math.min(3600, nowGameSec - _lastSimGameSec)) : 0;
  _lastSimGameSec = nowGameSec;
  runAnomalyDetectors(realDt, gameDtSec, nowGameSec, allSurvivors, allZombies);
}

function buildFullLogText() {
  const aiCfg = _logCtx?.getAISettings ? _logCtx.getAISettings() : null;
  const aiOn = Boolean(aiCfg && aiCfg.enabled && Object.values(aiCfg.providerKeys || {}).some((k) => k && k.length >= 8));
  const survLines = [];
  const survList = _logCtx?.survivors || [];
  for (const s of survList) {
    const sc = _logCtx?.getSurvivorAIConfig ? _logCtx.getSurvivorAIConfig(s.name) : null;
    const provInfo = sc && sc.enabled ? `${sc.provider} / ${sc.model}` : 'DEMO (rule brain)';
    survLines.push(`  - ${s.name}: ${provInfo} | alive=${!s.dead} extracted=${Boolean(s.extracted)} hp=${Math.round(s.health)}`);
  }

  const sections = [
    `=====================================================================`,
    `ZOMBIE SURVIVAL SIM — FULL RUN LOG (${simStats.version})`,
    `=====================================================================`,
    `Version: ${simStats.version}`,
    `Seed: ${_logCtx?.seed ?? 'unknown'}`,
    `Day / Time: ${fmtDayHour(simStats.day, simStats.gameHour)} (realSeconds: ${simStats.realSeconds}s, speed: ${simStats.speed}x)`,
    `Live AI: ${aiOn ? 'ON' : 'OFF (DEMO AI)'}`,
    `Survivors & AI Providers (ZERO API keys exported):`,
    ...(survLines.length ? survLines : ['  (none)']),
    ``,
    `=====================================================================`,
    `ANOMALY DETECTOR LINES (${detectorLogLines.length}) — STUCK / PATH_FAIL / CLIP / CAMERA_IN_WALL / IDLE_LONG`,
    `=====================================================================`,
    ...(detectorLogLines.length ? detectorLogLines : ['(none detected)']),
    ``,
    `=====================================================================`,
    `AI DEBUG LOG (${aiDebugLines.length}) — SENT / REPLY / QUEUED / 429 / FALLBACK / PLAN`,
    `=====================================================================`,
    ...(aiDebugLines.length ? aiDebugLines : ['(none — Live AI OFF or no calls yet)']),
    ``,
    `=====================================================================`,
    `LAST 3 FULL SENT PROMPTS PER SURVIVOR (UNTRUNCATED, ZERO KEYS)`,
    `=====================================================================`,
    ...(() => {
      const out = [];
      for (const [sName, plist] of fullPromptsBySurvivor.entries()) {
        out.push(`--- ${sName} (last ${plist.length} full prompt(s)) ---`);
        plist.forEach((entry, idx) => {
          out.push(`[#${idx + 1} ${entry.stamp}] ${entry.header}`);
          out.push(entry.prompt);
          out.push('');
        });
      }
      return out.length ? out : ['(none — Live AI OFF or no calls yet)'];
    })(),
    ``,
    `=====================================================================`,
    `FULL EVENT LOG (${eventLogLines.length})`,
    `=====================================================================`,
    ...(eventLogLines.length ? eventLogLines : ['(empty)']),
    ``,
    `=====================================================================`,
    `window.__simStats JSON`,
    `=====================================================================`,
    JSON.stringify(simStats, null, 2),
    ``
  ];
  return sanitizeNoKeys(sections.join('\n'));
}

function downloadFullLogTxt() {
  const text = buildFullLogText();
  const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `zombie-sim-log-${simStats.version}-d${simStats.day}.txt`;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    if (a.parentNode) a.parentNode.removeChild(a);
    URL.revokeObjectURL(url);
  }, 4000);
}

function initTelemetryExportButton() {
  const btn = document.getElementById('export-stats-btn');
  if (btn) {
    btn.addEventListener('click', () => {
      const blob = new Blob([JSON.stringify(simStats, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'zombie-sim-stats.json';
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      setTimeout(() => {
        if (a.parentNode) a.parentNode.removeChild(a);
        URL.revokeObjectURL(url);
      }, 2000);
    });
  }
  const logBtn = document.getElementById('download-log-btn');
  if (logBtn) {
    logBtn.addEventListener('click', () => {
      downloadFullLogTxt();
    });
  }
  const endLogBtn = document.getElementById('end-download-log-btn');
  if (endLogBtn) {
    endLogBtn.addEventListener('click', () => {
      downloadFullLogTxt();
    });
  }
}

export {
  buildFullLogText, downloadFullLogTxt, incStat, initTelemetryExportButton,
  recordAIDebugLine, recordDeathStat, recordDetectorLine, recordEventLogLine, recordFullSentPrompt,
  recordSleepNight, registerLogContext, simStats, updateTelemetryFrame
};
