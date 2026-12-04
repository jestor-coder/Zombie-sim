import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import * as SkeletonUtils from 'three/addons/utils/SkeletonUtils.js';
import { HIGH_QUALITY, MODELS, USE_BLOB_SURVIVORS, pick, tileToWorld } from './config.js';
import { WALL_H, armInst, buildings, bulbInst, poleInst, swappableProps, validLights, worldGroup } from './world.js';
import { survivors } from './survivors.js';
import { zombies } from './zombies.js';
import { logEvent } from './ui.js';

// === 3D MODEL LOADER & ANIMATION MIXER ===
const gltfLoader = new GLTFLoader();
const modelCache = new Map(); // key -> { scene, animations }

function normalizeLoadedModel(obj, targetHeight, maxSpan = 10) {
  obj.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(obj);
  const size = new THREE.Vector3();
  const center = new THREE.Vector3();
  box.getSize(size);
  box.getCenter(center);

  const safeH = Math.max(0.01, size.y);
  let scale = targetHeight / safeH;
  const maxHoriz = Math.max(size.x, size.z, 0.01);
  if (maxHoriz * scale > maxSpan) {
    scale = maxSpan / maxHoriz;
  }
  obj.scale.multiplyScalar(scale);
  obj.updateMatrixWorld(true);

  const box2 = new THREE.Box3().setFromObject(obj);
  const center2 = new THREE.Vector3();
  box2.getCenter(center2);
  obj.position.x -= center2.x;
  obj.position.z -= center2.z;
  obj.position.y -= box2.min.y;

  obj.traverse((child) => {
    if (child.isMesh) {
      child.castShadow = HIGH_QUALITY;
      child.receiveShadow = HIGH_QUALITY;
    }
  });
  return obj;
}

function buildClipMap(animations) {
  const map = {};
  if (!animations || !animations.length) return map;
  const rules = [
    ['idle',   /idle|stand|breath/i],
    ['walk',   /walk|shamble|crawl/i],
    ['run',    /run|sprint|jog/i],
    ['shoot',  /shoot|gun|fire|aim/i],
    ['attack', /attack|bite|punch|claw|slash|swipe/i],
    ['work',   /punch|swing|interact|hammer|attack|use/i],
    ['loot',   /pick|interact|crouch|grab|wave|duck/i],
    ['hit',    /hit|hurt|damage|flinch|recieve|receive/i],
    ['dead',   /death|die|dead|fall/i]
  ];
  for (const [key, rx] of rules) {
    const found = animations.find((clip) => rx.test(clip.name));
    if (found) map[key] = found;
  }
  if (!map.idle) map.idle = animations[0];
  return map;
}

function playEntityClip(entity, desiredKey, once = false) {
  if (!entity.mixer || !entity.animClips) return;
  const c = entity.animClips;
  const fallbacks = {
    run:    [c.run, c.walk, c.idle],
    walk:   [c.walk, c.run, c.idle],
    shoot:  [c.shoot, c.attack, c.idle],
    attack: [c.attack, c.shoot, c.walk, c.idle],
    work:   [c.work, c.attack, c.idle],
    loot:   [c.loot, c.work, c.idle],
    hit:    [c.hit, c.idle],
    sleep:  [c.idle],
    dead:   [c.dead, c.idle],
    idle:   [c.idle]
  };
  const clip = (fallbacks[desiredKey] || [c.idle]).find(Boolean);
  if (!clip || entity.activeClipName === clip.name) return;

  const nextAct = entity.mixer.clipAction(clip);
  nextAct.reset();
  if (once) {
    nextAct.setLoop(THREE.LoopOnce, 1);
    nextAct.clampWhenFinished = true;
  } else {
    nextAct.setLoop(THREE.LoopRepeat, Infinity);
  }
  if (entity.activeClipAction && entity.activeClipAction !== nextAct) {
    entity.activeClipAction.fadeOut(0.18);
  }
  nextAct.fadeIn(0.18).play();
  entity.activeClipAction = nextAct;
  entity.activeClipName = clip.name;
}

function tryAttachSurvivorModel(s) {
  if (USE_BLOB_SURVIVORS || s.modelAttached || s.mixer) return;
  const gltf = modelCache.get(s.modelKey) || modelCache.get('survivor1');
  if (!gltf) return;
  s.modelAttached = true;

  const clone = SkeletonUtils.clone(gltf.scene);
  normalizeLoadedModel(clone, 1.72, 1.4);
  s.rig.modelContainer.clear();
  s.rig.modelContainer.add(clone);
  s.rig.body.visible = false;

  s.mixer = new THREE.AnimationMixer(clone);
  s.animClips = buildClipMap(gltf.animations);
  s.activeClipName = '';
  s.activeClipAction = null;
  playEntityClip(s, s.dead ? 'dead' : 'idle', s.dead);
}

// === FIX_2_UNIQUE_CLONES_AND_MIXERS === (Each entity gets its own SkeletonUtils.clone() + AnimationMixer; no race/sharing!)
function tryAttachZombieModel(z) {
  if (z.modelAttached || z.mixer) return;
  const gltf = modelCache.get(z.modelKey) || modelCache.get('zombie1');
  if (!gltf) return;
  z.modelAttached = true;

  const clone = SkeletonUtils.clone(gltf.scene);
  const h = z.zType === 'brute' ? 2.02 : z.zType === 'crawler' ? 0.95 : 1.68;
  normalizeLoadedModel(clone, h, z.zType === 'brute' ? 1.8 : 1.4);

  z.rig.modelContainer.clear();
  z.rig.modelContainer.add(clone);
  z.rig.body.visible = false;

  z.mixer = new THREE.AnimationMixer(clone);
  z.animClips = buildClipMap(gltf.animations);
  z.activeClipName = '';
  z.activeClipAction = null;
  playEntityClip(z, z.dead ? 'dead' : 'walk', z.dead);
}

function swapPropSlotWithModel(slot, gltf) {
  if (slot.swapped) return;
  const clone = gltf.scene.clone(true);
  normalizeLoadedModel(clone, slot.targetHeight, slot.targetSpan);
  slot.fallback.visible = false;
  slot.group.add(clone);
  slot.swapped = true;
}

function tryAttachBuildingRoofModel(b, key, gltf) {
  if (!b.roofGroup || b.roofModelAttached) return;
  const clone = gltf.scene.clone(true);
  const rw = b.w - 0.5;
  const rd = b.d - 0.5;
  normalizeLoadedModel(clone, b.type === 'house' ? 3.2 : 3.6, Math.max(rw, rd));
  // Make roof/shell meshes smoothly fade-able when camera looks inside!
  const fadeMats = [];
  clone.traverse((child) => {
    if (!child.isMesh || !child.material) return;
    const mats = Array.isArray(child.material) ? child.material : [child.material];
    const clonedMats = mats.map((m) => {
      const nm = m.clone();
      nm.transparent = true;
      nm.opacity = b.roofOpacity;
      fadeMats.push(nm);
      return nm;
    });
    child.material = Array.isArray(child.material) ? clonedMats : clonedMats[0];
  });
  clone.position.y = -(WALL_H + 0.18); // seat exterior shell on ground while fading as one unit
  b.roofFallback.visible = false;
  b.roofGroup.add(clone);
  b.roofFadeMats = fadeMats;
  b.roofModelAttached = true;
}

function onModelLoaded(key, gltf) {
  modelCache.set(key, gltf);

  // Swap procedural gun mesh if MODELS.weaponRifle loads
  if (key === 'weaponRifle') {
    for (const s of survivors) {
      if (s.rig && s.rig.gunGroup) {
        const wClone = gltf.scene.clone(true);
        normalizeLoadedModel(wClone, 0.28, 0.78);
        s.rig.gunGroup.children.forEach((ch) => { if (ch !== s.rig.muzzleFlash) ch.visible = false; });
        s.rig.gunGroup.add(wClone);
      }
    }
  }

  // Swap high-res survivor GLBs if USE_BLOB_SURVIVORS = false
  if (!USE_BLOB_SURVIVORS) {
    for (const s of survivors) {
      if (s.modelKey === key || (key === 'survivor1' && !s.mixer)) tryAttachSurvivorModel(s);
    }
  }

  // Swap existing zombies
  for (const z of zombies) {
    if (z.modelKey === key || (key === 'zombie1' && !z.mixer)) {
      tryAttachZombieModel(z);
    }
  }
  // Swap streetlights if MODELS.streetlamp loads (keeping glowing night ground pools!)
  if (key === 'streetlamp') {
    poleInst.visible = false;
    armInst.visible = false;
    bulbInst.visible = false;
    for (const l of validLights) {
      const { x, z } = tileToWorld(l.tx, l.tz);
      const lampClone = gltf.scene.clone(true);
      normalizeLoadedModel(lampClone, 3.8, 1.4);
      lampClone.position.set(x, 0.06, z);
      lampClone.rotation.y = l.dirX !== 0 ? (l.dirX > 0 ? Math.PI / 2 : -Math.PI / 2) : (l.dirZ > 0 ? 0 : Math.PI);
      worldGroup.add(lampClone);
    }
  }

  // Swap town props (cars, trees, dumpsters, barriers, trashcans, watertanks, fences, benches)
  for (const slot of swappableProps) {
    if (slot.modelKey === key) {
      swapPropSlotWithModel(slot, gltf);
    }
  }
  // Swap building auto-fading roof/exterior shells
  const roofKeyMap = {
    roofGrocery: 'grocery',
    roofHotel: 'hotel',
    roofPharmacy: 'pharmacy',
    roofHardware: 'hardware',
    roofGas: 'gas'
  };
  if (roofKeyMap[key]) {
    for (const b of buildings) {
      if (b.type === roofKeyMap[key]) tryAttachBuildingRoofModel(b, key, gltf);
    }
  } else if (key === 'roofHouse1' || key === 'roofHouse2') {
    let hIdx = 0;
    for (const b of buildings) {
      if (b.type !== 'house') continue;
      const wantKey = hIdx % 2 === 0 ? 'roofHouse1' : 'roofHouse2';
      if (wantKey === key) tryAttachBuildingRoofModel(b, key, gltf);
      hIdx++;
    }
  }
}

// === FIX_1_STARTUP_MODEL_PRELOAD === (Runs ONCE at startup as an awaited Promise before spawning!)
let modelsPreloadPromise = null;
function preloadAllModels() {
  if (modelsPreloadPromise) return modelsPreloadPromise;
  const entries = Object.entries(MODELS).filter(([, url]) => typeof url === 'string' && url.length > 0);
  if (!entries.length) {
    modelsPreloadPromise = Promise.resolve();
    return modelsPreloadPromise;
  }

  modelsPreloadPromise = new Promise((resolve) => {
    let done = 0;
    let loaded = 0;
    let settled = false;

    const finish = () => {
      if (settled) return;
      settled = true;
      if (loaded > 0) {
        logEvent(`Loaded ${loaded}/${entries.length} custom 3D models.`, 'build');
      } else {
        logEvent('Running cozy built-in 3D diorama (embed base64 or add models/ .glb files).');
      }
      resolve();
    };

    // Safety cap so slow/offline file:// starts smoothly without stalling
    const safetyTimer = setTimeout(finish, 2500);

    function checkFinished() {
      done++;
      if (done === entries.length) {
        clearTimeout(safetyTimer);
        finish();
      }
    }

    for (const [key, url] of entries) {
      try {
        gltfLoader.load(
          url,
          (gltf) => {
            loaded++;
            onModelLoaded(key, gltf);
            checkFinished();
          },
          undefined,
          () => {
            checkFinished();
          }
        );
      } catch {
        checkFinished();
      }
    }
  });
  return modelsPreloadPromise;
}

function updateModelMixers(dt) {
  for (const s of survivors) {
    if (s.mixer) s.mixer.update(dt);
  }
  for (const z of zombies) {
    if (z.mixer) z.mixer.update(dt);
  }
}

export { playEntityClip, preloadAllModels, tryAttachZombieModel, updateModelMixers };
