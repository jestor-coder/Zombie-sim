import { AI_DEFAULT_COOLDOWN_SEC } from './config.js';
import { ensureAudio, playSound, toggleMuted } from './engine.js';
import { dayCount, timeOfDaySec } from './environment.js';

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
  if (lastSec !== undefined && nowSec - lastSec < 1800) return; // dedupe within 30 game-minutes
  recentLogTimes.set(msg, nowSec);
  if (recentLogTimes.size > 80) recentLogTimes.clear();

  const row = document.createElement('div');
  row.className = styleClass ? `log-item ${styleClass}` : 'log-item';
  row.innerHTML = `<span class="log-time">${formatTimestamp()}&nbsp;&nbsp;</span>${msg}`;
  eventLogEl.prepend(row);
  while (eventLogEl.children.length > 4) {
    eventLogEl.removeChild(eventLogEl.lastChild);
  }
}

// === LOCAL_AI_KEY_UI === (Safe device-only localStorage key manager — never stored in code or GitHub)
const AI_STORAGE_KEY = 'zombieSim_aiSettings_v1';
const PROVIDER_DEFAULT_MODELS = {
  gemini: 'gemini-flash-lite-latest',
  openai: 'gpt-4o-mini',
  openrouter: 'google/gemini-2.5-flash'
};

function loadAISettings() {
  const fallback = { enabled: false, provider: 'gemini', model: 'gemini-flash-lite-latest', apiKey: '', cooldownSec: AI_DEFAULT_COOLDOWN_SEC };
  try {
    const raw = window.localStorage.getItem(AI_STORAGE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    const provider = PROVIDER_DEFAULT_MODELS[parsed.provider] ? parsed.provider : 'gemini';
    const cooldownSec = Math.max(6, Math.min(120, Number(parsed.cooldownSec) || AI_DEFAULT_COOLDOWN_SEC));
    return {
      enabled: Boolean(parsed.enabled),
      provider,
      model: typeof parsed.model === 'string' && parsed.model.trim() ? parsed.model.trim() : PROVIDER_DEFAULT_MODELS[provider],
      apiKey: typeof parsed.apiKey === 'string' ? parsed.apiKey.trim() : '',
      cooldownSec
    };
  } catch {
    return fallback;
  }
}

let cachedAISettings = loadAISettings();

function getAISettings() {
  return cachedAISettings;
}

function saveAISettings(next) {
  const provider = PROVIDER_DEFAULT_MODELS[next.provider] ? next.provider : 'gemini';
  cachedAISettings = {
    enabled: Boolean(next.enabled),
    provider,
    model: (next.model || '').trim() || PROVIDER_DEFAULT_MODELS[provider],
    apiKey: (next.apiKey || '').trim(),
    cooldownSec: Math.max(6, Math.min(120, Number(next.cooldownSec) || AI_DEFAULT_COOLDOWN_SEC))
  };
  try {
    window.localStorage.setItem(AI_STORAGE_KEY, JSON.stringify(cachedAISettings));
  } catch {
    // Storage full or blocked in private browsing; keep in memory for this session only
  }
  syncAIKeyUI();
}

function clearAISettings() {
  cachedAISettings = { enabled: false, provider: 'gemini', model: 'gemini-flash-lite-latest', apiKey: '', cooldownSec: AI_DEFAULT_COOLDOWN_SEC };
  try {
    window.localStorage.removeItem(AI_STORAGE_KEY);
  } catch {
    // Ignore storage removal error
  }
  syncAIKeyUI();
}

const aiKeyBtnEl = document.getElementById('ai-key-btn');
const storyAiBtnEl = document.getElementById('story-ai-btn');
const aiBackdropEl = document.getElementById('ai-modal-backdrop');
const aiCloseXEl = document.getElementById('ai-close-x');
const aiStatusPillEl = document.getElementById('ai-status-pill');
const aiProviderEl = document.getElementById('ai-provider');
const aiModelEl = document.getElementById('ai-model');
const aiKeyInputEl = document.getElementById('ai-key-input');
const aiToggleVisEl = document.getElementById('ai-toggle-vis');
const aiCooldownEl = document.getElementById('ai-cooldown');
const aiEnabledEl = document.getElementById('ai-enabled');
const aiTestMsgEl = document.getElementById('ai-test-msg');
const aiSaveBtnEl = document.getElementById('ai-save-btn');
const aiTestBtnEl = document.getElementById('ai-test-btn');
const aiClearBtnEl = document.getElementById('ai-clear-btn');

function syncAIKeyUI() {
  const cfg = cachedAISettings;
  const hasKey = cfg.apiKey.length >= 8;
  const liveActive = hasKey && cfg.enabled;

  if (aiKeyBtnEl) {
    aiKeyBtnEl.textContent = liveActive ? '🔑 AI:ON' : '🔑 AI';
    aiKeyBtnEl.classList.toggle('ai-on', liveActive);
  }
  if (storyAiBtnEl) {
    storyAiBtnEl.textContent = liveActive ? '🔑 AI:ON' : '🔑 AI';
    storyAiBtnEl.classList.toggle('ai-on', liveActive);
  }
  if (aiStatusPillEl) {
    if (liveActive) {
      aiStatusPillEl.textContent = `Key saved on this device · Live AI ON (${cfg.provider}, ${cfg.cooldownSec}s)`;
      aiStatusPillEl.classList.add('saved');
    } else if (hasKey) {
      aiStatusPillEl.textContent = `Key saved on this device · Live AI paused`;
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
  if (aiProviderEl) aiProviderEl.value = cfg.provider;
  if (aiModelEl) aiModelEl.value = cfg.model;
  if (aiKeyInputEl) {
    aiKeyInputEl.value = cfg.apiKey;
    aiKeyInputEl.type = 'password';
  }
  if (aiToggleVisEl) aiToggleVisEl.textContent = 'Show';
  if (aiCooldownEl) aiCooldownEl.value = String(cfg.cooldownSec);
  if (aiEnabledEl) aiEnabledEl.checked = cfg.enabled;
  if (aiTestMsgEl) aiTestMsgEl.textContent = '';
  syncAIKeyUI();
  if (aiBackdropEl) aiBackdropEl.classList.add('open');
}

function closeAIModal() {
  if (aiBackdropEl) aiBackdropEl.classList.remove('open');
}

if (aiKeyBtnEl) aiKeyBtnEl.addEventListener('click', openAIModal);
if (storyAiBtnEl) storyAiBtnEl.addEventListener('click', openAIModal);
if (aiCloseXEl) aiCloseXEl.addEventListener('click', closeAIModal);
if (aiBackdropEl) {
  aiBackdropEl.addEventListener('click', (e) => {
    if (e.target === aiBackdropEl) closeAIModal();
  });
}

if (aiProviderEl) {
  aiProviderEl.addEventListener('change', () => {
    const defModel = PROVIDER_DEFAULT_MODELS[aiProviderEl.value];
    if (defModel && aiModelEl) aiModelEl.value = defModel;
  });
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
    const rawKey = (aiKeyInputEl ? aiKeyInputEl.value : '').trim();
    const wantEnabled = Boolean(aiEnabledEl && aiEnabledEl.checked);
    saveAISettings({
      provider: aiProviderEl ? aiProviderEl.value : 'gemini',
      model: aiModelEl ? aiModelEl.value : 'gemini-flash-lite-latest',
      apiKey: rawKey,
      cooldownSec: aiCooldownEl ? Number(aiCooldownEl.value) : AI_DEFAULT_COOLDOWN_SEC,
      enabled: rawKey.length >= 8 ? wantEnabled : false
    });
    if (aiTestMsgEl) {
      aiTestMsgEl.textContent = rawKey.length >= 8
        ? 'Saved locally to this phone only.'
        : 'Saved (enter a valid key to enable Live AI).';
    }
    playSound('loot');
  });
}

if (aiClearBtnEl) {
  aiClearBtnEl.addEventListener('click', () => {
    clearAISettings();
    if (aiKeyInputEl) aiKeyInputEl.value = '';
    if (aiEnabledEl) aiEnabledEl.checked = false;
    if (aiTestMsgEl) aiTestMsgEl.textContent = 'Key wiped from this phone.';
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
  const url = cfg.provider === 'openrouter'
    ? 'https://openrouter.ai/api/v1/chat/completions'
    : 'https://api.openai.com/v1/chat/completions';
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
    const draft = {
      provider: aiProviderEl ? aiProviderEl.value : 'gemini',
      model: (aiModelEl ? aiModelEl.value : '').trim() || 'gemini-flash-lite-latest',
      apiKey: (aiKeyInputEl ? aiKeyInputEl.value : '').trim()
    };
    if (draft.apiKey.length < 8) {
      if (aiTestMsgEl) aiTestMsgEl.textContent = 'Paste an API key first.';
      return;
    }
    if (aiTestMsgEl) aiTestMsgEl.textContent = 'Testing connection...';
    try {
      await pingConfiguredProvider(draft);
      if (aiTestMsgEl) aiTestMsgEl.textContent = 'Connection OK! Tap Save to Phone to use it.';
      playSound('upgrade');
    } catch (err) {
      if (aiTestMsgEl) aiTestMsgEl.textContent = `Test failed (${err.message || 'network/CORS'}). Check key or model.`;
    }
  });
}

syncAIKeyUI();

export { clockTextEl, countsPillEl, formatTimestamp, getAISettings, logEvent, phaseDotEl };
