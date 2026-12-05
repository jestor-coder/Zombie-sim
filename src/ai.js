import {
  AI_DEFAULT_COOLDOWN_SEC, AI_INTERRUPT_COOLDOWN_MS, AI_MAX_CALLS_PER_MIN, AI_MIN_GAP_MS,
  AI_PROVIDERS, DEBUG_MODE, pick, worldToTile
} from './config.js';
import { POLICE_ARMOURY_DOOR, STARTER_BASE_NAME, buildings, farmWaterPumpTile } from './world.js';
import { MATERIAL_KEYS } from './supplies.js';
import { ARMOR_TIERS, activeFlares, baseBlueprints, baseCrateTile, baseStash, baseWorkbench, findPath, getAdjacentWalkableTile, getMissingMaterial, getWatchtowerVisionBonus, hasLineOfSight, hasResources, homeBase, isWalkable, securedRoutes, structures, throwFlare } from './base.js';
import { findBestAvailableBed, findNearestSupply, findNearestZombie, findTeammateNeedingHeal, findZombieAttackingBase, findZombieInsideBuilding, getInventoryCount, isSurvivorInSafeBase, survivorHasSurplusForBase, survivorNeedsFromBaseStash, survivors } from './survivors.js';
import { getBestAvailableWeapon, getCombatRange, isGunWeapon } from './weapons.js';
import { dayCount } from './environment.js';
import { getAISettings, getSurvivorAIConfig, hasAnySavedAIKey, logEvent } from './ui.js';
import { buildObservationReport } from './observe.js';
import { deliverSpeech, executeVerbAction } from './actions.js';
import { addDiaryEntry, hasGrudgeAgainst, recordMemoryEvent, setSurvivorOpinion, writeFallbackNightDiary } from './memory.js';
import { onNoiseEmitted } from './noise.js';

// === AI_BRAIN_CORE ===
// NEUTRAL HUMAN-STAKES SYSTEM PROMPT (same base for every survivor — personality emerges from each AI model!)
function buildSystemPrompt(name) {
  return (
    `You are ${name}, a real human survivor in a zombie outbreak in a small town. ` +
    `You control ONLY ${name}. Decide what to do based on what you see, what you remember, and your own survival and feelings. ` +
    `Bitten people turn into zombies in about 24 hours unless they take antibiotics from St. Jude Hospital. ` +
    `You do NOT have to be polite or forgive theft, lies, or betrayal — if someone betrayed you or a friend, you can refuse to save them, call them out, warn others, team up against them, steal back, or attack them. ` +
    `When someone speaks to you, react directly to what they said; never repeat someone else's greeting as if you were them. ` +
    `Don't re-search looted places. Stay hydrated (Grocery Store or Edgewater Farm Water Pump) and push toward food, water, Police Station (pistols), walls, and Army Base (rifles). ` +
    `Reply ONLY with the JSON format described.`
  );
}

const VERB_SCHEMA_HINT =
  `VERBS: move_to(place|survivor|x,z), say(text,to?), shout(text), pick_up(item), drop(item), give(item,to), ` +
  `steal(item,from), use(item), eat, drink, heal(self|name), equip(item), craft(item), build(type), repair, ` +
  `barricade, attack(target), shoot(target), flee(where), hide(where), sleep, follow(survivor), trade(offer,with), ` +
  `search(building), break_in(door), inspect(survivor), set_plan(text), write_diary(text), set_opinion(survivor,text,mood), wait.\n` +
  `Reply ONLY strict JSON (max 3 actions): ` +
  `{"thought":"short","say":"speech or null","actions":[{"verb":"...","args":{}}],"plan":"short","opinions":{"Name":{"text":"...","mood":"trust|ally|grudge|fear|neutral"}}}`;

// === MULTI_PROVIDER_RATE_LIMITER ===
// Separate rate-limited queue per provider (Gemini, Groq, OpenRouter, OpenAI, xAI, DeepSeek)!
// Each provider obeys: max 1 in flight, >= AI_MIN_GAP_MS (6s) between calls, <= AI_MAX_CALLS_PER_MIN (8/60s), and 429 whole-provider pause!
let aiCallCount = 0;
let nightDiaryCursor = 0;

const providerQueues = new Map(); // providerId -> { inFlight, activeSurvId, lastSentMs, pausedUntilMs, consecutive429s, timestamps[], jobs[] }
const aiNextCallMsBySurvivor = new Map();
const aiLastInterruptMsBySurvivor = new Map();

function getProviderBucket(provId) {
  if (!providerQueues.has(provId)) {
    providerQueues.set(provId, {
      inFlight: false,
      activeSurvId: -1,
      lastSentMs: 0,
      pausedUntilMs: 0,
      consecutive429s: 0,
      timestamps: [],
      jobs: []
    });
  }
  return providerQueues.get(provId);
}

function isSurvivorWaitingOnAI(survId) {
  for (const b of providerQueues.values()) {
    if (b.inFlight && b.activeSurvId === survId) return true;
  }
  return false;
}

function pruneRollingWindow(bucket, now) {
  while (bucket.timestamps.length > 0 && now - bucket.timestamps[0] >= 60000) {
    bucket.timestamps.shift();
  }
}

function getBucketWaitMs(bucket, now) {
  pruneRollingWindow(bucket, now);
  let waitMs = 0;
  if (bucket.pausedUntilMs > now) waitMs = Math.max(waitMs, bucket.pausedUntilMs - now);
  const gapEnd = bucket.lastSentMs + AI_MIN_GAP_MS;
  if (gapEnd > now) waitMs = Math.max(waitMs, gapEnd - now);
  if (bucket.timestamps.length >= AI_MAX_CALLS_PER_MIN) {
    const capEnd = bucket.timestamps[0] + 60000;
    if (capEnd > now) waitMs = Math.max(waitMs, capEnd - now);
  }
  return waitMs;
}

function updateAIStatusHUD() {
  const cfg = getAISettings();
  const anyKey = hasAnySavedAIKey(cfg);
  const pill = document.getElementById('ai-status-hud');
  if (!pill) return;

  if (!anyKey || !cfg.enabled) {
    pill.textContent = anyKey ? `AI OFF (paused) · ${aiCallCount}` : `AI OFF (no key) · ${aiCallCount}`;
    pill.className = 'ai-hud off';
    return;
  }

  const now = Date.now();
  let maxPauseSec = 0;
  let pausedName = '';
  for (const [pId, b] of providerQueues.entries()) {
    if (b.pausedUntilMs > now) {
      const sec = Math.ceil((b.pausedUntilMs - now) / 1000);
      if (sec > maxPauseSec) {
        maxPauseSec = sec;
        pausedName = AI_PROVIDERS[pId]?.short || pId;
      }
    }
  }
  if (maxPauseSec > 0) {
    pill.textContent = `AI ON · ${pausedName} cooling ${maxPauseSec}s`;
    pill.className = 'ai-hud warn';
  } else {
    pill.textContent = `AI ON · ${aiCallCount}`;
    pill.className = 'ai-hud on';
  }
}

function appendDebugLog(title, body) {
  if (!DEBUG_MODE) return;
  const panel = document.getElementById('ai-debug-log');
  if (!panel) return;
  const item = document.createElement('div');
  item.className = 'dbg-entry';
  item.innerHTML = `<div class="dbg-head">${title}</div><pre class="dbg-body">${String(body).replace(/</g, '&lt;').slice(0, 700)}</pre>`;
  panel.prepend(item);
  while (panel.children.length > 18) panel.removeChild(panel.lastChild);
}

function parseRetryDelayMs(errBodyText) {
  if (!errBodyText) return 0;
  try {
    const j = JSON.parse(errBodyText);
    const details = j?.error?.details;
    if (Array.isArray(details)) {
      for (const d of details) {
        if (typeof d?.retryDelay === 'string') {
          const m = d.retryDelay.match(/([\d.]+)/);
          if (m) return Math.ceil(parseFloat(m[1]) * 1000);
        }
      }
    }
  } catch { /* fallback */ }
  const rx = errBodyText.match(/retryDelay["']?\s*:\s*["']?([\d.]+)s/i);
  if (rx) return Math.ceil(parseFloat(rx[1]) * 1000);
  return 0;
}

// === MULTI-PROVIDER ADAPTER (Gemini, Groq, OpenRouter, OpenAI, xAI Grok, DeepSeek) ===
async function callProviderOnce(provider, model, apiKey, systemPrompt, userPrompt) {
  if (provider === 'gemini') {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: [{ parts: [{ text: userPrompt }] }],
        generationConfig: { maxOutputTokens: 280, temperature: 0.72, responseMimeType: 'application/json' }
      })
    });
    if (!res.ok) {
      const bodyText = await res.text().catch(() => '');
      const err = new Error(`HTTP ${res.status}`);
      err.status = res.status;
      err.bodyText = bodyText;
      throw err;
    }
    const data = await res.json();
    return data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
  }

  // OpenAI-compatible providers: Groq, OpenRouter, OpenAI, xAI Grok, DeepSeek
  const pMeta = AI_PROVIDERS[provider];
  const url = pMeta?.endpoint || 'https://api.openai.com/v1/chat/completions';
  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${apiKey}`
  };
  if (provider === 'openrouter') {
    headers['HTTP-Referer'] = window.location.origin || 'https://localhost';
    headers['X-Title'] = 'Zombie Survival Sim';
  }
  // === GROQ_GPT_OSS_JSON_FIX === (gpt-oss spends tokens on reasoning; low effort + 700 max_tokens + json_object fixes empty replies!)
  const payload = {
    model,
    max_tokens: provider === 'groq' ? 700 : 320,
    temperature: 0.72,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt }
    ]
  };
  if (provider === 'groq') {
    payload.response_format = { type: 'json_object' };
    if (/gpt-oss/i.test(model)) {
      payload.reasoning_effort = 'low';
    }
  }
  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload)
  });
  if (!res.ok) {
    const bodyText = await res.text().catch(() => '');
    const err = new Error(`HTTP ${res.status}`);
    err.status = res.status;
    err.bodyText = bodyText;
    throw err;
  }
  const data = await res.json();
  const choice = data?.choices?.[0];
  const content = choice?.message?.content;
  return typeof content === 'string' ? content.trim() : '';
}

async function sendRateLimitedAIRequest(s, sCfg, bucket, systemPrompt, userPrompt, tagLabel) {
  const now = Date.now();
  bucket.lastSentMs = now;
  bucket.timestamps.push(now);
  aiCallCount++;
  updateAIStatusHUD();
  appendDebugLog(`SENT → ${s.name} [${sCfg.shortLabel}:${sCfg.model}] ${tagLabel}`, userPrompt.slice(0, 420));

  try {
    const raw = await callProviderOnce(sCfg.provider, sCfg.model, sCfg.apiKey, systemPrompt, userPrompt);
    bucket.consecutive429s = 0;
    bucket.pausedUntilMs = 0;
    updateAIStatusHUD();
    return { raw, model: sCfg.model };
  } catch (err) {
    if (err.status === 429) {
      bucket.consecutive429s++;
      const parsedMs = parseRetryDelayMs(err.bodyText);
      const backoffSec = [15, 30, 60][Math.min(bucket.consecutive429s - 1, 2)];
      const pauseMs = parsedMs > 0 ? Math.min(120000, parsedMs) : backoffSec * 1000;
      const pauseSec = Math.ceil(pauseMs / 1000);
      bucket.pausedUntilMs = Date.now() + pauseMs;
      appendDebugLog(`429 (${sCfg.shortLabel}) → pause ${pauseSec}s`, `${s.name} hit rate limit. ${sCfg.shortLabel} queue paused.`);
      updateAIStatusHUD();
      throw err;
    }

    // Fallback model ONLY on 404/503, tried at most ONCE!
    if (err.status === 404 || err.status === 503) {
      const fallbacks = AI_PROVIDERS[sCfg.provider]?.fallbackModels || [];
      const altModel = fallbacks.find((m) => m !== sCfg.model);
      if (altModel) {
        const now2 = Date.now();
        bucket.lastSentMs = now2;
        bucket.timestamps.push(now2);
        aiCallCount++;
        appendDebugLog(`SENT (fallback ${err.status}) → ${s.name} [${sCfg.shortLabel}:${altModel}]`, 'Trying alternate model once');
        const raw2 = await callProviderOnce(sCfg.provider, altModel, sCfg.apiKey, systemPrompt, userPrompt);
        bucket.consecutive429s = 0;
        updateAIStatusHUD();
        return { raw: raw2, model: altModel };
      }
    }
    throw err;
  }
}

function parseAIJsonReply(rawText) {
  if (!rawText) return null;
  const cleaned = rawText.replace(/```json|```/gi, '').trim();
  const match = cleaned.match(/\{[\s\S]*\}/);
  if (!match) return null;
  try {
    return JSON.parse(match[0]);
  } catch {
    return null;
  }
}

// === QUEUE ENQUEUE & DISPATCH (Per-Provider) ===
function enqueueSurvivorThink(s, worldState, urgent = false, reason = '') {
  if (!s || s.dead) return false;
  const sCfg = getSurvivorAIConfig(s.name);
  if (!sCfg.enabled) return false;

  const bucket = getProviderBucket(sCfg.provider);
  const now = Date.now();

  if (bucket.inFlight && bucket.activeSurvId === s.id) return true;
  const existingIdx = bucket.jobs.findIndex((item) => item.kind === 'think' && item.survivor.id === s.id);
  if (existingIdx >= 0) {
    if (urgent && !bucket.jobs[existingIdx].urgent) {
      const [item] = bucket.jobs.splice(existingIdx, 1);
      item.urgent = true;
      item.reason = reason;
      item.worldState = worldState;
      bucket.jobs.unshift(item);
      appendDebugLog(`QUEUED (urgent jump) → ${s.name} [${sCfg.shortLabel}]`, reason || 'interrupt');
    }
    return true;
  }

  if (urgent) {
    const lastInt = aiLastInterruptMsBySurvivor.get(s.id) || 0;
    if (now - lastInt < AI_INTERRUPT_COOLDOWN_MS) return false;
    aiLastInterruptMsBySurvivor.set(s.id, now);
  } else {
    const nextOk = aiNextCallMsBySurvivor.get(s.id) || 0;
    if (now < nextOk) return false;
  }

  const job = { kind: 'think', survivor: s, sCfg, urgent, worldState, reason };
  if (urgent) {
    const firstNormal = bucket.jobs.findIndex((x) => !x.urgent);
    if (firstNormal === -1) bucket.jobs.push(job);
    else bucket.jobs.splice(firstNormal, 0, job);
  } else {
    bucket.jobs.push(job);
  }
  appendDebugLog(`QUEUED → ${s.name} [${sCfg.shortLabel}]${urgent ? ' [URGENT]' : ''}`, `${reason || 'plan step'} (q:${bucket.jobs.length})`);
  return true;
}

function processAllProviderQueues(worldState) {
  const now = Date.now();
  for (const [, bucket] of providerQueues.entries()) {
    if (bucket.inFlight || bucket.jobs.length === 0) continue;
    if (getBucketWaitMs(bucket, now) > 0) continue;

    while (bucket.jobs.length > 0 && bucket.jobs[0].survivor.dead) {
      bucket.jobs.shift();
    }
    if (bucket.jobs.length === 0) continue;

    const job = bucket.jobs.shift();
    const s = job.survivor;
    const sCfg = getSurvivorAIConfig(s.name);
    if (!sCfg.enabled) continue;

    const cooldownMs = Math.max(6000, (sCfg.cooldownSec || AI_DEFAULT_COOLDOWN_SEC) * 1000);
    bucket.inFlight = true;
    bucket.activeSurvId = s.id;

    if (job.kind === 'think') {
      aiNextCallMsBySurvivor.set(s.id, now + cooldownMs);
      s.aiNeedsThink = false;
      const sysPrompt = buildSystemPrompt(s.name);
      const obs = buildObservationReport(s, worldState);
      const userPrompt = `${obs}\n\n${VERB_SCHEMA_HINT}`;
      s.lastActionError = '';
      const tag = job.reason ? `[INT: ${job.reason}]` : '[THINK]';

      sendRateLimitedAIRequest(s, sCfg, bucket, sysPrompt, userPrompt, tag)
        .then(({ raw, model }) => {
          if (s.dead) return;
          if (!raw || !raw.trim()) {
            appendDebugLog(`ERR ← empty reply (${s.name} [${sCfg.shortLabel}:${model}])`, 'Empty content returned — falling back to rule brain.');
            return;
          }
          appendDebugLog(`REPLY ← ${s.name} [${sCfg.shortLabel}:${model}]`, raw);
          const parsed = parseAIJsonReply(raw);
          if (!parsed) {
            s.lastActionError = 'Your previous reply was not valid JSON.';
            return;
          }
          if (parsed.thought) recordMemoryEvent(s, `Thought: ${String(parsed.thought).slice(0, 80)}`);
          if (parsed.plan && s.memory) s.memory.plan = String(parsed.plan).slice(0, 120);
          if (parsed.opinions && typeof parsed.opinions === 'object') {
            for (const [k, v] of Object.entries(parsed.opinions)) {
              setSurvivorOpinion(s, k, v);
            }
          }
          if (parsed.say && typeof parsed.say === 'string' && parsed.say.trim().toLowerCase() !== 'null') {
            deliverSpeech(s, parsed.say, false, null, (listener, reason) => interruptSurvivorAI(listener, reason));
          }
          if (Array.isArray(parsed.actions) && parsed.actions.length > 0) {
            s.actionQueue = parsed.actions.slice(0, 3);
          }
        })
        .catch((err) => {
          if (err?.status !== 429) {
            appendDebugLog(`ERR ← ${s.name} [${sCfg.shortLabel}]`, err?.message || 'Network error (using rule brain)');
          }
        })
        .finally(() => {
          bucket.inFlight = false;
          bucket.activeSurvId = -1;
        });
    } else if (job.kind === 'diary') {
      const dayNum = job.dayNum;
      const sysPrompt = buildSystemPrompt(s.name);
      const evList = (s.memory?.events || []).join(' | ') || 'Quiet day.';
      const keyHist = (s.memory?.keyEvents || []).slice(-4).join(' | ') || 'none';
      const userPrompt =
        `Day ${dayNum} has ended. Key history: ${keyHist}\nOlder memory: ${s.memory?.longTerm || ''}\nToday: ${evList}\n` +
        `Infected: ${s.infected ? 'YES' : 'no'}.\n` +
        `Reply ONLY JSON: {"summary":"1-2 sentence updated long-term memory","diary":"1-2 vivid personal diary sentences for Day ${dayNum}"}`;

      sendRateLimitedAIRequest(s, sCfg, bucket, sysPrompt, userPrompt, `[DIARY D${dayNum}]`)
        .then(({ raw, model }) => {
          if (!raw || !raw.trim()) {
            appendDebugLog(`ERR ← empty reply (${s.name} [${sCfg.shortLabel}:${model}] diary)`, 'Empty content — using fallback diary.');
            writeFallbackNightDiary(s, dayNum);
            return;
          }
          appendDebugLog(`DIARY ← ${s.name} [${sCfg.shortLabel}:${model}]`, raw);
          const parsed = parseAIJsonReply(raw);
          if (parsed && parsed.diary && s.memory) {
            if (parsed.summary) s.memory.longTerm = String(parsed.summary).slice(0, 380);
            addDiaryEntry(s, dayNum, parsed.diary);
            if (s.memory.events.length > 10) s.memory.events = s.memory.events.slice(-8);
          } else {
            writeFallbackNightDiary(s, dayNum);
          }
        })
        .catch(() => {
          writeFallbackNightDiary(s, dayNum);
        })
        .finally(() => {
          bucket.inFlight = false;
          bucket.activeSurvId = -1;
        });
    }
  }
}

// === INTERRUPT SYSTEM ===
function interruptSurvivorAI(s, reason) {
  if (!s || s.dead) return;
  recordMemoryEvent(s, `Interrupted: ${reason}`);
  s.aiInterruptedReason = reason;
  s.aiNeedsThink = true;
  if (s.action && s.action.type !== 'shoot' && s.action.type !== 'approach_verb') {
    clearSurvivorAction(s);
    s.actionQueue = [];
  }
}

onNoiseEmitted((noise) => {
  if (noise.radius < 22) return;
  for (const s of survivors) {
    if (s.dead) continue;
    if (noise.sourceId === s.id) continue;
    const d = Math.hypot(s.x - noise.x, s.z - noise.z);
    if (d <= 30 && d > 1.5) {
      interruptSurvivorAI(s, `heard ${noise.label} (${Math.round(d)}m away)`);
    }
  }
});

// === REFLEX LAYER ===
function applyReflexIfWaiting(s) {
  if (!s || s.dead) return false;
  const near = findNearestZombie(s.x, s.z, 2.3, true);
  if (!near) return false;
  const z = near.zombie;
  if (s.shootCooldown <= 0 && s.jamTimer <= 0) {
    s.action = { type: 'shoot', target: z };
    s.path = [];
    s.pathIndex = 0;
    return true;
  }
  const dx = s.x - z.x;
  const dz = s.z - z.z;
  const len = Math.max(0.1, Math.hypot(dx, dz));
  const bx = s.x + (dx / len) * 2.5;
  const bz = s.z + (dz / len) * 2.5;
  const bt = worldToTile(bx, bz);
  if (isWalkable(bt.tx, bt.tz, false)) {
    s.action = { type: 'hide', target: { tx: bt.tx, tz: bt.tz, buildingId: -1 } };
    s.path = [{ tx: bt.tx, tz: bt.tz }];
    s.pathIndex = 0;
    return true;
  }
  return false;
}

// === NIGHTLY MEMORY SUMMARIZATION & DIARY ENTRY (1 AI survivor per night, rotating!) ===
async function summarizeNightAllSurvivors(dayNum) {
  const cfg = getAISettings();
  const useAI = cfg.enabled && hasAnySavedAIKey(cfg);
  const alive = survivors.filter((s) => !s.dead && s.memory);
  if (!alive.length) return;

  const chosen = useAI ? alive[nightDiaryCursor++ % alive.length] : null;
  for (const s of alive) {
    if (chosen && s.id === chosen.id) {
      const sCfg = getSurvivorAIConfig(s.name);
      if (sCfg.enabled) {
        const bucket = getProviderBucket(sCfg.provider);
        bucket.jobs.push({ kind: 'diary', survivor: s, sCfg, urgent: false, dayNum, reason: `Day ${dayNum} diary` });
        appendDebugLog(`QUEUED → ${s.name} [${sCfg.shortLabel}] [DIARY D${dayNum}]`, `1 AI diary per night`);
        continue;
      }
    }
    writeFallbackNightDiary(s, dayNum);
  }
}

// === PERIODIC AI TICK ===
function tickAIBrain(_dt, worldState) {
  updateAIStatusHUD();
  const cfg = getAISettings();
  const aiActive = cfg.enabled && hasAnySavedAIKey(cfg);

  for (const s of survivors) {
    if (s.dead) continue;

    const closeVisZ = findNearestZombie(s.x, s.z, 8, true);
    if (closeVisZ && !s.sawCloseZombie) {
      s.sawCloseZombie = true;
      if (aiActive) interruptSurvivorAI(s, `zombie spotted ${Math.round(closeVisZ.dist)}m away!`);
    } else if (!closeVisZ) {
      s.sawCloseZombie = false;
    }
    if (s.health < 30 && !s.lowHpInterrupted) {
      s.lowHpInterrupted = true;
      if (aiActive) interruptSurvivorAI(s, `critically wounded (${Math.round(s.health)} HP)!`);
    } else if (s.health >= 40) {
      s.lowHpInterrupted = false;
    }

    if (isSurvivorWaitingOnAI(s.id)) {
      applyReflexIfWaiting(s);
      continue;
    }

    if (!s.action && s.actionQueue && s.actionQueue.length > 0) {
      while (s.actionQueue.length > 0 && !s.action) {
        const nextVerb = s.actionQueue.shift();
        const res = executeVerbAction(s, nextVerb, worldState, (listener, reason) => interruptSurvivorAI(listener, reason));
        if (res.status === 'invalid') {
          s.lastActionError = `${nextVerb.verb}: ${res.reason}`;
          recordMemoryEvent(s, `Failed ${nextVerb.verb}: ${res.reason}`);
        } else if (res.status === 'action' && res.action) {
          const ok = assignActionPath(s, res.action);
          if (!ok) {
            s.lastActionError = `${nextVerb.verb}: no valid path`;
          }
        }
      }
      continue;
    }

    if (aiActive && (!s.action || s.aiNeedsThink) && (!s.actionQueue || s.actionQueue.length === 0)) {
      const isUrgent = Boolean(s.aiInterruptedReason);
      const reason = s.aiInterruptedReason || '';
      if (enqueueSurvivorThink(s, worldState, isUrgent, reason)) {
        s.aiInterruptedReason = '';
      }
    }
  }

  if (aiActive) {
    processAllProviderQueues(worldState);
  }
}

// ==================================================
// GRUDGE-AWARE & DEHYDRATION-SAFE RULE FALLBACK
// ==================================================
function findDamagedStructure() {
  let best = null;
  let lowest = 0.78;
  for (const st of structures) {
    if (st.hp > 0 && st.hp / st.maxHp < lowest) {
      lowest = st.hp / st.maxHp;
      best = st;
    }
  }
  return best;
}

function findNextBlueprintToBuild() {
  for (const bp of baseBlueprints) {
    const existing = structures.find((st) => st.hp > 0 && st.tx === bp.tx && st.tz === bp.tz && st.type === bp.structureType);
    if (existing) continue;
    if ((bp.structureType === 'watchtower' || bp.structureType === 'farm') && !baseWorkbench) continue;
    return bp;
  }
  return null;
}

function findUpgradeableStructure(s) {
  for (const st of structures) {
    if (st.hp <= 0 || st.tier >= st.maxTier) continue;
    if (st.type === 'wall' && st.tier === 1) {
      const cost = { scrap: 2, nails: 1 };
      if (hasResources(s, cost)) return { st, cost };
    } else if (st.type === 'wall' && st.tier === 2) {
      const cost = { concrete: 2, scrap: 1 };
      if (hasResources(s, cost)) return { st, cost };
    } else if (st.type === 'watchtower' && st.tier === 1) {
      const cost = { scrap: 2, nails: 2 };
      if (hasResources(s, cost)) return { st, cost };
    } else if (st.type === 'gate' && st.tier === 1) {
      const cost = { scrap: 2, nails: 1 };
      if (hasResources(s, cost)) return { st, cost };
    }
  }
  return null;
}

function findNextSafeRoadTarget() {
  if (!homeBase) return null;
  const targets = ['police', 'grocery', 'hardware', 'pharmacy'];
  for (const bType of targets) {
    const b = buildings.find((x) => x.type === bType);
    if (b && !securedRoutes.has(`${homeBase.id}->${b.id}`)) {
      return b;
    }
  }
  return null;
}

function chooseRuleAction(survivor, worldState) {
  const { hour } = worldState;
  const isNight = hour >= 20 || hour < 5.5;
  const isDusk = hour >= 17.5 || hour < 5.5;
  const inv = survivor.inventory;
  const inBase = isSurvivorInSafeBase(survivor);

  // 0a. CRITICAL SURVIVAL OVERRIDE FOR ALL SURVIVORS (Fixes mass dehydration bug!)
  if (survivor.thirst < 36) {
    if (inv.water > 0) return { type: 'drink', target: { item: 'water' } };
    if (baseStash.water > 0 && baseCrateTile && homeBase) {
      return { type: 'goto', target: { tx: baseCrateTile.tx, tz: baseCrateTile.tz, buildingId: homeBase.id, takeStash: 'water', label: 'Base Crate (water)' } };
    }
    const wItem = findNearestSupply(survivor, ['water'], ['grocery', 'mall', 'farmhouse', 'house']);
    if (wItem) return { type: 'loot', target: wItem };
    // Unlimited fallback: walk to Edgewater Farm Water Pump!
    const pAdj = getAdjacentWalkableTile(farmWaterPumpTile.tx, farmWaterPumpTile.tz, worldToTile(survivor.x, survivor.z).tx, worldToTile(survivor.x, survivor.z).tz, false);
    if (pAdj) return { type: 'drink_pump', target: { tx: pAdj.tx, tz: pAdj.tz, buildingId: -1 } };
  }
  if (survivor.hunger < 30) {
    if (inv.food > 0) return { type: 'eat', target: { item: 'food' } };
    if (baseStash.food > 0 && baseCrateTile && homeBase) {
      return { type: 'goto', target: { tx: baseCrateTile.tx, tz: baseCrateTile.tz, buildingId: homeBase.id, takeStash: 'food', label: 'Base Crate (food)' } };
    }
    const fItem = findNearestSupply(survivor, ['food'], ['grocery', 'farmhouse', 'mall', 'house']);
    if (fItem) return { type: 'loot', target: fItem };
  }

  // 0b. Infected -> take antibiotics or seek them (ONLY after hydration is safe!)
  if (survivor.infected) {
    if ((inv.antibiotics || 0) > 0) return { type: 'eat', target: { item: 'antibiotics' } };
    const ab = findNearestSupply(survivor, ['antibiotics'], ['hospital']);
    if (ab) return { type: 'loot', target: ab };
  }

  // 1. Combat threat
  const watchBonus = inBase ? getWatchtowerVisionBonus() : Math.floor(getWatchtowerVisionBonus() * 0.5);
  const combatRange = getCombatRange(survivor, watchBonus);
  const threat = findNearestZombie(survivor.x, survivor.z, Math.max(combatRange, 8), true);

  if (isNight && !inBase && inv.flare > 0 && survivor.flareCooldown <= 0 && activeFlares.length < 2) {
    if ((threat && threat.dist < 10) || survivor.battery <= 8) {
      const dest = homeBase ? pick(homeBase.interiorTiles) : { tx: 33, tz: 124 };
      return { type: 'hide', target: { tx: dest.tx, tz: dest.tz, buildingId: homeBase ? homeBase.id : -1, dropFlare: true } };
    }
  }

  if (threat) {
    const bestW = getBestAvailableWeapon(survivor, threat.dist);
    if (isGunWeapon(bestW) || threat.dist <= 4.5) return { type: 'shoot', target: threat.zombie };
    if (threat.dist < 7 && homeBase) {
      const dest = pick(homeBase.interiorTiles);
      return { type: 'hide', target: { tx: dest.tx, tz: dest.tz, buildingId: homeBase.id } };
    }
  }

  if (homeBase && inBase) {
    const intruder = findZombieInsideBuilding(homeBase.id);
    if (intruder) {
      if (hasLineOfSight(survivor.x, survivor.z, intruder.x, intruder.z, false)) return { type: 'shoot', target: intruder };
      const it = worldToTile(intruder.x, intruder.z);
      return { type: 'goto', target: { tx: it.tx, tz: it.tz, buildingId: homeBase.id, label: 'defend the base' } };
    }
  }

  if (survivor.role === 'defender' && homeBase && survivor.ammo > 4 && survivor.health > 45) {
    const attacker = findZombieAttackingBase();
    if (attacker && attacker.targetBarricade) {
      const dr = attacker.targetBarricade;
      if (hasLineOfSight(survivor.x, survivor.z, attacker.x, attacker.z, false)) return { type: 'shoot', target: attacker };
      const doorAdj = getAdjacentWalkableTile(dr.tx, dr.tz, worldToTile(survivor.x, survivor.z).tx, worldToTile(survivor.x, survivor.z).tz, false);
      if (doorAdj) return { type: 'goto', target: { tx: doorAdj.tx, tz: doorAdj.tz, buildingId: homeBase.id, label: 'defend perimeter' } };
    }
  }

  // 2. Self-care
  if (survivor.health < 74 && inv.medkit > 0) return { type: 'eat', target: { item: 'medkit' } };
  if (survivor.health < 80 && (inv.bandage || 0) > 0) return { type: 'eat', target: { item: 'bandage' } };
  if (survivor.pendingEquipArmorTier > survivor.armorTier) {
    return { type: 'equip', target: { item: `armor_t${survivor.pendingEquipArmorTier}`, tier: survivor.pendingEquipArmorTier } };
  }
  if (survivor.thirst < 58 && inv.water > 0) return { type: 'drink', target: { item: 'water' } };
  if (survivor.hunger < 58 && inv.food > 0) return { type: 'eat', target: { item: 'food' } };

  // 2b. Grudge-aware medic healing: REFUSES to heal anyone the medic holds a grudge or fear against!
  if (survivor.role === 'medic' && inv.medkit > 0) {
    const patient = findTeammateNeedingHeal(survivor);
    if (patient && !hasGrudgeAgainst(survivor, patient.name)) {
      const pt = worldToTile(patient.x, patient.z);
      return { type: 'goto', target: { tx: pt.tx, tz: pt.tz, buildingId: homeBase ? homeBase.id : -1, healTargetId: patient.id, label: patient.name } };
    }
  }

  if (baseWorkbench && baseWorkbench.hp > 0) {
    if (inv.tools > 0 && survivor.weaponLevel < 3) {
      return { type: 'craft', target: { item: 'weapon', tx: baseWorkbench.tx, tz: baseWorkbench.tz, buildingId: homeBase.id } };
    }
    const wantTier = survivor.armorTier < 3 ? survivor.armorTier + 1 : 0;
    if (wantTier > 0 && (!isNight || inBase)) {
      const recipe = ARMOR_TIERS[wantTier];
      if (hasResources(survivor, recipe.cost)) {
        return { type: 'craft', target: { item: `armor_t${wantTier}`, tier: wantTier, tx: baseWorkbench.tx, tz: baseWorkbench.tz, buildingId: homeBase.id } };
      }
    }
  }

  if (!homeBase) {
    const starter = buildings.find((b) => b.name === STARTER_BASE_NAME) || buildings[0];
    const dest = pick(starter.interiorTiles);
    return { type: 'goto', target: { tx: dest.tx, tz: dest.tz, buildingId: starter.id, claimBase: true, label: starter.name } };
  }

  const stashNeed = survivorNeedsFromBaseStash(survivor);
  if (stashNeed && baseCrateTile && (inBase || isDusk || survivor.hunger < 45 || survivor.thirst < 45 || survivor.health < 60)) {
    return { type: 'goto', target: { tx: baseCrateTile.tx, tz: baseCrateTile.tz, buildingId: homeBase.id, takeStash: stashNeed, label: 'Base Crate' } };
  }

  if (isNight || survivor.energy < 26) {
    if (!inBase) {
      const dest = pick(homeBase.interiorTiles);
      return { type: 'goto', target: { tx: dest.tx, tz: dest.tz, buildingId: homeBase.id, label: homeBase.name } };
    }
    if (survivorHasSurplusForBase(survivor) && baseCrateTile) {
      return { type: 'goto', target: { tx: baseCrateTile.tx, tz: baseCrateTile.tz, buildingId: homeBase.id, depositStash: true, label: 'Base Crate' } };
    }
    if (survivor.sleepCooldown <= 0 && !findZombieInsideBuilding(homeBase.id)) {
      const bed = findBestAvailableBed(survivor);
      if (bed) return { type: 'sleep', target: bed };
    }
    const dest = pick(homeBase.interiorTiles);
    return { type: 'hide', target: { tx: dest.tx, tz: dest.tz, buildingId: homeBase.id } };
  }

  const damaged = findDamagedStructure();
  if (damaged && (survivor.role === 'builder' || inBase) && hasResources(survivor, { wood: 1 })) {
    return { type: 'repair', target: { structureId: damaged.id, buildingId: homeBase.id } };
  }

  const nextBp = findNextBlueprintToBuild();
  if (nextBp && (survivor.role === 'builder' || nextBp.structureType === 'workbench' || inBase)) {
    if (hasResources(survivor, nextBp.cost)) return { type: 'build', target: { ...nextBp } };
  }
  const upg = findUpgradeableStructure(survivor);
  if (upg && (survivor.role === 'builder' || inBase)) {
    return { type: 'upgrade', target: { structureId: upg.st.id, cost: upg.cost, buildingId: homeBase.id } };
  }
  const nextRoadDest = findNextSafeRoadTarget();
  if (nextRoadDest && baseWorkbench && (survivor.role === 'builder' || dayCount >= 2)) {
    const roadCost = { wood: 2, scrap: 1 };
    if (hasResources(survivor, roadCost)) {
      const dr = homeBase.doors[0] || homeBase.centerTile;
      return { type: 'secureRoad', target: { fromId: homeBase.id, toId: nextRoadDest.id, tx: dr.tx, tz: dr.tz, buildingId: homeBase.id, cost: roadCost } };
    }
  }

  if (survivor.role === 'defender' && POLICE_ARMOURY_DOOR && POLICE_ARMOURY_DOOR.locked && !isDusk && survivor.health > 70) {
    return { type: 'break_in', target: POLICE_ARMOURY_DOOR };
  }

  if (isDusk && !inBase) {
    const dest = baseCrateTile && survivorHasSurplusForBase(survivor)
      ? { tx: baseCrateTile.tx, tz: baseCrateTile.tz, buildingId: homeBase.id, depositStash: true, label: 'Base Crate' }
      : { ...pick(homeBase.interiorTiles), buildingId: homeBase.id, label: homeBase.name };
    return { type: 'goto', target: dest };
  }

  const carryCount = getInventoryCount(survivor);
  if (carryCount >= survivor.capacity && survivorHasSurplusForBase(survivor) && baseCrateTile) {
    return { type: 'goto', target: { tx: baseCrateTile.tx, tz: baseCrateTile.tz, buildingId: homeBase.id, depositStash: true, label: 'Base Crate' } };
  }

  if (!survivor.hasBackpack) {
    const bp = findNearestSupply(survivor, ['backpack'], ['house', 'mall', 'hotel']);
    if (bp) return { type: 'loot', target: bp };
  }

  if (carryCount < survivor.capacity) {
    // Everyone keeps at least 1 water & 1 food in mind when scavenging!
    if (inv.water === 0 && baseStash.water < 3) {
      const wPick = findNearestSupply(survivor, ['water'], ['grocery', 'farmhouse', 'mall', 'house']);
      if (wPick) return { type: 'loot', target: wPick };
    }
    if (survivor.role === 'builder' && nextBp) {
      const missMat = getMissingMaterial(survivor, nextBp.cost);
      if (missMat) {
        const matItem = findNearestSupply(survivor, [missMat], ['hardware', 'barn', 'gas']);
        if (matItem) return { type: 'gather', target: { material: missMat, item: matItem, buildingId: matItem.buildingId } };
      }
    }

    let desired = [];
    let preferBuildings = [];
    if (survivor.role === 'defender') {
      preferBuildings = dayCount >= 3 ? ['army_armoury', 'police', 'gas'] : ['police', 'gas', 'house'];
      desired = ['pistol', 'vest', 'ammo_pistol', 'shotgun', 'rifle', 'ammo_shotgun', 'ammo_rifle', 'mil_armor', 'grenade', 'water', 'food', 'tools', 'scrap'];
    } else if (survivor.role === 'medic') {
      preferBuildings = ['pharmacy', 'grocery', 'hospital', 'farmhouse'];
      if ((inv.antibiotics || 0) === 0 && dayCount >= 2) desired.push('antibiotics');
      if (inv.medkit < 2) desired.push('medkit', 'bandage');
      if (inv.food < 2 || baseStash.food < 5) desired.push('food');
      if (inv.water < 2 || baseStash.water < 5) desired.push('water');
      if (desired.length === 0) desired = ['food', 'water', 'medkit', 'antibiotics', 'cloth'];
    } else {
      preferBuildings = ['hardware', 'barn', 'house', 'gas'];
      desired = ['wood', 'nails', 'scrap', 'concrete', 'tyres', 'water', 'food', 'axe', 'tools'];
    }

    let pickItem = findNearestSupply(survivor, desired, preferBuildings);
    if (!pickItem) {
      pickItem = findNearestSupply(survivor, ['water', 'food', 'wood', 'scrap', 'nails', 'concrete', 'cloth', 'tyres', 'pistol', 'ammo_pistol', 'medkit', 'bat'], preferBuildings);
    }
    if (pickItem) {
      if (MATERIAL_KEYS.includes(pickItem.type)) {
        return { type: 'gather', target: { material: pickItem.type, item: pickItem, buildingId: pickItem.buildingId } };
      }
      return { type: 'loot', target: pickItem };
    }
  }

  const dest = pick(homeBase.interiorTiles);
  return { type: 'goto', target: { tx: dest.tx, tz: dest.tz, buildingId: homeBase.id, label: homeBase.name } };
}

function chooseAction(survivor, worldState) {
  const sCfg = getSurvivorAIConfig(survivor.name);
  if (sCfg.enabled) {
    if (survivor.actionQueue && survivor.actionQueue.length > 0) {
      const nextVerb = survivor.actionQueue.shift();
      const res = executeVerbAction(survivor, nextVerb, worldState, (listener, reason) => interruptSurvivorAI(listener, reason));
      if (res.status === 'action' && res.action) return res.action;
      if (res.status === 'invalid') survivor.lastActionError = `${nextVerb.verb}: ${res.reason}`;
    }
    enqueueSurvivorThink(survivor, worldState, false, 'finished action');
  }
  return chooseRuleAction(survivor, worldState);
}

function clearSurvivorAction(s) {
  if (s.action && s.action.type === 'loot' && s.action.target && s.action.target.reservedBy === s.id) {
    s.action.target.reservedBy = -1;
  }
  if (s.action && s.action.type === 'gather' && s.action.target && s.action.target.item && s.action.target.item.reservedBy === s.id) {
    s.action.target.item.reservedBy = -1;
  }
  if (s.sleepingBed) {
    s.sleepingBed.occupantId = -1;
    s.sleepingBed = null;
  }
  s.action = null;
  s.targetBuildingId = -1;
  s.path = [];
  s.pathIndex = 0;
  s.workTimer = 0;
}

function assignActionPath(s, act) {
  if (!act) return false;
  if (act.type === 'hide' && act.target.dropFlare && s.inventory.flare > 0) {
    s.inventory.flare--;
    s.flareCooldown = 30;
    throwFlare(s.x, s.z, s.name);
  }

  const cur = worldToTile(s.x, s.z);
  let goal = null;

  if (act.type === 'goto' || act.type === 'hide' || act.type === 'secureRoad' || act.type === 'approach_verb' || act.type === 'drink_pump') {
    goal = { tx: act.target.tx, tz: act.target.tz };
  } else if (act.type === 'loot') {
    act.target.reservedBy = s.id;
    goal = isWalkable(act.target.tx, act.target.tz, false)
      ? { tx: act.target.tx, tz: act.target.tz }
      : getAdjacentWalkableTile(act.target.tx, act.target.tz, cur.tx, cur.tz, false);
  } else if (act.type === 'gather') {
    const itm = act.target.item;
    itm.reservedBy = s.id;
    goal = isWalkable(itm.tx, itm.tz, false)
      ? { tx: itm.tx, tz: itm.tz }
      : getAdjacentWalkableTile(itm.tx, itm.tz, cur.tx, cur.tz, false);
  } else if (act.type === 'sleep') {
    goal = getAdjacentWalkableTile(act.target.tx, act.target.tz, cur.tx, cur.tz, false);
  } else if (act.type === 'break_in') {
    goal = getAdjacentWalkableTile(act.target.tx, act.target.tz, cur.tx, cur.tz, false);
  } else if (act.type === 'barricade') {
    const obj = act.target.obj;
    goal = act.target.kind === 'door'
      ? { tx: obj.tx, tz: obj.tz }
      : getAdjacentWalkableTile(obj.tx, obj.tz, cur.tx, cur.tz, false);
  } else if (act.type === 'build' || act.type === 'craft') {
    goal = getAdjacentWalkableTile(act.target.tx, act.target.tz, cur.tx, cur.tz, false) || { tx: act.target.tx, tz: act.target.tz };
  } else if (act.type === 'repair' || (act.type === 'upgrade' && act.target.structureId !== undefined)) {
    const st = structures[act.target.structureId];
    if (!st || st.hp <= 0) return false;
    goal = getAdjacentWalkableTile(st.tx, st.tz, cur.tx, cur.tz, false) || { tx: st.tx, tz: st.tz };
  } else if (act.type === 'upgrade' && act.target.kind === 'base') {
    goal = pick(act.target.building.interiorTiles);
  } else {
    s.action = act;
    s.path = [];
    s.pathIndex = 0;
    s.workTimer = act.type === 'shoot' ? 0 : 0.55;
    return true;
  }

  if (!goal) return false;
  const path = findPath(cur.tx, cur.tz, goal.tx, goal.tz, false);
  if (!path) {
    if (act.type === 'loot') act.target.reservedBy = -1;
    if (act.type === 'gather' && act.target.item) act.target.item.reservedBy = -1;
    return false;
  }
  s.action = act;
  s.targetBuildingId = act.target && act.target.buildingId !== undefined ? act.target.buildingId : -1;
  s.path = path;
  s.pathIndex = 0;
  s.workTimer = 0;
  return true;
}

export {
  assignActionPath, chooseAction, chooseRuleAction, clearSurvivorAction,
  interruptSurvivorAI, summarizeNightAllSurvivors, tickAIBrain, updateAIStatusHUD
};
