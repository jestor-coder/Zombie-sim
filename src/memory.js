import * as THREE from 'three';
import { tileToWorld } from './config.js';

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

const BUILDING_DISCOVERY_NOTES = {
  police:       'Police Precinct — pistols, ammo, Police Vests & locked armoury with small STEEL stash.',
  grocery:      'Grocery Store — food and water shelves.',
  pharmacy:     'Pharmacy — bandages and flares.',
  hardware:     'Hardware Store — Fire Axes (chop trees for wood!), CONCRETE bags & loose wood.',
  gas:          'Gas Station — concrete bags, water, bandages & flares.',
  hotel:        'Pineview Hotel — fast-recovery beds & backpacks.',
  mall:         'Small Mall — Fire Axes, backpacks, loose wood, bandages, food & water.',
  hospital:     'St. Jude Hospital — lab with ANTIBIOTICS (only infection cure!) & bandages — zombies inside!',
  farmhouse:    'Edgewater Farmhouse — food & water.',
  barn:         'Red Barn — Fire Axes, wood & concrete bags.',
  army_armoury: 'Fort Echo Army Armoury — main STEEL supply, rifles, shotguns, military armour, grenades! HEAVY soldier zombies!',
  army_barracks:'Fort Echo Barracks — STEEL plates, military armour, beds & ammo (soldier zombies nearby!).',
  army_command: 'Fort Echo Command — STEEL plates, grenades & supplies (soldier zombies nearby!).',
  house:        'Suburb house — scarce loose wood, food, water & bandages.'
};

function initSurvivorMemory(s) {
  // === FOG_OF_WAR_START === Survivors start knowing ONLY Maple House — they must scout or hear about landmarks!
  s.memory = {
    events: [],          // rolling last ~30 routine event strings
    keyEvents: [],       // PERMANENT major events (betrayals, thefts, attacks, saves, witnesses) — never overwritten!
    recentHeard: [],     // { speaker, text, gameSec, stamp } — auto-expires after 2 in-game hours!
    // === FIX_V0914_1_KNOWN_TOWN_LANDMARKS === (Survivors know core landmarks of their own town from Day 1; outer districts like Fort Echo Army Base stay hidden for scouting!)
    knownPlaces: {
      'Maple House': 'Our starter shelter & Base Crate in Maple Suburb.',
      'Grocery Store': 'Downtown (north) — food and water shelves.',
      'Hardware Store': 'Downtown (northeast) — Fire Axes (chop trees for wood!), concrete bags & loose wood.',
      'Pharmacy': 'Downtown (northeast) — bandages, flares & occasional antibiotics.',
      'Police Station': 'North of Maple Suburb — pistols, ammo, Police Vests & locked steel armoury.',
      'St. Jude Hospital': 'Northwest of town — ANTIBIOTICS (only infection cure!) & bandages (zombies inside).'
    },
    discoveredBuildingIds: new Set(),
    exploredDirs: new Set(),
    lootedPlaces: {},    // { 'Maple House': 1, ... }
    // === FIX_V0915_2_EMPTY_PLACE_MEMORY === (Per-building depleted item memory: { 'St. Jude Hospital': ['antibiotics'] })
    depletedItems: {},
    lastBaseStashNote: 'not checked yet (check Maple House Base Crate)',
    longTerm: `${s.name} woke up in Maple House after the outbreak. Rescue helicopter arrives Day 30 dawn.`,
    plan: 'Check supplies at Maple House, scout beyond the suburbs for better gear, and survive until Day 30.',
    opinions: {},        // { [otherName]: { text: '...', mood: 'neutral' } }
    diaries: []
  };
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

// === EXPIRING_RECENT_HEARD === (Timestamped so hours-old shouts expire after 2 in-game hours!)
function recordHeardSpeech(s, speakerName, text, gameSec = 0, stampStr = '') {
  if (!s || !s.memory || !text) return;
  s.memory.recentHeard.push({
    speaker: speakerName,
    text: String(text).trim().slice(0, 95),
    gameSec,
    stamp: stampStr
  });
  if (s.memory.recentHeard.length > 5) s.memory.recentHeard.shift();
}

function getRecentHeardLines(s, nowGameSec, maxAgeGameSec = 7200) {
  if (!s || !s.memory || !Array.isArray(s.memory.recentHeard)) return [];
  const fresh = s.memory.recentHeard.filter((item) => {
    if (typeof item === 'string') return true;
    return nowGameSec <= 0 || (nowGameSec - item.gameSec) <= maxAgeGameSec;
  });
  s.memory.recentHeard = fresh;
  return fresh.slice(-4).map((item) => {
    if (typeof item === 'string') return item;
    return `${item.stamp ? `[${item.stamp}] ` : ''}${item.speaker}: "${item.text}"`;
  });
}

function recordKnownPlace(s, placeName, note) {
  if (!s || !s.memory || !placeName) return;
  s.memory.knownPlaces[placeName] = String(note).slice(0, 110);
}

// === FOG_OF_WAR_DISCOVERY === (Called every ~1.2s per survivor; discovers buildings & Farm Water Pump within 24m!)
function discoverNearbyPlaces(s, buildings, zombies, farmWaterPumpTile) {
  if (!s || s.dead || !s.memory) return [];
  const newlyFound = [];
  if (!s.memory.discoveredBuildingIds) s.memory.discoveredBuildingIds = new Set();

  for (const b of buildings) {
    if (s.memory.discoveredBuildingIds.has(b.id)) continue;
    const cPos = tileToWorld(b.centerTile.tx, b.centerTile.tz);
    const dist = Math.hypot(cPos.x - s.x, cPos.z - s.z);
    if (dist <= 24) {
      s.memory.discoveredBuildingIds.add(b.id);
      if (b.type === 'house' && b.name !== 'Maple House') {
        // Don't flood knownPlaces with all 11 identical houses; only note major landmarks unless close
        if (dist <= 11) recordKnownPlace(s, b.name, BUILDING_DISCOVERY_NOTES.house);
        continue;
      }
      // Count visible danger around major landmarks (e.g., Army Base soldiers, Hospital wards)
      let nearZ = 0;
      for (const z of zombies) {
        if (!z.dead && Math.hypot(z.x - cPos.x, z.z - cPos.z) <= 18) nearZ++;
      }
      const baseNote = BUILDING_DISCOVERY_NOTES[b.type] || `${b.name} (${b.district})`;
      const dangerNote = nearZ >= 5 ? ` [DANGER: ~${nearZ} zombies seen!]` : (nearZ > 0 ? ` [${nearZ} zombies nearby]` : '');
      recordKnownPlace(s, b.name, `${baseNote}${dangerNote}`);
      recordMemoryEvent(s, `Discovered ${b.name}!${dangerNote}`);
      newlyFound.push(b.name);
    }
  }

  if (farmWaterPumpTile && !s.memory.knownPlaces['Edgewater Farm Water Pump']) {
    const pPos = tileToWorld(farmWaterPumpTile.tx, farmWaterPumpTile.tz);
    if (Math.hypot(pPos.x - s.x, pPos.z - s.z) <= 24) {
      recordKnownPlace(s, 'Edgewater Farm Water Pump', 'SE Farm yard — UNLIMITED fresh drinking water pump!');
      recordMemoryEvent(s, 'Discovered Edgewater Farm Water Pump (unlimited water!).');
      newlyFound.push('Edgewater Farm Water Pump');
    }
  }
  return newlyFound;
}

// === LOOTED_PLACES_MEMORY & FIX_V0915_2_EMPTY_PLACE_MEMORY ===
function removeKnownPlace(s, placeName) {
  if (!s || !s.memory || !s.memory.knownPlaces || !placeName) return;
  delete s.memory.knownPlaces[placeName];
}

function markPlaceLooted(s, placeName, dayNum) {
  if (!s || !s.memory || !placeName) return;
  if (!s.memory.lootedPlaces) s.memory.lootedPlaces = {};
  const prev = s.memory.lootedPlaces[placeName];
  if (prev === dayNum) return;
  s.memory.lootedPlaces[placeName] = dayNum;
  recordMemoryEvent(s, `Marked ${placeName} as looted (day ${dayNum}).`);
}

function isPlaceFullyLooted(s, placeName) {
  return Boolean(s && s.memory && s.memory.lootedPlaces && s.memory.lootedPlaces[placeName] !== undefined);
}

function markPlaceItemGone(s, placeName, itemType) {
  if (!s || !s.memory || !placeName || !itemType) return;
  if (!s.memory.depletedItems) s.memory.depletedItems = {};
  if (!Array.isArray(s.memory.depletedItems[placeName])) s.memory.depletedItems[placeName] = [];
  if (!s.memory.depletedItems[placeName].includes(itemType)) {
    s.memory.depletedItems[placeName].push(itemType);
    recordMemoryEvent(s, `${placeName}: ${itemType} GONE.`);
  }
}

function isPlaceItemGone(s, placeName, itemType) {
  if (!s || !s.memory || !placeName) return false;
  if (isPlaceFullyLooted(s, placeName)) return true;
  const arr = s.memory.depletedItems?.[placeName];
  return Boolean(Array.isArray(arr) && arr.includes(itemType));
}

function shareDepletedMemory(speaker, listener, text = '') {
  if (!speaker?.memory || !listener?.memory) return;
  const low = String(text || '').toLowerCase();
  const talksMedsOrEmpty = /antibiot|cure|hospital|pharmacy|police|empty|gone|looted|nothing|none left|out of/.test(low);
  if (!talksMedsOrEmpty) return;
  for (const [place, items] of Object.entries(speaker.memory.depletedItems || {})) {
    if (!Array.isArray(items)) continue;
    for (const it of items) {
      if (it === 'antibiotics' || low.includes(place.toLowerCase().split(' ')[0])) {
        markPlaceItemGone(listener, place, it);
      }
    }
  }
  for (const [place, day] of Object.entries(speaker.memory.lootedPlaces || {})) {
    if (low.includes(place.toLowerCase().split(' ')[0])) {
      markPlaceLooted(listener, place, day);
    }
  }
}

function getLootedPlacesList(s) {
  if (!s || !s.memory) return [];
  const list = [];
  for (const [name, day] of Object.entries(s.memory.lootedPlaces || {})) {
    list.push(`${name} (looted day ${day})`);
  }
  for (const [name, items] of Object.entries(s.memory.depletedItems || {})) {
    if (s.memory.lootedPlaces && s.memory.lootedPlaces[name] !== undefined) continue;
    if (Array.isArray(items) && items.length > 0) {
      list.push(`${name}: ${items.join(', ')} GONE`);
    }
  }
  return list;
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
    ? `I'm hiding this bite... I desperately need antibiotics.`
    : s.health < 50
      ? `Hurt and tired, barely held together today.`
      : `Day ${dayNum} survived. ${recent[recent.length - 1] || 'Still holding out until Day 30.'}`;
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
  if (btnFree) btnFree.textContent = `📖 ${allDiaries.length}`;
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
  const copyBtn = document.getElementById('copy-diaries-btn');
  const toggle = () => {
    const cd = document.getElementById('controls-drawer');
    const mb = document.getElementById('menu-toggle-btn');
    if (cd) cd.classList.remove('open');
    if (mb) mb.textContent = '☰';
    if (drawerEl) drawerEl.classList.toggle('open');
  };
  if (btnFree) btnFree.addEventListener('click', toggle);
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
  MOOD_ICONS, addDiaryEntry, discoverNearbyPlaces, getAllDiaries, getLatestDiaryQuote,
  getLootedPlacesList, getRecentHeardLines, hasGrudgeAgainst, initDiariesDrawerUI,
  initSurvivorMemory, isPlaceFullyLooted, isPlaceItemGone, markPlaceItemGone, markPlaceLooted,
  recordHeardSpeech, recordKnownPlace, recordMemoryEvent, recordPermanentMemory,
  recordWitnessedCrime, removeKnownPlace, renderDiariesDrawer, setSurvivorOpinion,
  shareDepletedMemory, updateOpinionIcons, writeFallbackNightDiary
};
