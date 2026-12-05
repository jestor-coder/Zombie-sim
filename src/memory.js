import * as THREE from 'three';

// === MEMORY_AND_DIARIES ===
const allDiaries = []; // { day, author, text }
const opinionSprites = new Map(); // survivorId -> { sprite, canvas, ctx, tex, lastIcon }

const MOOD_ICONS = {
  trust:   '❤️',
  ally:    '🤝',
  grudge:  '😠',
  fear:    '😨',
  neutral: '😐'
};

function initSurvivorMemory(s) {
  s.memory = {
    events: [],          // rolling last ~30 routine event strings
    keyEvents: [],       // PERMANENT major events (betrayals, thefts, attacks, saves, witnesses) — never overwritten!
    recentHeard: [],     // last 4 things spoken to them
    knownPlaces: {},     // { 'Grocery Store': '...', ... }
    lootedPlaces: {},    // { 'Maple House': 1, ... }
    longTerm: `${s.name} woke up in Maple Suburb after the outbreak began.`,
    plan: 'Secure water and food, check the Police Station for pistols, and fortify Maple House.',
    opinions: {},        // { [otherName]: { text: '...', mood: 'neutral' } }
    diaries: []
  };
  s.memory.knownPlaces['Maple House'] = 'Starter home base in Maple Suburb.';
  s.memory.knownPlaces['Grocery Store'] = 'Downtown NW — best source of WATER and FOOD.';
  s.memory.knownPlaces['Edgewater Farm Water Pump'] = 'SE Farm yard (tile 132,133) — UNLIMITED drinkable water pump + food.';
  s.memory.knownPlaces['Police Station'] = 'Nearby (~31 tiles NE) — pistols, ammo, vests & locked armoury.';
  s.memory.knownPlaces['St. Jude Hospital'] = 'NW district — medkits & ANTIBIOTICS (only infection cure, zombies inside).';
  s.memory.knownPlaces['Fort Echo Army Base'] = 'Far NE behind fence — rifles, shotguns, military armour, tough soldier zombies.';
  s.lastActionError = '';
}

function recordMemoryEvent(s, text) {
  if (!s || !s.memory || !text) return;
  const clean = String(text).trim().slice(0, 120);
  if (!clean) return;
  const evs = s.memory.events;
  if (evs.length && evs[evs.length - 1] === clean) return;
  evs.push(clean);
  if (evs.length > 30) evs.shift();
}

// === PERMANENT_BETRAYAL_MEMORY === (Never pushed out by routine walking/looting!)
function recordPermanentMemory(s, text, dayNum = 1) {
  if (!s || !s.memory || !text) return;
  if (!s.memory.keyEvents) s.memory.keyEvents = [];
  const clean = `D${dayNum}: ${String(text).trim().slice(0, 115)}`;
  if (s.memory.keyEvents.includes(clean)) return;
  s.memory.keyEvents.push(clean);
  if (s.memory.keyEvents.length > 18) s.memory.keyEvents.shift();
  recordMemoryEvent(s, clean);
}

// Anyone in line-of-sight who sees a theft, PvP attack, or betrayal permanently remembers it!
function recordWitnessedCrime(actor, victim, crimeDesc, allSurvivors, dayNum, hasLOSFn) {
  if (!actor || !victim) return;
  for (const other of allSurvivors) {
    if (other.dead || other.id === actor.id || other.id === victim.id) continue;
    const d = Math.hypot(other.x - actor.x, other.z - actor.z);
    if (d <= 22 && (!hasLOSFn || hasLOSFn(other.x, other.z, actor.x, actor.z, false))) {
      recordPermanentMemory(other, `WITNESSED: ${actor.name} ${crimeDesc} ${victim.name}!`, dayNum);
      const curOp = other.memory?.opinions?.[actor.name];
      if (!curOp || curOp.mood !== 'grudge') {
        setSurvivorOpinion(other, actor.name, { text: `Saw them ${crimeDesc} ${victim.name}`, mood: 'grudge' });
      }
    }
  }
}

function hasGrudgeAgainst(s, otherName) {
  if (!s || !s.memory || !s.memory.opinions || !otherName) return false;
  const op = s.memory.opinions[otherName];
  return Boolean(op && (op.mood === 'grudge' || op.mood === 'fear'));
}

function recordHeardSpeech(s, speakerName, text) {
  if (!s || !s.memory || !text) return;
  s.memory.recentHeard.push(`${speakerName} said: "${String(text).trim().slice(0, 95)}"`);
  if (s.memory.recentHeard.length > 4) s.memory.recentHeard.shift();
}

function recordKnownPlace(s, placeName, note) {
  if (!s || !s.memory || !placeName) return;
  s.memory.knownPlaces[placeName] = String(note).slice(0, 90);
}

// === LOOTED_PLACES_MEMORY ===
function markPlaceLooted(s, placeName, dayNum) {
  if (!s || !s.memory || !placeName) return;
  if (!s.memory.lootedPlaces) s.memory.lootedPlaces = {};
  const prev = s.memory.lootedPlaces[placeName];
  if (prev === dayNum) return;
  s.memory.lootedPlaces[placeName] = dayNum;
  recordMemoryEvent(s, `Marked ${placeName} as looted (day ${dayNum}).`);
}

function getLootedPlacesList(s) {
  if (!s || !s.memory || !s.memory.lootedPlaces) return [];
  return Object.entries(s.memory.lootedPlaces).map(([name, day]) => `${name} (looted day ${day})`);
}

function inferMoodFromText(text, explicitMood = null) {
  if (explicitMood && MOOD_ICONS[explicitMood]) return explicitMood;
  const t = String(text || '').toLowerCase();
  if (/ally|team up|pact|partner|together/.test(t)) return 'ally';
  if (/trust|friend|kind|saved|helpful|love|depend|good/.test(t)) return 'trust';
  if (/hate|angry|stole|thief|betray|grudge|rival|liar|shot|attack|refus|abandon|enemy/.test(t)) return 'grudge';
  if (/scared|fear|afraid|infected|bitten|creepy|dangerous|unhinged/.test(t)) return 'fear';
  return 'neutral';
}

function setSurvivorOpinion(s, targetName, opinionVal) {
  if (!s || !s.memory || !targetName || targetName === s.name) return;
  let text = '';
  let mood = 'neutral';
  if (typeof opinionVal === 'string') {
    text = opinionVal.trim().slice(0, 90);
    mood = inferMoodFromText(text);
  } else if (opinionVal && typeof opinionVal === 'object') {
    text = String(opinionVal.text || opinionVal.note || '').trim().slice(0, 90);
    mood = inferMoodFromText(text, opinionVal.mood);
  }
  if (!text) return;
  s.memory.opinions[targetName] = { text, mood };
}

function addDiaryEntry(s, dayNum, text) {
  if (!s || !text) return;
  const clean = String(text).trim().slice(0, 220);
  if (!clean) return;
  const entry = { day: dayNum, author: s.name, text: clean };
  if (s.memory) s.memory.diaries.push(entry);
  allDiaries.unshift(entry);
  if (allDiaries.length > 90) allDiaries.pop();
  renderDiariesDrawer();
}

function getLatestDiaryQuote() {
  if (!allDiaries.length) return '';
  const d = allDiaries[0];
  return `"${d.text.slice(0, 115)}" — ${d.author}`;
}

function getAllDiaries() {
  return allDiaries;
}

function writeFallbackNightDiary(s, dayNum) {
  if (!s || !s.memory) return;
  const recent = s.memory.events.slice(-4);
  const summary = recent.length
    ? `Day ${dayNum}: ${recent.join('; ')}.`
    : `Day ${dayNum}: Kept my head down and survived another day.`;
  s.memory.longTerm = `${s.memory.longTerm.slice(-260)} ${summary}`.trim().slice(-420);
  const moodLine = s.infected
    ? `I'm hiding this bite... I desperately need antibiotics from the hospital.`
    : s.health < 50
      ? `Hurt and tired, barely held together today.`
      : `Day ${dayNum} survived. ${recent[recent.length - 1] || 'Still holding the line at base.'}`;
  addDiaryEntry(s, dayNum, moodLine);
  if (s.memory.events.length > 12) {
    s.memory.events = s.memory.events.slice(-10);
  }
}

function ensureOpinionSprite(s) {
  let obj = opinionSprites.get(s.id);
  if (obj) return obj;
  const canvas = document.createElement('canvas');
  canvas.width = 72;
  canvas.height = 72;
  const ctx = canvas.getContext('2d');
  const tex = new THREE.CanvasTexture(canvas);
  tex.minFilter = THREE.LinearFilter;
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false }));
  sprite.scale.set(0.56, 0.56, 1);
  sprite.position.set(0.62, 2.02, 0);
  sprite.visible = false;
  s.rig.root.add(sprite);
  obj = { sprite, canvas, ctx, tex, lastIcon: '' };
  opinionSprites.set(s.id, obj);
  return obj;
}

function updateOpinionIcons(allSurvivors, activeFocusSurvivor) {
  for (const s of allSurvivors) {
    const obj = ensureOpinionSprite(s);
    if (s.dead || !activeFocusSurvivor || activeFocusSurvivor.dead || activeFocusSurvivor.id === s.id) {
      obj.sprite.visible = false;
      continue;
    }
    const op = s.memory?.opinions?.[activeFocusSurvivor.name];
    if (!op) {
      obj.sprite.visible = false;
      continue;
    }
    const icon = MOOD_ICONS[op.mood] || '😐';
    obj.sprite.visible = true;
    if (obj.lastIcon !== icon) {
      obj.lastIcon = icon;
      obj.ctx.clearRect(0, 0, 72, 72);
      obj.ctx.fillStyle = 'rgba(12, 18, 30, 0.82)';
      obj.ctx.beginPath();
      obj.ctx.arc(36, 36, 30, 0, Math.PI * 2);
      obj.ctx.fill();
      obj.ctx.font = '34px sans-serif';
      obj.ctx.textAlign = 'center';
      obj.ctx.textBaseline = 'middle';
      obj.ctx.fillText(icon, 36, 38);
      obj.tex.needsUpdate = true;
    }
  }
}

function renderDiariesDrawer() {
  const listEl = document.getElementById('diaries-list');
  const btnFree = document.getElementById('diaries-btn');
  const btnStory = document.getElementById('story-diaries-btn');
  if (btnFree) btnFree.textContent = `📖 ${allDiaries.length}`;
  if (btnStory) btnStory.textContent = `Diaries (${allDiaries.length})`;
  if (!listEl) return;

  if (!allDiaries.length) {
    listEl.innerHTML = '<div style="font-size:11px;color:#9fb3cc;">Survivor diary entries appear each night (and when AI uses write_diary).</div>';
    return;
  }
  listEl.innerHTML = '';
  for (const d of allDiaries.slice(0, 30)) {
    const row = document.createElement('div');
    row.className = 'diary-item';
    row.innerHTML = `<div class="diary-meta">Day ${d.day} · ${d.author}</div><div class="diary-txt">${d.text.replace(/</g, '&lt;')}</div>`;
    listEl.appendChild(row);
  }
}

function initDiariesDrawerUI() {
  const drawerEl = document.getElementById('diaries-drawer');
  const btnFree = document.getElementById('diaries-btn');
  const btnStory = document.getElementById('story-diaries-btn');
  const copyBtn = document.getElementById('copy-diaries-btn');
  const toggle = () => { if (drawerEl) drawerEl.classList.toggle('open'); };
  if (btnFree) btnFree.addEventListener('click', toggle);
  if (btnStory) btnStory.addEventListener('click', toggle);
  if (copyBtn) {
    copyBtn.addEventListener('click', () => {
      const txt = allDiaries.slice().reverse().map((d) => `[Day ${d.day} - ${d.author}] ${d.text}`).join('\n');
      if (navigator.clipboard && txt) {
        navigator.clipboard.writeText(txt).then(() => {
          copyBtn.textContent = 'Copied!';
          setTimeout(() => { copyBtn.textContent = 'Copy All'; }, 1600);
        }).catch(() => {});
      }
    });
  }
  renderDiariesDrawer();
}

export {
  MOOD_ICONS, addDiaryEntry, getAllDiaries, getLatestDiaryQuote, getLootedPlacesList,
  hasGrudgeAgainst, initDiariesDrawerUI, initSurvivorMemory, markPlaceLooted,
  recordHeardSpeech, recordKnownPlace, recordMemoryEvent, recordPermanentMemory,
  recordWitnessedCrime, renderDiariesDrawer, setSurvivorOpinion,
  updateOpinionIcons, writeFallbackNightDiary
};
