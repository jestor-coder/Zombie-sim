// === FIX_V099_8_TELEMETRY === (Live window.__simStats + one-click JSON export; zero keys, zero libraries!)
const _nightBedSets = new Map();
const _nightOtherSets = new Map();
const _idleStreakBySurv = new Map();

const simStats = {
  version: 'v0.9.10',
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
}

function initTelemetryExportButton() {
  const btn = document.getElementById('export-stats-btn');
  if (!btn) return;
  btn.addEventListener('click', () => {
    const blob = new Blob([JSON.stringify(simStats, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'zombie-sim-stats.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
}

export { incStat, initTelemetryExportButton, recordDeathStat, recordSleepNight, simStats, updateTelemetryFrame };
