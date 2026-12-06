import {
  AI_DEFAULT_COOLDOWN_SEC, AI_INTERRUPT_COOLDOWN_MS, AI_MAX_CALLS_PER_MIN, AI_MIN_GAP_MS,
  AI_PROVIDERS, DEBUG_MODE, pick, tileToWorld, worldToTile
} from './config.js';
import { POLICE_ARMOURY_DOOR, STARTER_BASE_NAME, buildings, farmWaterPumpTile } from './world.js';
import { MATERIAL_KEYS } from './supplies.js';
import { ARMOR_TIERS, activeFlares, baseBlueprints, baseCrateTile, baseStash, findPath, getAdjacentWalkableTile, getIndoorAdjacentWalkableTile, getWatchtowerVisionBonus, hasLineOfSight, hasResources, homeBase, isWalkable, securedRoutes, structures, throwFlare } from './base.js';
import { findBestAvailableBed, findNearestSupply, findNearestZombie, findTeammateNeedingHeal, findZombieAttackingBase, findZombieInsideBuilding, getInventoryCount, isItemBlacklisted, isSurvivorInSafeBase, isTargetKeyBlacklisted, survivorHasSurplusForBase, survivorNeedsFromBaseStash, survivors } from './survivors.js';
import { getBestAvailableWeapon, getCombatRange, isGunWeapon } from './weapons.js';
import { dayCount, timeOfDaySec } from './environment.js';
import { getAISettings, getSurvivorAIConfig, hasAnySavedAIKey } from './ui.js';
import { buildObservationReport } from './observe.js';
import { deliverSpeech, executeVerbAction, findNearestChoppableTree } from './actions.js';
import { addDiaryEntry, hasGrudgeAgainst, recordMemoryEvent, setSurvivorOpinion, writeFallbackNightDiary } from './memory.js';
import { onNoiseEmitted } from './noise.js';
import { setLiveThoughtFor } from './cinematics.js';
import { RESCUE_LZ_TILE, getRescueChopperState } from './events.js';
import { incStat } from './telemetry.js';

// === PURE_SANDBOX_AI_BRAIN ===
function buildSystemPrompt(name) {
  return (
    `You are ${name}, an autonomous human survivor in a zombie outbreak sandbox. ` +
    `You control ONLY ${name}. Everyone starts equal with no preset job — decide your own role, alliances, and survival strategy. ` +
    `A Rescue Helicopter lands at Downtown Park on Day 30 dawn to extract whoever reaches it; hordes escalate weekly and the Final 5 Days siege destroys weak wooden walls. ` +
    `Materials are simple: Wood (scarce loose planks, or chop trees fast with a Fire Axe), Concrete bags (upgrade walls/gates), and rare Steel (Army Base & Police Armoury for Tier 3 Steel walls & Steel armour). ` +
    // === FIX_8_CAN_BUILD_NOW_PROMPT === (One-line progression hint only; never forces actions!)
    `Days 1-7: barricade Maple House + watchtower; then concrete; steel from Fort Echo Army Base. ` +
    `Suburb houses only hold basic scraps. The further you explore, the rarer and stronger the loot gets (axes, concrete, guns, antibiotics, steel & military gear), guarded by deadlier zombies. ` +
    `Bitten people turn into zombies in ~24 hours unless they take antibiotics. Bandages heal wounds. ` +
    `You do NOT have to be polite or forgive theft, lies, or betrayal — you can team up, guard someone with follow while they chop trees, hoard, lie, refuse to save enemies, warn others, steal, or attack. ` +
    `Use scout(direction) to discover unknown districts. Reply ONLY with the JSON format described.`
  );
}

const VERB_SCHEMA_HINT =
  `VERBS: scout(direction:north|east|northeast|northwest|southeast|south|west), move_to(place|survivor|x,z), ` +
  `search(building), pick_up(item), chop_tree, stash(item?), take_stash(item), say(text,to?), shout(text), follow(survivor), ` +
  `inspect(survivor), give(item,to), trade(offer,with), steal(item,from), use(item,target?), eat, drink, heal(self|name), ` +
  `equip(item), attack(target), build(wall|gate|watchtower|spiketrap), upgrade(wall|gate|watchtower), build_road(place), ` +
  `barricade, repair, craft(wood_armor|steel_armor), break_in(door), flee(where), sleep, drop(item), set_plan(text), write_diary(text), set_opinion(survivor,text,mood), wait.
` +
  `Reply ONLY strict JSON (max 3 actions): ` +
  `{"thought":"your private honest thought","say":"what you say aloud or null","actions":[{"verb":"...","args":{}}],"plan":"short","opinions":{"Name":{"text":"...","mood":"trust|ally|grudge|fear|neutral"}}}`;

// === MULTI_PROVIDER_RATE_LIMITER ===
let aiCallCount = 0;
let nightDiaryCursor = 0;

const providerQueues = new Map();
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

// === FIX_V097_8_GROQ_429_GEMINI_FALLBACK & FIX_V098_4_AI_FALLBACK_AND_SPACING ===
// Routes Groq 429s to Gemini Flash-Lite, and if main Gemini is ALSO paused, falls back to gemini-3.5-flash-lite (separate quota bucket)!
function pickBestGeminiFallbackCfg(baseCfg, gemKey) {
  const now = Date.now();
  const gemBucket = getProviderBucket('gemini');
  if (gemBucket.pausedUntilMs > now) {
    return {
      ...baseCfg,
      provider: 'gemini',
      bucketKey: 'gemini_alt',
      model: 'gemini-3.5-flash-lite',
      apiKey: gemKey,
      shortLabel: 'GEM35'
    };
  }
  return {
    ...baseCfg,
    provider: 'gemini',
    bucketKey: 'gemini',
    model: 'gemini-flash-lite-latest',
    apiKey: gemKey,
    shortLabel: 'GEM*'
  };
}

function resolveEffectiveAIConfig(survivorName) {
  const sCfg = getSurvivorAIConfig(survivorName);
  if (!sCfg.enabled) return sCfg;
  const now = Date.now();
  const gemKey = getAISettings().providerKeys?.gemini || '';
  if (sCfg.provider === 'groq') {
    const gBucket = getProviderBucket('groq');
    if (gBucket.pausedUntilMs > now && gemKey.length >= 8) {
      return pickBestGeminiFallbackCfg(sCfg, gemKey);
    }
  } else if (sCfg.provider === 'gemini') {
    const gemBucket = getProviderBucket('gemini');
    if (gemBucket.pausedUntilMs > now && gemKey.length >= 8) {
      return {
        ...sCfg,
        provider: 'gemini',
        bucketKey: 'gemini_alt',
        model: 'gemini-3.5-flash-lite',
        apiKey: gemKey,
        shortLabel: 'GEM35'
      };
    }
  }
  return { ...sCfg, bucketKey: sCfg.provider };
}

function migratePausedJobsOn429(sourceBucketKey, failedJob = null) {
  const gemKey = getAISettings().providerKeys?.gemini || '';
  if (gemKey.length < 8) return;
  const srcBucket = getProviderBucket(sourceBucketKey);
  const targetBucketKey = (sourceBucketKey === 'groq' && getProviderBucket('gemini').pausedUntilMs <= Date.now())
    ? 'gemini'
    : 'gemini_alt';
  if (sourceBucketKey === 'gemini_alt') return;
  const dstBucket = getProviderBucket(targetBucketKey);
  const toMove = [];
  if (failedJob && failedJob.kind === 'think' && failedJob.survivor && !failedJob.survivor.dead) {
    toMove.push(failedJob);
  }
  while (srcBucket.jobs.length > 0) {
    const j = srcBucket.jobs.shift();
    if (j && j.survivor && !j.survivor.dead) toMove.push(j);
  }
  const targetModel = targetBucketKey === 'gemini_alt' ? 'gemini-3.5-flash-lite' : 'gemini-flash-lite-latest';
  const targetLabel = targetBucketKey === 'gemini_alt' ? 'GEM35' : 'GEM*';
  for (const j of toMove) {
    if (dstBucket.jobs.some((x) => x.kind === j.kind && x.survivor.id === j.survivor.id)) continue;
    j.sCfg = {
      ...j.sCfg,
      provider: 'gemini',
      bucketKey: targetBucketKey,
      model: targetModel,
      apiKey: gemKey,
      shortLabel: targetLabel
    };
    if (j.urgent) dstBucket.jobs.unshift(j);
    else dstBucket.jobs.push(j);
    appendDebugLog(`429 FALLBACK → ${j.survivor.name} [${targetLabel}:${targetModel}]`, `${sourceBucketKey} cooling — routed to ${targetBucketKey}`);
  }
}

function updateAIStatusHUD() {
  const cfg = getAISettings();
  const anyKey = hasAnySavedAIKey(cfg);
  const pill = document.getElementById('ai-status-hud');
  if (!pill) return;

  if (!anyKey || !cfg.enabled) {
    pill.textContent = anyKey ? `AI OFF · ${aiCallCount}` : `DEMO AI`;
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
    pill.textContent = `${pausedName} ${maxPauseSec}s`;
    pill.className = 'ai-hud warn';
  } else {
    pill.textContent = `AI · ${aiCallCount}`;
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

async function callProviderOnce(provider, model, apiKey, systemPrompt, userPrompt) {
  if (provider === 'gemini') {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: [{ parts: [{ text: userPrompt }] }],
        generationConfig: { maxOutputTokens: 320, temperature: 0.72, responseMimeType: 'application/json' }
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
  incStat('apiCalls');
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
      incStat('api429Count');
      const parsedMs = parseRetryDelayMs(err.bodyText);
      const backoffSec = [15, 30, 60][Math.min(bucket.consecutive429s - 1, 2)];
      const pauseMs = parsedMs > 0 ? Math.min(120000, parsedMs) : backoffSec * 1000;
      const pauseSec = Math.ceil(pauseMs / 1000);
      bucket.pausedUntilMs = Date.now() + pauseMs;
      appendDebugLog(`429 (${sCfg.shortLabel}) → pause ${pauseSec}s`, `${s.name} hit rate limit. ${sCfg.shortLabel} queue paused.`);
      updateAIStatusHUD();
      throw err;
    }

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

function enqueueSurvivorThink(s, worldState, urgent = false, reason = '') {
  if (!s || s.dead || s.extracted) return false;
  const sCfg = resolveEffectiveAIConfig(s.name);
  if (!sCfg.enabled) return false;

  const bucket = getProviderBucket(sCfg.bucketKey || sCfg.provider);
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
    // === FIX_V098_4_AI_FALLBACK_AND_SPACING === (12s urgent spacing per survivor on Groq!)
    const minUrgGap = sCfg.provider === 'groq' ? Math.max(AI_INTERRUPT_COOLDOWN_MS, 12000) : AI_INTERRUPT_COOLDOWN_MS;
    const lastInt = aiLastInterruptMsBySurvivor.get(s.id) || 0;
    if (now - lastInt < minUrgGap) return false;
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
  // === FIX_V096_SLEEP_KICK === (Routine thinking does NOT set conversationAwakeTimer — prevents instant bed-kick!)
  appendDebugLog(`QUEUED → ${s.name} [${sCfg.shortLabel}]${urgent ? ' [URGENT]' : ''}`, `${reason || 'plan step'} (q:${bucket.jobs.length})`);
  return true;
}

function processAllProviderQueues(worldState) {
  const now = Date.now();
  for (const [, bucket] of providerQueues.entries()) {
    if (bucket.inFlight || bucket.jobs.length === 0) continue;
    if (getBucketWaitMs(bucket, now) > 0) continue;

    while (bucket.jobs.length > 0 && (bucket.jobs[0].survivor.dead || bucket.jobs[0].survivor.extracted)) {
      bucket.jobs.shift();
    }
    if (bucket.jobs.length === 0) continue;

    const job = bucket.jobs.shift();
    const s = job.survivor;
    const sCfg = job.sCfg && job.sCfg.apiKey ? job.sCfg : resolveEffectiveAIConfig(s.name);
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
          if (s.dead || s.extracted) return;
          if (!raw || !raw.trim()) {
            appendDebugLog(`ERR ← empty reply (${s.name} [${sCfg.shortLabel}:${model}])`, 'Empty content returned.');
            return;
          }
          appendDebugLog(`REPLY ← ${s.name} [${sCfg.shortLabel}:${model}]`, raw);
          const parsed = parseAIJsonReply(raw);
          if (!parsed) {
            s.lastActionError = 'Your previous reply was not valid JSON.';
            return;
          }
          if (parsed.thought) {
            const cleanThought = String(parsed.thought).trim().slice(0, 120);
            s.lastThought = cleanThought;
            recordMemoryEvent(s, `Thought: ${cleanThought.slice(0, 80)}`);
            setLiveThoughtFor(s, cleanThought);
          }
          if (parsed.plan && s.memory) s.memory.plan = String(parsed.plan).slice(0, 120);
          if (parsed.opinions && typeof parsed.opinions === 'object') {
            for (const [k, v] of Object.entries(parsed.opinions)) {
              setSurvivorOpinion(s, k, v);
            }
          }
          if (parsed.say && typeof parsed.say === 'string' && parsed.say.trim().toLowerCase() !== 'null') {
            deliverSpeech(s, parsed.say, false, null, (listener, reason, opts) => interruptSurvivorAI(listener, reason, opts), s.lastThought);
          }
          if (Array.isArray(parsed.actions) && parsed.actions.length > 0) {
            const filtered = parsed.actions.slice(0, 3);
            const hasSubstantiveAction = filtered.some((a) => a && a.verb && !['say', 'shout', 'wait', 'set_plan', 'set_opinion'].includes(String(a.verb).toLowerCase()));
            if (s.action && hasSubstantiveAction && s.action.type !== 'shoot' && s.action.type !== 'approach_verb') {
              clearSurvivorAction(s);
            }
            s.actionQueue = filtered;
          }
        })
        .catch((err) => {
          if (err?.status === 429 && (sCfg.provider === 'groq' || sCfg.provider === 'gemini')) {
            migratePausedJobsOn429(sCfg.bucketKey || sCfg.provider, job);
          } else if (err?.status !== 429) {
            appendDebugLog(`ERR ← ${s.name} [${sCfg.shortLabel}]`, err?.message || 'Network error');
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

// === FIX_V096_SLEEP_KICK === (Tired sleepers <65 energy sleep through quiet `say` chatter; shouts/threats still wake them!)
function interruptSurvivorAI(s, reason, opts = {}) {
  if (!s || s.dead || s.extracted) return;
  if (s.sleepingBed && opts.keepPath && s.energy < 65) {
    recordMemoryEvent(s, `Slept through nearby talk: ${reason}`);
    return;
  }
  recordMemoryEvent(s, `Interrupted: ${reason}`);
  s.aiInterruptedReason = reason;
  s.aiNeedsThink = true;
  if (opts.keepPath) {
    s.conversationAwakeTimer = Math.max(s.conversationAwakeTimer || 0, 26);
  }

  if (s.sleepingBed) {
    s.sleepingBed.occupantId = -1;
    s.sleepingBed = null;
    s.sleepCooldown = 8.0;
    if (s.rig?.zzzSprite) s.rig.zzzSprite.visible = false;
    if (s.rig?.root) s.rig.root.position.set(s.x, 0.06, s.z);
    s.action = null;
    s.path = [];
    s.actionQueue = [];
    return;
  }

  if (!opts.keepPath && s.action && s.action.type !== 'shoot' && s.action.type !== 'approach_verb') {
    clearSurvivorAction(s);
    s.actionQueue = [];
  }
}

// === FIX_V099_7_SLEEP_LOOP === (Outside noises never wake sleepers or trigger live-AI interrupts while Live AI is OFF!)
onNoiseEmitted((noise) => {
  if (noise.radius < 22) return;
  const cfg = getAISettings();
  if (!cfg.enabled || !hasAnySavedAIKey(cfg)) return;
  for (const s of survivors) {
    if (s.dead || s.extracted || s.sleepingBed) continue;
    if (noise.sourceId === s.id) continue;
    const d = Math.hypot(s.x - noise.x, s.z - noise.z);
    if (d <= 30 && d > 1.5) {
      interruptSurvivorAI(s, `heard ${noise.label} (${Math.round(d)}m away)`, { keepPath: false });
    }
  }
});

// === PURE BODY REFLEX LAYER (When Live AI is ON) ===
function choosePureReflexAction(s, worldState = null) {
  if (!s || s.dead || s.extracted) return null;
  const near = findNearestZombie(s.x, s.z, 2.6, true);
  if (near) {
    const z = near.zombie;
    if (s.shootCooldown <= 0 && s.jamTimer <= 0) {
      return { type: 'shoot', target: z };
    }
    const dx = s.x - z.x;
    const dz = s.z - z.z;
    const len = Math.max(0.1, Math.hypot(dx, dz));
    const bt = worldToTile(s.x + (dx / len) * 2.5, s.z + (dz / len) * 2.5);
    if (isWalkable(bt.tx, bt.tz, false)) {
      return { type: 'hide', target: { tx: bt.tx, tz: bt.tz, buildingId: -1 } };
    }
  }
  if (s.thirst < 16 && (s.inventory.water || 0) > 0) return { type: 'drink', target: { item: 'water' } };
  if (s.hunger < 16 && (s.inventory.food || 0) > 0) return { type: 'eat', target: { item: 'food' } };
  if (s.pendingEquipArmorTier > s.armorTier) {
    return { type: 'equip', target: { item: `armor_t${s.pendingEquipArmorTier}`, tier: s.pendingEquipArmorTier } };
  }
  // === FIX_V097_1_SLEEP_REFLEX === (Night 21:00-05:00 with energy <60, OR energy <15 anytime -> walk to nearest known free bed and sleep until >=70 unless zombie <8m!)
  if (worldState && s.sleepCooldown <= 0 && !s.sleepingBed && !s.collapsedAsleep) {
    const h = worldState.hour;
    const isSleepWindow = h >= 21 || h < 5;
    const mustSleep = (isSleepWindow && s.energy < 60) || s.energy < 15;
    if (mustSleep && !findNearestZombie(s.x, s.z, 8, false)) {
      const bed = findBestAvailableBed(s, true);
      if (bed) {
        s.conversationAwakeTimer = 0;
        return { type: 'sleep', target: bed };
      }
    }
    // === FIX_V098_1_RETURN_BEFORE_DUSK & FIX_V097_4_BASE_DEFENSE_AND_REPAIR === (If hour>=16.5 & >40 tiles from base, or 19:00+ dusk, default idle action to goto Maple House!)
    if (homeBase && !isSurvivorInSafeBase(s) && !findNearestZombie(s.x, s.z, 8, false)) {
      const bPos = tileToWorld(homeBase.centerTile.tx, homeBase.centerTile.tz);
      const distBase = Math.hypot(s.x - bPos.x, s.z - bPos.z);
      if ((h >= 16.5 && h < 21 && distBase > 40) || (h >= 19 && h < 21)) {
        const dest = pick(homeBase.interiorTiles);
        if (dest) return { type: 'goto', target: { tx: dest.tx, tz: dest.tz, buildingId: homeBase.id, label: homeBase.name } };
      }
    }
  }
  // === FIX_1_RESCUE_LZ_PATHING === (If chopper has been landed >= 30 game-minutes and AI hasn't gone to LZ yet, reflex-route them!)
  const chopper = getRescueChopperState();
  if (chopper.state === 'landed' && chopper.landedAtGameSec >= 0 && worldState) {
    const nowGameSec = (worldState.dayCount || dayCount) * 86400 + (worldState.hour || 8) * 3600;
    if (nowGameSec - chopper.landedAtGameSec >= 1800) {
      const alreadyHeadingLZ = s.action && s.action.target && s.action.target.isRescueLZ;
      if (!alreadyHeadingLZ) {
        return { type: 'goto', target: { tx: RESCUE_LZ_TILE.tx, tz: RESCUE_LZ_TILE.tz, buildingId: -1, isRescueLZ: true, label: 'Downtown Park LZ' } };
      }
    }
  }
  return null;
}

function applyReflexIfWaiting(s) {
  const act = choosePureReflexAction(s);
  if (!act) return false;
  if (act.type === 'shoot') {
    s.action = act;
    s.path = [];
    s.pathIndex = 0;
    return true;
  }
  if (act.type === 'hide') {
    s.action = act;
    s.path = [{ tx: act.target.tx, tz: act.target.tz }];
    s.pathIndex = 0;
    return true;
  }
  return false;
}

async function summarizeNightAllSurvivors(dayNum) {
  const cfg = getAISettings();
  const useAI = cfg.enabled && hasAnySavedAIKey(cfg);
  const alive = survivors.filter((s) => !s.dead && !s.extracted && s.memory);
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

function tickAIBrain(_dt, worldState) {
  updateAIStatusHUD();
  const cfg = getAISettings();
  const aiActive = cfg.enabled && hasAnySavedAIKey(cfg);

  for (const s of survivors) {
    if (s.dead || s.extracted) continue;

    const closeVisZ = findNearestZombie(s.x, s.z, 8, true);
    if (closeVisZ && !s.sawCloseZombie) {
      s.sawCloseZombie = true;
      // === FIX_V098_4_AI_FALLBACK_AND_SPACING === (Throttle "zombie spotted 8m" interrupts to max once per 30 real seconds per survivor, and never freeze active fleeing!)
      const nowMs = Date.now();
      if (aiActive && nowMs - (s.lastZombieIntMs || 0) >= 30000) {
        s.lastZombieIntMs = nowMs;
        const alreadyFleeing = Boolean(s.action && s.action.type === 'hide');
        interruptSurvivorAI(s, `zombie spotted ${Math.round(closeVisZ.dist)}m away!`, { keepPath: alreadyFleeing });
      }
    } else if (!closeVisZ) {
      s.sawCloseZombie = false;
    }
    if (s.health < 30 && !s.lowHpInterrupted) {
      s.lowHpInterrupted = true;
      if (aiActive) interruptSurvivorAI(s, `critically wounded (${Math.round(s.health)} HP)!`, { keepPath: false });
    } else if (s.health >= 40) {
      s.lowHpInterrupted = false;
    }

    if (isSurvivorWaitingOnAI(s.id)) {
      applyReflexIfWaiting(s);
      continue;
    }

    if (s.actionQueue && s.actionQueue.length > 0) {
      while (s.actionQueue.length > 0) {
        const peek = s.actionQueue[0];
        const vLow = peek && typeof peek.verb === 'string' ? peek.verb.trim().toLowerCase() : '';
        const isInstant = ['say', 'shout', 'set_plan', 'write_diary', 'set_opinion', 'equip'].includes(vLow);
        if (s.action && !isInstant) break;
        const nextVerb = s.actionQueue.shift();
        const res = executeVerbAction(s, nextVerb, worldState, (listener, reason, opts) => interruptSurvivorAI(listener, reason, opts));
        if (res.status === 'invalid') {
          s.lastActionError = `${nextVerb.verb}: ${res.reason}`;
          recordMemoryEvent(s, `Failed ${nextVerb.verb}: ${res.reason}`);
        } else if (res.status === 'action' && res.action) {
          const ok = assignActionPath(s, res.action);
          if (!ok) {
            s.lastActionError = `${nextVerb.verb}: no valid path`;
          }
          break;
        }
      }
      if (s.action) continue;
    }

    if (s.sleepingBed && !s.aiNeedsThink) continue;
    if (s.collapsedAsleep) continue;

    // === FIX_V097_1_SLEEP_REFLEX & FIX_V099_7_SLEEP_LOOP === (Override AI to head to a free known indoor bed at night 21:00-05:00 if energy <60, or anytime energy <15, unless zombie <8m!)
    const hNow = worldState.hour;
    const mustSleepNow = ((hNow >= 21 || hNow < 5) && s.energy < 60) || s.energy < 15;
    if (mustSleepNow && s.sleepCooldown <= 0 && !s.sleepingBed && !(s.action && (s.action.type === 'sleep' || s.action.type === 'shoot'))) {
      if (!findNearestZombie(s.x, s.z, 8, false)) {
        const bed = findBestAvailableBed(s, true);
        if (bed) {
          clearSurvivorAction(s);
          s.actionQueue = [];
          s.conversationAwakeTimer = 0;
          s.aiNeedsThink = false;
          assignActionPath(s, { type: 'sleep', target: bed });
          continue;
        }
      }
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
// OFFLINE DEMO FALLBACK (Runs ONLY when Live AI is OFF!)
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
    return bp;
  }
  return null;
}

function findUpgradeableStructure(s) {
  for (const st of structures) {
    if (st.hp <= 0 || st.tier >= st.maxTier) continue;
    if ((st.type === 'wall' || st.type === 'gate') && st.tier === 1) {
      const cost = { concrete: 2 };
      if (hasResources(s, cost)) return { st, cost };
    } else if ((st.type === 'wall' || st.type === 'gate') && st.tier === 2) {
      const cost = { steel: 2 };
      if (hasResources(s, cost)) return { st, cost };
    } else if (st.type === 'watchtower' && st.tier === 1) {
      const cost = { steel: 2 };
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
  const cur = worldToTile(survivor.x, survivor.z);
  const nowGH = dayCount * 24 + hour;
  const ret = (act) => {
    if (act) incStat('ruleBrainActions', survivor.name);
    return act;
  };

  // Rescue Helicopter landed -> sprint to Downtown Park LZ!
  const chopper = getRescueChopperState();
  if (chopper.state === 'descending' || chopper.state === 'landed') {
    return ret({ type: 'goto', target: { tx: RESCUE_LZ_TILE.tx, tz: RESCUE_LZ_TILE.tz, buildingId: -1, isRescueLZ: true, label: 'Rescue Helicopter LZ' } });
  }

  // === FIX_V099_1_UNREACHABLE_TARGET_BLACKLIST === (Thirst/Hunger fall through cleanly if no reachable bottled item; farm pump used as fallback!)
  if (survivor.thirst < 36) {
    if (inv.water > 0) return ret({ type: 'drink', target: { item: 'water' } });
    if (baseStash.water > 0 && baseCrateTile && homeBase) {
      return ret({ type: 'goto', target: { tx: baseCrateTile.tx, tz: baseCrateTile.tz, buildingId: homeBase.id, takeStash: 'water', label: 'Base Crate (water)' } });
    }
    const wItem = findNearestSupply(survivor, ['water'], ['grocery', 'mall', 'farmhouse', 'house']);
    if (wItem) return ret({ type: 'loot', target: wItem });
    if (!isTargetKeyBlacklisted(survivor, 'pump', nowGH)) {
      const pAdj = getAdjacentWalkableTile(farmWaterPumpTile.tx, farmWaterPumpTile.tz, cur.tx, cur.tz, false);
      if (pAdj) return ret({ type: 'drink_pump', target: { tx: pAdj.tx, tz: pAdj.tz, buildingId: -1 } });
    }
  }
  if (survivor.hunger < 30) {
    if (inv.food > 0) return ret({ type: 'eat', target: { item: 'food' } });
    if (baseStash.food > 0 && baseCrateTile && homeBase) {
      return ret({ type: 'goto', target: { tx: baseCrateTile.tx, tz: baseCrateTile.tz, buildingId: homeBase.id, takeStash: 'food', label: 'Base Crate (food)' } });
    }
    const fItem = findNearestSupply(survivor, ['food'], ['grocery', 'farmhouse', 'mall', 'house']);
    if (fItem) return ret({ type: 'loot', target: fItem });
  }

  // === FIX_V099_6_RULE_BRAIN_DEFENSE_AND_INFECTION === (Cure self, share antibiotics with infected teammate, or fetch from Hospital!)
  if (survivor.infected) {
    if ((inv.antibiotics || 0) > 0) return ret({ type: 'eat', target: { item: 'antibiotics' } });
    if ((baseStash.antibiotics || 0) > 0 && baseCrateTile && homeBase) {
      return ret({ type: 'goto', target: { tx: baseCrateTile.tx, tz: baseCrateTile.tz, buildingId: homeBase.id, takeStash: 'antibiotics', label: 'Base Crate (antibiotics)' } });
    }
    const ab = findNearestSupply(survivor, ['antibiotics'], ['hospital']);
    if (ab) return ret({ type: 'loot', target: ab });
  }
  if ((inv.antibiotics || 0) > 0 && !survivor.infected) {
    const infMate = survivors.find((o) => !o.dead && !o.extracted && o.id !== survivor.id && o.infected && (o.inventory.antibiotics || 0) === 0);
    if (infMate) {
      const mt = worldToTile(infMate.x, infMate.z);
      const adj = getAdjacentWalkableTile(mt.tx, mt.tz, cur.tx, cur.tz, false) || mt;
      return ret({ type: 'goto', target: { tx: adj.tx, tz: adj.tz, buildingId: -1, giveTargetId: infMate.id, giveItem: 'antibiotics', label: `give antibiotics to ${infMate.name}` } });
    }
  }

  // Immediate Combat & Defense
  const watchBonus = inBase ? getWatchtowerVisionBonus() : Math.floor(getWatchtowerVisionBonus() * 0.5);
  const combatRange = getCombatRange(survivor, watchBonus);
  const threat = findNearestZombie(survivor.x, survivor.z, Math.max(combatRange, 8), true);

  if (isNight && !inBase && inv.flare > 0 && survivor.flareCooldown <= 0 && activeFlares.length < 2) {
    if ((threat && threat.dist < 10) || survivor.battery <= 8) {
      const dest = homeBase ? pick(homeBase.interiorTiles) : { tx: 33, tz: 124 };
      return ret({ type: 'hide', target: { tx: dest.tx, tz: dest.tz, buildingId: homeBase ? homeBase.id : -1, dropFlare: true } });
    }
  }

  if (threat) {
    const bestW = getBestAvailableWeapon(survivor, threat.dist);
    if (isGunWeapon(bestW) || threat.dist <= 4.5) return ret({ type: 'shoot', target: threat.zombie });
    if (threat.dist < 7 && homeBase) {
      const dest = pick(homeBase.interiorTiles);
      return ret({ type: 'hide', target: { tx: dest.tx, tz: dest.tz, buildingId: homeBase.id } });
    }
  }

  if (homeBase && inBase) {
    const intruder = findZombieInsideBuilding(homeBase.id);
    if (intruder) {
      if (hasLineOfSight(survivor.x, survivor.z, intruder.x, intruder.z, false)) return ret({ type: 'shoot', target: intruder });
      const it = worldToTile(intruder.x, intruder.z);
      return ret({ type: 'goto', target: { tx: it.tx, tz: it.tz, buildingId: homeBase.id, label: 'defend the base' } });
    }
  }

  // Defend base perimeter when zombies attack gates/doors (armed OR melee if healthy!)
  if (homeBase && survivor.health > 40) {
    const attacker = findZombieAttackingBase();
    if (attacker && attacker.targetBarricade) {
      const dr = attacker.targetBarricade;
      if (hasLineOfSight(survivor.x, survivor.z, attacker.x, attacker.z, false) && Math.hypot(attacker.x - survivor.x, attacker.z - survivor.z) <= Math.max(combatRange, 4.0)) {
        return ret({ type: 'shoot', target: attacker });
      }
      if (!isNight || inBase) {
        const doorAdj = getAdjacentWalkableTile(dr.tx, dr.tz, cur.tx, cur.tz, false);
        if (doorAdj) return ret({ type: 'goto', target: { tx: doorAdj.tx, tz: doorAdj.tz, buildingId: homeBase.id, label: 'defend perimeter' } });
      }
    }
  }

  // Self-care & equip crafted armour
  if (survivor.health < 74 && (inv.bandage || 0) > 0) return ret({ type: 'eat', target: { item: 'bandage' } });
  if (survivor.pendingEquipArmorTier > survivor.armorTier) {
    return ret({ type: 'equip', target: { item: `armor_t${survivor.pendingEquipArmorTier}`, tier: survivor.pendingEquipArmorTier } });
  }
  if (survivor.thirst < 58 && inv.water > 0) return ret({ type: 'drink', target: { item: 'water' } });
  if (survivor.hunger < 58 && inv.food > 0) return ret({ type: 'eat', target: { item: 'food' } });

  if ((inv.bandage || 0) > 0) {
    const patient = findTeammateNeedingHeal(survivor);
    if (patient && !hasGrudgeAgainst(survivor, patient.name)) {
      const pt = worldToTile(patient.x, patient.z);
      return ret({ type: 'goto', target: { tx: pt.tx, tz: pt.tz, buildingId: homeBase ? homeBase.id : -1, healTargetId: patient.id, healItem: 'bandage', label: patient.name } });
    }
  }

  if (!homeBase) {
    const starter = buildings.find((b) => b.name === STARTER_BASE_NAME) || buildings[0];
    const dest = pick(starter.interiorTiles);
    return ret({ type: 'goto', target: { tx: dest.tx, tz: dest.tz, buildingId: starter.id, claimBase: true, label: starter.name } });
  }

  // === FIX_V099_5_RULE_BRAIN_NIGHT_SAFETY === (Distance-aware return-before-dusk ABOVE all loot/axe/chop branches! Nobody stays out after 20:00!)
  const hbPos = tileToWorld(homeBase.centerTile.tx, homeBase.centerTile.tz);
  const distToBase = Math.hypot(survivor.x - hbPos.x, survivor.z - hbPos.z);
  const hoursToBase = distToBase / 34;
  const mustHeadHomeForDusk = !inBase && (((hour + hoursToBase) >= 17.5 && hour < 22.0) || hour >= 18.0 || hour < 5.5);
  const stayIndoorsNight = hour >= 18.5 || hour < 5.5;

  if (mustHeadHomeForDusk) {
    const dest = baseCrateTile && survivorHasSurplusForBase(survivor)
      ? { tx: baseCrateTile.tx, tz: baseCrateTile.tz, buildingId: homeBase.id, depositStash: true, label: 'Base Crate' }
      : { ...pick(homeBase.interiorTiles), buildingId: homeBase.id, label: homeBase.name };
    return ret({ type: 'goto', target: dest });
  }

  // Base Crate pickup when needed
  const stashNeed = survivorNeedsFromBaseStash(survivor);
  if (stashNeed && baseCrateTile && (inBase || isDusk || survivor.hunger < 45 || survivor.thirst < 45 || survivor.health < 60)) {
    return ret({ type: 'goto', target: { tx: baseCrateTile.tx, tz: baseCrateTile.tz, buildingId: homeBase.id, takeStash: stashNeed, label: 'Base Crate' } });
  }

  // Deposit surplus when inside base
  if (inBase && survivorHasSurplusForBase(survivor) && baseCrateTile) {
    return ret({ type: 'goto', target: { tx: baseCrateTile.tx, tz: baseCrateTile.tz, buildingId: homeBase.id, depositStash: true, label: 'Base Crate' } });
  }

  // Night / low-energy sleep indoors
  if ((isNight && survivor.energy < 60) || survivor.energy < 24) {
    if (!inBase) {
      const dest = pick(homeBase.interiorTiles);
      return ret({ type: 'goto', target: { tx: dest.tx, tz: dest.tz, buildingId: homeBase.id, label: homeBase.name } });
    }
    if (survivor.sleepCooldown <= 0 && !findZombieInsideBuilding(homeBase.id)) {
      const bed = findBestAvailableBed(survivor, true);
      if (bed) return ret({ type: 'sleep', target: bed });
    }
    const dest = pick(homeBase.interiorTiles);
    return ret({ type: 'hide', target: { tx: dest.tx, tz: dest.tz, buildingId: homeBase.id } });
  }

  // Pre-dusk Day 1+ Maple House door/window barricading (use existing barricade action before 19:00 / dusk!)
  if (inBase && hasResources(survivor, { wood: 1 })) {
    const openDoor = homeBase.doors.find((d) => !d.barricade || d.barricade.hp < d.barricade.maxHp * 0.7);
    if (openDoor && (dayCount === 1 || hour >= 16.0 || isNight)) {
      return ret({ type: 'barricade', target: { kind: 'door', obj: openDoor } });
    }
  }

  // === FIX_V099_4_RULE_BRAIN_AXE_AND_WOOD === (Repair damaged structures, rebuild destroyed gates/walls, upgrade, craft armour!)
  const damaged = findDamagedStructure();
  if (damaged && (inBase || distToBase < 18) && hasResources(survivor, { wood: 1 })) {
    return ret({ type: 'repair', target: { structureId: damaged.id, buildingId: homeBase.id } });
  }

  const nextBp = findNextBlueprintToBuild();
  if (nextBp && (inBase || !stayIndoorsNight) && hasResources(survivor, nextBp.cost)) {
    return ret({ type: 'build', target: { ...nextBp } });
  }

  const upg = findUpgradeableStructure(survivor);
  if (upg && inBase) return ret({ type: 'upgrade', target: { structureId: upg.st.id, cost: upg.cost, buildingId: homeBase.id } });

  if (survivor.armorTier < 3 && hasResources(survivor, ARMOR_TIERS[3].cost)) {
    return ret({ type: 'craft', target: { item: 'armor_t3', tier: 3, tx: cur.tx, tz: cur.tz, buildingId: -1 } });
  }
  if (survivor.armorTier < 1 && hasResources(survivor, ARMOR_TIERS[1].cost)) {
    return ret({ type: 'craft', target: { item: 'armor_t1', tier: 1, tx: cur.tx, tz: cur.tz, buildingId: -1 } });
  }

  // At night/late dusk: stay safely inside Maple House — never venture out for loot/chopping!
  if (stayIndoorsNight) {
    if (inBase && survivor.sleepCooldown <= 0 && survivor.energy < 85 && !findZombieInsideBuilding(homeBase.id)) {
      const bed = findBestAvailableBed(survivor, true);
      if (bed) return ret({ type: 'sleep', target: bed });
    }
    const dest = pick(homeBase.interiorTiles);
    return ret({ type: 'goto', target: { tx: dest.tx, tz: dest.tz, buildingId: homeBase.id, label: homeBase.name } });
  }

  // Daytime base perimeter sweep: clear zombies lingering near Maple House (< 18m) so they don't pile up!
  if (survivor.health > 55 && hour >= 6.0 && hour < 17.5) {
    const baseThreat = findNearestZombie(hbPos.x, hbPos.z, 18, false);
    if (baseThreat && Math.hypot(baseThreat.zombie.x - survivor.x, baseThreat.zombie.z - survivor.z) < 22) {
      if (hasLineOfSight(survivor.x, survivor.z, baseThreat.zombie.x, baseThreat.zombie.z, false)) {
        return ret({ type: 'shoot', target: baseThreat.zombie });
      }
      const zt = worldToTile(baseThreat.zombie.x, baseThreat.zombie.z);
      const zAdj = getAdjacentWalkableTile(zt.tx, zt.tz, cur.tx, cur.tz, false) || zt;
      if (!isTargetKeyBlacklisted(survivor, `goto:${zAdj.tx},${zAdj.tz}`, nowGH)) {
        return ret({ type: 'goto', target: { tx: zAdj.tx, tz: zAdj.tz, buildingId: -1, label: 'clear nearby zombie' } });
      }
    }
  }

  // Deposit if bag full
  const carryCount = getInventoryCount(survivor);
  if (carryCount >= survivor.capacity && survivorHasSurplusForBase(survivor) && baseCrateTile) {
    return ret({ type: 'goto', target: { tx: baseCrateTile.tx, tz: baseCrateTile.tz, buildingId: homeBase.id, depositStash: true, label: 'Base Crate' } });
  }

  // === FIX_V099_4_RULE_BRAIN_AXE_AND_WOOD === (Day 1 afternoon / Day 2+ daytime: send 1 survivor to grab a Fire Axe if nobody has one, then chop trees when wood < 6!)
  const teamHasAxe = survivors.some((o) => !o.dead && !o.extracted && o.weapons && o.weapons.includes('axe'));
  const someoneLootingAxe = survivors.some((o) => !o.dead && o.id !== survivor.id && o.action && o.action.type === 'loot' && o.action.target?.type === 'axe');
  if (!teamHasAxe && !someoneLootingAxe && (dayCount >= 2 || hour >= 12.0)) {
    const axeItem = findNearestSupply(survivor, ['axe'], ['hardware', 'barn', 'mall', 'farmhouse']);
    if (axeItem) return ret({ type: 'loot', target: axeItem });
  }

  const totalWood = (inv.wood || 0) + (baseStash.wood || 0);
  if (survivor.weapons.includes('axe') && totalWood < 6) {
    const tree = findNearestChoppableTree(survivor);
    if (tree && !isTargetKeyBlacklisted(survivor, `tree:${tree.tx},${tree.tz}`, nowGH)) {
      const adj = getAdjacentWalkableTile(tree.tx, tree.tz, cur.tx, cur.tz, false);
      if (adj) return ret({ type: 'chop_tree', target: { tx: adj.tx, tz: adj.tz, tree, buildingId: -1 } });
    }
  }

  // === FIX_V099_3_RULE_BRAIN_SUPPLY_RUNS === (Proactive daytime food & water stockpile run before thirst/hunger go critical!)
  if (carryCount < survivor.capacity) {
    const needWaterStock = (baseStash.water || 0) < 2 || (inv.water || 0) === 0;
    const needFoodStock = (baseStash.food || 0) < 2 || (inv.food || 0) === 0;
    if (needWaterStock || needFoodStock) {
      const stockWant = [];
      if (needWaterStock) stockWant.push('water');
      if (needFoodStock) stockWant.push('food');
      const stockItem = findNearestSupply(survivor, stockWant, ['grocery', 'farmhouse', 'mall', 'house']);
      if (stockItem) return ret({ type: 'loot', target: stockItem });
      if (needWaterStock && survivor.thirst < 75 && !isTargetKeyBlacklisted(survivor, 'pump', nowGH)) {
        const pAdj = getAdjacentWalkableTile(farmWaterPumpTile.tx, farmWaterPumpTile.tz, cur.tx, cur.tz, false);
        if (pAdj) return ret({ type: 'drink_pump', target: { tx: pAdj.tx, tz: pAdj.tz, buildingId: -1 } });
      }
    }
  }

  const nextRoadDest = findNextSafeRoadTarget();
  if (nextRoadDest && dayCount >= 2 && hasResources(survivor, { wood: 3 })) {
    const dr = homeBase.doors[0] || homeBase.centerTile;
    return ret({ type: 'secureRoad', target: { fromId: homeBase.id, toId: nextRoadDest.id, tx: dr.tx, tz: dr.tz, buildingId: homeBase.id, cost: { wood: 3 } } });
  }

  if (POLICE_ARMOURY_DOOR && POLICE_ARMOURY_DOOR.locked && survivor.health > 70) {
    return ret({ type: 'break_in', target: POLICE_ARMOURY_DOOR });
  }

  if (!survivor.hasBackpack) {
    const bp = findNearestSupply(survivor, ['backpack'], ['mall', 'house', 'hotel']);
    if (bp) return ret({ type: 'loot', target: bp });
  }

  if (carryCount < survivor.capacity) {
    const desired = ['water', 'food', 'axe', 'pistol', 'ammo_pistol', 'vest', 'bandage', 'wood', 'concrete', 'steel', 'antibiotics', 'shotgun', 'rifle'];
    const pickItem = findNearestSupply(survivor, desired, ['grocery', 'police', 'hardware', 'mall', 'pharmacy']);
    if (pickItem) {
      if (MATERIAL_KEYS.includes(pickItem.type)) {
        return ret({ type: 'gather', target: { material: pickItem.type, item: pickItem, buildingId: pickItem.buildingId } });
      }
      return ret({ type: 'loot', target: pickItem });
    }
  }

  const dest = pick(homeBase.interiorTiles);
  return ret({ type: 'goto', target: { tx: dest.tx, tz: dest.tz, buildingId: homeBase.id, label: homeBase.name } });
}

function chooseAction(survivor, worldState) {
  const sCfg = getSurvivorAIConfig(survivor.name);
  if (sCfg.enabled) {
    if (survivor.actionQueue && survivor.actionQueue.length > 0) {
      const nextVerb = survivor.actionQueue.shift();
      const res = executeVerbAction(survivor, nextVerb, worldState, (listener, reason, opts) => interruptSurvivorAI(listener, reason, opts));
      if (res.status === 'action' && res.action) return res.action;
      if (res.status === 'invalid') survivor.lastActionError = `${nextVerb.verb}: ${res.reason}`;
      return null;
    }
    const reflex = choosePureReflexAction(survivor, worldState);
    if (reflex) { incStat('fallbackBrainActions', survivor.name); return reflex; }
    enqueueSurvivorThink(survivor, worldState, false, 'ready for next decision');
    survivor.idleTimer = 1.2;
    return null;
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

  if (act.type === 'goto' || act.type === 'hide' || act.type === 'secureRoad' || act.type === 'approach_verb' || act.type === 'drink_pump' || act.type === 'follow_bodyguard' || act.type === 'chop_tree') {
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
    // === FIX_V097_3_INDOOR_BED_SLEEP === (Strictly route to an INDOOR tile inside the bed's building!)
    goal = getIndoorAdjacentWalkableTile(act.target.tx, act.target.tz, act.target.buildingId, cur.tx, cur.tz);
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

  // === FIX_V099_1_UNREACHABLE_TARGET_BLACKLIST === (Remember failed loot/gather/chop/pump/goto targets for 6 game hours!)
  const blacklistAct = () => {
    if (!s.badTargets) s.badTargets = new Map();
    const expGH = dayCount * 24 + timeOfDaySec / 3600 + 6;
    if (act.type === 'loot' && act.target) {
      act.target.reservedBy = -1;
      s.badTargets.set(`item:${act.target.id}`, expGH);
      s.badTargets.set(`tile:${act.target.tx},${act.target.tz}`, expGH);
      incStat('unreachableTargetSkips', s.name);
    } else if (act.type === 'gather' && act.target?.item) {
      act.target.item.reservedBy = -1;
      s.badTargets.set(`item:${act.target.item.id}`, expGH);
      s.badTargets.set(`tile:${act.target.item.tx},${act.target.item.tz}`, expGH);
      incStat('unreachableTargetSkips', s.name);
    } else if (act.type === 'chop_tree' && act.target?.tree) {
      s.badTargets.set(`tree:${act.target.tree.tx},${act.target.tree.tz}`, expGH);
      incStat('unreachableTargetSkips', s.name);
    } else if (act.type === 'drink_pump') {
      s.badTargets.set('pump', expGH);
      incStat('unreachableTargetSkips', s.name);
    } else if (act.type === 'goto' && act.target && act.target.tx !== undefined) {
      s.badTargets.set(`goto:${act.target.tx},${act.target.tz}`, expGH);
      incStat('unreachableTargetSkips', s.name);
    }
  };

  if (!goal) {
    blacklistAct();
    return false;
  }
  // === FIX_V096_EDGE_CASES === (9000-node budget so cross-map Army Base & Farm paths never time out!)
  const path = findPath(cur.tx, cur.tz, goal.tx, goal.tz, false, 9000);
  if (!path) {
    blacklistAct();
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
