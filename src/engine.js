import * as THREE from 'three';
import { HIGH_QUALITY, rng } from './config.js';

// === AUDIO ===
let audioCtx = null;
let isMuted = false;
function toggleMuted() { isMuted = !isMuted; return isMuted; }

function ensureAudio() {
  if (!audioCtx && (window.AudioContext || window.webkitAudioContext)) {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    audioCtx = new Ctx();
  }
  if (audioCtx && audioCtx.state === 'suspended') {
    audioCtx.resume().catch(() => {});
  }
}

function playTone(freq, duration = 0.07, type = 'triangle', volume = 0.05, endFreq = null) {
  if (isMuted || !audioCtx || audioCtx.state !== 'running') return;
  const now = audioCtx.currentTime;
  const osc = audioCtx.createOscillator();
  const gain = audioCtx.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, now);
  if (endFreq !== null) {
    osc.frequency.exponentialRampToValueAtTime(Math.max(20, endFreq), now + duration);
  }
  gain.gain.setValueAtTime(volume, now);
  gain.gain.exponentialRampToValueAtTime(0.0008, now + duration);
  osc.connect(gain);
  gain.connect(audioCtx.destination);
  osc.start(now);
  osc.stop(now + duration);
}

function playNoise(duration = 0.12, volume = 0.04) {
  if (isMuted || !audioCtx || audioCtx.state !== 'running') return;
  const sampleCount = Math.floor(audioCtx.sampleRate * duration);
  const buffer = audioCtx.createBuffer(1, sampleCount, audioCtx.sampleRate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < sampleCount; i++) {
    data[i] = (rng() * 2 - 1) * (1 - i / sampleCount);
  }
  const src = audioCtx.createBufferSource();
  src.buffer = buffer;
  const gain = audioCtx.createGain();
  gain.gain.setValueAtTime(volume, audioCtx.currentTime);
  src.connect(gain);
  gain.connect(audioCtx.destination);
  src.start();
}

function playSound(kind) {
  if (kind === 'loot') {
    playTone(520, 0.06, 'sine', 0.04, 760);
  } else if (kind === 'hammer') {
    playTone(170, 0.07, 'square', 0.05, 85);
    setTimeout(() => playTone(145, 0.06, 'triangle', 0.04, 75), 95);
  } else if (kind === 'upgrade') {
    playTone(340, 0.08, 'triangle', 0.05, 510);
    setTimeout(() => playTone(520, 0.11, 'triangle', 0.05, 780), 90);
  } else if (kind === 'shot') {
    playTone(460, 0.07, 'sawtooth', 0.065, 65);
    playNoise(0.07, 0.045);
  } else if (kind === 'eat') {
    playTone(300, 0.05, 'sine', 0.035, 380);
  } else if (kind === 'groan') {
    playTone(108 + rng() * 22, 0.28, 'sawtooth', 0.032, 68);
  } else if (kind === 'thud') {
    playTone(110, 0.08, 'square', 0.045, 52);
  } else if (kind === 'flare') {
    playNoise(0.28, 0.05);
    playTone(620, 0.16, 'triangle', 0.04, 980);
  } else if (kind === 'cough') {
    playNoise(0.11, 0.042);
    playTone(190, 0.09, 'sawtooth', 0.025, 110);
  }
}

window.addEventListener('pointerdown', ensureAudio, { once: true });

// === RENDERER & SCENE ===
const scene = new THREE.Scene();
// === FIX_OPEN_SOFT_MAP_EDGE ===
scene.background = new THREE.Color(0x8ec5e8);
scene.fog = new THREE.FogExp2(0x8ec5e8, 0.0044);

const renderer = new THREE.WebGLRenderer({
  antialias: HIGH_QUALITY,
  powerPreference: 'high-performance'
});
renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, HIGH_QUALITY ? 2 : 1.5));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.shadowMap.enabled = HIGH_QUALITY;
if (HIGH_QUALITY) {
  renderer.shadowMap.type = THREE.PCFShadowMap;
}
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.05;
document.body.appendChild(renderer.domElement);

const camera = new THREE.PerspectiveCamera(48, window.innerWidth / window.innerHeight, 0.2, 320);

export { camera, ensureAudio, playSound, renderer, scene, toggleMuted };
