import {
  AI_DEFAULT_COOLDOWN_SEC, AI_INTERRUPT_COOLDOWN_MS, AI_MAX_CALLS_PER_MIN, AI_MIN_GAP_MS,
  DEBUG_MODE, FALLBACK_AI_MODELS, SURVIVOR_AI_MODELS, pick, worldToTile
} from './config.js';
import { POLICE_ARMOURY_DOOR, STARTER_BASE_NAME, buildings } from './world.js';
import { MATERIAL_KEYS } from './supplies.js';
import { ARMOR_TIERS, activeFlares, baseBlueprints, baseCrateTile, baseStash, baseWorkbench, findPath, getAdjacentWalkableTile, getMissingMaterial, getWatchtowerVisionBonus, hasLineOfSight, hasResources, homeBase, isWalkable, securedRoutes, structures, throwFlare } from './base.js';
import { findBestAvailableBed, findNearestSupply, findNearestZombie, findTeammateNeedingHeal, findZombieAttackingBase, findZombieInsideBuilding, getInventoryCount, isSurvivorInSafeBase, survivorHasSurplusForBase, survivorNeedsFromBaseStash, survivors } from './survivors.js';
import { getBestAvailableWeapon, getCombatRange, isGunWeapon } from './weapons.js';
import { dayCount } from './environment.js';
import { getAISettings, logEvent } from './ui.js';
import { buildObservationReport } from './observe.js';
import { deliverSpeech, executeVerbAction } from './actions.js';
import { addDiaryEntry, recordMemoryEvent, setSurvivorOpinion, writeFallbackNightDiary } from './memory.js';
import { onNoiseEmitted } from './noise.js';

// === AI_BRAIN_CORE ===
// NEUTRAL SYSTEM PROMPT (exact same template for every survivor — no personality injected!)
function buildSystemPrompt(name) {
  return (
    `You are ${name}, a survivor in a zombie outbreak in a small town. ` +
    `You control only ${name}. You decide what to do based on what you see, what you remember, and what you want. ` +
    `Reply only with the JSON format described. ` +
    `Bitten people turn into zombies in about one day unless they take antibiotics. ` +
    `Don't re-search looted places. Push toward goals: food, water, the police station (pistols), building walls, and later the army base for rifles.`
  );
}

const VERB_SCHEMA_HINT =
  `VERBS: move_to(place|survivor|x,z), say(text,to?), shout(text), pick_up(item), drop(item), give(item,to), ` +
  `steal(item,from), use(item), eat, drink, heal(self|name), equip(item), craft(item), build(type), repair, ` +
  `barricade, attack(target), shoot(target), flee(where), hide(where), sleep, follow(survivor), trade(offer,with), ` +
  `search(building), break_in(door), inspect(survivor), set_plan(text), write_diary(text), set_opinion(survivor,text,mood), wait.\n` +
  `Reply ONLY strict JSON (max 3 actions): ` +
  `{"thought":"short","say":"speech or null","actions":[{"verb":"...","args":{}}],"plan":"short","opinions":{"Name":{"text":"...","mood":"trust|grudge|fear|neutral"}}}`;

// === AI_RATE_LIMITER ===
// Global FIFO/priority queue: max 1 call in flight, >= AI_MIN_GAP_MS (6s) between calls, <= AI_MAX_CALLS_PER_MIN (8/60s).
// On HTTP 429: NO instant retry; parses retryDelay (e.g. "37s") or backs off 15s -> 30s -> 60s and pauses WHOLE queue.
// Model fallback ONLY on 404/503, at most once per think.
let aiCallCount = 0;
let aiQueueInFlight = false;
let aiActiveSurvivorId = -1;
let aiLastSentMs = 0;
let aiQueuePausedUntilMs = 0;
let consecutive429s = 0;
let nightDiaryCursor = 0;

const aiQueue = []; // { kind: 'think'|'diary', survivor, urgent, worldState?, dayNum?, reason? }
const aiCallTimestamps = []; // rolling 60s window of Date.now() send times
const aiNextCallMsBySurvivor = new Map();
const aiLastInterruptMsBySurvivor = new Map();

function pruneRollingWindow(now) {
  while (aiCallTimestamps.length > 0 && now - aiCallTimestamps[0] >= 60000) {
    aiCallTimestamps.shift();
  }
}

function getQueueWaitMs(now) {
  pruneRollingWindow(now);
  let waitMs = 0;
  if (aiQueuePausedUntilMs > now) {
    waitMs = Math.max(waitMs, aiQueuePausedUntilMs - now);
  }
  const gapEnd = aiLastSentMs + AI_MIN_GAP_MS;
  if (gapEnd > now) {
    waitMs = Math.max(waitMs, gapEnd - now);
  }
  if (aiCallTimestamps.length >= AI_MAX_CALLS_PER_MIN) {
    const capEnd = aiCallTimestamps[0] + 60000;
    if (capEnd > now) waitMs = Math.max(waitMs, capEnd - now);
  }
  return waitMs;
}

function updateAIStatusHUD() {
  const cfg = getAISettings();
  const hasKey = cfg.apiKey.length >= 8;
  const pill = document.getElementById('ai-status-hud');
  if (!pill) return;

  if (!hasKey || !cfg.enabled) {
    pill.textContent = hasKey ? `AI OFF (paused) · ${aiCallCount}` : `AI OFF (no key) · ${aiCallCount}`;
    pill.className = 'ai-hud off';
    return;
  }

  const now = Date.now();
  const pauseRemSec = aiQueuePausedUntilMs > now ? Math.ceil((aiQueuePausedUntilMs - now) / 1000) : 0;
  if (pauseRemSec > 0) {
    pill.textContent = `AI ON · cooling ${pauseRemSec}s`;
    pill.className = 'ai-hud warn';
  } else {
    const capWait = getQueueWaitMs(now);
    if (capWait > 2000 && aiQueue.length > 0) {
      pill.textContent = `AI ON · cooling ${Math.ceil(capWait / 1000)}s`;
      pill.className = 'ai-hud on';
    } else {
      pill.textContent = `AI ON · ${aiCallCount}`;
      pill.className = 'ai-hud on';
    }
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
  // Check JSON google.rpc.RetryInfo -> retryDelay (e.g. "37s" or "37.4s")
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
  } catch { /* fallback to regex */ }
  const rx = errBodyText.match(/retryDelay["']?\s*:\s*["']?([\d.]+)s/i);
  if (rx) return Math.ceil(parseFloat(rx[1]) * 1000);
  return 0;
}

// === PROVIDER ADAPTER (Easy to plug Claude, Grok, OpenAI, OpenRouter, or Gemini per survivor!) ===
async function callProviderOnce(provider, model, apiKey, systemPrompt, userPrompt) {
  if (provider === 'gemini') {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: [{ parts: [{ text: userPrompt }] }],
        generationConfig: { maxOutputTokens: 260, temperature: 0.65, responseMimeType: 'application/json' }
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

  // OpenAI / OpenRouter compatible chat completions adapter
  const url = provider === 'openrouter'
    ? 'https://openrouter.ai/api/v1/chat/completions'
    : 'https://api.openai.com/v1/chat/completions';
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model,
      max_tokens: 260,
      temperature: 0.65,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt }
      ]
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
  return data?.choices?.[0]?.message?.content || '';
}

function getModelForSurvivor(s, cfg) {
  if (cfg.provider === 'gemini') {
    return cfg.model || SURVIVOR_AI_MODELS[s.name] || 'gemini-flash-lite-latest';
  }
  return cfg.model || 'gpt-4o-mini';
}

// Single-shot send with model fallback ONLY on 404/503 (at most once) and ZERO instant retry on 429!
async function sendRateLimitedAIRequest(s, systemPrompt, userPrompt, cfg, tagLabel) {
  const primaryModel = getModelForSurvivor(s, cfg);
  const now = Date.now();
  aiLastSentMs = now;
  aiCallTimestamps.push(now);
  aiCallCount++;
  updateAIStatusHUD();
  appendDebugLog(`SENT → ${s.name} (${primaryModel}) ${tagLabel}`, userPrompt.slice(0, 420));

  try {
    const raw = await callProviderOnce(cfg.provider, primaryModel, cfg.apiKey, systemPrompt, userPrompt);
    consecutive429s = 0;
    aiQueuePausedUntilMs = 0;
    updateAIStatusHUD();
    return { raw, model: primaryModel };
  } catch (err) {
    if (err.status === 429) {
      // NO instant retry! Parse retryDelay if present, else 15s -> 30s -> 60s (max) and pause WHOLE queue!
      consecutive429s++;
      const parsedMs = parseRetryDelayMs(err.bodyText);
      const backoffSec = [15, 30, 60][Math.min(consecutive429s - 1, 2)];
      const pauseMs = parsedMs > 0 ? Math.min(120000, parsedMs) : backoffSec * 1000;
      const pauseSec = Math.ceil(pauseMs / 1000);
      aiQueuePausedUntilMs = Date.now() + pauseMs;
      appendDebugLog(`429 → pause ${pauseSec}s`, `${s.name} hit rate limit${parsedMs > 0 ? ' (from RetryInfo)' : ' (backoff)'}. Whole queue paused.`);
      updateAIStatusHUD();
      throw err;
    }

    // Fallback model ONLY on 404 (model missing) or 503 (model overloaded), tried at most ONCE!
    if ((err.status === 404 || err.status === 503) && cfg.provider === 'gemini') {
      const altModel = FALLBACK_AI_MODELS.find((m) => m !== primaryModel);
      if (altModel) {
        const now2 = Date.now();
        aiLastSentMs = now2;
        aiCallTimestamps.push(now2);
        aiCallCount++;
        appendDebugLog(`SENT (fallback ${err.status}) → ${s.name} (${altModel})`, 'Trying alternate model once');
        const raw2 = await callProviderOnce(cfg.provider, altModel, cfg.apiKey, systemPrompt, userPrompt);
        consecutive429s = 0;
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

// === QUEUE ENQUEUE & DISPATCH ===
function enqueueSurvivorThink(s, worldState, urgent = false, reason = '') {
  const cfg = getAISettings();
  if (!cfg.enabled || cfg.apiKey.length < 8 || !s || s.dead) return false;
  const now = Date.now();

  // Deduplicate if already active or queued
  if (aiQueueInFlight && aiActiveSurvivorId === s.id) return true;
  const existingIdx = aiQueue.findIndex((item) => item.kind === 'think' && item.survivor.id === s.id);
  if (existingIdx >= 0) {
    if (urgent && !aiQueue[existingIdx].urgent) {
      const [item] = aiQueue.splice(existingIdx, 1);
      item.urgent = true;
      item.reason = reason;
      item.worldState = worldState;
      aiQueue.unshift(item);
      appendDebugLog(`QUEUED (urgent jump) → ${s.name}`, reason || 'interrupt');
    }
    return true;
  }

  // Per-survivor cooldown: default 20s; interrupts max 1 per 10s
  if (urgent) {
    const lastInt = aiLastInterruptMsBySurvivor.get(s.id) || 0;
    if (now - lastInt < AI_INTERRUPT_COOLDOWN_MS) return false;
    aiLastInterruptMsBySurvivor.set(s.id, now);
  } else {
    const nextOk = aiNextCallMsBySurvivor.get(s.id) || 0;
    if (now < nextOk) return false;
  }

  const job = { kind: 'think', survivor: s, urgent, worldState, reason };
  if (urgent) {
    // Jump ahead of non-urgent jobs in queue (still obeys global 6s gap & 8/min cap!)
    const firstNormal = aiQueue.findIndex((x) => !x.urgent);
    if (firstNormal === -1) aiQueue.push(job);
    else aiQueue.splice(firstNormal, 0, job);
  } else {
    aiQueue.push(job);
  }
  appendDebugLog(`QUEUED → ${s.name}${urgent ? ' [URGENT]' : ''}`, `${reason || 'plan step'} (queue size: ${aiQueue.length})`);
  return true;
}

function processGlobalAIQueue(worldState) {
  const cfg = getAISettings();
  if (!cfg.enabled || cfg.apiKey.length < 8) return;
  if (aiQueueInFlight || aiQueue.length === 0) return;

  const now = Date.now();
  if (getQueueWaitMs(now) > 0) return;

  // Drop dead survivors from front of queue
  while (aiQueue.length > 0 && aiQueue[0].survivor.dead) {
    aiQueue.shift();
  }
  if (aiQueue.length === 0) return;

  const job = aiQueue.shift();
  const s = job.survivor;
  const cooldownMs = Math.max(6000, (cfg.cooldownSec || AI_DEFAULT_COOLDOWN_SEC) * 1000);

  aiQueueInFlight = true;
  aiActiveSurvivorId = s.id;
  if (job.kind === 'think') {
    aiNextCallMsBySurvivor.set(s.id, now + cooldownMs);
    s.aiNeedsThink = false;
    const sysPrompt = buildSystemPrompt(s.name);
    const obs = buildObservationReport(s, worldState);
    const userPrompt = `${obs}\n\n${VERB_SCHEMA_HINT}`;
    s.lastActionError = '';
    const tag = job.reason ? `[INT: ${job.reason}]` : '[THINK]';

    sendRateLimitedAIRequest(s, sysPrompt, userPrompt, cfg, tag)
      .then(({ raw, model }) => {
        if (s.dead) return;
        appendDebugLog(`REPLY ← ${s.name} (${model})`, raw);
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
          appendDebugLog(`ERR ← ${s.name}`, err?.message || 'Network error (using rule brain)');
        }
      })
      .finally(() => {
        aiQueueInFlight = false;
        aiActiveSurvivorId = -1;
      });
  } else if (job.kind === 'diary') {
    const dayNum = job.dayNum;
    const sysPrompt = buildSystemPrompt(s.name);
    const evList = (s.memory?.events || []).join(' | ') || 'Quiet day.';
    const userPrompt =
      `Day ${dayNum} has ended. Older memory: ${s.memory?.longTerm || ''}\nToday's events: ${evList}\n` +
      `Infected: ${s.infected ? 'YES' : 'no'}.\n` +
      `Reply ONLY JSON: {"summary":"1-2 sentence updated long-term memory","diary":"1-2 vivid personal diary sentences for Day ${dayNum}"}`;

    sendRateLimitedAIRequest(s, sysPrompt, userPrompt, cfg, `[DIARY D${dayNum}]`)
      .then(({ raw, model }) => {
        appendDebugLog(`DIARY ← ${s.name} (${model})`, raw);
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
        aiQueueInFlight = false;
        aiActiveSurvivorId = -1;
      });
  }
}

// === INTERRUPT SYSTEM ===
// Interrupts jump queue order (respecting global 6s gap / 8 per min cap, and 10s per-survivor interrupt cooldown)
function interruptSurvivorAI(s, reason) {
  if (!s || s.dead) return;
  recordMemoryEvent(s, `Interrupted: ${reason}`);
  s.aiInterruptedReason = reason;
  s.aiNeedsThink = true;
  if (s.action && s.action.type !== 'shoot') {
    clearSurvivorAction(s);
    s.actionQueue = [];
  }
}

// Listen to loud noises (gunshots / screams within 30 tiles) -> interrupt nearby survivors (NEVER self!)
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

// === REFLEX LAYER (Runs while waiting for AI reply — NEVER makes big decisions!) ===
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

// === NIGHTLY MEMORY SUMMARIZATION & DIARY ENTRY (Only 1 survivor per night uses AI — rotating!) ===
async function summarizeNightAllSurvivors(dayNum) {
  const cfg = getAISettings();
  const useAI = cfg.enabled && cfg.apiKey.length >= 8;
  const alive = survivors.filter((s) => !s.dead && s.memory);
  if (!alive.length) return;

  const chosen = useAI ? alive[nightDiaryCursor++ % alive.length] : null;
  for (const s of alive) {
    if (chosen && s.id === chosen.id) {
      // Queue through the global rate limiter so it never bursts!
      aiQueue.push({ kind: 'diary', survivor: s, urgent: false, dayNum, reason: `Day ${dayNum} diary` });
      appendDebugLog(`QUEUED → ${s.name} [DIARY D${dayNum}]`, `1 AI diary per night (queue size: ${aiQueue.length})`);
    } else {
      writeFallbackNightDiary(s, dayNum);
    }
  }
}

// === PERIODIC AI TICK (Checks interrupts, executes queued AI verbs, advances global queue!) ===
function tickAIBrain(_dt, worldState) {
  updateAIStatusHUD();
  const cfg = getAISettings();
  const aiActive = cfg.enabled && cfg.apiKey.length >= 8;

  for (const s of survivors) {
    if (s.dead) continue;

    // 1. Check automatic interrupts (zombie visible within 8 tiles, HP < 30%)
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

    // 2. While waiting for an AI reply, run reflex layer (close zombie < 2m), otherwise rule brain keeps them alive!
    if (aiQueueInFlight && aiActiveSurvivorId === s.id) {
      applyReflexIfWaiting(s);
      continue;
    }

    // 3. If survivor is idle & has queued AI actions, execute next verb in order!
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

    // 4. If AI is ON and survivor finished its plan or was interrupted -> enqueue into global queue!
    if (aiActive && (!s.action || s.aiNeedsThink) && (!s.actionQueue || s.actionQueue.length === 0)) {
      const isUrgent = Boolean(s.aiInterruptedReason);
      const reason = s.aiInterruptedReason || '';
      if (enqueueSurvivorThink(s, worldState, isUrgent, reason)) {
        s.aiInterruptedReason = '';
      }
    }
  }

  // 5. Advance the single global AI queue if gap/cap/pause timers allow!
  if (aiActive) {
    processGlobalAIQueue(worldState);
  }
}

// ==================================================
// RULE-BASED FALLBACK (Used cleanly while waiting, paused on 429, or when AI is OFF!)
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

  if (survivor.infected) {
    if ((inv.antibiotics || 0) > 0) return { type: 'eat', target: { item: 'antibiotics' } };
    const ab = findNearestSupply(survivor, ['antibiotics'], ['hospital']);
    if (ab) return { type: 'loot', target: ab };
  }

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

  if (survivor.health < 74 && inv.medkit > 0) return { type: 'eat', target: { item: 'medkit' } };
  if (survivor.health < 80 && (inv.bandage || 0) > 0) return { type: 'eat', target: { item: 'bandage' } };
  if (survivor.pendingEquipArmorTier > survivor.armorTier) {
    return { type: 'equip', target: { item: `armor_t${survivor.pendingEquipArmorTier}`, tier: survivor.pendingEquipArmorTier } };
  }
  if (survivor.thirst < 58 && inv.water > 0) return { type: 'drink', target: { item: 'water' } };
  if (survivor.hunger < 58 && inv.food > 0) return { type: 'eat', target: { item: 'food' } };

  if (survivor.role === 'medic' && inv.medkit > 0) {
    const patient = findTeammateNeedingHeal(survivor);
    if (patient) {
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
      desired = ['pistol', 'vest', 'ammo_pistol', 'shotgun', 'rifle', 'ammo_shotgun', 'ammo_rifle', 'mil_armor', 'grenade', 'tools', 'scrap'];
    } else if (survivor.role === 'medic') {
      preferBuildings = ['pharmacy', 'grocery', 'hospital', 'farmhouse'];
      if ((inv.antibiotics || 0) === 0 && dayCount >= 2) desired.push('antibiotics');
      if (inv.medkit < 2) desired.push('medkit', 'bandage');
      if (inv.food < 2 || baseStash.food < 5) desired.push('food');
      if (inv.water < 2 || baseStash.water < 5) desired.push('water');
      if (desired.length === 0) desired = ['food', 'water', 'medkit', 'antibiotics', 'cloth'];
    } else {
      preferBuildings = ['hardware', 'barn', 'house', 'gas'];
      desired = ['wood', 'nails', 'scrap', 'concrete', 'tyres', 'axe', 'tools'];
    }

    let pickItem = findNearestSupply(survivor, desired, preferBuildings);
    if (!pickItem) {
      pickItem = findNearestSupply(survivor, ['wood', 'scrap', 'nails', 'concrete', 'cloth', 'tyres', 'food', 'water', 'pistol', 'ammo_pistol', 'medkit', 'bat'], preferBuildings);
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

// Entry point called by survivors.js when idle: checks AI queue first, queues a think, and falls back smoothly so nothing freezes!
function chooseAction(survivor, worldState) {
  const cfg = getAISettings();
  if (cfg.enabled && cfg.apiKey.length >= 8) {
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

  if (act.type === 'goto' || act.type === 'hide' || act.type === 'secureRoad') {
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
