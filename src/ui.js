import { AI_DEFAULT_COOLDOWN_SEC, AI_PROVIDERS } from './config.js';
import { ensureAudio, playSound, toggleMuted } from './engine.js';
import { dayCount, timeOfDaySec } from './environment.js';
import { recordEventLogLine } from './telemetry.js';

// === UI LOG ===
const clockTextEl = document.getElementById('clock-text');
const phaseDotEl = document.getElementById('phase-dot');
const countsPillEl = document.getElementById('counts-pill');
const eventLogEl = document.getElementById('event-log');
const muteBtnEl = document.getElementById('mute-btn');

muteBtnEl.addEventListener('click', () => {
  ensureAudio();
  const muted = toggleMuted();
  muteBtnEl.textContent = muted ? 'Sound: OFF' : 'Sound: ON';
  if (!muted) playSound('loot');
});

// === FULLSCREEN_TOGGLE === (Enters & exits true browser fullscreen on phone & desktop!)
const fsBtnEl = document.getElementById('fs-btn');

function isFullscreenActive() {
  return Boolean(document.fullscreenElement || document.webkitFullscreenElement);
}

function syncFullscreenButtons() {
  const active = isFullscreenActive();
  if (fsBtnEl) fsBtnEl.textContent = active ? '✕ FS' : '⛶';
}

function toggleFullscreen() {
  ensureAudio();
  try {
    if (!isFullscreenActive()) {
      const el = document.documentElement;
      const req = el.requestFullscreen || el.webkitRequestFullscreen;
      if (req) Promise.resolve(req.call(el)).catch(() => {});
    } else {
      const ex = document.exitFullscreen || document.webkitExitFullscreen;
      if (ex) Promise.resolve(ex.call(document)).catch(() => {});
    }
  } catch { /* ignore unsupported fullscreen errors */ }
  setTimeout(syncFullscreenButtons, 120);
}

if (fsBtnEl) fsBtnEl.addEventListener('click', toggleFullscreen);
document.addEventListener('fullscreenchange', syncFullscreenButtons);
document.addEventListener('webkitfullscreenchange', syncFullscreenButtons);

// === FIX_5_EVENT_LOG_FORMAT === ("D1 08:04  message", clean spacing, max 4 lines newest on top)
function formatTimestamp() {
  const h = String(Math.floor(timeOfDaySec / 3600)).padStart(2, '0');
  const m = String(Math.floor((timeOfDaySec % 3600) / 60)).padStart(2, '0');
  return `D${dayCount} ${h}:${m}`;
}

const recentLogTimes = new Map();

function logEvent(msg, styleClass = '') {
  const nowSec = dayCount * 86400 + timeOfDaySec;
  const lastSec = recentLogTimes.get(msg);
  if (lastSec !== undefined && nowSec - lastSec < 1800) return;
  recentLogTimes.set(msg, nowSec);
  if (recentLogTimes.size > 80) recentLogTimes.clear();

  const stamp = formatTimestamp();
  // === FIX_V0911_3_LOG_EXPORT === (Archive every event line in memory for one-tap Download Log!)
  recordEventLogLine(stamp, msg, styleClass);
  const row = document.createElement('div');
  row.className = styleClass ? `log-item ${styleClass}` : 'log-item';
  row.innerHTML = `<span class="log-time">${stamp}&nbsp;&nbsp;</span>${msg}`;
  eventLogEl.prepend(row);
  while (eventLogEl.children.length > 4) {
    eventLogEl.removeChild(eventLogEl.lastChild);
  }
}

// === MULTI_AI_LOCAL_KEY_UI === (Stores multiple provider keys & per-survivor AI brains strictly in localStorage!)
const AI_STORAGE_KEY = 'zombieSim_aiSettings_v1';
const SURVIVOR_SLOTS = ['Rex', 'Maya', 'Cole', 'Strangers'];

function makeDefaultAISettings() {
  return {
    enabled: false,
    provider: 'gemini',
    model: AI_PROVIDERS.gemini.defaultModel,
    apiKey: '',
    providerKeys: {
      gemini: '',
      groq: '',
      openrouter: '',
      openai: '',
      xai: '',
      deepseek: ''
    },
    // === FIX_V0914_3_AI_MODEL_UI_FIX === (Store per-provider default models so switching Section 1 provider never loses a saved model!)
    providerModels: {
      gemini: AI_PROVIDERS.gemini.defaultModel,
      groq: AI_PROVIDERS.groq.defaultModel,
      openrouter: AI_PROVIDERS.openrouter.defaultModel,
      openai: AI_PROVIDERS.openai.defaultModel,
      xai: AI_PROVIDERS.xai.defaultModel,
      deepseek: AI_PROVIDERS.deepseek.defaultModel
    },
    survivorAI: {
      Rex:       { provider: 'default', model: '' },
      Maya:      { provider: 'default', model: '' },
      Cole:      { provider: 'default', model: '' },
      Strangers: { provider: 'default', model: '' }
    },
    cooldownSec: AI_DEFAULT_COOLDOWN_SEC
  };
}

function loadAISettings() {
  const def = makeDefaultAISettings();
  try {
    const raw = window.localStorage.getItem(AI_STORAGE_KEY);
    if (!raw) return def;
    const parsed = JSON.parse(raw);
    const provider = AI_PROVIDERS[parsed.provider] ? parsed.provider : 'gemini';
    const keys = { ...def.providerKeys, ...(parsed.providerKeys || {}) };
    // Auto-migrate legacy single apiKey into providerKeys[provider] so existing saved keys keep working!
    if (typeof parsed.apiKey === 'string' && parsed.apiKey.trim().length >= 8 && !keys[provider]) {
      keys[provider] = parsed.apiKey.trim();
    }
    for (const k of Object.keys(keys)) {
      keys[k] = typeof keys[k] === 'string' ? keys[k].trim() : '';
    }
    const survAI = { ...def.survivorAI };
    if (parsed.survivorAI && typeof parsed.survivorAI === 'object') {
      for (const slot of SURVIVOR_SLOTS) {
        const entry = parsed.survivorAI[slot];
        if (entry && typeof entry === 'object') {
          const p = entry.provider === 'default' || AI_PROVIDERS[entry.provider] ? entry.provider : 'default';
          survAI[slot] = { provider: p, model: typeof entry.model === 'string' ? entry.model.trim() : '' };
        }
      }
    }
    const provModels = { ...def.providerModels, ...(parsed.providerModels || {}) };
    const topModel = typeof parsed.model === 'string' && parsed.model.trim() ? parsed.model.trim() : provModels[provider];
    provModels[provider] = topModel;
    const cooldownSec = Math.max(6, Math.min(120, Number(parsed.cooldownSec) || AI_DEFAULT_COOLDOWN_SEC));
    return {
      enabled: Boolean(parsed.enabled),
      provider,
      model: topModel,
      apiKey: keys[provider] || '',
      providerKeys: keys,
      providerModels: provModels,
      survivorAI: survAI,
      cooldownSec
    };
  } catch {
    return def;
  }
}

let cachedAISettings = loadAISettings();

function getAISettings() {
  return cachedAISettings;
}

function hasAnySavedAIKey(cfg = cachedAISettings) {
  return Object.values(cfg.providerKeys || {}).some((k) => typeof k === 'string' && k.length >= 8);
}

// Resolves the exact { provider, model, apiKey, shortLabel } for ANY survivor (falls back to default provider with a key!)
function getSurvivorAIConfig(survivorName) {
  const cfg = cachedAISettings;
  const slotKey = SURVIVOR_SLOTS.includes(survivorName) ? survivorName : 'Strangers';
  const assign = (cfg.survivorAI && cfg.survivorAI[slotKey]) || { provider: 'default', model: '' };

  let prov = assign.provider && assign.provider !== 'default' && AI_PROVIDERS[assign.provider]
    ? assign.provider
    : cfg.provider;
  let apiKey = (cfg.providerKeys && cfg.providerKeys[prov]) || '';

  // If assigned provider has no key, fall back to default provider or first provider that has a saved key
  if (apiKey.length < 8) {
    if (cfg.providerKeys && cfg.providerKeys[cfg.provider]?.length >= 8) {
      prov = cfg.provider;
      apiKey = cfg.providerKeys[prov];
    } else {
      const anyProv = Object.keys(AI_PROVIDERS).find((p) => (cfg.providerKeys?.[p] || '').length >= 8);
      if (anyProv) {
        prov = anyProv;
        apiKey = cfg.providerKeys[anyProv];
      }
    }
  }

  const pMeta = AI_PROVIDERS[prov] || AI_PROVIDERS.gemini;
  // === FIX_V0914_3_AI_MODEL_UI_FIX === (Honor survivor model box for both explicit provider and 'default', plus per-provider saved defaults!)
  const assignMatchesProv = assign.provider === prov || assign.provider === 'default';
  const model = (assignMatchesProv && assign.model)
    ? assign.model
    : ((cfg.providerModels && cfg.providerModels[prov]) || (prov === cfg.provider && cfg.model) || pMeta.defaultModel);

  return {
    enabled: Boolean(cfg.enabled && apiKey.length >= 8),
    provider: prov,
    model,
    apiKey,
    shortLabel: pMeta.short || prov.toUpperCase().slice(0, 3),
    cooldownSec: cfg.cooldownSec || AI_DEFAULT_COOLDOWN_SEC
  };
}

function saveAISettings(next) {
  const def = makeDefaultAISettings();
  const provider = AI_PROVIDERS[next.provider] ? next.provider : 'gemini';
  const keys = { ...def.providerKeys, ...(next.providerKeys || {}) };
  for (const k of Object.keys(keys)) {
    keys[k] = typeof keys[k] === 'string' ? keys[k].trim() : '';
  }
  const provModels = { ...def.providerModels, ...(cachedAISettings.providerModels || {}), ...(next.providerModels || {}) };
  const cleanModel = (next.model || '').trim() || provModels[provider] || AI_PROVIDERS[provider].defaultModel;
  provModels[provider] = cleanModel;
  const survAI = { ...def.survivorAI, ...(next.survivorAI || {}) };
  const anyKey = Object.values(keys).some((v) => v.length >= 8);

  cachedAISettings = {
    enabled: anyKey ? Boolean(next.enabled) : false,
    provider,
    model: cleanModel,
    apiKey: keys[provider] || '',
    providerKeys: keys,
    providerModels: provModels,
    survivorAI: survAI,
    cooldownSec: Math.max(6, Math.min(120, Number(next.cooldownSec) || AI_DEFAULT_COOLDOWN_SEC))
  };
  try {
    window.localStorage.setItem(AI_STORAGE_KEY, JSON.stringify(cachedAISettings));
  } catch { /* ignore private browsing quota errors */ }
  

syncAIKeyUI();
}

function clearAISettings() {
  cachedAISettings = makeDefaultAISettings();
  try {
    window.localStorage.removeItem(AI_STORAGE_KEY);
  } catch { /* ignore */ }
  syncAIKeyUI();
}

const aiKeyBtnEl = document.getElementById('ai-key-btn');
const aiBackdropEl = document.getElementById('ai-modal-backdrop');
const aiCloseXEl = document.getElementById('ai-close-x');
const aiStatusPillEl = document.getElementById('ai-status-pill');
const aiSavedBadgesEl = document.getElementById('ai-saved-badges');
const aiProviderEl = document.getElementById('ai-provider');
const aiModelEl = document.getElementById('ai-model');
const aiKeyInputEl = document.getElementById('ai-key-input');
const aiToggleVisEl = document.getElementById('ai-toggle-vis');
const aiCooldownEl = document.getElementById('ai-cooldown');
const aiEnabledEl = document.getElementById('ai-enabled');
const aiTestMsgEl = document.getElementById('ai-test-msg');
const aiSaveBtnEl = document.getElementById('ai-save-btn');
const aiTestBtnEl = document.getElementById('ai-test-btn');
const aiListModelsBtnEl = document.getElementById('ai-list-models-btn');
const aiClearBtnEl = document.getElementById('ai-clear-btn');

// Working draft of keys while modal is open so switching providers in dropdown saves each key cleanly!
let modalDraftKeys = { ...cachedAISettings.providerKeys };
let modalDraftModels = { ...(cachedAISettings.providerModels || {}) };

function renderSavedKeyBadges() {
  if (!aiSavedBadgesEl) return;
  const saved = Object.keys(AI_PROVIDERS)
    .filter((p) => (modalDraftKeys[p] || '').length >= 8)
    .map((p) => `${AI_PROVIDERS[p].short} ✓`);
  aiSavedBadgesEl.textContent = saved.length
    ? `Saved keys: ${saved.join(' · ')}`
    : 'Saved keys: none yet (add 1 or mix multiple AIs!)';
}

function syncAIKeyUI() {
  const cfg = cachedAISettings;
  const anyKey = hasAnySavedAIKey(cfg);
  const liveActive = anyKey && cfg.enabled;

  if (aiKeyBtnEl) {
    aiKeyBtnEl.textContent = liveActive ? '🔑 AI:ON' : '🔑 AI';
    aiKeyBtnEl.classList.toggle('ai-on', liveActive);
  }
  if (aiStatusPillEl) {
    const activeProviders = Object.keys(AI_PROVIDERS).filter((p) => (cfg.providerKeys?.[p] || '').length >= 8);
    if (liveActive) {
      aiStatusPillEl.textContent = `Live AI ON · ${activeProviders.map((p) => AI_PROVIDERS[p].short).join('+')} (${cfg.cooldownSec}s)`;
      aiStatusPillEl.classList.add('saved');
    } else if (anyKey) {
      aiStatusPillEl.textContent = `Key(s) saved on phone · Live AI paused`;
      aiStatusPillEl.classList.add('saved');
    } else {
      aiStatusPillEl.textContent = 'No key saved · Built-in AI active';
      aiStatusPillEl.classList.remove('saved');
    }
  }
}

function openAIModal() {
  ensureAudio();
  const cfg = cachedAISettings;
  modalDraftKeys = { ...cfg.providerKeys };
  modalDraftModels = { ...(cfg.providerModels || {}) };
  lastSelectedProvider = cfg.provider;
  if (aiProviderEl) aiProviderEl.value = cfg.provider;
  if (aiModelEl) aiModelEl.value = modalDraftModels[cfg.provider] || cfg.model;
  if (aiKeyInputEl) {
    aiKeyInputEl.value = modalDraftKeys[cfg.provider] || '';
    aiKeyInputEl.type = 'password';
  }
  if (aiToggleVisEl) aiToggleVisEl.textContent = 'Show';
  if (aiCooldownEl) aiCooldownEl.value = String(cfg.cooldownSec);
  if (aiEnabledEl) aiEnabledEl.checked = cfg.enabled;
  if (aiTestMsgEl) aiTestMsgEl.textContent = '';

  // Populate per-survivor provider & model inputs
  for (const slot of SURVIVOR_SLOTS) {
    const pEl = document.getElementById(`ai-surv-prov-${slot}`);
    const mEl = document.getElementById(`ai-surv-mod-${slot}`);
    const assign = (cfg.survivorAI && cfg.survivorAI[slot]) || { provider: 'default', model: '' };
    if (pEl) pEl.value = assign.provider || 'default';
    if (mEl) mEl.value = assign.model || '';
  }
  renderSavedKeyBadges();
  syncAIKeyUI();
  if (controlsDrawerEl) controlsDrawerEl.classList.remove('open');
  if (menuToggleBtnEl) menuToggleBtnEl.textContent = '☰';
  if (aiBackdropEl) aiBackdropEl.classList.add('open');
}

function closeAIModal() {
  if (aiBackdropEl) aiBackdropEl.classList.remove('open');
}

if (aiKeyBtnEl) aiKeyBtnEl.addEventListener('click', openAIModal);
if (aiCloseXEl) aiCloseXEl.addEventListener('click', closeAIModal);
if (aiBackdropEl) {
  aiBackdropEl.addEventListener('click', (e) => {
    if (e.target === aiBackdropEl) closeAIModal();
  });
}

let lastSelectedProvider = cachedAISettings.provider;
if (aiProviderEl) {
  aiProviderEl.addEventListener('change', () => {
    // Save whatever was typed for the previous provider into modalDraftKeys & modalDraftModels before switching!
    if (lastSelectedProvider) {
      if (aiKeyInputEl) modalDraftKeys[lastSelectedProvider] = aiKeyInputEl.value.trim();
      if (aiModelEl && aiModelEl.value.trim()) modalDraftModels[lastSelectedProvider] = aiModelEl.value.trim();
    }
    const nextProv = aiProviderEl.value;
    lastSelectedProvider = nextProv;
    if (aiModelEl && AI_PROVIDERS[nextProv]) aiModelEl.value = modalDraftModels[nextProv] || AI_PROVIDERS[nextProv].defaultModel;
    if (aiKeyInputEl) aiKeyInputEl.value = modalDraftKeys[nextProv] || '';
    renderSavedKeyBadges();
  });
}

if (aiKeyInputEl) {
  aiKeyInputEl.addEventListener('input', () => {
    const prov = aiProviderEl ? aiProviderEl.value : 'gemini';
    modalDraftKeys[prov] = aiKeyInputEl.value.trim();
    renderSavedKeyBadges();
  });
}

// === FIX_V0914_3_AI_MODEL_UI_FIX === (Only auto-fill survivor model if box is empty or holds a different provider's default — never wipe custom models!)
const ALL_PROVIDER_DEFAULTS = new Set(Object.values(AI_PROVIDERS).map((p) => p.defaultModel));
for (const slot of SURVIVOR_SLOTS) {
  const pEl = document.getElementById(`ai-surv-prov-${slot}`);
  const mEl = document.getElementById(`ai-surv-mod-${slot}`);
  if (pEl && mEl) {
    pEl.addEventListener('change', () => {
      const p = pEl.value;
      const cur = mEl.value.trim();
      if (p === 'default') {
        if (ALL_PROVIDER_DEFAULTS.has(cur)) mEl.value = '';
      } else if (!cur || ALL_PROVIDER_DEFAULTS.has(cur)) {
        mEl.value = modalDraftModels[p] || AI_PROVIDERS[p]?.defaultModel || '';
      }
    });
  }
}

if (aiToggleVisEl && aiKeyInputEl) {
  aiToggleVisEl.addEventListener('click', () => {
    const show = aiKeyInputEl.type === 'password';
    aiKeyInputEl.type = show ? 'text' : 'password';
    aiToggleVisEl.textContent = show ? 'Hide' : 'Show';
  });
}

if (aiSaveBtnEl) {
  aiSaveBtnEl.addEventListener('click', () => {
    const prov = aiProviderEl ? aiProviderEl.value : 'gemini';
    if (aiKeyInputEl) modalDraftKeys[prov] = aiKeyInputEl.value.trim();

    const survivorAI = {};
    for (const slot of SURVIVOR_SLOTS) {
      const pEl = document.getElementById(`ai-surv-prov-${slot}`);
      const mEl = document.getElementById(`ai-surv-mod-${slot}`);
      survivorAI[slot] = {
        provider: pEl ? pEl.value : 'default',
        model: mEl ? mEl.value.trim() : ''
      };
    }

    if (aiModelEl && aiModelEl.value.trim()) modalDraftModels[prov] = aiModelEl.value.trim();
    const anyKey = Object.values(modalDraftKeys).some((v) => v.length >= 8);
    saveAISettings({
      provider: prov,
      model: aiModelEl ? aiModelEl.value : AI_PROVIDERS[prov].defaultModel,
      providerKeys: modalDraftKeys,
      providerModels: modalDraftModels,
      survivorAI,
      cooldownSec: aiCooldownEl ? Number(aiCooldownEl.value) : AI_DEFAULT_COOLDOWN_SEC,
      enabled: anyKey ? Boolean(aiEnabledEl && aiEnabledEl.checked) : false
    });
    renderSavedKeyBadges();
    if (aiTestMsgEl) {
      if (anyKey) {
        const r = getSurvivorAIConfig('Rex');
        const m = getSurvivorAIConfig('Maya');
        const c = getSurvivorAIConfig('Cole');
        aiTestMsgEl.textContent = `Saved! Rex:${r.model} · Maya:${m.model} · Cole:${c.model}`;
      } else {
        aiTestMsgEl.textContent = 'Saved (enter at least 1 API key to enable Live AI).';
      }
    }
    playSound('loot');
  });
}

if (aiClearBtnEl) {
  aiClearBtnEl.addEventListener('click', () => {
    clearAISettings();
    modalDraftKeys = { ...cachedAISettings.providerKeys };
    if (aiKeyInputEl) aiKeyInputEl.value = '';
    if (aiEnabledEl) aiEnabledEl.checked = false;
    for (const slot of SURVIVOR_SLOTS) {
      const pEl = document.getElementById(`ai-surv-prov-${slot}`);
      const mEl = document.getElementById(`ai-surv-mod-${slot}`);
      if (pEl) pEl.value = 'default';
      if (mEl) mEl.value = '';
    }
    renderSavedKeyBadges();
    if (aiTestMsgEl) aiTestMsgEl.textContent = 'All keys wiped from this phone.';
    playSound('thud');
  });
}

async function pingConfiguredProvider(cfg) {
  const prompt = 'Reply with ONLY valid JSON: {"ok":true}';
  if (cfg.provider === 'gemini') {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cfg.model)}:generateContent`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': cfg.apiKey },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { maxOutputTokens: 20, temperature: 0 }
      })
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return true;
  }
  const pMeta = AI_PROVIDERS[cfg.provider];
  const url = pMeta?.endpoint || 'https://api.openai.com/v1/chat/completions';
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` },
    body: JSON.stringify({
      model: cfg.model,
      max_tokens: 20,
      temperature: 0,
      messages: [{ role: 'user', content: prompt }]
    })
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return true;
}

if (aiTestBtnEl) {
  aiTestBtnEl.addEventListener('click', async () => {
    const prov = aiProviderEl ? aiProviderEl.value : 'gemini';
    const draft = {
      provider: prov,
      model: (aiModelEl ? aiModelEl.value : '').trim() || AI_PROVIDERS[prov].defaultModel,
      apiKey: (aiKeyInputEl ? aiKeyInputEl.value : '').trim()
    };
    if (draft.apiKey.length < 8) {
      if (aiTestMsgEl) aiTestMsgEl.textContent = `Paste a ${AI_PROVIDERS[prov].label} key first.`;
      return;
    }
    if (aiTestMsgEl) aiTestMsgEl.textContent = `Testing ${AI_PROVIDERS[prov].short} (${draft.model})...`;
    try {
      await pingConfiguredProvider(draft);
      if (aiTestMsgEl) aiTestMsgEl.textContent = `${AI_PROVIDERS[prov].short} Connection OK! Tap Save to Phone.`;
      playSound('upgrade');
    } catch (err) {
      if (aiTestMsgEl) aiTestMsgEl.textContent = `Test failed (${err.message || 'network/CORS'}). Check key/model.`;
    }
  });
}


async function fetchLiveModelsForProvider(prov, apiKey) {
  if (prov === 'gemini') {
    const res = await fetch('https://generativelanguage.googleapis.com/v1beta/models', {
      headers: { 'x-goog-api-key': apiKey }
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    return (data.models || [])
      .filter((m) => Array.isArray(m.supportedGenerationMethods) && m.supportedGenerationMethods.includes('generateContent'))
      .map((m) => String(m.name || '').replace(/^models\//, ''))
      .filter(Boolean);
  }
  const pMeta = AI_PROVIDERS[prov];
  const baseEndpoint = pMeta?.endpoint || 'https://api.openai.com/v1/chat/completions';
  const modelsUrl = baseEndpoint.replace(/\/chat\/completions$/, '/models');
  const res = await fetch(modelsUrl, {
    headers: { Authorization: `Bearer ${apiKey}` }
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  return (data.data || []).map((m) => m.id).filter(Boolean);
}

if (aiListModelsBtnEl) {
  aiListModelsBtnEl.addEventListener('click', async () => {
    const prov = aiProviderEl ? aiProviderEl.value : 'gemini';
    const apiKey = (aiKeyInputEl ? aiKeyInputEl.value : '').trim();
    if (apiKey.length < 8) {
      if (aiTestMsgEl) aiTestMsgEl.textContent = `Paste a ${AI_PROVIDERS[prov].label} key first.`;
      return;
    }
    if (aiTestMsgEl) aiTestMsgEl.textContent = `Fetching live ${AI_PROVIDERS[prov].short} models...`;
    try {
      const ids = await fetchLiveModelsForProvider(prov, apiKey);
      const preview = ids.slice(0, 10).join(', ');
      if (aiTestMsgEl) {
        aiTestMsgEl.textContent = ids.length
          ? `${AI_PROVIDERS[prov].short} (${ids.length}): ${preview}${ids.length > 10 ? ' ...' : ''}`
          : `${AI_PROVIDERS[prov].short}: 0 models returned.`;
      }
      playSound('loot');
    } catch (err) {
      if (aiTestMsgEl) aiTestMsgEl.textContent = `List failed (${err.message || 'network'}).`;
    }
  });
}

syncAIKeyUI();

// === CLEAN_HAMBURGER_MENU === (All secondary buttons tucked behind a single ☰ toggle!)
const menuToggleBtnEl = document.getElementById('menu-toggle-btn');
const controlsDrawerEl = document.getElementById('controls-drawer');
if (menuToggleBtnEl && controlsDrawerEl) {
  menuToggleBtnEl.addEventListener('click', (e) => {
    e.stopPropagation();
    ensureAudio();
    const isOpen = controlsDrawerEl.classList.toggle('open');
    menuToggleBtnEl.textContent = isOpen ? '✕' : '☰';
  });
  document.addEventListener('pointerdown', (e) => {
    if (!controlsDrawerEl.classList.contains('open')) return;
    if (!controlsDrawerEl.contains(e.target) && e.target !== menuToggleBtnEl) {
      controlsDrawerEl.classList.remove('open');
      menuToggleBtnEl.textContent = '☰';
    }
  });
}

syncFullscreenButtons();

export { clockTextEl, countsPillEl, formatTimestamp, getAISettings, getSurvivorAIConfig, hasAnySavedAIKey, logEvent, phaseDotEl };
