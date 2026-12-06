import {
  AI_DEFAULT_COOLDOWN_SEC, AI_INTERRUPT_COOLDOWN_MS, AI_MAX_CALLS_PER_MIN, AI_MIN_GAP_MS,
  AI_PROVIDERS, DEBUG_MODE, pick, tileToWorld, worldToTile
} from './config.js';
import { POLICE_ARMOURY_DOOR, STARTER_BASE_NAME, TILE_OBSTACLE, buildingGrid, buildings, farmWaterPumpTile, mapGrid } from './world.js';
import { MATERIAL_KEYS, supplies } from './supplies.js';
import { ARMOR_TIERS, activeFlares, baseBlueprints, baseCrateTile, baseStash, findPath, getAdjacentWalkableTile, getIndoorAdjacentWalkableTile, getWatchtowerVisionBonus, hasLineOfSight, hasResources, homeBase, isStarterBaseShellReady, isWalkable, securedRoutes, structures, throwFlare } from './base.js';
import { findBestAvailableBed, findNearestSupply, findNearestZombie, findTeammateNeedingHeal, findZombieAttackingBase, findZombieInsideBuilding, getInventoryCount, isItemBlacklisted, isSurvivorInSafeBase, isTargetKeyBlacklisted, survivorHasSurplusForBase, survivorNeedsFromBaseStash, survivors } from './survivors.js';
import { getBestAvailableWeapon, getCombatRange, isGunWeapon } from './weapons.js';
import { dayCount, timeOfDaySec } from './environment.js';
import { getAISettings, getSurvivorAIConfig, hasAnySavedAIKey } from './ui.js';
import { buildObservationReport } from './observe.js';
import { deliverSpeech, executeVerbAction, findNearestChoppableTree, findReachableBarricadeOpening, scoreSearchItemForSurvivor } from './actions.js';
import { addDiaryEntry, hasGrudgeAgainst, isPlaceFullyLooted, isPlaceItemGone, recordMemoryEvent, setSurvivorOpinion, writeFallbackNightDiary } from './memory.js';
import { onNoiseEmitted } from './noise.js';
import { setLiveThoughtFor } from './cinematics.js';
import { RESCUE_LZ_TILE, getActiveAirdrops, getRescueChopperState } from './events.js';
import { incStat, recordAIDebugLine, recordDetectorLine, recordFullSentPrompt } from './telemetry.js';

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

// === FIX_V0911_4_LIVE_AI_PLANS === (Each Live AI call returns a 3-6 step chained plan executed sequentially with zero extra calls until done or hard-broken!)
const VERB_SCHEMA_HINT =
  `VERBS: scout(direction:north|east|northeast|northwest|southeast|south|west), move_to(place|survivor|x,z), ` +
  `search(building), pick_up(item), chop_tree, stash(item?), take_stash(item), say(text,to?), shout(text), follow(survivor), ` +
  `inspect(survivor), give(item,to), trade(offer,with), steal(item,from), use(item,target?), eat, drink, heal(self|name), ` +
  `equip(item), attack(target), build(wall|gate|watchtower|spiketrap), upgrade(wall|gate|watchtower), build_road(place), ` +
  `barricade, repair, craft(wood_armor|steel_armor), break_in(door), flee(where), sleep, drop(item), set_plan(text), write_diary(text), set_opinion(survivor,text,mood), wait.\n` +
  `CHAIN 3-6 ACTIONS into a full multi-step plan (example: move_to Red Barn -> search Red Barn -> chop_tree -> chop_tree -> move_to Maple House -> stash). Code executes every step in order without calling you again unless a step fails or an emergency hits.\n` +
  `Reply ONLY strict JSON (3-6 chained actions): ` +
  `{"thought":"your private honest thought","say":"what you say aloud or null","diary":"optional short diary line or null","actions":[{"verb":"...","args":{}}],"plan":"short","opinions":{"Name":{"text":"...","mood":"trust|ally|grudge|fear|neutral"}}}`;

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
  // === FIX_V0911_3_LOG_EXPORT === (Always record SENT/REPLY/QUEUED/429/FALLBACK/PLAN lines for Download Log!)
  recordAIDebugLine(title, body);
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
  // === FIX_V0912_1_STEP_TIMEOUT === (20s AbortController timeout so a hanging fetch never wedges bucket.inFlight!)
  const fetchWithTimeout = async (url, init, timeoutMs = 20000) => {
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
    try {
      return await fetch(url, ctrl ? { ...init, signal: ctrl.signal } : init);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
  if (provider === 'gemini') {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
    const res = await fetchWithTimeout(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemPrompt }] },
        contents: [{ parts: [{ text: userPrompt }] }],
        generationConfig: { maxOutputTokens: 480, temperature: 0.72, responseMimeType: 'application/json' }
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
    max_tokens: provider === 'groq' ? 900 : 480,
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
  const res = await fetchWithTimeout(url, {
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
  // === FIX_V0912_6_FULL_PROMPT_LOG === (Archive FULL untruncated last 3 SENT prompts per survivor, zero keys!)
  recordFullSentPrompt(s.name, `SENT → ${s.name} [${sCfg.shortLabel}:${sCfg.model}] ${tagLabel}`, userPrompt);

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
    // === FIX_V098_4_AI_FALLBACK_AND_SPACING & FIX_V0912_1_STEP_TIMEOUT === (Fast 3s replan on plan-step failures; 10-12s on other urgent interrupts!)
    const isStepFailReplan = typeof reason === 'string' && reason.startsWith('step_failed:');
    const minUrgGap = isStepFailReplan ? 3000 : (sCfg.provider === 'groq' ? Math.max(AI_INTERRUPT_COOLDOWN_MS, 12000) : AI_INTERRUPT_COOLDOWN_MS);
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
          // === FIX_V0911_4_LIVE_AI_PLANS & FIX_V0911_5_ACTION_OWNER === (Optional inline diary + 3-6 chained actions via setSurvivorAction + PLAN debug log!)
          if (parsed.diary && typeof parsed.diary === 'string' && parsed.diary.trim().toLowerCase() !== 'null') {
            addDiaryEntry(s, worldState.dayCount || dayCount, parsed.diary);
          }
          if (parsed.say && typeof parsed.say === 'string' && parsed.say.trim().toLowerCase() !== 'null') {
            deliverSpeech(s, parsed.say, false, null, (listener, reason, opts) => interruptSurvivorAI(listener, reason, opts), s.lastThought);
          }
          if (Array.isArray(parsed.actions) && parsed.actions.length > 0) {
            const filtered = parsed.actions.filter((a) => a && typeof a.verb === 'string').slice(0, 6);
            if (filtered.length > 0) {
              const planSummary = filtered.map((a) => {
                const argVal = a.args ? (a.args.place || a.args.building || a.args.item || a.args.target || a.args.type || a.args.direction || '') : '';
                return argVal ? `${a.verb}(${argVal})` : a.verb;
              }).join(' -> ');
              appendDebugLog(`PLAN → ${s.name} [${sCfg.shortLabel}] (${filtered.length} steps)`, planSummary);
              const hasSubstantiveAction = filtered.some((a) => !['say', 'shout', 'wait', 'set_plan', 'set_opinion', 'write_diary'].includes(String(a.verb).toLowerCase()));
              const keepActive = !hasSubstantiveAction || Boolean(s.action && (s.action.type === 'shoot' || s.action.type === 'approach_verb'));
              s.currentPlanStepIndex = 0;
              s.lastPlanResult = '';
              setSurvivorAction(s, null, ACTION_PRIORITY.BRAIN, 'ai_plan_received', { setQueue: filtered, keepActive });
            }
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

// === FIX_V0910_10_ACTION_OWNER_LADDER & FIX_V0911_5_ACTION_OWNER ===
// SINGLE owner of s.action / s.path / s.actionQueue / s.sleepingBed / s.pausedPlan!
// Strict ladder: REFLEX (3, can pause/override) > QUEUE (2, active multi-step plan) > BRAIN (1, new plan)
const ACTION_PRIORITY = {
  BRAIN: 1,
  QUEUE: 2,
  REFLEX: 3
};

function releaseActionReservations(s) {
  if (!s) return;
  if (s.action && s.action.type === 'loot' && s.action.target) {
    const srcIt = s.action.target._srcItem || s.action.target;
    if (srcIt.reservedBy === s.id) srcIt.reservedBy = -1;
  }
  if (s.action && s.action.type === 'gather' && s.action.target && s.action.target.item && s.action.target.item.reservedBy === s.id) {
    s.action.target.item.reservedBy = -1;
  }
  // === FIX_V0910_6_TREE_CHOP_VALIDATE === (Release tree reservation whenever chop action ends or cancels!)
  if (s.action && s.action.type === 'chop_tree' && s.action.target && s.action.target.tree && s.action.target.tree.reservedBy === s.id) {
    s.action.target.tree.reservedBy = -1;
  }
}

function setSurvivorAction(s, act, priority = ACTION_PRIORITY.BRAIN, reason = '', opts = {}) {
  if (!s) return false;

  // 1. Bed-entry transition (owned exclusively here so no other module writes s.sleepingBed!)
  if (opts.enterBed) {
    opts.enterBed.occupantId = s.id;
    s.sleepingBed = opts.enterBed;
    return true;
  }

  // 2. Setting a new multi-step plan queue from Live AI
  if (Array.isArray(opts.setQueue)) {
    if (!opts.keepActive && s.action) {
      releaseActionReservations(s);
      if (s.sleepingBed) {
        s.sleepingBed.occupantId = -1;
        s.sleepingBed = null;
        if (s.rig?.zzzSprite) s.rig.zzzSprite.visible = false;
        if (s.rig?.root) s.rig.root.position.set(s.x, 0.06, s.z);
      }
      s.action = null;
      s.actionPriority = 0;
      s.currentQueueVerb = null;
      s.targetBuildingId = -1;
      s.path = [];
      s.pathIndex = 0;
      s.workTimer = 0;
    }
    s.actionQueue = opts.setQueue.slice(0, 6);
    s.pausedPlan = [];
    return true;
  }

  // 3. Resuming a reflex-paused plan
  if (opts.resumePlan) {
    if (!s.pausedPlan || s.pausedPlan.length === 0) return false;
    s.actionQueue = s.pausedPlan.slice(0, 6);
    s.pausedPlan = [];
    recordMemoryEvent(s, `Resumed paused plan (${s.actionQueue.length} step(s) left).`);
    return true;
  }

  const curPrio = s.action ? (s.actionPriority || ACTION_PRIORITY.BRAIN) : 0;

  // Helper: stash remaining plan when a reflex pauses it (instead of wiping!)
  const stashPlanIfRequested = () => {
    if (!opts.pausePlan) return;
    const saved = [];
    if (s.currentQueueVerb && s.action && s.actionPriority === ACTION_PRIORITY.QUEUE) {
      saved.push(s.currentQueueVerb);
    }
    if (Array.isArray(s.actionQueue) && s.actionQueue.length > 0) {
      for (const qv of s.actionQueue) saved.push(qv);
    }
    if (saved.length > 0) {
      s.pausedPlan = saved.slice(0, 6);
      s.pausedPlanSetGameSec = dayCount * 86400 + timeOfDaySec;
      s.actionQueue = [];
      s.currentQueueVerb = null;
    }
  };

  // 4. Clearing action (act === null)
  if (!act) {
    stashPlanIfRequested();
    releaseActionReservations(s);
    if (s.sleepingBed) {
      s.sleepingBed.occupantId = -1;
      s.sleepingBed = null;
      if (s.rig?.zzzSprite) s.rig.zzzSprite.visible = false;
      if (s.rig?.root) s.rig.root.position.set(s.x, 0.06, s.z);
      if (opts.sleepCooldown) s.sleepCooldown = opts.sleepCooldown;
    }
    if (opts.clearQueue) s.actionQueue = [];
    if (opts.clearPausedPlan || opts.hardBreak) s.pausedPlan = [];
    s.action = null;
    s.actionPriority = 0;
    s.currentQueueVerb = null;
    s.targetBuildingId = -1;
    s.path = [];
    s.pathIndex = 0;
    s.workTimer = 0;
    return true;
  }

  // 5. Respect priority ladder: lower priority never clobbers a higher-priority active action unless forced
  if (s.action && !opts.force && priority < curPrio) {
    return false;
  }

  // 6. Compute path BEFORE mutating active state (except direct instant/combat actions)
  let resolvedPath = [];
  let resolvedWorkTimer = 0;
  if (opts.direct) {
    resolvedPath = Array.isArray(opts.path) ? opts.path : [];
    resolvedWorkTimer = opts.workTimer !== undefined ? opts.workTimer : (act.type === 'shoot' ? 0 : 0.55);
  } else {
    const nav = computeActionGoalAndPath(s, act);
    if (!nav.ok) return false;
    resolvedPath = nav.path;
    resolvedWorkTimer = nav.workTimer;
  }

  // 7. Commit transition cleanly
  stashPlanIfRequested();
  if (s.action && s.action !== act) {
    releaseActionReservations(s);
    if (s.sleepingBed && act.type !== 'sleep') {
      s.sleepingBed.occupantId = -1;
      s.sleepingBed = null;
      if (s.rig?.zzzSprite) s.rig.zzzSprite.visible = false;
      if (s.rig?.root) s.rig.root.position.set(s.x, 0.06, s.z);
      if (opts.sleepCooldown) s.sleepCooldown = opts.sleepCooldown;
    }
  }
  if (opts.clearQueue) s.actionQueue = [];
  if (opts.clearPausedPlan || opts.hardBreak) s.pausedPlan = [];

  s.action = act;
  s.actionPriority = priority;
  s.currentQueueVerb = opts.queueVerb || (priority === ACTION_PRIORITY.QUEUE ? s.currentQueueVerb : null);
  s.targetBuildingId = act.target && act.target.buildingId !== undefined ? act.target.buildingId : -1;
  s.path = resolvedPath;
  s.pathIndex = 0;
  s.workTimer = resolvedWorkTimer;
  s.stepProgressX = s.x;
  s.stepProgressZ = s.z;
  s.stepProgressGameSec = dayCount * 86400 + timeOfDaySec;
  return true;
}

// === FIX_V0912_1_STEP_TIMEOUT & FIX_V0912_2_FAILURE_FEEDBACK === (Record step results + fail stuck/unreachable plan step, blacklist 2h, and replan!)
function formatVerbLabel(verbObj) {
  if (!verbObj || !verbObj.verb) return 'step';
  const a = verbObj.args || {};
  const arg = a.place || a.building || a.item || a.target || a.type || a.direction || '';
  return arg ? `${verbObj.verb}(${arg})` : verbObj.verb;
}

function recordStepResult(s, text) {
  if (!s || !text) return;
  if (!Array.isArray(s.recentStepResults)) s.recentStepResults = [];
  const clean = String(text).trim().slice(0, 110);
  if (!clean) return;
  s.recentStepResults.push(clean);
  if (s.recentStepResults.length > 3) s.recentStepResults.shift();
}

function blacklistFailedTarget(s, act, hours = 2) {
  if (!s || !act) return;
  if (!s.badTargets) s.badTargets = new Map();
  const expGH = dayCount * 24 + timeOfDaySec / 3600 + hours;
  const t = act.target;
  if (act.type === 'loot' && t) {
    const srcIt = t._srcItem || t;
    srcIt.reservedBy = -1;
    if (srcIt.id !== undefined) s.badTargets.set(`item:${srcIt.id}`, expGH);
    if (srcIt.tx !== undefined) s.badTargets.set(`tile:${srcIt.tx},${srcIt.tz}`, expGH);
    incStat('unreachableTargetSkips', s.name);
  } else if (act.type === 'gather' && t?.item) {
    t.item.reservedBy = -1;
    s.badTargets.set(`item:${t.item.id}`, expGH);
    s.badTargets.set(`tile:${t.item.tx},${t.item.tz}`, expGH);
    incStat('unreachableTargetSkips', s.name);
  } else if (act.type === 'chop_tree' && t?.tree) {
    if (t.tree.reservedBy === s.id) t.tree.reservedBy = -1;
    s.badTargets.set(`tree:${t.tree.tx},${t.tree.tz}`, expGH);
    incStat('unreachableTargetSkips', s.name);
  } else if (act.type === 'drink_pump') {
    s.badTargets.set('pump', expGH);
    incStat('unreachableTargetSkips', s.name);
  } else if ((act.type === 'goto' || act.type === 'hide') && t && t.tx !== undefined) {
    s.badTargets.set(`goto:${t.tx},${t.tz}`, expGH);
    incStat('unreachableTargetSkips', s.name);
  }
}

function failActivePlanStep(s, reason, blacklistHours = 2) {
  if (!s) return;
  const act = s.action;
  const stepNum = Math.max(1, s.currentPlanStepIndex || 1);
  const vLabel = s.currentQueueVerb ? formatVerbLabel(s.currentQueueVerb) : (act ? `${act.type}(${act.target?.label || ''})` : 'step');
  if (act) blacklistFailedTarget(s, act, blacklistHours);
  const msg = `LAST PLAN FAILED at step ${stepNum} ${vLabel}: ${reason}`;
  s.lastPlanResult = msg;
  s.lastActionError = `${vLabel}: ${reason}`;
  recordStepResult(s, `FAILED ${vLabel}: ${reason}`);
  recordMemoryEvent(s, msg);
  recordDetectorLine('STEP_TIMEOUT', `${s.name} ${msg}`);
  setSurvivorAction(s, null, ACTION_PRIORITY.REFLEX, 'step_timeout_fail', { clearQueue: true, clearPausedPlan: true, hardBreak: true });
  s.aiInterruptedReason = `step_failed: ${vLabel} (${reason})`;
  s.aiNeedsThink = true;
}

// === FIX_V096_SLEEP_KICK & FIX_V0911_4_LIVE_AI_PLANS & FIX_V0911_5_ACTION_OWNER ===
// Only HARD plan-breakers (damage, infection, dusk, extraction, critical HP) clear an active plan!
// Minor noises, distant zombies, and chatter are logged to memory and fed into the next AI call.
function interruptSurvivorAI(s, reason, opts = {}) {
  if (!s || s.dead || s.extracted) return;
  const hardBreak = Boolean(opts.hardBreak);
  if (s.sleepingBed && opts.keepPath && !hardBreak && s.energy < 65) {
    recordMemoryEvent(s, `Slept through nearby talk: ${reason}`);
    return;
  }
  recordMemoryEvent(s, `${hardBreak ? 'Plan interrupted' : 'Noted'}: ${reason}`);

  const hasActivePlan = Boolean(
    (s.actionQueue && s.actionQueue.length > 0) ||
    (s.pausedPlan && s.pausedPlan.length > 0) ||
    (s.action && s.actionPriority === ACTION_PRIORITY.QUEUE)
  );
  if (!hardBreak && hasActivePlan) {
    if (opts.keepPath) {
      s.conversationAwakeTimer = Math.max(s.conversationAwakeTimer || 0, 14);
    }
    return;
  }

  s.aiInterruptedReason = reason;
  s.aiNeedsThink = true;
  if (opts.keepPath) {
    s.conversationAwakeTimer = Math.max(s.conversationAwakeTimer || 0, 26);
  }

  if (s.sleepingBed) {
    setSurvivorAction(s, null, ACTION_PRIORITY.REFLEX, reason, { clearQueue: hardBreak, clearPausedPlan: hardBreak, pausePlan: !hardBreak, sleepCooldown: 8.0 });
    return;
  }

  if (!opts.keepPath && s.action && s.action.type !== 'shoot' && s.action.type !== 'approach_verb') {
    setSurvivorAction(s, null, ACTION_PRIORITY.REFLEX, reason, { clearQueue: hardBreak, clearPausedPlan: hardBreak, hardBreak });
  } else if (hardBreak) {
    // Even if keepPath is true (e.g. fleeing after taking damage), wipe old plan so LLM replans fresh!
    setSurvivorAction(s, null, ACTION_PRIORITY.BRAIN, reason, { setQueue: [], keepActive: true });
  }
}

// === FIX_V099_7_SLEEP_LOOP & FIX_V0911_4_LIVE_AI_PLANS === (Minor noises NEVER wipe active plans or wake sleepers — logged to memory for next call!)
onNoiseEmitted((noise) => {
  if (noise.radius < 22) return;
  const cfg = getAISettings();
  if (!cfg.enabled || !hasAnySavedAIKey(cfg)) return;
  for (const s of survivors) {
    if (s.dead || s.extracted || s.sleepingBed) continue;
    if (noise.sourceId === s.id) continue;
    const d = Math.hypot(s.x - noise.x, s.z - noise.z);
    if (d <= 30 && d > 1.5) {
      const hasPlan = Boolean(
        (s.actionQueue && s.actionQueue.length > 0) ||
        (s.pausedPlan && s.pausedPlan.length > 0) ||
        (s.action && s.actionPriority === ACTION_PRIORITY.QUEUE)
      );
      if (hasPlan) {
        recordMemoryEvent(s, `Heard ${noise.label} (${Math.round(d)}m away) while executing plan.`);
      } else {
        interruptSurvivorAI(s, `heard ${noise.label} (${Math.round(d)}m away)`, { keepPath: true, hardBreak: false });
      }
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
    // === FIX_V098_1_RETURN_BEFORE_DUSK & FIX_V0914_2_INFECTION_OVERRIDES_DUSK === (Skip dusk return reflex if infected!)
    if (homeBase && !s.infected && !isSurvivorInSafeBase(s) && !findNearestZombie(s.x, s.z, 8, false)) {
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

function applyReflexIfWaiting(s, worldState = null) {
  const act = choosePureReflexAction(s, worldState);
  if (act) {
    if (act.type === 'shoot') {
      return setSurvivorAction(s, act, ACTION_PRIORITY.REFLEX, 'waiting_shoot_reflex', { direct: true, path: [], workTimer: 0, pausePlan: true });
    }
    if (act.type === 'hide') {
      return setSurvivorAction(s, act, ACTION_PRIORITY.REFLEX, 'waiting_hide_reflex', { direct: true, path: [{ tx: act.target.tx, tz: act.target.tz }], workTimer: 0, pausePlan: true });
    }
  }
  // === FIX_V0915_3_IDLE_DURING_AI_PAUSE === (Run cheap holding task while AI call is in flight so survivor never stands frozen!)
  if (worldState && !s.action && !s.sleepingBed && !s.collapsedAsleep && !s.indoorRest) {
    const noPlan = (!s.actionQueue || s.actionQueue.length === 0) && (!s.pausedPlan || s.pausedPlan.length === 0);
    if (noPlan) return tryStartHoldingTask(s, worldState);
  }
  return false;
}

// === FIX_V0915_3_IDLE_DURING_AI_PAUSE === (Cheap holding tasks while waiting on queued / 429-paused / 503-retrying AI — never wipes active plans!)
function isSurvivorAwaitingAI(s) {
  if (!s || s.dead || s.extracted) return false;
  if (isSurvivorWaitingOnAI(s.id) || s.aiNeedsThink) return true;
  const now = Date.now();
  if ((aiNextCallMsBySurvivor.get(s.id) || 0) > now) return true;
  for (const b of providerQueues.values()) {
    if (b.jobs.some((j) => j.survivor && j.survivor.id === s.id)) return true;
  }
  const sCfg = resolveEffectiveAIConfig(s.name);
  if (sCfg.enabled) {
    const b = getProviderBucket(sCfg.bucketKey || sCfg.provider);
    if (getBucketWaitMs(b, now) > 0) return true;
  }
  return false;
}

function chooseHoldingTaskAction(s, worldState) {
  const hNow = worldState.hour;
  const isNight = hNow >= 19.5 || hNow < 5.5;
  const cur = worldToTile(s.x, s.z);
  const curBId = buildingGrid[cur.tz]?.[cur.tx] ?? -1;
  const nowGH = dayCount * 24 + hNow;

  // 1. Infected + knows a cure source -> keep moving toward it / cure immediately!
  if (s.infected) {
    if ((s.inventory.antibiotics || 0) > 0) {
      return { type: 'eat', target: { item: 'antibiotics' }, _direct: true };
    }
    if (homeBase && baseCrateTile && (baseStash.antibiotics || 0) > 0) {
      return { type: 'goto', target: { tx: baseCrateTile.tx, tz: baseCrateTile.tz, buildingId: homeBase.id, takeStash: 'antibiotics', label: 'Base Crate (antibiotics)' } };
    }
    for (const ad of getActiveAirdrops()) {
      const abDrop = ad.items.find((it) => it && !it.taken && it.type === 'antibiotics' && (it.reservedBy === -1 || it.reservedBy === s.id) && !isItemBlacklisted(s, it, nowGH));
      if (abDrop) return { type: 'loot', target: abDrop };
    }
    let bestAb = null;
    let bestAbD = Infinity;
    for (const it of supplies) {
      if (it.taken || it.type !== 'antibiotics') continue;
      if (it.reservedBy !== -1 && it.reservedBy !== s.id) continue;
      if (isItemBlacklisted(s, it, nowGH)) continue;
      if (it.buildingId >= 0) {
        const bName = buildings[it.buildingId]?.name;
        if (bName && isPlaceItemGone(s, bName, 'antibiotics')) continue;
      }
      const d = Math.hypot(it.wx - s.x, it.wz - s.z);
      if (d < bestAbD) { bestAbD = d; bestAb = it; }
    }
    if (bestAb) return { type: 'loot', target: bestAb };
  }

  // 2. Night -> stay indoors, repair/barricade if wood available, else rest!
  if (isNight) {
    if (curBId < 0 && homeBase) {
      const dest = pick(homeBase.interiorTiles) || homeBase.centerTile;
      if (dest) return { type: 'goto', target: { tx: dest.tx, tz: dest.tz, buildingId: homeBase.id, label: homeBase.name } };
    }
    if (hasResources(s, { wood: 1 })) {
      const dmg = structures.find((st) => st.hp > 0 && st.hp < st.maxHp * 0.90);
      if (dmg && homeBase && curBId === homeBase.id) {
        return { type: 'repair', target: { structureId: dmg.id, buildingId: homeBase.id } };
      }
      const openDoorOrWin = findReachableBarricadeOpening(s, homeBase);
      if (openDoorOrWin) return { type: 'barricade', target: openDoorOrWin };
    }
    if (s.sleepCooldown <= 0 && !findNearestZombie(s.x, s.z, 7.5, true)) {
      const bed = findBestAvailableBed(s, true);
      if (bed) return { type: 'sleep', target: bed };
    }
    if (curBId >= 0 && !findZombieInsideBuilding(curBId)) {
      return { type: '_indoorRest' };
    }
    return null;
  }

  // 3. Day -> stash surplus in Base Crate, chop nearby tree if holding axe, else loot nearest unlooted building within ~40m!
  if (homeBase && baseCrateTile && survivorHasSurplusForBase(s)) {
    return { type: 'goto', target: { tx: baseCrateTile.tx, tz: baseCrateTile.tz, buildingId: homeBase.id, depositStash: true, depositItem: null, label: 'Base Crate (stash)' } };
  }
  if (s.weapons && s.weapons.includes('axe')) {
    const tr = findNearestChoppableTree(s, 40);
    if (tr) {
      const adj = getAdjacentWalkableTile(tr.tx, tr.tz, cur.tx, cur.tz, false);
      if (adj) return { type: 'chop_tree', target: { tx: adj.tx, tz: adj.tz, tree: tr, buildingId: -1, label: 'chop tree' } };
    }
  }
  if (getInventoryCount(s) < s.capacity) {
    let bestItem = null;
    let bestScore = -Infinity;
    for (const it of supplies) {
      if (it.taken || it.buildingId < 0) continue;
      if (it.reservedBy !== -1 && it.reservedBy !== s.id) continue;
      if (isItemBlacklisted(s, it, nowGH)) continue;
      const b = buildings[it.buildingId];
      if (!b || isPlaceFullyLooted(s, b.name)) continue;
      const d = Math.hypot(it.wx - s.x, it.wz - s.z);
      if (d > 40) continue;
      const sc = scoreSearchItemForSurvivor(s, it, b.type);
      if (sc > bestScore) { bestScore = sc; bestItem = it; }
    }
    if (bestItem) return { type: 'loot', target: bestItem };
  }
  return null;
}

function tryStartHoldingTask(s, worldState) {
  const act = chooseHoldingTaskAction(s, worldState);
  if (!act) return false;
  if (act.type === '_indoorRest') {
    s.indoorRest = true;
    return true;
  }
  act._isHoldingTask = true;
  const opts = act._direct ? { direct: true, path: [], workTimer: 0.45 } : {};
  return setSurvivorAction(s, act, ACTION_PRIORITY.BRAIN, 'holding_task', opts);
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
  const hNow = worldState.hour;

  for (const s of survivors) {
    if (s.dead || s.extracted) continue;

    // 1. Passing zombies check: outside ~8m ignored; inside 8m while on a plan logs to memory (DANGER_REFLEX handles real close danger via pause/resume!)
    const closeVisZ = findNearestZombie(s.x, s.z, 8, true);
    if (closeVisZ && !s.sawCloseZombie) {
      s.sawCloseZombie = true;
      const nowMs = Date.now();
      if (aiActive) {
        const hasPlan = Boolean((s.actionQueue && s.actionQueue.length > 0) || (s.action && s.actionPriority === ACTION_PRIORITY.QUEUE));
        if (hasPlan && closeVisZ.dist > 4.5) {
          recordMemoryEvent(s, `Spotted ${closeVisZ.zombie.zType} zombie ${Math.round(closeVisZ.dist)}m away while on plan.`);
        } else if (nowMs - (s.lastZombieIntMs || 0) >= 30000) {
          s.lastZombieIntMs = nowMs;
          const alreadyFleeing = Boolean(s.action && s.action.type === 'hide');
          interruptSurvivorAI(s, `zombie spotted ${Math.round(closeVisZ.dist)}m away!`, {
            keepPath: alreadyFleeing || closeVisZ.dist > 4.5,
            hardBreak: false
          });
        }
      }
    } else if (!closeVisZ) {
      s.sawCloseZombie = false;
    }

    // 2. Hard plan-breaker: critically wounded (HP < 30)
    if (s.health < 30 && !s.lowHpInterrupted) {
      s.lowHpInterrupted = true;
      if (aiActive) interruptSurvivorAI(s, `critically wounded (${Math.round(s.health)} HP)!`, { keepPath: false, hardBreak: true });
    } else if (s.health >= 40) {
      s.lowHpInterrupted = false;
    }

    // 3. Hard plan-breaker: dusk (~17:30) while outdoors away from Maple House (once per day!)
    // === FIX_V0914_2_INFECTION_OVERRIDES_DUSK === (Never abort an infected survivor's hospital run at dusk!)
    if (aiActive && homeBase && !s.infected && !isSurvivorInSafeBase(s) && hNow >= 17.5 && hNow < 19.5 && s.lastDuskBreakDay !== dayCount) {
      s.lastDuskBreakDay = dayCount;
      interruptSurvivorAI(s, 'dusk approaching (17:30) — plan return to Maple House!', { keepPath: false, hardBreak: true });
    }

    if (isSurvivorWaitingOnAI(s.id)) {
      applyReflexIfWaiting(s, worldState);
      continue;
    }

    // === FIX_V0912_3_SURVIVAL_REFLEX === (Code-level survival reflex runs regardless of active AI plan; pauses & resumes plan!)
    const nowGSec = dayCount * 86400 + timeOfDaySec;
    const nowGH = dayCount * 24 + hNow;
    const inCombatReflex = Boolean(s.action && (s.action.type === 'shoot' || s.action.type === 'hide') && s.actionPriority >= ACTION_PRIORITY.REFLEX);
    const alreadySurvivalReflex = Boolean(s.action && s.actionPriority >= ACTION_PRIORITY.REFLEX && (s.action.type === 'drink' || s.action.type === 'eat' || s.action.type === 'drink_pump' || s.action.target?.consumeOnArrival || s.action.type === 'sleep'));
    if (!inCombatReflex && !alreadySurvivalReflex && !s.sleepingBed && !s.collapsedAsleep && !s.indoorRest) {
      const tryNearbyConsumeReflex = (itemType) => {
        // 1. Bag has it -> consume immediately!
        if ((s.inventory[itemType] || 0) > 0) {
          const act = itemType === 'water' ? { type: 'drink', target: { item: 'water' } } : { type: 'eat', target: { item: 'food' } };
          return setSurvivorAction(s, act, ACTION_PRIORITY.REFLEX, `reflex_${itemType}_bag`, { direct: true, path: [], workTimer: 0.45, pausePlan: true });
        }
        // 2. Shelf within ~10m -> walk over and consume immediately (works even if bag is full!)
        let bestIt = null;
        let bestD = 10.5;
        for (const it of supplies) {
          if (it.taken || it.type !== itemType) continue;
          if (it.reservedBy !== -1 && it.reservedBy !== s.id) continue;
          if (isItemBlacklisted(s, it, nowGH)) continue;
          const d = Math.hypot(it.wx - s.x, it.wz - s.z);
          if (d <= bestD) { bestD = d; bestIt = it; }
        }
        if (bestIt) {
          const ok = setSurvivorAction(s, { type: 'loot', target: { ...bestIt, _srcItem: bestIt, consumeOnArrival: itemType } }, ACTION_PRIORITY.REFLEX, `reflex_${itemType}_shelf`, { pausePlan: true });
          if (ok) return true;
        }
        // 3. Base Crate within ~10m -> take & consume immediately!
        if (homeBase && baseCrateTile && (baseStash[itemType] || 0) > 0) {
          const cp = tileToWorld(baseCrateTile.tx, baseCrateTile.tz);
          if (Math.hypot(cp.x - s.x, cp.z - s.z) <= 10.5) {
            const ok = setSurvivorAction(s, { type: 'goto', target: { tx: baseCrateTile.tx, tz: baseCrateTile.tz, buildingId: homeBase.id, takeStash: itemType, consumeOnArrival: itemType, label: `Base Crate (${itemType})` } }, ACTION_PRIORITY.REFLEX, `reflex_${itemType}_stash`, { pausePlan: true });
            if (ok) return true;
          }
        }
        // 4. Farm Water Pump within ~10m for water!
        if (itemType === 'water' && !isTargetKeyBlacklisted(s, 'pump', nowGH)) {
          const pp = tileToWorld(farmWaterPumpTile.tx, farmWaterPumpTile.tz);
          if (Math.hypot(pp.x - s.x, pp.z - s.z) <= 10.5) {
            const curT = worldToTile(s.x, s.z);
            const pAdj = getAdjacentWalkableTile(farmWaterPumpTile.tx, farmWaterPumpTile.tz, curT.tx, curT.tz, false);
            if (pAdj && setSurvivorAction(s, { type: 'drink_pump', target: { tx: pAdj.tx, tz: pAdj.tz, buildingId: -1 } }, ACTION_PRIORITY.REFLEX, 'reflex_water_pump', { pausePlan: true })) {
              return true;
            }
          }
        }
        // === FIX_V0913_1_SURVIVAL_REFLEX_NO_CANCEL === (NEVER cancel an active walk! If none within 10m, walk directly to nearest shelf/crate/pump and consume on arrival!)
        const alreadyWalking = Boolean(s.action && Array.isArray(s.path) && s.pathIndex < s.path.length);
        if (alreadyWalking) {
          const destLbl = String(s.action.target?.label || '').toLowerCase();
          const headingForNeed = Boolean(
            s.action.type === 'drink_pump' ||
            s.action.target?.consumeOnArrival === itemType ||
            s.action.target?.takeStash === itemType ||
            (s.action.type === 'loot' && (s.action.target?._srcItem?.type === itemType || s.action.target?.type === itemType)) ||
            destLbl.includes('grocery') || destLbl.includes('pump') || destLbl.includes('farm') || destLbl.includes(itemType)
          );
          if (headingForNeed) return false;
        }
        // Try routing directly to nearest available consumable on map (shelf, Base Crate, or Farm Water Pump) so they NEVER ping-pong or die en route!
        let farBest = null;
        let farBestD = Infinity;
        for (const it of supplies) {
          if (it.taken || it.type !== itemType) continue;
          if (it.reservedBy !== -1 && it.reservedBy !== s.id) continue;
          if (isItemBlacklisted(s, it, nowGH)) continue;
          const d = Math.hypot(it.wx - s.x, it.wz - s.z);
          if (d < farBestD) { farBestD = d; farBest = it; }
        }
        const pumpPos = itemType === 'water' ? tileToWorld(farmWaterPumpTile.tx, farmWaterPumpTile.tz) : null;
        const pumpD = pumpPos && !isTargetKeyBlacklisted(s, 'pump', nowGH) ? Math.hypot(pumpPos.x - s.x, pumpPos.z - s.z) : Infinity;
        if (itemType === 'water' && pumpD < farBestD) {
          const curT = worldToTile(s.x, s.z);
          const pAdj = getAdjacentWalkableTile(farmWaterPumpTile.tx, farmWaterPumpTile.tz, curT.tx, curT.tz, false);
          if (pAdj && setSurvivorAction(s, { type: 'drink_pump', target: { tx: pAdj.tx, tz: pAdj.tz, buildingId: -1, label: 'Farm Water Pump' } }, ACTION_PRIORITY.REFLEX, 'reflex_water_pump_far', { pausePlan: true })) {
            return true;
          }
        }
        if (farBest) {
          const bLbl = farBest.buildingId >= 0 ? buildings[farBest.buildingId].name : 'nearby';
          const ok = setSurvivorAction(s, { type: 'loot', target: { ...farBest, _srcItem: farBest, consumeOnArrival: itemType, label: `${bLbl} (${itemType})` } }, ACTION_PRIORITY.REFLEX, `reflex_${itemType}_far_shelf`, { pausePlan: true });
          if (ok) return true;
        }
        if (homeBase && baseCrateTile && (baseStash[itemType] || 0) > 0) {
          const ok = setSurvivorAction(s, { type: 'goto', target: { tx: baseCrateTile.tx, tz: baseCrateTile.tz, buildingId: homeBase.id, takeStash: itemType, consumeOnArrival: itemType, label: `Base Crate (${itemType})` } }, ACTION_PRIORITY.REFLEX, `reflex_${itemType}_far_stash`, { pausePlan: true });
          if (ok) return true;
        }
        // Only if zero reachable sources exist anywhere -> notify AI once per game-hour without cancelling active walk
        if (aiActive && !alreadyWalking && nowGSec - (s.lastSurvivalReflexGoalGameSec || -9999) >= 3600) {
          s.lastSurvivalReflexGoalGameSec = nowGSec;
          const needVerb = itemType === 'water' ? 'get water' : 'get food';
          s.lastPlanResult = `URGENT SURVIVAL NEED: ${itemType === 'water' ? `Thirst ${Math.round(s.thirst)}%` : `Hunger ${Math.round(s.hunger)}%`} and no reachable ${itemType} found — ${needVerb}!`;
          interruptSurvivorAI(s, `critical ${itemType} (<15%) — ${needVerb}!`, { keepPath: true, hardBreak: false });
        }
        return false;
      };

      if (s.thirst < 15) {
        if (tryNearbyConsumeReflex('water')) continue;
      } else if (s.hunger < 15) {
        if (tryNearbyConsumeReflex('food')) continue;
      }

      // Energy < 10% at night and inside a building -> sleep now (bed in building, known bed, or safe indoor rest in bedless stores!)
      const isNightNow = hNow >= 20 || hNow < 5.5;
      const curTileNow = worldToTile(s.x, s.z);
      const curBIdNow = buildingGrid[curTileNow.tz][curTileNow.tx];
      if (isNightNow && curBIdNow >= 0 && s.energy < 10 && s.sleepCooldown <= 0) {
        const localIntruder = findZombieInsideBuilding(curBIdNow);
        if (!localIntruder) {
          const sameB = buildings[curBIdNow];
          const sameBBed = sameB?.beds?.find((b) => (b.occupantId === -1 || b.occupantId === s.id) && getIndoorAdjacentWalkableTile(b.tx, b.tz, b.buildingId, curTileNow.tx, curTileNow.tz));
          if (sameBBed && setSurvivorAction(s, { type: 'sleep', target: sameBBed }, ACTION_PRIORITY.REFLEX, 'night_indoor_sleep_reflex', { pausePlan: true })) {
            continue;
          }
          // Bedless indoor building (e.g. Grocery Store) -> pause plan and rest safely indoors instead of collapsing at 0 energy!
          setSurvivorAction(s, null, ACTION_PRIORITY.REFLEX, 'night_indoor_floor_rest', { pausePlan: true });
          s.indoorRest = true;
          continue;
        }
      }
    }

    // 4. Resume a reflex-paused multi-step plan once reflex finished & NO visible zombie is threatening (LOS check + 30 game-min safety timeout!)
    if (!s.action && !s.sleepingBed && !s.collapsedAsleep && !s.indoorRest && (!s.actionQueue || s.actionQueue.length === 0) && s.pausedPlan && s.pausedPlan.length > 0) {
      const pauseAgeSec = nowGSec - (s.pausedPlanSetGameSec || nowGSec);
      const visThreat = findNearestZombie(s.x, s.z, 7.5, true);
      if (!visThreat || pauseAgeSec >= 1800) {
        setSurvivorAction(s, null, ACTION_PRIORITY.QUEUE, 'resume_paused_plan', { resumePlan: true });
      }
    }

    // 5. Execute active multi-step plan queue step by step (NO new API call until plan ends or a step genuinely fails!)
    if (s.actionQueue && s.actionQueue.length > 0) {
      while (s.actionQueue.length > 0) {
        const peek = s.actionQueue[0];
        const vLow = peek && typeof peek.verb === 'string' ? peek.verb.trim().toLowerCase() : '';
        const isInstant = ['say', 'shout', 'set_plan', 'write_diary', 'set_opinion', 'equip'].includes(vLow);
        if (s.action && !isInstant) break;
        const nextVerb = s.actionQueue.shift();
        s.currentPlanStepIndex = (s.currentPlanStepIndex || 0) + 1;
        const stepIdx = s.currentPlanStepIndex;
        const vLabel = formatVerbLabel(nextVerb);
        const res = executeVerbAction(s, nextVerb, worldState, (listener, reason, opts) => interruptSurvivorAI(listener, reason, opts));
        if (res.status === 'invalid') {
          // === FIX_V0912_1_STEP_TIMEOUT & FIX_V0912_2_FAILURE_FEEDBACK === (Report exact failed step at top of next prompt & replan fast!)
          const failMsg = `LAST PLAN FAILED at step ${stepIdx} ${vLabel}: ${res.reason}`;
          s.lastPlanResult = failMsg;
          s.lastActionError = `${vLabel}: ${res.reason}`;
          recordStepResult(s, `FAILED ${vLabel}: ${res.reason}`);
          recordMemoryEvent(s, failMsg);
          setSurvivorAction(s, null, ACTION_PRIORITY.BRAIN, 'plan_step_invalid', { clearQueue: true, clearPausedPlan: true });
          s.aiInterruptedReason = `step_failed: ${vLabel}`;
          s.aiNeedsThink = true;
          break;
        } else if (res.status === 'done') {
          recordStepResult(s, `${vLabel}: OK`);
        } else if (res.status === 'action' && res.action) {
          const ok = setSurvivorAction(s, res.action, ACTION_PRIORITY.QUEUE, `queue:${nextVerb.verb}`, { queueVerb: nextVerb });
          if (!ok) {
            const failMsg = `LAST PLAN FAILED at step ${stepIdx} ${vLabel}: could not reach target (no valid path)`;
            s.lastPlanResult = failMsg;
            s.lastActionError = `${vLabel}: no valid path`;
            recordStepResult(s, `FAILED ${vLabel}: unreachable`);
            recordMemoryEvent(s, failMsg);
            setSurvivorAction(s, null, ACTION_PRIORITY.BRAIN, 'plan_step_no_path', { clearQueue: true, clearPausedPlan: true });
            s.aiInterruptedReason = `step_failed: ${vLabel} unreachable`;
            s.aiNeedsThink = true;
          }
          break;
        }
      }
      if (s.action) continue;
    }

    if (s.sleepingBed && !s.aiNeedsThink) continue;
    if (s.collapsedAsleep || s.indoorRest) continue;

    // 6. Sleep reflex (PAUSES active plan instead of wiping it so survivor can resume after waking!)
    const mustSleepNow = ((hNow >= 21 || hNow < 5) && s.energy < 60) || s.energy < 15;
    if (mustSleepNow && s.sleepCooldown <= 0 && !s.sleepingBed && !(s.action && (s.action.type === 'sleep' || s.action.type === 'shoot'))) {
      if (!findNearestZombie(s.x, s.z, 8, true)) {
        const bed = findBestAvailableBed(s, true);
        if (bed) {
          s.conversationAwakeTimer = 0;
          s.aiNeedsThink = false;
          setSurvivorAction(s, { type: 'sleep', target: bed }, ACTION_PRIORITY.REFLEX, 'sleep_reflex', { pausePlan: true });
          continue;
        }
      }
    }

    // 7. Ask Live AI ONLY when plan is completely done (or hard-broken / step failed / running a low-priority holding task)
    const noPendingPlan = (!s.actionQueue || s.actionQueue.length === 0) && (!s.pausedPlan || s.pausedPlan.length === 0);
    const onHoldingTask = Boolean(s.action && s.action._isHoldingTask);
    if (aiActive && (!s.action || onHoldingTask || s.aiNeedsThink) && noPendingPlan) {
      const isUrgent = Boolean(s.aiInterruptedReason);
      const reason = s.aiInterruptedReason || '';
      if (enqueueSurvivorThink(s, worldState, isUrgent, reason)) {
        s.aiInterruptedReason = '';
      }
      // === FIX_V0915_3_IDLE_DURING_AI_PAUSE === (If still idle while AI is queued/paused/retrying, run a non-destructive holding task!)
      if (!s.action && isSurvivorAwaitingAI(s)) {
        tryStartHoldingTask(s, worldState);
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

function findNextBlueprintToBuild(skipExtraWoodWalls = false) {
  // === FIX_V0910_2_UPGRADE_GOAL === (Once starter shell exists, prioritize gates/watchtowers/traps over redundant wood walls!)
  const prioOrder = skipExtraWoodWalls ? ['gate', 'watchtower', 'spiketrap'] : ['gate', 'wall', 'watchtower', 'spiketrap'];
  for (const wantType of prioOrder) {
    for (const bp of baseBlueprints) {
      if (bp.structureType !== wantType) continue;
      const existing = structures.find((st) => st.hp > 0 && st.tx === bp.tx && st.tz === bp.tz && st.type === bp.structureType);
      if (existing) continue;
      return bp;
    }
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

// === FIX_V0910_11_SHARED_VERBS === (Returns standard { verb, args } objects executed via actions.js executeVerbAction()!)
function chooseRuleAction(survivor, worldState) {
  const { hour } = worldState;
  const isNight = hour >= 20 || hour < 5.5;
  const isDusk = hour >= 17.5 || hour < 5.5;
  const inv = survivor.inventory;
  const inBase = isSurvivorInSafeBase(survivor);
  const cur = worldToTile(survivor.x, survivor.z);
  const nowGH = dayCount * 24 + hour;
  const ret = (verb, args = {}) => {
    if (verb) incStat('ruleBrainActions', survivor.name);
    return verb ? { verb, args } : null;
  };

  // Rescue Helicopter landed -> sprint to Downtown Park LZ!
  const chopper = getRescueChopperState();
  if (chopper.state === 'descending' || chopper.state === 'landed') {
    return ret('move_to', { place: 'Downtown Park LZ' });
  }

  // === FIX_V099_1_UNREACHABLE_TARGET_BLACKLIST & FIX_V0910_9_MINOR === (Use Farm Water Pump when closer than bottled water or already on East/Farm side!)
  const pumpWorld = tileToWorld(farmWaterPumpTile.tx, farmWaterPumpTile.tz);
  const distToPump = Math.hypot(pumpWorld.x - survivor.x, pumpWorld.z - survivor.z);
  const pumpReachable = !isTargetKeyBlacklisted(survivor, 'pump', nowGH) && Boolean(getAdjacentWalkableTile(farmWaterPumpTile.tx, farmWaterPumpTile.tz, cur.tx, cur.tz, false));

  if (survivor.thirst < 36) {
    if (inv.water > 0) return ret('drink');
    if (baseStash.water > 0 && baseCrateTile && homeBase) {
      return ret('take_stash', { item: 'water' });
    }
    const wItem = findNearestSupply(survivor, ['water'], ['grocery', 'mall', 'farmhouse', 'house']);
    const distToWItem = wItem ? Math.hypot(wItem.wx - survivor.x, wItem.wz - survivor.z) : Infinity;
    if (pumpReachable && (distToPump < distToWItem || (!wItem))) {
      return ret('drink_pump');
    }
    if (wItem) return ret('loot', { _item: wItem });
  }
  if (survivor.hunger < 30) {
    if (inv.food > 0) return ret('eat');
    if (baseStash.food > 0 && baseCrateTile && homeBase) {
      return ret('take_stash', { item: 'food' });
    }
    const fItem = findNearestSupply(survivor, ['food'], ['grocery', 'farmhouse', 'mall', 'house']);
    if (fItem) return ret('loot', { _item: fItem });
  }

  // === FIX_V099_6_RULE_BRAIN_DEFENSE_AND_INFECTION === (Cure self, share antibiotics with infected teammate, or fetch from Hospital/Pharmacy!)
  if (survivor.infected) {
    if ((inv.antibiotics || 0) > 0) return ret('use', { item: 'antibiotics' });
    if ((baseStash.antibiotics || 0) > 0 && baseCrateTile && homeBase) {
      return ret('take_stash', { item: 'antibiotics' });
    }
    const ab = findNearestSupply(survivor, ['antibiotics'], ['hospital', 'pharmacy']);
    if (ab) return ret('loot', { _item: ab });
  }
  if ((inv.antibiotics || 0) > 0 && !survivor.infected) {
    const infMate = survivors.find((o) => !o.dead && !o.extracted && o.id !== survivor.id && o.infected && (o.inventory.antibiotics || 0) === 0);
    if (infMate) {
      const mt = worldToTile(infMate.x, infMate.z);
      const adj = getAdjacentWalkableTile(mt.tx, mt.tz, cur.tx, cur.tz, false) || mt;
      return ret('move_to', { _dest: { tx: adj.tx, tz: adj.tz, buildingId: -1, giveTargetId: infMate.id, giveItem: 'antibiotics', label: `give antibiotics to ${infMate.name}` } });
    }
  }

  // Immediate Combat & Defense
  const watchBonus = inBase ? getWatchtowerVisionBonus() : Math.floor(getWatchtowerVisionBonus() * 0.5);
  const combatRange = getCombatRange(survivor, watchBonus);
  const threat = findNearestZombie(survivor.x, survivor.z, Math.max(combatRange, 8), true);

  if (isNight && !inBase && inv.flare > 0 && survivor.flareCooldown <= 0 && activeFlares.length < 2) {
    if ((threat && threat.dist < 10) || survivor.battery <= 8) {
      const dest = homeBase ? pick(homeBase.interiorTiles) : { tx: 33, tz: 124 };
      return ret('flee', { _dest: { tx: dest.tx, tz: dest.tz, buildingId: homeBase ? homeBase.id : -1, dropFlare: true } });
    }
  }

  if (threat) {
    const bestW = getBestAvailableWeapon(survivor, threat.dist);
    if (isGunWeapon(bestW) || threat.dist <= 4.5) return ret('attack', { target: 'zombie', _zombie: threat.zombie });
    if (threat.dist < 7 && homeBase) {
      const dest = pick(homeBase.interiorTiles);
      return ret('flee', { _dest: { tx: dest.tx, tz: dest.tz, buildingId: homeBase.id } });
    }
  }

  if (homeBase && inBase) {
    const intruder = findZombieInsideBuilding(homeBase.id);
    if (intruder) {
      if (hasLineOfSight(survivor.x, survivor.z, intruder.x, intruder.z, false)) return ret('attack', { target: 'zombie', _zombie: intruder });
      const it = worldToTile(intruder.x, intruder.z);
      return ret('move_to', { _dest: { tx: it.tx, tz: it.tz, buildingId: homeBase.id, label: 'defend the base' } });
    }
  }

  // === FIX_V0910_4_DAY_CLEAR_NIGHT_INSIDE === (At night, defend strictly from INSIDE Maple House — never step outside into the street!)
  if (homeBase && survivor.health > 40) {
    const attacker = findZombieAttackingBase();
    if (attacker && attacker.targetBarricade) {
      const dr = attacker.targetBarricade;
      if (hasLineOfSight(survivor.x, survivor.z, attacker.x, attacker.z, false) && Math.hypot(attacker.x - survivor.x, attacker.z - survivor.z) <= Math.max(combatRange, 4.0)) {
        return ret('attack', { target: 'zombie', _zombie: attacker });
      }
      if (!isNight) {
        const doorAdj = getAdjacentWalkableTile(dr.tx, dr.tz, cur.tx, cur.tz, false);
        if (doorAdj) return ret('move_to', { _dest: { tx: doorAdj.tx, tz: doorAdj.tz, buildingId: homeBase.id, label: 'defend perimeter' } });
      } else if (inBase) {
        const indoorDef = getIndoorAdjacentWalkableTile(dr.tx, dr.tz, homeBase.id, cur.tx, cur.tz);
        if (indoorDef && Math.hypot(indoorDef.tx - cur.tx, indoorDef.tz - cur.tz) > 1.2) {
          return ret('move_to', { _dest: { tx: indoorDef.tx, tz: indoorDef.tz, buildingId: homeBase.id, label: 'hold doorway inside base' } });
        }
      }
    }
  }

  // Self-care & equip crafted armour
  if (survivor.health < 74 && (inv.bandage || 0) > 0) return ret('use', { item: 'bandage' });
  if (survivor.pendingEquipArmorTier > survivor.armorTier) {
    return ret('equip', { item: `armor_t${survivor.pendingEquipArmorTier}` });
  }
  if (survivor.thirst < 58 && inv.water > 0) return ret('drink');
  if (survivor.hunger < 58 && inv.food > 0) return ret('eat');

  if ((inv.bandage || 0) > 0) {
    const patient = findTeammateNeedingHeal(survivor);
    if (patient && !hasGrudgeAgainst(survivor, patient.name)) {
      return ret('heal', { target: patient.name });
    }
  }

  if (!homeBase) {
    const starter = buildings.find((b) => b.name === STARTER_BASE_NAME) || buildings[0];
    const dest = pick(starter.interiorTiles);
    return ret('move_to', { _dest: { tx: dest.tx, tz: dest.tz, buildingId: starter.id, claimBase: true, label: starter.name } });
  }

  // === FIX_V099_5_RULE_BRAIN_NIGHT_SAFETY === (Distance-aware return-before-dusk ABOVE all loot/axe/chop branches! Nobody stays out after 20:00!)
  const hbPos = tileToWorld(homeBase.centerTile.tx, homeBase.centerTile.tz);
  const distToBase = Math.hypot(survivor.x - hbPos.x, survivor.z - hbPos.z);
  const hoursToBase = distToBase / 34;
  const mustHeadHomeForDusk = !inBase && (((hour + hoursToBase) >= 17.5 && hour < 22.0) || hour >= 18.0 || hour < 5.5);
  const stayIndoorsNight = hour >= 18.5 || hour < 5.5;

  if (mustHeadHomeForDusk) {
    if (baseCrateTile && survivorHasSurplusForBase(survivor)) {
      return ret('stash');
    }
    const dest = pick(homeBase.interiorTiles);
    return ret('move_to', { _dest: { tx: dest.tx, tz: dest.tz, buildingId: homeBase.id, label: homeBase.name } });
  }

  // Base Crate pickup when needed (including 1 spare antibiotics if stash has >= 2!)
  const stashNeed = survivorNeedsFromBaseStash(survivor);
  if (stashNeed && baseCrateTile && (inBase || isDusk || survivor.hunger < 45 || survivor.thirst < 45 || survivor.health < 60)) {
    return ret('take_stash', { item: stashNeed });
  }
  // === FIX_V0910_3_ANTIBIOTICS_STOCKPILE === (Carry 1 spare antibiotics per survivor when crate has surplus!)
  if (inBase && (inv.antibiotics || 0) === 0 && (baseStash.antibiotics || 0) >= 2 && baseCrateTile && getInventoryCount(survivor) < survivor.capacity) {
    return ret('take_stash', { item: 'antibiotics' });
  }

  // Deposit surplus when inside base
  if (inBase && survivorHasSurplusForBase(survivor) && baseCrateTile) {
    return ret('stash');
  }

  // Night / low-energy sleep indoors
  if ((isNight && survivor.energy < 60) || survivor.energy < 24) {
    if (!inBase) {
      const dest = pick(homeBase.interiorTiles);
      return ret('move_to', { _dest: { tx: dest.tx, tz: dest.tz, buildingId: homeBase.id, label: homeBase.name } });
    }
    if (survivor.sleepCooldown <= 0 && !findZombieInsideBuilding(homeBase.id)) {
      const bed = findBestAvailableBed(survivor, true);
      if (bed) return ret('sleep', { _bed: bed });
    }
    const dest = pick(homeBase.interiorTiles);
    return ret('flee', { _dest: { tx: dest.tx, tz: dest.tz, buildingId: homeBase.id } });
  }

  // Pre-dusk Day 1+ Maple House door barricading
  if (inBase && hasResources(survivor, { wood: 1 })) {
    const openDoor = homeBase.doors.find((d) => !d.barricade || d.barricade.hp < d.barricade.maxHp * 0.7);
    if (openDoor && (dayCount === 1 || hour >= 16.0 || isNight)) {
      return ret('barricade', { _barricade: { kind: 'door', obj: openDoor } });
    }
  }

  // === FIX_V0910_2_UPGRADE_GOAL === (Once starter wood shell exists or day >= 3: prioritize UPGRADES over building more wood walls!)
  const shellReady = isStarterBaseShellReady() || dayCount >= 3;
  const upg = findUpgradeableStructure(survivor);
  if (upg && (inBase || distToBase < 22)) {
    return ret('upgrade', { _structureId: upg.st.id, _cost: upg.cost });
  }

  // === FIX_V099_4_RULE_BRAIN_AXE_AND_WOOD === (Repair damaged structures, build starter blueprints / extra watchtowers, craft armour!)
  const damaged = findDamagedStructure();
  if (damaged && (inBase || distToBase < 18) && hasResources(survivor, { wood: 1 })) {
    return ret('repair', { _structureId: damaged.id });
  }

  const nextBp = findNextBlueprintToBuild(shellReady);
  if (nextBp && (inBase || !stayIndoorsNight) && hasResources(survivor, nextBp.cost)) {
    return ret('build', { _bp: nextBp });
  }

  if (survivor.armorTier < 3 && hasResources(survivor, ARMOR_TIERS[3].cost)) {
    return ret('craft', { item: 'steel_armor' });
  }
  if (survivor.armorTier < 1 && hasResources(survivor, ARMOR_TIERS[1].cost)) {
    return ret('craft', { item: 'wood_armor' });
  }

  // At night/late dusk: stay safely inside Maple House — never venture out for loot/chopping!
  if (stayIndoorsNight) {
    if (inBase && survivor.sleepCooldown <= 0 && survivor.energy < 85 && !findZombieInsideBuilding(homeBase.id)) {
      const bed = findBestAvailableBed(survivor, true);
      if (bed) return ret('sleep', { _bed: bed });
    }
    const dest = pick(homeBase.interiorTiles);
    return ret('move_to', { _dest: { tx: dest.tx, tz: dest.tz, buildingId: homeBase.id, label: homeBase.name } });
  }

  // === FIX_V0910_4_DAY_CLEAR_NIGHT_INSIDE === (Expanded 34m daytime base yard sweep so zombies around Maple House are cleared!)
  if (survivor.health > 45 && hour >= 6.0 && hour < 17.5) {
    const baseThreat = findNearestZombie(hbPos.x, hbPos.z, 34, false);
    if (baseThreat && Math.hypot(baseThreat.zombie.x - survivor.x, baseThreat.zombie.z - survivor.z) < 38) {
      if (hasLineOfSight(survivor.x, survivor.z, baseThreat.zombie.x, baseThreat.zombie.z, false)) {
        return ret('attack', { target: 'zombie', _zombie: baseThreat.zombie });
      }
      const zt = worldToTile(baseThreat.zombie.x, baseThreat.zombie.z);
      const zAdj = getAdjacentWalkableTile(zt.tx, zt.tz, cur.tx, cur.tz, false) || zt;
      if (!isTargetKeyBlacklisted(survivor, `goto:${zAdj.tx},${zAdj.tz}`, nowGH)) {
        return ret('move_to', { _dest: { tx: zAdj.tx, tz: zAdj.tz, buildingId: -1, label: 'clear nearby zombie' } });
      }
    }
  }

  // Deposit if bag full
  const carryCount = getInventoryCount(survivor);
  if (carryCount >= survivor.capacity && survivorHasSurplusForBase(survivor) && baseCrateTile) {
    return ret('stash');
  }

  // === FIX_V0910_3_ANTIBIOTICS_STOCKPILE === (Proactive daytime Hospital/Pharmacy antibiotics stockpile: keep 2-3 in crate + 1 spare each!)
  if (carryCount < survivor.capacity && survivor.health > 55 && hour >= 6.0 && hour < 16.5) {
    const needAbStock = (baseStash.antibiotics || 0) < 3 || (inv.antibiotics || 0) === 0;
    const someoneLootingAb = survivors.some((o) => !o.dead && o.id !== survivor.id && o.action && o.action.type === 'loot' && o.action.target?.type === 'antibiotics');
    if (needAbStock && (!someoneLootingAb || (baseStash.antibiotics || 0) === 0)) {
      const abItem = findNearestSupply(survivor, ['antibiotics'], ['hospital', 'pharmacy']);
      if (abItem) return ret('loot', { _item: abItem });
    }
  }

  // === FIX_V0910_2_UPGRADE_GOAL === (Once starter shell exists or day >= 3: actively hunt CONCRETE & STEEL to upgrade defences before next RAID night!)
  if (shellReady && carryCount < survivor.capacity && hour >= 6.0 && hour < 16.5) {
    const hasTier1WallOrGate = structures.some((st) => st.hp > 0 && (st.type === 'wall' || st.type === 'gate') && st.tier === 1);
    const hasTier2OrTower = structures.some((st) => st.hp > 0 && (((st.type === 'wall' || st.type === 'gate') && st.tier === 2) || (st.type === 'watchtower' && st.tier === 1)));
    const teamConcrete = (inv.concrete || 0) + (baseStash.concrete || 0);
    const teamSteel = (inv.steel || 0) + (baseStash.steel || 0);

    if (hasTier1WallOrGate && teamConcrete < 4) {
      const concItem = findNearestSupply(survivor, ['concrete'], ['hardware', 'gas', 'barn']);
      if (concItem) return ret('gather', { _item: concItem });
    }
    if ((hasTier2OrTower || !hasTier1WallOrGate) && teamSteel < 4) {
      if (POLICE_ARMOURY_DOOR && POLICE_ARMOURY_DOOR.locked && survivor.health > 65) {
        return ret('break_in', { door: 'Police Armoury' });
      }
      const steelItem = findNearestSupply(survivor, ['steel'], ['police', 'army_armoury', 'army_barracks', 'army_command']);
      if (steelItem) return ret('gather', { _item: steelItem });
    }
  }

  // === FIX_V099_4_RULE_BRAIN_AXE_AND_WOOD === (Day 1 afternoon / Day 2+ daytime: grab Fire Axe if nobody has one, chop trees when wood < 8!)
  const teamHasAxe = survivors.some((o) => !o.dead && !o.extracted && o.weapons && o.weapons.includes('axe'));
  const someoneLootingAxe = survivors.some((o) => !o.dead && o.id !== survivor.id && o.action && o.action.type === 'loot' && o.action.target?.type === 'axe');
  if (!teamHasAxe && !someoneLootingAxe && (dayCount >= 2 || hour >= 12.0)) {
    const axeItem = findNearestSupply(survivor, ['axe'], ['hardware', 'barn', 'mall', 'farmhouse']);
    if (axeItem) return ret('loot', { _item: axeItem });
  }

  const totalWood = (inv.wood || 0) + (baseStash.wood || 0);
  const woodGoal = shellReady ? 8 : 6;
  if (survivor.weapons.includes('axe') && totalWood < woodGoal) {
    const tree = findNearestChoppableTree(survivor);
    if (tree) return ret('chop_tree', { _tree: tree });
  }

  // === FIX_V099_3_RULE_BRAIN_SUPPLY_RUNS & FIX_V0910_9_MINOR === (Proactive food/water stockpile + nearby Farm Water Pump!)
  if (carryCount < survivor.capacity) {
    const needWaterStock = (baseStash.water || 0) < 2 || (inv.water || 0) === 0;
    const needFoodStock = (baseStash.food || 0) < 2 || (inv.food || 0) === 0;
    if (needWaterStock || needFoodStock) {
      const stockWant = [];
      if (needWaterStock) stockWant.push('water');
      if (needFoodStock) stockWant.push('food');
      const stockItem = findNearestSupply(survivor, stockWant, ['grocery', 'farmhouse', 'mall', 'house']);
      const distToStock = stockItem ? Math.hypot(stockItem.wx - survivor.x, stockItem.wz - survivor.z) : Infinity;
      if (needWaterStock && pumpReachable && (distToPump < distToStock || (cur.tx >= 95 && survivor.thirst < 80))) {
        return ret('drink_pump');
      }
      if (stockItem) return ret('loot', { _item: stockItem });
      if (needWaterStock && survivor.thirst < 75 && pumpReachable) {
        return ret('drink_pump');
      }
    }
  }

  const nextRoadDest = findNextSafeRoadTarget();
  if (nextRoadDest && dayCount >= 2 && hasResources(survivor, { wood: 3 })) {
    return ret('build_road', { _toId: nextRoadDest.id });
  }

  if (POLICE_ARMOURY_DOOR && POLICE_ARMOURY_DOOR.locked && survivor.health > 70) {
    return ret('break_in', { door: 'Police Armoury' });
  }

  if (!survivor.hasBackpack) {
    const bp = findNearestSupply(survivor, ['backpack'], ['mall', 'house', 'hotel']);
    if (bp) return ret('loot', { _item: bp });
  }

  if (carryCount < survivor.capacity) {
    const desired = ['concrete', 'steel', 'antibiotics', 'water', 'food', 'axe', 'pistol', 'ammo_pistol', 'vest', 'bandage', 'wood', 'shotgun', 'rifle'];
    const pickItem = findNearestSupply(survivor, desired, ['hardware', 'police', 'hospital', 'grocery', 'mall', 'pharmacy']);
    if (pickItem) {
      if (MATERIAL_KEYS.includes(pickItem.type)) {
        return ret('gather', { _item: pickItem });
      }
      return ret('loot', { _item: pickItem });
    }
  }

  const dest = pick(homeBase.interiorTiles);
  return ret('move_to', { _dest: { tx: dest.tx, tz: dest.tz, buildingId: homeBase.id, label: homeBase.name } });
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
  // === FIX_V0910_11_SHARED_VERBS === (Run DEMO AI rule-brain verb through the exact same executeVerbAction() pipeline as Live AI!)
  const ruleVerb = chooseRuleAction(survivor, worldState);
  if (!ruleVerb) return null;
  const res = executeVerbAction(survivor, ruleVerb, worldState, (listener, reason, opts) => interruptSurvivorAI(listener, reason, opts));
  if (res.status === 'action' && res.action) return res.action;
  return null;
}

function clearSurvivorAction(s, reason = '') {
  return setSurvivorAction(s, null, ACTION_PRIORITY.REFLEX, reason);
}

function assignActionPath(s, act, priority = ACTION_PRIORITY.BRAIN) {
  return setSurvivorAction(s, act, priority, 'assignActionPath');
}

function computeActionGoalAndPath(s, act) {
  if (!act) return { ok: false, path: [], workTimer: 0 };
  if (act.type === 'hide' && act.target.dropFlare && s.inventory.flare > 0) {
    s.inventory.flare--;
    s.flareCooldown = 30;
    throwFlare(s.x, s.z, s.name);
  }

  const cur = worldToTile(s.x, s.z);
  let goal = null;

  if (act.type === 'chop_tree') {
    // === FIX_V0910_6_TREE_CHOP_VALIDATE === (Validate live unchopped tree & reserve strictly for one chopper!)
    const tr = act.target?.tree;
    if (!tr || tr.chopped || mapGrid[tr.tz]?.[tr.tx] !== TILE_OBSTACLE || (tr.reservedBy !== -1 && tr.reservedBy !== s.id)) {
      return { ok: false, path: [], workTimer: 0 };
    }
    tr.reservedBy = s.id;
    goal = { tx: act.target.tx, tz: act.target.tz };
  } else if (act.type === 'goto' || act.type === 'hide' || act.type === 'secureRoad' || act.type === 'approach_verb' || act.type === 'drink_pump' || act.type === 'follow_bodyguard') {
    goal = { tx: act.target.tx, tz: act.target.tz };
  } else if (act.type === 'loot') {
    const srcIt = act.target._srcItem || act.target;
    srcIt.reservedBy = s.id;
    goal = isWalkable(srcIt.tx, srcIt.tz, false)
      ? { tx: srcIt.tx, tz: srcIt.tz }
      : getAdjacentWalkableTile(srcIt.tx, srcIt.tz, cur.tx, cur.tz, false);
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
    // === FIX_V0915_5_BARRICADE_NULL_GOAL === (Fallback to weakest reachable door/window if target missing or blocked — never path to null!)
    let bKind = act.target?.kind;
    let obj = act.target?.obj;
    goal = obj
      ? (bKind === 'door'
        ? (isWalkable(obj.tx, obj.tz, false) ? { tx: obj.tx, tz: obj.tz } : getAdjacentWalkableTile(obj.tx, obj.tz, cur.tx, cur.tz, false))
        : getAdjacentWalkableTile(obj.tx, obj.tz, cur.tx, cur.tz, false))
      : null;
    if (!goal) {
      const fallback = findReachableBarricadeOpening(s, null);
      if (fallback) {
        act.target = fallback;
        bKind = fallback.kind;
        obj = fallback.obj;
        goal = bKind === 'door'
          ? (isWalkable(obj.tx, obj.tz, false) ? { tx: obj.tx, tz: obj.tz } : getAdjacentWalkableTile(obj.tx, obj.tz, cur.tx, cur.tz, false))
          : getAdjacentWalkableTile(obj.tx, obj.tz, cur.tx, cur.tz, false);
      }
    }
  } else if (act.type === 'build' || act.type === 'craft') {
    goal = getAdjacentWalkableTile(act.target.tx, act.target.tz, cur.tx, cur.tz, false) || { tx: act.target.tx, tz: act.target.tz };
  } else if (act.type === 'repair' || (act.type === 'upgrade' && act.target.structureId !== undefined)) {
    const st = structures[act.target.structureId];
    if (!st || st.hp <= 0) return { ok: false, path: [], workTimer: 0 };
    goal = getAdjacentWalkableTile(st.tx, st.tz, cur.tx, cur.tz, false) || { tx: st.tx, tz: st.tz };
  } else if (act.type === 'upgrade' && act.target.kind === 'base') {
    goal = pick(act.target.building.interiorTiles);
  } else {
    return { ok: true, path: [], workTimer: act.type === 'shoot' ? 0 : 0.55 };
  }

  // === FIX_V099_1_UNREACHABLE_TARGET_BLACKLIST & FIX_V0911_3_LOG_EXPORT ===
  const blacklistAct = (failDetail) => {
    recordDetectorLine('PATH_FAIL', `${s.name} from (${cur.tx},${cur.tz}) action=${act.type} ${failDetail}`);
    if (!s.badTargets) s.badTargets = new Map();
    // === FIX_V0912_1_STEP_TIMEOUT === (Blacklist unreachable targets for 2 game-hours!)
    const expGH = dayCount * 24 + timeOfDaySec / 3600 + 2;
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
      if (act.target.tree.reservedBy === s.id) act.target.tree.reservedBy = -1;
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
    blacklistAct('goal=null');
    return { ok: false, path: [], workTimer: 0 };
  }
  // === FIX_V096_EDGE_CASES === (9000-node budget so cross-map Army Base & Farm paths never time out!)
  const path = findPath(cur.tx, cur.tz, goal.tx, goal.tz, false, 9000);
  if (!path) {
    blacklistAct(`target=(${goal.tx},${goal.tz}) findPath=null`);
    return { ok: false, path: [], workTimer: 0 };
  }
  return { ok: true, path, workTimer: 0 };
}

export {
  ACTION_PRIORITY, assignActionPath, chooseAction, chooseRuleAction, clearSurvivorAction,
  failActivePlanStep, interruptSurvivorAI, recordStepResult, setSurvivorAction, summarizeNightAllSurvivors, tickAIBrain, updateAIStatusHUD
};
