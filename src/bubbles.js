import * as THREE from 'three';

// === SPEECH_BUBBLES ===
// Shows "say"/"shout" text above survivor heads for 4-6s, max ~90 chars, crisp in Story Mode!
const activeBubbles = new Map(); // survivorId -> { sprite, canvas, ctx, tex, life, maxLife }

function wrapBubbleText(ctx, text, maxWidth) {
  const words = text.split(/\s+/);
  const lines = [];
  let cur = '';
  for (const w of words) {
    const test = cur ? `${cur} ${w}` : w;
    if (ctx.measureText(test).width > maxWidth && cur) {
      lines.push(cur);
      cur = w;
      if (lines.length >= 3) break;
    } else {
      cur = test;
    }
  }
  if (cur && lines.length < 3) lines.push(cur);
  return lines;
}

function ensureBubbleSprite(survivor) {
  let b = activeBubbles.get(survivor.id);
  if (b) return b;
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 176;
  const ctx = canvas.getContext('2d');
  const tex = new THREE.CanvasTexture(canvas);
  tex.minFilter = THREE.LinearFilter;
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({
    map: tex,
    transparent: true,
    depthTest: false
  }));
  sprite.scale.set(3.4, 1.18, 1);
  sprite.position.set(0, 2.75, 0);
  sprite.visible = false;
  survivor.rig.root.add(sprite);
  b = { sprite, canvas, ctx, tex, life: 0, maxLife: 5 };
  activeBubbles.set(survivor.id, b);
  return b;
}

function showSpeechBubble(survivor, rawText, isShout = false) {
  if (!survivor || survivor.dead || !rawText) return;
  const text = String(rawText).trim().slice(0, 92);
  if (!text) return;
  const b = ensureBubbleSprite(survivor);
  const { ctx, canvas, tex } = b;

  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.font = isShout ? 'bold 26px sans-serif' : '600 24px sans-serif';
  const lines = wrapBubbleText(ctx, isShout ? text.toUpperCase() : text, 444);

  const lineH = 32;
  const boxH = Math.max(66, lines.length * lineH + 34);
  const boxY = Math.max(8, 146 - boxH);

  // Rounded dark cinematic bubble
  ctx.fillStyle = isShout ? 'rgba(62, 16, 24, 0.92)' : 'rgba(12, 18, 32, 0.90)';
  ctx.beginPath();
  ctx.roundRect(14, boxY, canvas.width - 28, boxH, 22);
  ctx.fill();
  ctx.strokeStyle = isShout ? '#ff6b6b' : (survivor.def?.hex || '#ffd166');
  ctx.lineWidth = 4;
  ctx.stroke();

  // Speech pointer triangle
  ctx.fillStyle = isShout ? 'rgba(62, 16, 24, 0.92)' : 'rgba(12, 18, 32, 0.90)';
  ctx.beginPath();
  ctx.moveTo(238, boxY + boxH - 1);
  ctx.lineTo(274, boxY + boxH - 1);
  ctx.lineTo(256, boxY + boxH + 20);
  ctx.closePath();
  ctx.fill();

  // Text lines
  ctx.fillStyle = isShout ? '#ffe3e3' : '#f7faff';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const startY = boxY + boxH * 0.5 - ((lines.length - 1) * lineH) * 0.5;
  lines.forEach((ln, idx) => {
    ctx.fillText(ln, canvas.width * 0.5, startY + idx * lineH);
  });

  tex.needsUpdate = true;
  b.maxLife = isShout ? 6.0 : 5.0;
  b.life = b.maxLife;
  b.sprite.visible = true;
  b.sprite.material.opacity = 1.0;
}

function updateSpeechBubbles(dt) {
  for (const b of activeBubbles.values()) {
    if (b.life <= 0) continue;
    b.life -= dt;
    if (b.life <= 0) {
      b.sprite.visible = false;
    } else if (b.life < 0.7) {
      b.sprite.material.opacity = Math.max(0, b.life / 0.7);
    }
  }
}

export { showSpeechBubble, updateSpeechBubbles };
