// Aether Arena client: Three.js rendering + HUD, transports (local bot
// match in-tab, or WebSocket to the Cloudflare Durable Object room).
import * as THREE from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { WORLD, BASES, LANES, HEROES, ITEMS, TUNING, clamp } from './sim.js';
import { createRoomCore } from './roomCore.js';

const $ = (id) => document.getElementById(id);
const isTouch = 'ontouchstart' in window || navigator.maxTouchPoints > 0;
const HERO_ICON = { warrior: '⚔️', mage: '🔮', archer: '🏹' };
const MONSTER_NAMES = {
  buffBlue: 'Golem Xanh', buffRed: 'Golem Đỏ', wolves: 'Bầy Sói', krugs: 'Golem Đá',
  beetles: 'Bọ Cánh Cứng', dragon: '🐉 Rồng Vực Thẳm',
};

// ---------------------------------------------------------------- state
let selectedHero = 'warrior';
let selectedMode = 'normal'; // lobby choice: 'normal' (3-lane) | 'aram'
let currentMode = 'normal';  // mode of the snapshot we are rendering
let mode = null; // 'local' | 'online'
let localCore = null;
let ws = null;
let roomCode = null;
let snapshot = null;
let mySlot = null;
let matchActive = false;
let pausedLocal = false;
let localAcc = 0;
let camLocked = true;
let zoom = 1;
let moveTarget = null;
let aimPoint = null; // world ground point from mouse
const keys = new Set();
let pendingCasts = [];
let joyVec = { x: 0, z: 0 };
let touchAttack = false;
let lastInputSent = 0;
let shopSig = '';
let announceTimer = null;
let toastTimer = null;
const pingMarks = []; // {x,z,until,team}

// ---------------------------------------------------------------- audio (tiny synth, no assets)
let audioCtx = null;
function beep(freq = 440, dur = 0.12, type = 'square', vol = 0.05) {
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    const o = audioCtx.createOscillator(), g = audioCtx.createGain();
    o.type = type; o.frequency.value = freq;
    g.gain.setValueAtTime(vol, audioCtx.currentTime);
    g.gain.exponentialRampToValueAtTime(0.0001, audioCtx.currentTime + dur);
    o.connect(g).connect(audioCtx.destination);
    o.start(); o.stop(audioCtx.currentTime + dur);
  } catch { /* audio unavailable */ }
}
const sfx = {
  cast: () => beep(660, 0.1, 'sine', 0.04),
  hit: () => beep(180, 0.06, 'square', 0.025),
  kill: () => { beep(880, 0.12); setTimeout(() => beep(1174, 0.18), 90); },
  level: () => { beep(523, 0.1); setTimeout(() => beep(784, 0.1), 80); setTimeout(() => beep(1046, 0.16), 160); },
  tower: () => beep(120, 0.3, 'sawtooth', 0.06),
  win: () => [523, 659, 784, 1046].forEach((f, i) => setTimeout(() => beep(f, 0.25, 'triangle', 0.06), i * 140)),
  lose: () => [440, 349, 293, 220].forEach((f, i) => setTimeout(() => beep(f, 0.25, 'triangle', 0.06), i * 140)),
  buy: () => beep(990, 0.09, 'sine', 0.05),
  death: () => beep(220, 0.35, 'sawtooth', 0.05),
};

// ---------------------------------------------------------------- three setup (r186, per threejs-skills fundamentals/lighting)
// - ACES tone mapping, sRGB output (default), pixel ratio capped at 2.
// - PCFShadowMap is the (already soft) default in r186; PCFSoftShadowMap is deprecated.
// - scene.environment from PMREM RoomEnvironment lights every PBR material;
//   scene.environmentIntensity is the global dimmer (not material.envMapIntensity).
const canvas = $('gl');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.12;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFShadowMap;
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x87b5dd);
scene.fog = new THREE.Fog(0x9fc3e8, 90, 220);
const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 500);
camera.position.set(0, 46, 38);
{
  const pmrem = new THREE.PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  scene.environmentIntensity = 0.5;
  pmrem.dispose();
}

// Three-point outdoor rig (threejs-lighting): warm key sun with shadows,
// cool fill from the opposite side, hemisphere sky/ground bounce.
scene.add(new THREE.HemisphereLight(0xd6ecff, 0x3d5a33, 0.55));
const sun = new THREE.DirectionalLight(0xfff2cf, 2.1);
sun.position.set(-40, 70, 25);
sun.castShadow = true;
sun.shadow.mapSize.set(2048, 2048);
// Tight shadow camera around the followed player: sharper shadows, fewer casters drawn.
sun.shadow.camera.left = -32; sun.shadow.camera.right = 32;
sun.shadow.camera.top = 32; sun.shadow.camera.bottom = -32;
sun.shadow.camera.near = 20; sun.shadow.camera.far = 170;
sun.shadow.camera.updateProjectionMatrix();
sun.shadow.bias = -0.0001;
sun.shadow.normalBias = 0.03;
scene.add(sun);
scene.add(sun.target);
const fill = new THREE.DirectionalLight(0xbcd7ff, 0.5);
fill.position.set(45, 28, -35);
scene.add(fill);

// ---------------------------------------------------------------- ground texture (the MOBA map painting)
function w2c(v) { return ((v + 65) / 130) * 1024; }
function makeGroundTexture() {
  const c = document.createElement('canvas'); c.width = c.height = 1024;
  const g = c.getContext('2d');
  const grad = g.createLinearGradient(0, 0, 1024, 1024);
  grad.addColorStop(0, '#4c8a3f'); grad.addColorStop(0.5, '#578f42'); grad.addColorStop(1, '#487f3a');
  g.fillStyle = grad; g.fillRect(0, 0, 1024, 1024);
  // grass noise
  for (let i = 0; i < 2600; i++) {
    g.fillStyle = `rgba(${40 + Math.random() * 50 | 0},${110 + Math.random() * 60 | 0},${35 + Math.random() * 30 | 0},0.25)`;
    g.fillRect(Math.random() * 1024, Math.random() * 1024, 3 + Math.random() * 9, 2 + Math.random() * 5);
  }
  // dark jungle patches (between lanes)
  const patch = (x, z, r) => {
    const rg = g.createRadialGradient(w2c(x), w2c(z), 0, w2c(x), w2c(z), r / 130 * 1024);
    rg.addColorStop(0, 'rgba(24,64,30,0.55)'); rg.addColorStop(1, 'rgba(24,64,30,0)');
    g.fillStyle = rg; g.beginPath(); g.arc(w2c(x), w2c(z), r / 130 * 1024, 0, 7); g.fill();
  };
  patch(-30, -14, 26); patch(-14, -30, 24); patch(30, 14, 26); patch(14, 30, 24); patch(-38, 6, 14); patch(38, -6, 14);
  // lanes: stone paths
  const drawLane = (pts, widthWorld, style) => {
    g.strokeStyle = style; g.lineCap = 'round'; g.lineJoin = 'round';
    g.lineWidth = widthWorld / 130 * 1024;
    g.beginPath();
    pts.forEach((p, i) => i ? g.lineTo(w2c(p.x), w2c(p.z)) : g.moveTo(w2c(p.x), w2c(p.z)));
    g.stroke();
  };
  for (const lane of Object.values(LANES)) {
    drawLane(lane, 7.6, '#6e6252');
    drawLane(lane, 6.2, '#9a8d76');
    drawLane(lane, 6.2, 'rgba(0,0,0,0.06)');
  }
  // lane stone speckle
  for (let i = 0; i < 900; i++) {
    g.fillStyle = `rgba(60,52,40,${Math.random() * 0.25})`;
    g.fillRect(Math.random() * 1024, Math.random() * 1024, 2, 2);
  }
  // river: diagonal band z = x (corner to corner)
  g.save();
  g.translate(512, 512); g.rotate(Math.PI / 4);
  g.fillStyle = '#c9b183'; g.fillRect(-760, -78, 1520, 156); // sand banks
  const rg = g.createLinearGradient(0, -66, 0, 66);
  rg.addColorStop(0, '#3f8fd2'); rg.addColorStop(0.5, '#5db4e8'); rg.addColorStop(1, '#3f8fd2');
  g.fillStyle = rg; g.fillRect(-760, -62, 1520, 124);
  g.fillStyle = 'rgba(255,255,255,0.35)';
  for (let i = 0; i < 70; i++) g.fillRect(-740 + Math.random() * 1480, -50 + Math.random() * 100, 14 + Math.random() * 30, 2);
  g.restore();
  // dragon pit
  g.fillStyle = '#5b5348'; g.beginPath(); g.arc(w2c(11), w2c(11), 8 / 130 * 1024, 0, 7); g.fill();
  g.fillStyle = '#453d33'; g.beginPath(); g.arc(w2c(11), w2c(11), 6.4 / 130 * 1024, 0, 7); g.fill();
  // bases
  for (let t = 0; t < 2; t++) {
    const b = BASES[t];
    g.fillStyle = t === 0 ? '#2f6fd0' : '#d0453a';
    g.beginPath(); g.arc(w2c(b.x), w2c(b.z), 10 / 130 * 1024, 0, 7); g.fill();
    g.fillStyle = 'rgba(255,255,255,0.25)';
    g.beginPath(); g.arc(w2c(b.x), w2c(b.z), 7.5 / 130 * 1024, 0, 7); g.fill();
    // rune rings around each base platform
    g.strokeStyle = t === 0 ? 'rgba(170,215,255,0.85)' : 'rgba(255,190,170,0.85)';
    g.lineWidth = 3;
    for (const [rr, dash] of [[9.2, [18, 10]], [6.2, [8, 6]]]) {
      g.setLineDash(dash);
      g.beginPath(); g.arc(w2c(b.x), w2c(b.z), rr / 130 * 1024, 0, 7); g.stroke();
    }
    g.setLineDash([]);
  }
  // lane stone plates: grout lines + worn centre path
  for (const lane of Object.values(LANES)) {
    g.strokeStyle = 'rgba(52,44,34,0.55)'; g.lineWidth = 3; g.setLineDash([30, 22]);
    g.beginPath(); lane.forEach((p, i) => i ? g.lineTo(w2c(p.x), w2c(p.z)) : g.moveTo(w2c(p.x), w2c(p.z))); g.stroke();
    g.setLineDash([]);
    g.strokeStyle = 'rgba(255,240,200,0.13)'; g.lineWidth = 8;
    g.beginPath(); lane.forEach((p, i) => i ? g.lineTo(w2c(p.x), w2c(p.z)) : g.moveTo(w2c(p.x), w2c(p.z))); g.stroke();
  }
  // grass blades + jungle leaf litter (fine detail pass)
  g.lineWidth = 1.6;
  for (let i = 0; i < 3200; i++) {
    const x = Math.random() * 1024, y = Math.random() * 1024;
    g.strokeStyle = `rgba(${30 + Math.random() * 40 | 0},${95 + Math.random() * 70 | 0},${30 + Math.random() * 30 | 0},0.5)`;
    g.beginPath(); g.moveTo(x, y); g.lineTo(x + (Math.random() - 0.5) * 4, y - 3 - Math.random() * 5); g.stroke();
  }
  for (const [px, pz] of [[-30, -14], [-14, -30], [30, 14], [14, 30]]) {
    for (let i = 0; i < 260; i++) {
      const a = Math.random() * 6.28, r = Math.random() * 20 / 130 * 1024;
      g.fillStyle = `rgba(${18 + Math.random() * 30 | 0},${55 + Math.random() * 45 | 0},22,0.5)`;
      g.beginPath(); g.arc(w2c(px) + Math.cos(a) * r, w2c(pz) + Math.sin(a) * r, 1.6 + Math.random() * 2.4, 0, 7); g.fill();
    }
  }
  // river foam along both banks
  g.save(); g.translate(512, 512); g.rotate(Math.PI / 4);
  g.strokeStyle = 'rgba(235,250,255,0.65)'; g.lineWidth = 3;
  for (const yy of [-58, 58]) {
    g.beginPath();
    for (let x = -740; x <= 740; x += 24) {
      const y = yy + Math.sin(x * 0.02 + yy) * 4;
      x === -740 ? g.moveTo(x, y) : g.lineTo(x, y);
    }
    g.stroke();
  }
  g.restore();
  const tex = new THREE.CanvasTexture(c);
  tex.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy()); tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}
const ground = new THREE.Mesh(
  new THREE.PlaneGeometry(130, 130),
  new THREE.MeshStandardMaterial({ map: makeGroundTexture(), roughness: 1 })
);
ground.rotation.x = -Math.PI / 2;
ground.receiveShadow = true;
scene.add(ground);

// animated river overlay
function makeRiverTexture() {
  const c = document.createElement('canvas'); c.width = 256; c.height = 64;
  const g = c.getContext('2d');
  g.fillStyle = 'rgba(90,180,245,0.0)'; g.fillRect(0, 0, 256, 64);
  g.strokeStyle = 'rgba(220,245,255,0.75)'; g.lineWidth = 3;
  for (let i = 0; i < 12; i++) {
    g.beginPath();
    const y = 6 + i * 5 + Math.random() * 3;
    g.moveTo(Math.random() * 240, y); g.lineTo(Math.random() * 240 + 16, y);
    g.stroke();
  }
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping; t.repeat.set(10, 1);
  return t;
}
const riverTex = makeRiverTexture();
const riverGeo = new THREE.PlaneGeometry(180, 11.5);
riverGeo.rotateX(-Math.PI / 2);
const river = new THREE.Mesh(riverGeo, new THREE.MeshBasicMaterial({ map: riverTex, transparent: true, opacity: 0.75, depthWrite: false }));
river.rotation.y = -Math.PI / 4;
river.position.y = 0.06;
scene.add(river);

// ---------------------------------------------------------------- shared geo/mat helpers
const GEO = {
  box: new THREE.BoxGeometry(1, 1, 1),
  sphere: new THREE.SphereGeometry(0.5, 12, 10),
  cylinder: new THREE.CylinderGeometry(0.5, 0.5, 1, 12),
  cone: new THREE.ConeGeometry(0.5, 1, 12),
  octa: new THREE.OctahedronGeometry(0.7),
  plane: new THREE.PlaneGeometry(1, 1),
  ring: new THREE.RingGeometry(0.82, 1, 40),
};
const matCache = new Map();
function MAT(color, opts = {}) {
  const key = color + JSON.stringify(opts);
  if (!matCache.has(key)) matCache.set(key, new THREE.MeshStandardMaterial({ color, roughness: opts.rough ?? 0.85, metalness: opts.metal ?? 0.05, emissive: opts.emissive ?? 0x000000, emissiveIntensity: opts.ei ?? 1, transparent: !!opts.transparent, opacity: opts.opacity ?? 1, flatShading: !!opts.flat }));
  return matCache.get(key);
}
function part(geo, mat, x = 0, y = 0, z = 0, sx = 1, sy = 1, sz = 1, parent = null, shadow = true) {
  const m = new THREE.Mesh(geo, mat);
  m.position.set(x, y, z); m.scale.set(sx, sy, sz);
  if (shadow) { m.castShadow = true; m.receiveShadow = true; }
  if (parent) parent.add(m);
  return m;
}

// health bars: top-level billboard groups
const barBgMat = new THREE.MeshBasicMaterial({ color: 0x10151f, transparent: true, opacity: 0.72, depthTest: false });
function makeBar(width, color, y) {
  const grp = new THREE.Group();
  const bg = new THREE.Mesh(GEO.plane, barBgMat); bg.scale.set(width + 0.08, 0.26, 1); grp.add(bg);
  const fgMat = new THREE.MeshBasicMaterial({ color, depthTest: false });
  const fg = new THREE.Mesh(GEO.plane, fgMat); fg.position.z = 0.01; fg.scale.set(width, 0.17, 1); grp.add(fg);
  grp.renderOrder = 20; fg.renderOrder = 21;
  grp.userData = { fg, width, y };
  scene.add(grp);
  return grp;
}
function updateBar(entry, pct, visible) {
  const bar = entry.bar;
  if (!bar) return;
  bar.visible = visible;
  if (!visible) return;
  bar.position.set(entry.x, entry.barY, entry.z);
  bar.quaternion.copy(camera.quaternion);
  const { fg, width } = bar.userData;
  const p = clamp(pct, 0, 1);
  fg.scale.x = Math.max(0.001, width * p);
  fg.position.x = -(width - width * p) / 2;
}
function makeTextSprite(text, { color = '#ffffff', size = 40, w = 256, h = 64, scale = [3.4, 0.85] } = {}) {
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  const g = c.getContext('2d');
  g.font = `900 ${size}px system-ui`; g.textAlign = 'center'; g.textBaseline = 'middle';
  g.lineWidth = 7; g.strokeStyle = 'rgba(0,0,0,0.85)';
  g.strokeText(text, w / 2, h / 2); g.fillStyle = color; g.fillText(text, w / 2, h / 2);
  const tex = new THREE.CanvasTexture(c);
  const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false }));
  sp.scale.set(scale[0], scale[1], 1); sp.renderOrder = 30;
  return sp;
}

// ---------------------------------------------------------------- decoration (trees / rocks / grass)
// threejs-performance + threejs-geometry: static scenery is InstancedMesh
// (one draw call for every trunk, canopy layer and rock) instead of hundreds
// of little Groups. instanceMatrix.needsUpdate + computeBoundingSphere()
// after baking, matrixAutoUpdate off for scenery that never moves.
function distToSeg(px, pz, ax, az, bx, bz) {
  const dx = bx - ax, dz = bz - az;
  const L2 = dx * dx + dz * dz || 1;
  let t = ((px - ax) * dx + (pz - az) * dz) / L2; t = clamp(t, 0, 1);
  return Math.hypot(px - (ax + dx * t), pz - (az + dz * t));
}
function clearOfLanes(x, z, margin) {
  for (const lane of Object.values(LANES)) for (let i = 0; i < lane.length - 1; i++)
    if (distToSeg(x, z, lane[i].x, lane[i].z, lane[i + 1].x, lane[i + 1].z) < margin) return false;
  if (Math.abs(x - z) / Math.SQRT2 < 9) return false; // river
  for (const b of BASES) if (Math.hypot(x - b.x, z - b.z) < 12) return false;
  if (Math.hypot(x - 11, z - 11) < 9) return false; // dragon pit
  return true;
}
function scatterDecor() {
  const dummy = new THREE.Object3D();
  const finishStatic = (mesh) => {
    mesh.instanceMatrix.needsUpdate = true;
    mesh.computeBoundingSphere();
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    mesh.castShadow = true; mesh.receiveShadow = true;
    scene.add(mesh);
  };
  // --- trees: trunks + two canopy layers, per-instance tint via setColorAt
  const treeSpots = [];
  let guard = 0;
  while (treeSpots.length < 120 && guard++ < 4000) {
    const x = (Math.random() * 2 - 1) * 60, z = (Math.random() * 2 - 1) * 60;
    if (!clearOfLanes(x, z, 6)) continue;
    treeSpots.push({ x, z, s: 0.8 + Math.random() * 0.9, rot: Math.random() * Math.PI * 2 });
  }
  const trunkMesh = new THREE.InstancedMesh(new THREE.CylinderGeometry(0.15, 0.24, 1.8, 7), MAT(0x6b4a2b, { rough: 0.95 }), treeSpots.length);
  const canopyMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.95, metalness: 0, flatShading: true });
  const canopyLo = new THREE.InstancedMesh(new THREE.ConeGeometry(1.25, 2.4, 8), canopyMat, treeSpots.length);
  const canopyHi = new THREE.InstancedMesh(new THREE.ConeGeometry(0.88, 2.0, 8), canopyMat, treeSpots.length);
  const greens = [new THREE.Color(0x2e6b2a), new THREE.Color(0x3f8a33), new THREE.Color(0x27602a), new THREE.Color(0x4c9a3a)];
  treeSpots.forEach((t, i) => {
    dummy.rotation.set(0, t.rot, 0);
    dummy.scale.setScalar(t.s);
    dummy.position.set(t.x, 0.9 * t.s, t.z);
    dummy.updateMatrix();
    trunkMesh.setMatrixAt(i, dummy.matrix);
    dummy.position.set(t.x, 2.3 * t.s, t.z);
    dummy.updateMatrix();
    canopyLo.setMatrixAt(i, dummy.matrix);
    dummy.position.set(t.x, 3.35 * t.s, t.z);
    dummy.updateMatrix();
    canopyHi.setMatrixAt(i, dummy.matrix);
    const col = greens[(Math.random() * greens.length) | 0];
    canopyLo.setColorAt(i, col);
    canopyHi.setColorAt(i, col.clone().multiplyScalar(1.12));
  });
  if (canopyLo.instanceColor) canopyLo.instanceColor.needsUpdate = true;
  if (canopyHi.instanceColor) canopyHi.instanceColor.needsUpdate = true;
  finishStatic(trunkMesh);
  finishStatic(canopyLo);
  finishStatic(canopyHi);
  // --- rocks: scattered boulders + the dragon-pit ring, one InstancedMesh
  const rockSpots = [];
  guard = 0;
  while (rockSpots.length < 46 && guard++ < 3000) {
    const x = (Math.random() * 2 - 1) * 60, z = (Math.random() * 2 - 1) * 60;
    if (!clearOfLanes(x, z, 5)) continue;
    rockSpots.push({ x, y: 0.3, z, s: 0.7 + Math.random() * 1.3, rot: Math.random() * 6.28, tilt: Math.random() * 3 });
  }
  for (let i = 0; i < 9; i++) {
    const a = (i / 9) * Math.PI * 2;
    if (Math.abs(Math.sin(a * 2)) < 0.2) continue;
    rockSpots.push({ x: 11 + Math.cos(a) * 7.5, y: 0.7, z: 11 + Math.sin(a) * 7.5, s: 1.5, rot: a, tilt: 0.4 });
  }
  const rockMesh = new THREE.InstancedMesh(new THREE.IcosahedronGeometry(1, 0), MAT(0x8a8d90, { flat: true, rough: 0.95 }), rockSpots.length);
  rockSpots.forEach((r, i) => {
    dummy.position.set(r.x, r.y, r.z);
    dummy.rotation.set(r.tilt, r.rot, 0);
    dummy.scale.set(r.s, r.s * (0.6 + (i % 3) * 0.18), r.s);
    dummy.updateMatrix();
    rockMesh.setMatrixAt(i, dummy.matrix);
  });
  finishStatic(rockMesh);
  // --- grass tufts (instanced cones)
  const grass = new THREE.InstancedMesh(GEO.cone, MAT(0x58a047, { flat: true }), 260);
  let n = 0; guard = 0;
  while (n < 260 && guard++ < 4000) {
    const x = (Math.random() * 2 - 1) * 62, z = (Math.random() * 2 - 1) * 62;
    if (!clearOfLanes(x, z, 4.2)) continue;
    dummy.position.set(x, 0.3, z);
    dummy.scale.set(0.5, 0.7 + Math.random() * 0.7, 0.5);
    dummy.rotation.y = Math.random() * 3;
    dummy.updateMatrix();
    grass.setMatrixAt(n++, dummy.matrix);
  }
  grass.count = n;
  grass.instanceMatrix.needsUpdate = true;
  grass.computeBoundingSphere();
  grass.matrixAutoUpdate = false;
  grass.updateMatrix();
  grass.receiveShadow = true;
  scene.add(grass);
  // --- brush patches (tall jungle grass clusters, instanced squashed cones)
  const brushSpots = [
    [-30, -16], [-16, -30], [-38, -30], [-30, -38], [30, 16], [16, 30], [38, 30], [30, 38],
    [-12, -38], [12, 38], [-38, -12], [38, 12],
  ];
  const brush = [];
  for (const [bx, bz] of brushSpots) {
    for (let i = 0; i < 7; i++) {
      brush.push({ x: bx + (Math.random() - 0.5) * 5, z: bz + (Math.random() - 0.5) * 5, s: 0.9 + Math.random() * 0.7, rot: Math.random() * 3 });
    }
  }
  const brushMesh = new THREE.InstancedMesh(new THREE.ConeGeometry(1.1, 1.5, 7), MAT(0x1f5526, { flat: true, rough: 1 }), brush.length);
  brush.forEach((b, i) => {
    dummy.position.set(b.x, 0.55 * b.s, b.z);
    dummy.rotation.set(0, b.rot, 0);
    dummy.scale.set(b.s * 1.5, b.s, b.s * 1.5);
    dummy.updateMatrix();
    brushMesh.setMatrixAt(i, dummy.matrix);
  });
  finishStatic(brushMesh);
  brushMesh.castShadow = false;
  // --- round-canopy trees (second instanced set for variety)
  const roundSpots = [];
  guard = 0;
  while (roundSpots.length < 38 && guard++ < 2500) {
    const x = (Math.random() * 2 - 1) * 60, z = (Math.random() * 2 - 1) * 60;
    if (!clearOfLanes(x, z, 6.5)) continue;
    roundSpots.push({ x, z, s: 0.85 + Math.random() * 0.8, rot: Math.random() * 6.28 });
  }
  const roundTrunks = new THREE.InstancedMesh(new THREE.CylinderGeometry(0.13, 0.22, 1.5, 7), MAT(0x5f4023, { rough: 1 }), roundSpots.length);
  const roundCanopy = new THREE.InstancedMesh(new THREE.IcosahedronGeometry(1.25, 1), new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.95, flatShading: true }), roundSpots.length);
  roundSpots.forEach((t, i) => {
    dummy.rotation.set(0, t.rot, 0);
    dummy.scale.setScalar(t.s);
    dummy.position.set(t.x, 0.75 * t.s, t.z);
    dummy.updateMatrix();
    roundTrunks.setMatrixAt(i, dummy.matrix);
    dummy.position.set(t.x, 2.1 * t.s, t.z);
    dummy.scale.set(t.s, t.s * 0.85, t.s);
    dummy.updateMatrix();
    roundCanopy.setMatrixAt(i, dummy.matrix);
    roundCanopy.setColorAt(i, greens[(Math.random() * greens.length) | 0].clone().multiplyScalar(0.92));
  });
  if (roundCanopy.instanceColor) roundCanopy.instanceColor.needsUpdate = true;
  finishStatic(roundTrunks);
  finishStatic(roundCanopy);
  // --- lane braziers: stone posts with emissive flame cones (instanced)
  const brazierSpots = [
    [-44, 34], [-34, 44], [44, -34], [34, -44], [-44, -34], [34, 44], [-44, -6], [44, 6],
  ];
  const postMesh = new THREE.InstancedMesh(new THREE.CylinderGeometry(0.16, 0.26, 1.7, 8), MAT(0x6e747e, { flat: true }), brazierSpots.length);
  const flameMesh = new THREE.InstancedMesh(new THREE.ConeGeometry(0.34, 0.85, 8), new THREE.MeshBasicMaterial({ color: 0xffa63a }), brazierSpots.length);
  brazierSpots.forEach((b, i) => {
    dummy.rotation.set(0, 0, 0); dummy.scale.setScalar(1);
    dummy.position.set(b[0], 0.85, b[1]); dummy.updateMatrix();
    postMesh.setMatrixAt(i, dummy.matrix);
    dummy.position.set(b[0], 2.05, b[1]); dummy.updateMatrix();
    flameMesh.setMatrixAt(i, dummy.matrix);
  });
  finishStatic(postMesh);
  flameMesh.instanceMatrix.needsUpdate = true;
  flameMesh.computeBoundingSphere();
  flameMesh.matrixAutoUpdate = false;
  flameMesh.updateMatrix();
  scene.add(flameMesh);
}
scatterDecor();
// move-target marker
const marker = new THREE.Mesh(GEO.ring, new THREE.MeshBasicMaterial({ color: 0x7dff8a, transparent: true, opacity: 0.9, side: THREE.DoubleSide, depthWrite: false }));
marker.rotation.x = -Math.PI / 2; marker.position.y = 0.15; marker.scale.setScalar(1.1); marker.visible = false;
scene.add(marker);

// ---------------------------------------------------------------- entity builders
// Models follow the threejs-skills recipes (targets three r186):
//  - threejs-geometry: CapsuleGeometry limbs, LatheGeometry profiles (robes,
//    tower body), ExtrudeGeometry (sword blade, kite shield, cape, dragon
//    wings), TubeGeometry (bowstring, wolf/dragon tails), merged static
//    geometry for towers, real-dimension geometries shared via cache.
//  - threejs-materials: PBR MeshStandardMaterial palette, low-roughness
//    MeshPhysicalMaterial crystals lit by scene.environment (PMREM).
//  - threejs-animation: joint pivots (hips/shoulders) driven procedurally
//    in the render loop from the hero/minion/wolf userData below.
const TEAM_COLOR = [0x2f7fe0, 0xe0453a];

// Shared real-dimension geometries (one instance, many meshes — threejs-geometry).
const geoCache = new Map();
function cachedGeo(key, make) {
  if (!geoCache.has(key)) geoCache.set(key, make());
  return geoCache.get(key);
}
const capsuleGeo = (r, len) => cachedGeo(`cap${r},${len}`, () => new THREE.CapsuleGeometry(r, len, 3, 10));
const cylGeo = (rt, rb, h, seg = 14) => cachedGeo(`cyl${rt},${rb},${h},${seg}`, () => new THREE.CylinderGeometry(rt, rb, h, seg));
const coneGeo = (r, h, seg = 14) => cachedGeo(`cone${r},${h},${seg}`, () => new THREE.ConeGeometry(r, h, seg));
const sphGeo = (r, w = 14, h = 10) => cachedGeo(`sph${r},${w},${h}`, () => new THREE.SphereGeometry(r, w, h));
const icoGeo = (r) => cachedGeo(`ico${r}`, () => new THREE.IcosahedronGeometry(r, 0));
const boxGeo = (w, h, d) => cachedGeo(`box${w},${h},${d}`, () => new THREE.BoxGeometry(w, h, d));
function latheGeo(profile, seg = 18) {
  const key = `lathe${seg}|${profile.map((p) => p.join(',')).join(';')}`;
  return cachedGeo(key, () => new THREE.LatheGeometry(profile.map((p) => new THREE.Vector2(p[0], p[1])), seg));
}
function M(geo, mat, x = 0, y = 0, z = 0, parent = null, shadow = true) {
  const m = new THREE.Mesh(geo, mat);
  m.position.set(x, y, z);
  m.castShadow = shadow; m.receiveShadow = true;
  if (parent) parent.add(m);
  return m;
}
// Bake a transformed clone of `geo` for mergeGeometries (threejs-geometry/performance).
function xform(geo, x, y, z, ry = 0, rx = 0, rz = 0, sx = 1, sy = 1, sz = 1) {
  const g = geo.clone();
  const m = new THREE.Matrix4().compose(
    new THREE.Vector3(x, y, z),
    new THREE.Quaternion().setFromEuler(new THREE.Euler(rx, ry, rz)),
    new THREE.Vector3(sx, sy, sz),
  );
  g.applyMatrix4(m);
  return g;
}
// Crystals: glassy PBR physical material (threejs-materials), no transmission
// (a transmissive material would re-render the scene into a buffer — wasteful).
const crystalMatCache = new Map();
function CRYSTAL(color) {
  if (!crystalMatCache.has(color)) {
    crystalMatCache.set(color, new THREE.MeshPhysicalMaterial({
      color, roughness: 0.16, metalness: 0.1, flatShading: true,
      emissive: color, emissiveIntensity: 0.85,
    }));
  }
  return crystalMatCache.get(color);
}
// Procedural ashlar-stone texture for towers (threejs-textures: sRGB canvas
// texture, RepeatWrapping, anisotropy from renderer.capabilities).
let towerStoneMat = null, towerDarkMat = null;
function towerMats() {
  if (towerStoneMat) return { stone: towerStoneMat, dark: towerDarkMat };
  const c = document.createElement('canvas'); c.width = c.height = 256;
  const g = c.getContext('2d');
  g.fillStyle = '#a8aeb8'; g.fillRect(0, 0, 256, 256);
  const rows = 6, rh = 256 / rows;
  for (let r = 0; r < rows; r++) {
    const off = (r % 2) * 32;
    for (let x = -32; x < 256; x += 64) {
      const v = 150 + Math.random() * 35;
      g.fillStyle = `rgb(${v | 0},${v + 6 | 0},${v + 14 | 0})`;
      g.fillRect(x + off + 2, r * rh + 2, 60, rh - 4);
    }
  }
  g.fillStyle = 'rgba(40,44,52,0.55)';
  for (let r = 0; r <= rows; r++) g.fillRect(0, r * rh - 1, 256, 3);
  for (let i = 0; i < 700; i++) {
    g.fillStyle = `rgba(60,64,72,${Math.random() * 0.18})`;
    g.fillRect(Math.random() * 256, Math.random() * 256, 2, 2);
  }
  const tex = new THREE.CanvasTexture(c);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(3, 2);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
  towerStoneMat = new THREE.MeshStandardMaterial({ map: tex, roughness: 0.95, metalness: 0.0, flatShading: true });
  towerDarkMat = new THREE.MeshStandardMaterial({ map: tex, color: 0x7d838e, roughness: 0.97, metalness: 0.0, flatShading: true });
  return { stone: towerStoneMat, dark: towerDarkMat };
}

// Jointed limb: pivot group at the joint, capsule hanging below it (fundamentals hierarchy).
function limb(parent, x, y, z, r, len, mat, bootMat = null) {
  const pivot = new THREE.Group();
  pivot.position.set(x, y, z);
  parent.add(pivot);
  M(capsuleGeo(r, len), mat, 0, -(len / 2 + r * 0.6), 0, pivot);
  if (bootMat) M(boxGeo(r * 1.7, 0.17, r * 2.7), bootMat, 0, -(len + r * 1.35), r * 0.55, pivot);
  return pivot;
}

let swordBladeGeo = null;
function bladeGeo() {
  if (!swordBladeGeo) {
    const s = new THREE.Shape();
    s.moveTo(-0.09, 0); s.lineTo(0.09, 0); s.lineTo(0.05, 1.12); s.lineTo(0, 1.42); s.lineTo(-0.05, 1.12); s.closePath();
    swordBladeGeo = new THREE.ExtrudeGeometry(s, { depth: 0.055, bevelEnabled: true, bevelThickness: 0.015, bevelSize: 0.02, bevelSegments: 1, steps: 1 });
    swordBladeGeo.translate(0, 0, -0.027);
  }
  return swordBladeGeo;
}
let shieldGeo = null;
function kiteShieldGeo() {
  if (!shieldGeo) {
    const s = new THREE.Shape();
    s.moveTo(-0.3, 0.38); s.lineTo(0.3, 0.38); s.lineTo(0.3, -0.02); s.lineTo(0, -0.48); s.lineTo(-0.3, -0.02); s.closePath();
    shieldGeo = new THREE.ExtrudeGeometry(s, { depth: 0.07, bevelEnabled: true, bevelThickness: 0.02, bevelSize: 0.025, bevelSegments: 1, steps: 1 });
    shieldGeo.translate(0, 0, -0.035);
  }
  return shieldGeo;
}

function buildHero(heroId, team) {
  const def = HEROES[heroId];
  const grp = new THREE.Group();
  const ring = new THREE.Mesh(GEO.ring, new THREE.MeshBasicMaterial({ color: TEAM_COLOR[team], transparent: true, opacity: 0.85, side: THREE.DoubleSide, depthWrite: false }));
  ring.rotation.x = -Math.PI / 2; ring.position.y = 0.08; ring.scale.setScalar(1.15);
  grp.add(ring);
  const body = new THREE.Group(); grp.add(body);
  const main = MAT(def.color), accent = MAT(def.accent), skin = MAT(0xf2c89b);
  const pants = MAT(0x3a3f4a), boot = MAT(0x4a3220, { rough: 0.9 });

  // articulated legs (hip pivots animated in the render loop)
  const legL = limb(body, -0.24, 0.98, 0, 0.155, 0.68, pants, boot);
  const legR = limb(body, 0.24, 0.98, 0, 0.155, 0.68, pants, boot);

  // torso: capsule chest, slimmed front-to-back
  const torso = M(capsuleGeo(0.44, 0.34), main, 0, 1.38, 0, body);
  torso.scale.set(1, 1, 0.82);
  // belt
  const belt = M(cachedGeo('belt', () => new THREE.TorusGeometry(0.43, 0.085, 10, 20)), accent, 0, 1.06, 0, body);
  belt.rotation.x = Math.PI / 2; belt.scale.set(1, 0.84, 1);

  // head + eyes
  M(sphGeo(0.32), skin, 0, 1.98, 0, body);
  const eyeMat = MAT(0x1c1f26, { rough: 0.4 });
  M(sphGeo(0.045, 8, 6), eyeMat, -0.11, 2.01, 0.285, body, false);
  M(sphGeo(0.045, 8, 6), eyeMat, 0.11, 2.01, 0.285, body, false);

  if (heroId === 'mage') {
    // flowing robe: LatheGeometry profile from hem to waist
    M(latheGeo([[0.02, 0.12], [0.74, 0.12], [0.6, 0.55], [0.44, 1.02], [0.43, 1.32]]), main, 0, 0, 0, body);
    const hat = M(coneGeo(0.46, 0.95, 16), accent, 0.03, 2.52, 0, body);
    hat.rotation.z = 0.14;
    const hatTip = M(coneGeo(0.16, 0.55, 10), accent, 0.24, 3.05, 0, body); // bent wizard tip
    hatTip.rotation.z = -0.85;
    M(cylGeo(0.52, 0.56, 0.07, 16), accent, 0, 2.14, 0, body); // hat brim
  } else if (heroId === 'warrior') {
    // domed helmet + crest ridge + pauldrons
    const helm = M(cachedGeo('helm', () => new THREE.SphereGeometry(0.37, 16, 10, 0, Math.PI * 2, 0, Math.PI * 0.55)), MAT(0xb9c2cc, { metal: 0.65, rough: 0.32 }), 0, 2.03, 0, body);
    helm.castShadow = true;
    M(boxGeo(0.09, 0.24, 0.62), MAT(0xd8403a, { rough: 0.7 }), 0, 2.38, -0.02, body); // crest
    for (const sd of [-1, 1]) {
      const horn = M(coneGeo(0.09, 0.55, 8), MAT(0xe8dcc0, { rough: 0.6 }), sd * 0.36, 2.24, 0, body);
      horn.rotation.z = sd * -1.15; // swept-back war horns
    }
    M(sphGeo(0.27), accent, -0.56, 1.66, 0, body);
    M(sphGeo(0.27), accent, 0.56, 1.66, 0, body);
    const chestPlate = M(sphGeo(0.47), MAT(0xd8dee6, { metal: 0.6, rough: 0.3 }), 0, 1.48, 0.1, body);
    chestPlate.scale.set(1.02, 1.05, 0.62);
  } else {
    // archer hood + quiver
    const hood = M(coneGeo(0.42, 0.75, 14), accent, 0, 2.28, -0.05, body);
    hood.rotation.x = 0.18;
    const quiver = M(cylGeo(0.11, 0.13, 0.72, 10), MAT(0x6b4a2b), -0.3, 1.5, -0.42, body);
    quiver.rotation.z = 0.35;
    for (let i = 0; i < 3; i++) {
      const a = M(cylGeo(0.018, 0.018, 0.5, 5), MAT(0xd9c39a), -0.38 + i * 0.09, 1.98, -0.48, body, false);
      a.rotation.z = 0.35;
    }
  }

  // cape: extruded silhouette panel behind the torso
  const capeShape = new THREE.Shape();
  capeShape.moveTo(-0.42, 0.62); capeShape.lineTo(0.42, 0.62); capeShape.lineTo(0.55, -0.62); capeShape.lineTo(0, -0.78); capeShape.lineTo(-0.55, -0.62); capeShape.closePath();
  const capeGeo = cachedGeo('hero-cape', () => new THREE.ExtrudeGeometry(capeShape, { depth: 0.05, bevelEnabled: false }));
  const cape = M(capeGeo, MAT(TEAM_COLOR[team], { rough: 0.95 }), 0, 1.32, -0.5, body, false);
  cape.rotation.x = 0.14;

  // arms: shoulder pivots. `arm` = weapon arm (existing swing animation contract).
  const armL = limb(body, -0.58, 1.62, 0.02, 0.13, 0.42, main);
  M(sphGeo(0.14, 10, 8), skin, 0, -0.62, 0, armL, false);
  const arm = limb(body, 0.58, 1.62, 0.02, 0.13, 0.42, main);
  arm.rotation.z = -0.1;
  M(sphGeo(0.14, 10, 8), skin, 0, -0.62, 0, arm, false);
  const weapon = new THREE.Group();
  weapon.position.set(0.04, -0.66, 0.06);
  arm.add(weapon);

  if (heroId === 'warrior') {
    M(bladeGeo(), MAT(0xe8eef5, { metal: 0.75, rough: 0.18 }), 0, 0.1, 0, weapon);
    M(boxGeo(0.44, 0.1, 0.22), MAT(0xffc94d, { metal: 0.55, rough: 0.35 }), 0, 0.1, 0.02, weapon);
    M(cylGeo(0.055, 0.065, 0.34, 8), MAT(0x5a3d1e), 0, -0.1, 0.02, weapon);
    // kite shield worn on the left forearm
    const sh = M(kiteShieldGeo(), MAT(0x9db4cc, { metal: 0.5, rough: 0.4 }), -0.1, -0.55, 0.22, armL);
    sh.rotation.x = 0.1;
    M(sphGeo(0.09, 8, 6), MAT(0xffc94d, { metal: 0.55, rough: 0.35 }), -0.1, -0.42, 0.3, armL, false);
  } else if (heroId === 'mage') {
    const staff = M(cylGeo(0.035, 0.055, 1.75, 8), MAT(0x6b4a2b, { rough: 0.9 }), 0.08, 0.55, 0, weapon);
    staff.rotation.z = 0.12;
    const orb = part(GEO.sphere, MAT(0xff8c3a, { emissive: 0xff6a00, ei: 1.6 }), 0.19, 1.5, 0, 0.42, 0.42, 0.42, weapon, false);
    weapon.userData.orb = orb;
    const orbRing = M(cachedGeo('orb-ring', () => new THREE.TorusGeometry(0.3, 0.035, 8, 24)), MAT(0xffc94d, { metal: 0.5, rough: 0.35 }), 0.19, 1.5, 0, weapon, false);
    orbRing.rotation.x = Math.PI / 2.4;
  } else {
    const bow = new THREE.Mesh(cachedGeo('bow', () => new THREE.TorusGeometry(0.78, 0.055, 8, 24, Math.PI * 1.15)), MAT(0x7a4d21, { rough: 0.85 }));
    bow.position.set(0.12, 0.3, 0.22); bow.rotation.set(0, 0, -Math.PI / 2 + 0.42);
    bow.castShadow = true; weapon.add(bow);
    // bowstring: TubeGeometry between the arc endpoints
    const a0 = -Math.PI / 2 + 0.42, a1 = a0 + Math.PI * 1.15;
    const p0 = new THREE.Vector3(0.12 + Math.cos(a0) * 0.78, 0.3 + Math.sin(a0) * 0.78, 0.22);
    const p1 = new THREE.Vector3(0.12 + Math.cos(a1) * 0.78, 0.3 + Math.sin(a1) * 0.78, 0.22);
    const str = new THREE.Mesh(new THREE.TubeGeometry(new THREE.CatmullRomCurve3([p0, p1]), 1, 0.014, 5), MAT(0xe8e2d0, { rough: 0.9 }));
    weapon.add(str);
    const arrow = M(cylGeo(0.02, 0.02, 1.15, 6), MAT(0xd9c39a), 0.12, 0.3, 0.24, weapon);
    arrow.rotation.x = Math.PI / 2;
    M(coneGeo(0.055, 0.18, 6), MAT(0xb9c2cc, { metal: 0.6, rough: 0.3 }), 0.12, 0.3, 0.85, weapon, false).rotation.x = Math.PI / 2;
  }
  grp.userData = { body, arm, armL, legL, legR, weapon };
  return grp;
}

function buildMinion(kind, team) {
  const grp = new THREE.Group();
  const tc = MAT(TEAM_COLOR[team]);
  const body = new THREE.Group(); grp.add(body);
  let legL = null, legR = null;
  if (kind === 'melee') {
    legL = limb(body, -0.15, 0.52, 0, 0.09, 0.3, MAT(0x3a3f4a));
    legR = limb(body, 0.15, 0.52, 0, 0.09, 0.3, MAT(0x3a3f4a));
    M(capsuleGeo(0.3, 0.3), tc, 0, 0.82, 0, body);
    M(sphGeo(0.23), MAT(0xd9c9a8), 0, 1.28, 0, body);
    M(coneGeo(0.27, 0.3, 12), MAT(0x8f9aa8, { metal: 0.45, rough: 0.4 }), 0, 1.44, 0, body);
    const sh = M(kiteShieldGeo(), MAT(0x8f9aa8, { metal: 0.45, rough: 0.4 }), 0, 0.85, 0.34, body);
    sh.scale.setScalar(0.85);
    const sword = M(bladeGeo(), MAT(0xd8dee6, { metal: 0.6, rough: 0.3 }), 0.42, 0.95, 0.1, body);
    sword.scale.setScalar(0.55); sword.rotation.z = -0.6;
  } else {
    // caster robe: lathe profile
    M(latheGeo([[0.02, 0.02], [0.52, 0.02], [0.38, 0.5], [0.25, 1.0], [0.21, 1.22]], 14), tc, 0, 0, 0, body);
    M(sphGeo(0.2), MAT(0xe8d9b8), 0, 1.36, 0, body);
    M(coneGeo(0.26, 0.42, 12), tc, 0, 1.58, 0, body);
    const orb = M(sphGeo(0.16, 12, 8), MAT(0xffffff, { emissive: TEAM_COLOR[team], ei: 1.1, rough: 0.3 }), 0, 1.05, 0.38, body, false);
    orb.castShadow = false;
  }
  grp.userData = { body, legL, legR };
  return grp;
}

function buildWolf() {
  const g = new THREE.Group();
  const fur = MAT(0x7a7f8a, { flat: true }), dark = MAT(0x4a4f5a, { flat: true });
  const bodyM = M(capsuleGeo(0.3, 0.62), fur, 0, 0.62, 0, g);
  bodyM.rotation.x = Math.PI / 2; // capsule axis Y -> along Z
  bodyM.scale.set(1, 1, 1);
  M(sphGeo(0.33), fur, 0, 0.72, 0.42, g); // chest
  M(sphGeo(0.3), fur, 0, 0.88, 0.78, g).scale.set(0.92, 0.88, 1.05); // head
  const snout = M(cylGeo(0.09, 0.17, 0.46, 10), dark, 0, 0.8, 1.1, g);
  snout.rotation.x = Math.PI / 2;
  M(sphGeo(0.07, 8, 6), MAT(0x14161a), 0, 0.84, 1.32, g, false); // nose
  M(coneGeo(0.09, 0.3, 6), dark, -0.16, 1.16, 0.68, g);
  M(coneGeo(0.09, 0.3, 6), dark, 0.16, 1.16, 0.68, g);
  const eyeM = MAT(0xffb020, { emissive: 0xff9500, ei: 1.6 });
  M(sphGeo(0.05, 8, 6), eyeM, -0.14, 0.95, 1.02, g, false);
  M(sphGeo(0.05, 8, 6), eyeM, 0.14, 0.95, 1.02, g, false);
  const legs = [
    limb(g, -0.19, 0.48, 0.38, 0.085, 0.32, dark),
    limb(g, 0.19, 0.48, 0.38, 0.085, 0.32, dark),
    limb(g, -0.19, 0.48, -0.4, 0.085, 0.32, dark),
    limb(g, 0.19, 0.48, -0.4, 0.085, 0.32, dark),
  ];
  // tail: tube sweeping up from the rear
  const tailCurve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(0, 0.72, -0.55), new THREE.Vector3(0, 0.92, -0.92), new THREE.Vector3(0, 1.12, -1.08),
  ]);
  M(new THREE.TubeGeometry(tailCurve, 8, 0.085, 7), fur, 0, 0, 0, g);
  g.userData = { legs };
  return g;
}

function buildMonster(kind) {
  const grp = new THREE.Group();
  const parts = {};
  if (kind === 'wolves') {
    parts.wolves = [];
    for (let i = 0; i < 3; i++) {
      const w = buildWolf();
      w.position.set((i - 1) * 1.35, 0, (i % 2 ? 1 : -0.7));
      w.rotation.y = (i - 1) * 0.45;
      grp.add(w);
      parts.wolves.push(w);
    }
    parts.body = grp;
  } else if (kind === 'beetles') {
    const shellM = MAT(0xb05c1e, { flat: true }), darkM = MAT(0x3a2410);
    for (let i = 0; i < 3; i++) {
      const b = new THREE.Group();
      const shell = M(sphGeo(0.62, 14, 10), shellM, 0, 0.42, 0, b);
      shell.scale.set(1.05, 0.62, 1.25);
      M(boxGeo(0.09, 0.1, 1.25), darkM, 0, 0.72, -0.05, b); // shell ridge
      M(sphGeo(0.34), MAT(0x5a3410), 0, 0.34, 0.68, b);
      for (const s of [-1, 1]) {
        M(coneGeo(0.07, 0.5, 8), darkM, s * 0.22, 0.62, 0.82, b).rotation.x = -0.7;
        for (let l = 0; l < 3; l++) {
          const leg = M(cylGeo(0.045, 0.045, 0.42, 6), darkM, s * 0.58, 0.2, -0.35 + l * 0.35, b);
          leg.rotation.z = s * 0.9;
        }
      }
      const eyeM = MAT(0xffd166, { emissive: 0xffaa00, ei: 1.4 });
      M(sphGeo(0.06, 8, 6), eyeM, -0.16, 0.42, 0.95, b, false);
      M(sphGeo(0.06, 8, 6), eyeM, 0.16, 0.42, 0.95, b, false);
      b.position.set((i - 1) * 1.5, 0, (i % 2 ? 0.9 : -0.6));
      b.rotation.y = (i - 1) * 0.5;
      grp.add(b);
    }
    parts.body = grp;
  } else if (kind === 'krugs') {
    const rockA = MAT(0x8a8578, { flat: true }), rockB = MAT(0x6e685c, { flat: true });
    for (let i = 0; i < 2; i++) {
      const kg = new THREE.Group();
      const s = i === 0 ? 1.3 : 0.9;
      const torso = M(icoGeo(0.95), rockA, 0, 1.15 * s, 0, kg);
      torso.scale.set(1.15 * s, 1.1 * s, 0.95 * s);
      M(icoGeo(0.5), rockB, 0, 2.05 * s, 0, kg).scale.setScalar(s);
      const eyeM = MAT(0xffd166, { emissive: 0xffaa00, ei: 1.6 });
      M(sphGeo(0.09, 8, 6), eyeM, -0.18 * s, 2.12 * s, 0.34 * s, kg, false);
      M(sphGeo(0.09, 8, 6), eyeM, 0.18 * s, 2.12 * s, 0.34 * s, kg, false);
      for (const sd of [-1, 1]) {
        const arm = M(icoGeo(0.5), rockA, sd * 1.02 * s, 1.2 * s, 0, kg);
        arm.scale.set(0.55 * s, 1.35 * s, 0.55 * s);
        const leg = M(cylGeo(0.3 * s, 0.42 * s, 0.55 * s, 7), rockB, sd * 0.45 * s, 0.26 * s, 0, kg);
        leg.rotation.z = sd * 0.12;
      }
      kg.position.x = (i - 0.5) * 2.3;
      grp.add(kg);
    }
    parts.body = grp;
  } else if (kind === 'buffBlue' || kind === 'buffRed') {
    const col = kind === 'buffBlue' ? 0x3a9be0 : 0xe0563a;
    const rock = MAT(0x7d7a72, { flat: true }), rockD = MAT(0x6e685c, { flat: true });
    const torso = M(icoGeo(1.2), rockD, 0, 1.8, 0, grp);
    torso.scale.set(1.15, 1.3, 0.9);
    M(icoGeo(0.58), rock, 0, 3.3, 0, grp);
    const eyeM = MAT(col, { emissive: col, ei: 2 });
    M(sphGeo(0.11, 8, 6), eyeM, -0.22, 3.36, 0.42, grp, false);
    M(sphGeo(0.11, 8, 6), eyeM, 0.22, 3.36, 0.42, grp, false);
    for (const sd of [-1, 1]) M(cylGeo(0.42, 0.55, 0.9, 8), rockD, sd * 0.55, 0.45, 0, grp);
    // shoulder-pivot arms with rock fists (swing animated in the loop)
    parts.arms = [];
    for (const sd of [-1, 1]) {
      const pivot = new THREE.Group();
      pivot.position.set(sd * 1.15, 2.55, 0);
      grp.add(pivot);
      M(icoGeo(0.55), rock, 0, -0.95, 0, pivot).scale.set(0.8, 2.1, 0.8);
      M(icoGeo(0.58), rockD, 0, -2.05, 0.1, pivot);
      parts.arms.push(pivot);
    }
    parts.crystal = M(cachedGeo('buff-crystal', () => new THREE.OctahedronGeometry(0.62)), CRYSTAL(col), 0, 4.4, 0, grp, false);
    parts.crystal.scale.set(0.9, 1.5, 0.9);
    const ring = new THREE.Mesh(GEO.ring, new THREE.MeshBasicMaterial({ color: col, transparent: true, opacity: 0.8, side: THREE.DoubleSide, depthWrite: false }));
    ring.rotation.x = -Math.PI / 2; ring.position.y = 0.09; ring.scale.setScalar(2.4); grp.add(ring);
    parts.body = grp;
  } else if (kind === 'dragon') {
    const bodyG = new THREE.Group(); grp.add(bodyG);
    const scaleMat = MAT(0x2a9d8f, { flat: true }), bellyMat = MAT(0xf4e3b2, { flat: true });
    const centers = [[0, 0.95, 0, 1.85], [1.5, 0.78, 0.7, 1.5], [2.5, 0.66, -0.5, 1.25], [3.2, 0.6, -1.7, 0.98], [-1.4, 0.82, 0.9, 1.45], [-2.3, 0.66, 0.2, 1.15]];
    for (const [x, y, z, s] of centers) {
      const seg = M(sphGeo(0.62, 14, 10), scaleMat, x, y, z, bodyG);
      seg.scale.set(s * 1.5, s * 1.05, s * 1.5);
    }
    const belly = M(sphGeo(0.62, 12, 8), bellyMat, 0.4, 0.55, 0.75, bodyG);
    belly.scale.set(1.5, 0.78, 1.35);
    // spine spikes along the back ridge
    for (const [x, y, z, s] of centers) M(coneGeo(0.2 * s, 0.62 * s, 6), bellyMat, x, y + s * 0.95, z, bodyG, false);
    // sweeping tail: TubeGeometry along a curve
    const tailCurve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(2.4, 0.7, -1.1), new THREE.Vector3(3.8, 0.6, -2.2), new THREE.Vector3(5.1, 0.62, -2.6),
    ]);
    M(new THREE.TubeGeometry(tailCurve, 10, 0.34, 8), scaleMat, 0, 0, 0, bodyG);
    // neck + head (contract: parts.neck counter-rotates; wings flap on rotation.x)
    const neck = new THREE.Group(); neck.position.set(-0.6, 1.6, -0.4); bodyG.add(neck);
    const neckMesh = M(cylGeo(0.42, 0.62, 1.9, 10), scaleMat, 0, 0.7, 0, neck);
    neckMesh.rotation.z = 0.5;
    const head = new THREE.Group(); head.position.set(-0.9, 1.75, 0); neck.add(head);
    const skull = M(cachedGeo('dragon-skull', () => new THREE.CylinderGeometry(0.4, 0.56, 1.5, 4)), scaleMat, 0, 0, 0, head);
    skull.rotation.z = Math.PI / 2; skull.rotation.y = Math.PI / 4;
    M(boxGeo(0.85, 0.32, 0.78), bellyMat, -0.55, -0.38, 0, head); // jaw
    for (const s of [-1, 1]) {
      const horn = M(coneGeo(0.14, 1.0, 8), MAT(0xf0e2c0), 0.45, 0.55, s * 0.34, head);
      horn.rotation.z = -0.9; horn.rotation.x = s * 0.3;
      M(sphGeo(0.13, 8, 6), MAT(0xffdd55, { emissive: 0xffbb00, ei: 2 }), -0.45, 0.22, s * 0.5, head, false);
    }
    // wings: ExtrudeGeometry from the membrane silhouette (threejs-geometry)
    const wingMat = new THREE.MeshStandardMaterial({ color: 0xdb7a4a, side: THREE.DoubleSide, roughness: 0.85, metalness: 0.0 });
    const wingShape = new THREE.Shape();
    wingShape.moveTo(0, 0); wingShape.lineTo(3.4, 1.3); wingShape.lineTo(2.9, 0.1); wingShape.lineTo(1.6, 0.55); wingShape.lineTo(0.9, -0.5); wingShape.lineTo(0, 0);
    const wingGeo = new THREE.ExtrudeGeometry(wingShape, { depth: 0.06, bevelEnabled: true, bevelThickness: 0.02, bevelSize: 0.03, bevelSegments: 1, steps: 1 });
    const wL = new THREE.Mesh(wingGeo, wingMat); wL.position.set(-0.4, 2.3, -0.5); wL.rotation.set(-Math.PI / 2.4, 0, 0.5); wL.castShadow = true; bodyG.add(wL);
    const wR = new THREE.Mesh(wingGeo, wingMat); wR.position.set(-0.4, 2.3, 0.5); wR.rotation.set(Math.PI / 2.4, 0, 0.5); wR.scale.x = -1; wR.castShadow = true; bodyG.add(wR);
    parts.body = bodyG; parts.wings = [wL, wR]; parts.neck = neck;
  }
  grp.userData = parts;
  return grp;
}

function buildTower(team, tier) {
  const grp = new THREE.Group();
  const { stone, dark } = towerMats();
  const isNexus = tier === 3;
  const R = isNexus ? 3.0 : 2.1;
  const topY = isNexus ? 4.3 : 5.05;
  // Body: one LatheGeometry profile (plinth flare -> tapered shaft -> cornice),
  // battlements merged into the same stone geometry (threejs-geometry merge).
  const prof = isNexus
    ? [[0.02, 0], [R + 1.0, 0], [R + 1.0, 0.7], [R + 0.15, 0.9], [R * 0.9, 1.5], [R * 0.88, 3.6], [R + 0.5, 3.8], [R + 0.5, topY], [0.02, topY]]
    : [[0.02, 0], [R + 0.85, 0], [R + 0.85, 0.7], [R + 0.12, 0.9], [R * 0.9, 1.6], [R * 0.87, 4.4], [R + 0.5, 4.6], [R + 0.5, topY], [0.02, topY]];
  const bodyGeo = latheGeo(prof, 12);
  const stoneParts = [bodyGeo.clone()];
  const n = isNexus ? 8 : 6;
  const batY = isNexus ? 4.55 : 5.35;
  for (let i = 0; i < n; i++) {
    const a = (i / n) * Math.PI * 2;
    stoneParts.push(xform(boxGeo(0.8, 0.75, 0.8), Math.cos(a) * (R + 0.3), batY, Math.sin(a) * (R + 0.3), -a));
  }
  const stoneMesh = new THREE.Mesh(mergeGeometries(stoneParts), stone);
  stoneMesh.castShadow = true; stoneMesh.receiveShadow = true;
  grp.add(stoneMesh);
  // dark trim: plinth ring + cornice ring merged
  const darkParts = [
    xform(cylGeo(R + 0.95, R + 1.05, 0.35, 12), 0, 0.18, 0),
    xform(cylGeo(R + 0.55, R + 0.55, 0.28, 12), 0, (isNexus ? 3.72 : 4.52), 0),
  ];
  const darkMesh = new THREE.Mesh(mergeGeometries(darkParts), dark);
  darkMesh.castShadow = true; darkMesh.receiveShadow = true;
  grp.add(darkMesh);
  // banners (merged pair, team colour)
  const bannerParts = [];
  for (const s of [-1, 1]) {
    bannerParts.push(xform(boxGeo(0.9, 1.5, 0.08), s * (R * 0.55), isNexus ? 2.5 : 3.1, R * 0.9, 0, 0.08));
  }
  const banners = new THREE.Mesh(mergeGeometries(bannerParts), MAT(TEAM_COLOR[team], { rough: 0.9 }));
  banners.castShadow = true;
  grp.add(banners);
  // crystal (physical PBR, floats + spins in the loop)
  const crystal = M(cachedGeo('tower-crystal', () => new THREE.OctahedronGeometry(0.85)), CRYSTAL(TEAM_COLOR[team]), 0, isNexus ? 6.8 : 6.9, 0, grp, false);
  crystal.scale.set(isNexus ? 1.6 : 1.05, isNexus ? 2.6 : 1.75, isNexus ? 1.6 : 1.05);
  // shield bubble (invulnerable indicator)
  const shield = new THREE.Mesh(new THREE.SphereGeometry(isNexus ? 4.6 : 3.4, 18, 12), new THREE.MeshBasicMaterial({ color: TEAM_COLOR[team], transparent: true, opacity: 0.14, depthWrite: false }));
  shield.position.y = isNexus ? 3.4 : 3.2;
  grp.add(shield);
  // rubble: merged rocks shown when destroyed
  const rubbleParts = [];
  for (let i = 0; i < 5; i++) {
    rubbleParts.push(xform(icoGeo(0.9), (Math.random() - 0.5) * (R * 1.7), 0.4, (Math.random() - 0.5) * (R * 1.7), Math.random() * 3, Math.random() * 2, 0, 0.8 + Math.random(), 0.55 + Math.random() * 0.6, 0.8 + Math.random()));
  }
  const rubble = new THREE.Group();
  const rubbleMesh = new THREE.Mesh(mergeGeometries(rubbleParts), dark);
  rubbleMesh.castShadow = true; rubbleMesh.receiveShadow = true;
  rubble.add(rubbleMesh);
  const deadCrystal = M(cachedGeo('tower-crystal', () => new THREE.OctahedronGeometry(0.85)), MAT(0x5a5e66, { flat: true }), 0.8, 0.5, 0.6, rubble);
  deadCrystal.scale.set(0.7, 0.5, 0.7); deadCrystal.rotation.z = 1.2;
  rubble.visible = false;
  grp.add(rubble);
  grp.userData = { crystal, shield, rubble, main: grp };
  return grp;
}
// ARAM health relic: stone pedestal + floating glowing cross (original asset).
const relicEntries = new Map();
function buildRelic() {
  const grp = new THREE.Group();
  const { dark } = towerMats();
  M(cylGeo(0.85, 1.1, 0.5, 10), dark, 0, 0.25, 0, grp);
  M(cylGeo(0.5, 0.68, 0.55, 10), dark, 0, 0.75, 0, grp);
  const cross = new THREE.Group(); cross.position.y = 1.65; grp.add(cross);
  const glow = MAT(0x37e08b, { emissive: 0x18c96e, ei: 1.3, rough: 0.35 });
  M(boxGeo(0.34, 0.95, 0.16), glow, 0, 0, 0, cross, false);
  M(boxGeo(0.75, 0.34, 0.16), glow, 0, 0.08, 0, cross, false);
  const ring = new THREE.Mesh(GEO.ring, new THREE.MeshBasicMaterial({ color: 0x37e08b, transparent: true, opacity: 0.85, side: THREE.DoubleSide, depthWrite: false }));
  ring.rotation.x = -Math.PI / 2; ring.position.y = 0.1; ring.scale.setScalar(1.9);
  grp.add(ring);
  grp.userData = { cross };
  return grp;
}
function syncRelics(relics) {
  const seen = new Set();
  for (const r of relics) {
    seen.add(r.id);
    let e = relicEntries.get(r.id);
    if (!e) {
      const group = buildRelic();
      group.position.set(r.x, 0, r.z);
      scene.add(group);
      e = { group, x: r.x, z: r.z, phase: Math.random() * 6 };
      relicEntries.set(r.id, e);
    }
    e.group.visible = r.active;
  }
  for (const [id, e] of [...relicEntries]) {
    if (!seen.has(id)) { scene.remove(e.group); relicEntries.delete(id); }
  }
}

// ---------------------------------------------------------------- entity registries
const heroEntries = new Map();   // slot -> entry
const minionEntries = new Map(); // id -> entry
const monsterEntries = new Map();// id -> entry
const towerEntries = new Map();  // id -> entry
const projEntries = new Map();   // id -> entry

function getHeroEntry(h) {
  let e = heroEntries.get(h.slot);
  if (!e) {
    const group = buildHero(h.hero, h.team);
    scene.add(group);
    const bar = makeBar(2.0, h.team === 0 ? 0x3fa7ff : 0xff5a4d, 3.0);
    const nameSp = makeTextSprite(h.name, { color: h.team === 0 ? '#bfe0ff' : '#ffc9c2', size: 34, scale: [3.2, 0.8] });
    scene.add(nameSp);
    e = { slot: h.slot, group, bar, nameSp, nameText: h.name, barY: 3.0, x: h.x, z: h.z, tx: h.x, tz: h.z, face: h.face || 0, faceZ: h.faceZ || -1, prevHp: null, wasAttacking: false, swing: 0, modelHero: h.hero, modelTeam: h.team, barPct: 1, barVisible: true };
    heroEntries.set(h.slot, e);
  }
  if (e.modelHero !== h.hero || e.modelTeam !== h.team) {
    scene.remove(e.group);
    e.group = buildHero(h.hero, h.team);
    scene.add(e.group);
    e.modelHero = h.hero; e.modelTeam = h.team;
  }
  if (e.nameText !== h.name) {
    if (e.nameSp) scene.remove(e.nameSp);
    e.nameSp = makeTextSprite(h.name, { color: h.team === 0 ? '#bfe0ff' : '#ffc9c2', size: 34, scale: [3.2, 0.8] });
    scene.add(e.nameSp);
    e.nameText = h.name;
  }
  return e;
}
function getMinionEntry(m) {
  let e = minionEntries.get(m.id);
  if (!e) {
    const group = buildMinion(m.kind, m.team);
    scene.add(group);
    const bar = makeBar(1.25, m.team === 0 ? 0x3fa7ff : 0xff5a4d, 1.75);
    e = { group, bar, barY: 1.75, x: m.x, z: m.z, tx: m.x, tz: m.z, kind: m.kind, team: m.team, phase: Math.random() * 6, barPct: 1, barVisible: false };
    minionEntries.set(m.id, e);
  }
  return e;
}
function getMonsterEntry(m) {
  let e = monsterEntries.get(m.id);
  if (!e) {
    const group = buildMonster(m.kind);
    scene.add(group);
    const big = m.kind === 'dragon' || m.kind.startsWith('buff');
    const bar = makeBar(big ? 3.6 : 2.2, 0xffb020, big ? 5.6 : 3.2);
    const label = makeTextSprite(big ? MONSTER_NAMES[m.kind] : '', { color: '#ffe1a8', size: 36, scale: [big ? 4.4 : 3, 0.9] });
    if (big) scene.add(label); else label.visible = false;
    e = { group, bar, label, barY: big ? 5.6 : 3.2, x: m.x, z: m.z, tx: m.x, tz: m.z, phase: Math.random() * 6 };
    monsterEntries.set(m.id, e);
  }
  return e;
}
function getTowerEntry(t) {
  let e = towerEntries.get(t.id);
  if (!e) {
    const group = buildTower(t.team, t.tier);
    group.position.set(t.x, 0, t.z);
    scene.add(group);
    const isN = t.tier === 3;
    const bar = makeBar(isN ? 5 : 3.4, t.team === 0 ? 0x3fa7ff : 0xff5a4d, isN ? 9.6 : 8.0);
    e = { group, bar, barY: isN ? 9.6 : 8.0, x: t.x, z: t.z, tx: t.x, tz: t.z, tier: t.tier };
    towerEntries.set(t.id, e);
  }
  return e;
}
const projMats = {};
function projMat(kind, heroKind) {
  const key = kind + heroKind;
  if (!projMats[key]) {
    let color = 0xffe08a;
    if (kind === 'tower') color = 0xffd166;
    else if (heroKind === 'mage') color = 0xff8c3a;
    else if (heroKind === 'archer') color = 0xb8ff9a;
    else if (kind === 'minion') color = 0xc9b8ff;
    projMats[key] = new THREE.MeshBasicMaterial({ color });
  }
  return projMats[key];
}
function getProjEntry(p) {
  let e = projEntries.get(p.id);
  if (!e) {
    const big = p.kind === 'tower';
    const mesh = new THREE.Mesh(GEO.sphere, projMat(p.kind, p.heroKind || ''));
    mesh.scale.setScalar(big ? 0.55 : p.kind === 'basic' ? 0.34 : 0.45);
    mesh.position.y = big ? 3.4 : 1.4;
    scene.add(mesh);
    e = { mesh, kind: p.kind };
    projEntries.set(p.id, e);
  }
  return e;
}

// ---------------------------------------------------------------- FX: bursts / rings / floating text
const bursts = [];
const burstGeoBase = new THREE.BufferGeometry();
function spawnBurst(x, y, z, color = 0xffd166, count = 22, power = 5) {
  const positions = new Float32Array(count * 3);
  const vels = [];
  for (let i = 0; i < count; i++) {
    positions[i * 3] = x; positions[i * 3 + 1] = y; positions[i * 3 + 2] = z;
    const a = Math.random() * Math.PI * 2, up = Math.random() * 0.9 + 0.2;
    const sp = power * (0.4 + Math.random() * 0.9);
    vels.push([Math.cos(a) * sp, up * sp * 1.4, Math.sin(a) * sp]);
  }
  const geo = burstGeoBase.clone();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  const mat = new THREE.PointsMaterial({ color, size: 0.32, transparent: true, opacity: 1, depthWrite: false, blending: THREE.AdditiveBlending });
  const pts = new THREE.Points(geo, mat);
  pts.renderOrder = 25;
  scene.add(pts);
  bursts.push({ pts, vels, life: 0, ttl: 0.65 });
}
const rings = [];
function spawnRing(x, z, color, maxR = 5, ttl = 0.7, y = 0.18) {
  const mesh = new THREE.Mesh(GEO.ring, new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.95, side: THREE.DoubleSide, depthWrite: false }));
  mesh.rotation.x = -Math.PI / 2;
  mesh.position.set(x, y, z);
  mesh.scale.setScalar(0.4);
  mesh.renderOrder = 15;
  scene.add(mesh);
  rings.push({ mesh, life: 0, ttl, maxR });
}
const floaters = [];
for (let i = 0; i < 22; i++) {
  const c = document.createElement('canvas'); c.width = 256; c.height = 80;
  const tex = new THREE.CanvasTexture(c);
  const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false }));
  sp.scale.set(2.6, 0.8, 1); sp.renderOrder = 40; sp.visible = false;
  scene.add(sp);
  floaters.push({ sp, c, tex, life: 0, ttl: 0.9, vy: 2.4 });
}
let floaterIdx = 0;
function spawnText(x, y, z, text, color = '#ffffff') {
  const f = floaters[floaterIdx++ % floaters.length];
  const g = f.c.getContext('2d');
  g.clearRect(0, 0, 256, 80);
  g.font = '900 44px system-ui'; g.textAlign = 'center'; g.textBaseline = 'middle';
  g.lineWidth = 8; g.strokeStyle = 'rgba(0,0,0,0.9)';
  g.strokeText(text, 128, 40); g.fillStyle = color; g.fillText(text, 128, 40);
  f.tex.needsUpdate = true;
  f.sp.position.set(x, y, z);
  f.sp.visible = true; f.sp.material.opacity = 1;
  f.life = 0;
}
function updateFx(dt) {
  for (let i = bursts.length - 1; i >= 0; i--) {
    const b = bursts[i]; b.life += dt;
    const pos = b.pts.geometry.attributes.position;
    const t = b.life / b.ttl;
    for (let j = 0; j < b.vels.length; j++) {
      const v = b.vels[j];
      pos.array[j * 3] += v[0] * dt;
      pos.array[j * 3 + 1] += v[1] * dt - 9 * dt * dt * 0.5;
      pos.array[j * 3 + 2] += v[2] * dt;
      if (pos.array[j * 3 + 1] < 0.1) pos.array[j * 3 + 1] = 0.1;
    }
    pos.needsUpdate = true;
    b.pts.material.opacity = 1 - t;
    if (b.life >= b.ttl) { scene.remove(b.pts); b.pts.geometry.dispose(); b.pts.material.dispose(); bursts.splice(i, 1); }
  }
  for (let i = rings.length - 1; i >= 0; i--) {
    const r = rings[i]; r.life += dt;
    const t = r.life / r.ttl;
    r.mesh.scale.setScalar(0.4 + (r.maxR - 0.4) * (1 - (1 - t) * (1 - t)));
    r.mesh.material.opacity = 0.95 * (1 - t);
    if (r.life >= r.ttl) { scene.remove(r.mesh); r.mesh.material.dispose(); rings.splice(i, 1); }
  }
  for (const f of floaters) {
    if (!f.sp.visible) continue;
    f.life += dt;
    f.sp.position.y += f.vy * dt;
    f.sp.material.opacity = 1 - f.life / f.ttl;
    if (f.life >= f.ttl) f.sp.visible = false;
  }
}

// ---------------------------------------------------------------- HUD helpers
function toast(text, ms = 2600) {
  const el = $('toast');
  el.textContent = text; el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), ms);
}
function announce(text, big = false, ms = 2800) {
  const el = $('announce');
  el.textContent = text;
  el.style.fontSize = big ? '' : 'clamp(18px,3.4vw,30px)';
  el.classList.add('show');
  clearTimeout(announceTimer);
  announceTimer = setTimeout(() => el.classList.remove('show'), ms);
  if (big) beep(740, 0.2, 'triangle', 0.05);
}
function addFeed(html) {
  const feed = $('feed');
  const div = document.createElement('div');
  div.className = 'feedItem'; div.innerHTML = html;
  feed.prepend(div);
  while (feed.children.length > 6) feed.lastChild.remove();
  setTimeout(() => { div.style.opacity = '0'; div.style.transition = 'opacity .4s'; setTimeout(() => div.remove(), 450); }, 5200);
}
function fmtTime(s) {
  const m = Math.floor(s / 60), ss = Math.floor(s % 60);
  return `${String(m).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
}

// ---------------------------------------------------------------- shop UI
function buildShop() {
  const wrap = $('shopItems');
  wrap.innerHTML = '';
  for (const item of Object.values(ITEMS)) {
    const btn = document.createElement('button');
    btn.className = 'shopItem'; btn.dataset.item = item.id;
    btn.innerHTML = `<span class="ico">${item.icon}</span><b>${item.name}</b><span>${item.desc}</span><span class="cost"></span><span class="own"></span>`;
    btn.onclick = () => buy(item.id);
    wrap.appendChild(btn);
  }
}
function buy(itemId) {
  if (mode === 'local' && localCore) localCore.handleMessage('local', { t: 'buy', item: itemId });
  else if (mode === 'online' && ws && ws.readyState === 1) ws.send(JSON.stringify({ t: 'buy', item: itemId }));
}
function refreshShop(h) {
  if (!h) return;
  const aram = currentMode === 'aram';
  const base = BASES[h.team];
  const atBase = Math.hypot(h.x - base.x, h.z - base.z) < TUNING.fountainRadius;
  // Fountain healing + base shopping apply to normal mode; ARAM uses relics
  // and death-only shopping (handled authoritatively on the server too).
  $('baseHint').classList.toggle('hidden', !atBase || aram);
  $('baseHint').textContent = '🏠 Đang ở căn cứ — hồi máu nhanh, mua đồ tại đây!';
  $('shopHint').textContent = aram
    ? 'ARAM: chỉ mua đồ khi đã chết (mua tại lúc hồi sinh ở căn cứ). Hồi máu nhờ bình 💚 trên đường!'
    : 'Mua đồ khi ở gần Nhà Chính của đội mình (vòng sáng căn cứ).';
  $('shopGold').textContent = `💰 ${Math.floor(h.gold)}`;
  const canBuy = aram ? !h.alive : atBase;
  const sig = `${Math.floor(h.gold)}|${JSON.stringify(h.items)}|${canBuy}|${aram}`;
  if (sig === shopSig) return;
  shopSig = sig;
  document.querySelectorAll('.shopItem').forEach((btn) => {
    const item = ITEMS[btn.dataset.item];
    const owned = h.items[item.id] || 0;
    const cost = item.cost + (item.costStep || 0) * owned;
    const maxed = item.max && owned >= item.max;
    btn.querySelector('.cost').textContent = maxed ? 'ĐÃ TỐI ĐA' : `💰 ${cost}`;
    btn.querySelector('.own').textContent = owned ? `Đang có: ${owned}` : '';
    btn.disabled = maxed || !canBuy || h.gold < cost || (!aram && !h.alive);
  });
}

// ---------------------------------------------------------------- minimap
const mmCanvas = $('minimap');
const mmStatic = document.createElement('canvas'); mmStatic.width = mmStatic.height = 190;
(function paintMinimapStatic() {
  const g = mmStatic.getContext('2d');
  g.fillStyle = '#2c5527'; g.fillRect(0, 0, 190, 190);
  const M = (x, z) => [((x + 65) / 130) * 190, ((z + 65) / 130) * 190];
  g.lineCap = 'round'; g.lineJoin = 'round';
  for (const lane of Object.values(LANES)) {
    g.strokeStyle = '#8a7c63'; g.lineWidth = 7;
    g.beginPath(); lane.forEach((p, i) => { const [cx, cy] = M(p.x, p.z); i ? g.lineTo(cx, cy) : g.moveTo(cx, cy); }); g.stroke();
  }
  // river
  g.strokeStyle = '#4aa3e0'; g.lineWidth = 10;
  g.beginPath(); let [ax, ay] = M(-62, -62); let [bx, by] = M(62, 62); g.moveTo(ax, ay); g.lineTo(bx, by); g.stroke();
  for (let t = 0; t < 2; t++) {
    const [cx, cy] = M(BASES[t].x, BASES[t].z);
    g.fillStyle = t === 0 ? '#3f8cff' : '#ff5a4d';
    g.beginPath(); g.arc(cx, cy, 8, 0, 7); g.fill();
  }
})();
function drawMinimap(snap) {
  const g = mmCanvas.getContext('2d');
  g.drawImage(mmStatic, 0, 0);
  const M = (x, z) => [((x + 65) / 130) * 190, ((z + 65) / 130) * 190];
  for (const tw of snap.towers) {
    if (!tw.alive) continue;
    const [cx, cy] = M(tw.x, tw.z);
    g.fillStyle = tw.team === 0 ? '#6db6ff' : '#ff8a7d';
    g.fillRect(cx - 3, cy - 3, 6, 6);
  }
  for (const m of snap.monsters) {
    if (!m.alive) continue;
    const [cx, cy] = M(m.x, m.z);
    g.fillStyle = m.kind === 'dragon' ? '#ff00ff' : '#ffb020';
    g.beginPath(); g.arc(cx, cy, m.kind === 'dragon' ? 5 : 3, 0, 7); g.fill();
  }
  for (const r of snap.relics || []) {
    if (!r.active) continue;
    const [cx, cy] = M(r.x, r.z);
    g.fillStyle = '#37e08b';
    g.fillRect(cx - 1.5, cy - 4, 3, 8);
    g.fillRect(cx - 4, cy - 1.5, 8, 3);
  }
  for (const mn of snap.minions) {
    const [cx, cy] = M(mn.x, mn.z);
    g.fillStyle = mn.team === 0 ? 'rgba(140,190,255,0.8)' : 'rgba(255,150,140,0.8)';
    g.fillRect(cx - 1, cy - 1, 2, 2);
  }
  for (const h of snap.heroes) {
    const [cx, cy] = M(h.x, h.z);
    if (!h.alive) continue;
    g.fillStyle = h.team === 0 ? '#3f8cff' : '#ff5a4d';
    g.strokeStyle = h.slot === mySlot ? '#ffffff' : 'rgba(0,0,0,0.6)';
    g.lineWidth = h.slot === mySlot ? 2.5 : 1;
    g.beginPath(); g.arc(cx, cy, h.slot === mySlot ? 5 : 4, 0, 7); g.fill(); g.stroke();
  }
  const now = snap.time;
  for (const p of pingMarks) {
    if (p.until < now) continue;
    const [cx, cy] = M(p.x, p.z);
    g.strokeStyle = p.team === 0 ? '#ffd166' : '#ff9d5c';
    g.lineWidth = 2;
    g.beginPath(); g.arc(cx, cy, 6 + Math.sin(now * 6) * 2, 0, 7); g.stroke();
  }
  if (mySlot != null && snap.heroes[mySlot]) {
    const h = snap.heroes[mySlot];
    const [cx, cy] = M(h.x, h.z);
    g.strokeStyle = 'rgba(255,255,255,0.5)'; g.lineWidth = 1;
    g.beginPath(); g.arc(cx, cy, 10, 0, 7); g.stroke();
  }
}

// ---------------------------------------------------------------- events from server
function handleEvents(events) {
  if (!events) return;
  for (const ev of events) {
    switch (ev.kind) {
      case 'announce': announce(ev.text, ev.big); break;
      case 'wave': addFeed(ev.text); break;
      case 'relic': {
        spawnRing(ev.x, ev.z, 0x37e08b, 3.4);
        spawnBurst(ev.x, 1.6, ev.z, 0x37e08b, 22, 4);
        addFeed(`${teamTag(ev.team)} 💚 <b>${esc(ev.name)}</b> nhặt bình hồi phục (+${ev.amount} máu)`);
        if (ev.slot === mySlot) { spawnText(ev.x, 3, ev.z, `+${ev.amount} 💚`, '#5dff8a'); beep(880, 0.15, 'sine', 0.05); }
        break;
      }
      case 'relicSpawn': spawnRing(ev.x, ev.z, 0x37e08b, 2.4, 0.9); break;
      case 'join': case 'leave': addFeed(ev.text); break;
      case 'kill': {
        const kTeam = ev.killerTeam, vTeam = ev.victimTeam;
        addFeed(`${teamTag(kTeam)} <b>${esc(ev.killer)}</b> hạ gục ${teamTag(vTeam)} <b>${esc(ev.victim)}</b>`);
        if (ev.killerSlot === mySlot) { sfx.kill(); toast('💥 Hạ gục đối thủ! +300 vàng'); }
        else if (vTeam >= 0 && snapshot && snapshot.heroes[mySlot] && mySlot != null && ev.victim === snapshot.heroes[mySlot].name) sfx.death();
        spawnBurst(entryPos(ev).x, 1.5, entryPos(ev).z, 0xff5a4d, 26, 6);
        break;
      }
      case 'heroHit': {
        const e = heroEntries.get(ev.slot);
        if (e) {
          if (ev.slot === mySlot) { spawnText(e.x, 3.4, e.z, `-${ev.dmg}`, '#ff7b6b'); sfx.hit(); }
          else if (ev.bySlot === mySlot) spawnText(e.x, 3.4, e.z, `${ev.dmg}`, '#ffd166');
        }
        break;
      }
      case 'levelup': {
        const e = heroEntries.get(ev.slot);
        if (e) { spawnRing(e.x, e.z, 0xffd166, 3.4); spawnBurst(e.x, 1.6, e.z, 0xffd166, 20, 4); spawnText(e.x, 4.2, e.z, `LEVEL ${ev.level}!`, '#ffd166'); }
        if (ev.slot === mySlot) sfx.level();
        break;
      }
      case 'respawn': addFeed(`${teamTag(ev.team)} <b>${esc(ev.name)}</b> đã hồi sinh`); break;
      case 'cast': {
        const e = heroEntries.get(ev.heroSlot);
        if (e) spawnBurst(e.x, 1.6, e.z, e.modelTeam === 0 ? 0x66c2ff : 0xff8866, 10, 3);
        if (ev.heroSlot === mySlot) sfx.cast();
        break;
      }
      case 'aoe': {
        if (ev.delay) spawnRing(ev.x, ev.z, 0xff4545, ev.radius * 0.92, ev.delay, 0.16); // incoming-strike telegraph
        spawnRing(ev.x, ev.z, ev.color || 0xffd166, ev.radius, 0.8);
        spawnBurst(ev.x, 1.2, ev.z, ev.color || 0xffd166, 30, 7);
        break;
      }
      case 'dash': spawnBurst(ev.x2, 1.2, ev.z2, 0xffffff, 8, 2.5); spawnBurst(ev.x, 1.2, ev.z, 0xffffff, 14, 4); break;
      case 'heal': {
        const e = heroEntries.get(ev.heroSlot);
        if (e) { spawnBurst(e.x, 1.8, e.z, 0x5dff8a, 18, 3); if (ev.heroSlot === mySlot) spawnText(e.x, 3.6, e.z, `+${ev.amount}`, '#5dff8a'); }
        break;
      }
      case 'buffUp': {
        const e = heroEntries.get(ev.heroSlot);
        if (e) { spawnRing(e.x, e.z, 0xff9d3a, 3); spawnText(e.x, 4, e.z, ev.text, '#ffb35c'); }
        break;
      }
      case 'melee': spawnBurst(ev.x, 1.2, ev.z, 0xfff2b0, 6, 2.5); break;
      case 'towerShot': break;
      case 'buff': addFeed(`✨ ${esc(ev.text)}`); if (snapshot && ev.slot === mySlot) toast(ev.text); break;
      case 'buy': if (ev.heroSlot !== mySlot) addFeed(`${teamTag(ev.team)} ${esc(ev.text)}`); break;
      case 'towerDown': {
        announce(ev.text, false, 3200);
        addFeed(`🏰 ${esc(ev.text)}`);
        spawnBurst(ev.x, 3, ev.z, 0xb8bec9, 46, 9);
        spawnRing(ev.x, ev.z, 0xffb35c, 8, 1);
        sfx.tower();
        break;
      }
      case 'nexusDown': announce(ev.text, true); spawnBurst(ev.x, 4, ev.z, 0xffd166, 70, 13); sfx.tower(); break;
      case 'monsterDown': {
        spawnBurst(ev.x, 1.8, ev.z, 0xffb020, 34, 8);
        addFeed(`🏹 ${esc(ev.monster)} bị hạ bởi ${teamTag(ev.byTeam)}`);
        if (ev.byTeam >= 0) sfx.kill();
        break;
      }
      case 'monsterSpawn': spawnRing(ev.x, ev.z, 0xffb020, 4); addFeed(`⚠️ ${esc(ev.monster)} đã xuất hiện!${ev.monsterKind === 'dragon' ? ' (ở hố sông — cả đội ra tranh!)' : ''}`); break;
      case 'ping': {
        pingMarks.push({ x: ev.x, z: ev.z, team: ev.team, until: (snapshot ? snapshot.time : 0) + 4 });
        spawnRing(ev.x, ev.z, ev.team === 0 ? 0xffd166 : 0xff9d5c, 3.2, 0.9);
        addFeed(`📍 ${teamTag(ev.team)} <b>${esc(ev.by || '')}</b> ping`);
        break;
      }
      case 'win': {
        const won = ev.winner === (snapshot && mySlot != null ? snapshot.heroes[mySlot].team : -9);
        setTimeout(() => showEnd(won), 1400);
        if (won) sfx.win(); else sfx.lose();
        break;
      }
    }
  }
}
function teamTag(t) { return t === 0 ? '🔵' : t === 1 ? '🔴' : '⚪'; }
function esc(s) { return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function entryPos(ev) {
  // best-effort position for kill bursts (victim hero entry if alive-tracked position known)
  if (snapshot && ev.victim) {
    const v = snapshot.heroes.find((h) => h.name === ev.victim);
    if (v) return { x: v.x, z: v.z };
  }
  return { x: 0, z: 0 };
}
function showEnd(won) {
  if (!snapshot || mySlot == null) return;
  const me = snapshot.heroes[mySlot];
  $('endTitle').textContent = won ? '🏆 CHIẾN THẮNG!' : '💔 THẤT BẠI';
  $('endTitle').style.color = won ? '#ffd166' : '#ff8f8f';
  $('endSub').textContent = won ? 'Nhà Chính đối phương đã sụp đổ. Vinh quang thuộc về bạn!' : 'Nhà Chính của đội bạn đã bị phá. Hẹn tái đấu!';
  $('endStats').innerHTML = `
    <div>🎖️ Tướng<br><b>${HEROES[me.hero].name} · Lv ${me.level}</b></div>
    <div>⚔️ Hạ gục / Chết<br><b>${me.kills} / ${me.deaths}</b></div>
    <div>💰 Vàng kiếm được<br><b>${Math.floor(me.gold)}</b></div>
    <div>⏱️ Thời lượng trận<br><b>${fmtTime(snapshot.time)}</b></div>`;
  $('endScreen').classList.remove('hidden');
}

// ---------------------------------------------------------------- snapshot -> scene
function applySnapshot(snap) {
  // Match was restarted on the server: entity ids get reused, so rebuild visuals.
  if (snapshot && snap.time < snapshot.time - 1 && snap.phase === 'playing') cleanupEntries();
  snapshot = snap;
  currentMode = snap.mode || 'normal';
  syncRelics(snap.relics || []);
  // heroes
  for (const h of snap.heroes) {
    const e = getHeroEntry(h);
    e.tx = h.x; e.tz = h.z; e.face = h.face; e.faceZ = h.faceZ;
    e.group.visible = h.alive;
    if (h.alive) {
      spawnBurstCheck(e, h);
    }
    e.barPct = h.maxHp ? h.hp / h.maxHp : 0;
    e.barVisible = h.alive && (h.slot === mySlot || Math.hypot(h.x - myPos().x, h.z - myPos().z) < 34);
    updateBar(e, e.barPct, e.barVisible);
    e.nameSp.visible = h.alive;
    e.nameSp.position.set(e.x, 4.1, e.z);
    e.hp = h.hp; e.alive = h.alive;
    if (!h.alive && e.prevAlive !== false && e.prevAlive !== undefined) {
      spawnBurst(e.x, 1.2, e.z, 0xff5a4d, 30, 6);
    }
    e.prevAlive = h.alive;
    if (h.attacking && !e.wasAttacking) e.swing = 0.001;
    e.wasAttacking = h.attacking;
  }
  // minions
  const seenMin = new Set();
  for (const m of snap.minions) {
    seenMin.add(m.id);
    const e = getMinionEntry(m);
    e.tx = m.x; e.tz = m.z;
    e.barPct = m.maxHp ? m.hp / m.maxHp : 0;
    e.barVisible = m.hp < m.maxHp && distToMe(m.x, m.z) < 26;
    updateBar(e, e.barPct, e.barVisible);
  }
  for (const [id, e] of [...minionEntries]) {
    if (!seenMin.has(id)) { scene.remove(e.group); scene.remove(e.bar); minionEntries.delete(id); }
  }
  // monsters
  for (const m of snap.monsters) {
    const e = getMonsterEntry(m);
    e.tx = m.x; e.tz = m.z;
    e.group.visible = m.alive;
    if (e.label) e.label.visible = m.alive && distToMe(m.x, m.z) < 30;
    if (e.label) e.label.position.set(e.x, e.barY + 0.85, e.z);
    const showBar = m.alive && (m.hp < m.maxHp || m.aggro || distToMe(m.x, m.z) < 18);
    e.barPct = m.maxHp ? m.hp / m.maxHp : 0; e.barVisible = showBar;
    updateBar(e, e.barPct, showBar);
  }
  // towers + nexus
  for (const t of snap.towers) {
    const e = getTowerEntry(t);
    const u = e.group.userData;
    u.rubble.visible = !t.alive;
    u.main.children.forEach((c) => { if (c !== u.rubble && c !== u.crystal && c !== u.shield) c.visible = t.alive; });
    if (u.crystal) u.crystal.visible = t.alive;
    u.shield.visible = t.alive && !t.vulnerable;
    updateBar(e, t.maxHp ? t.hp / t.maxHp : 0, true);
  }
  if (snap.nexus) for (const nx of snap.nexus) {
    const e = towerEntries.get(`nexus${nx.team}`);
    if (e) { e.group.userData.shield.visible = nx.alive && !nx.vulnerable; }
  }
  // projectiles
  const seenP = new Set();
  for (const p of snap.projectiles) {
    seenP.add(p.id);
    const e = getProjEntry(p);
    e.mesh.position.x = p.x; e.mesh.position.z = p.z;
  }
  for (const [id, e] of [...projEntries]) {
    if (!seenP.has(id)) { scene.remove(e.mesh); projEntries.delete(id); }
  }
  updateHUD(snap);
  drawMinimap(snap);
}
function spawnBurstCheck() { /* reserved */ }
let _myPosCache = { x: 0, z: 0 };
function myPos() {
  if (snapshot && mySlot != null && snapshot.heroes[mySlot]) {
    const h = snapshot.heroes[mySlot];
    _myPosCache = { x: h.x, z: h.z };
  }
  return _myPosCache;
}
function distToMe(x, z) {
  const p = myPos();
  return Math.hypot(x - p.x, z - p.z);
}

function renderScoreboard(snap) {
  const wrap = $('scoreTeams');
  if (!wrap || !snap) return;
  const teamName = ['🔵 Đội Xanh', '🔴 Đội Đỏ'];
  let html = '';
  for (let t = 0; t < 2; t++) {
    html += `<div class="sbTeam ${t === 0 ? 'blue' : 'red'}"><h4>${teamName[t]} · ${snap.teamKills[t]} hạ gục</h4>`;
    html += `<div class="sbRow sbHead"><span></span><span>Tướng</span><span>Lv</span><span>K / Chết</span><span>CS</span><span>Vàng</span><span>Đồ</span></div>`;
    for (const h of snap.heroes.filter((x) => x.team === t)) {
      const items = Object.entries(h.items).filter(([, n]) => n > 0).map(([id, n]) => `${ITEMS[id].icon}${n > 1 ? '×' + n : ''}`).join(' ');
      html += `<div class="sbRow ${h.slot === mySlot ? 'me' : ''} ${h.alive ? '' : 'dead'}"><span>${HERO_ICON[h.hero] || '⚔️'}</span><span class="sbName">${esc(h.name)}${h.human ? '' : ' 🤖'}</span><span>${h.level}</span><span>${h.kills} / ${h.deaths}</span><span>${h.cs || 0}</span><span class="sbGold">💰${Math.floor(h.gold)}</span><span class="sbItems">${items}</span></div>`;
    }
    html += `</div>`;
  }
  wrap.innerHTML = html;
}
function toggleScoreboard(force) {
  const el = $('scoreboard');
  const show = force !== undefined ? force : el.classList.contains('hidden');
  el.classList.toggle('hidden', !show);
  if (show && snapshot) renderScoreboard(snapshot);
}

function updateHUD(snap) {
  if (mySlot == null) return;
  const me = snap.heroes[mySlot];
  if (!me) return;
  $('scoreBlue').textContent = snap.teamKills[0];
  $('scoreRed').textContent = snap.teamKills[1];
  $('towersBlue').textContent = `🏰 ${snap.towers.filter((t) => t.team === 0 && t.tier < 3 && t.alive).length}`;
  $('towersRed').textContent = `🏰 ${snap.towers.filter((t) => t.team === 1 && t.tier < 3 && t.alive).length}`;
  $('clock').textContent = fmtTime(snap.time);
  const myBuff = snap.teamBuff && snap.teamBuff[me.team];
  $('buffLine').textContent = myBuff ? `${myBuff.label} còn ${Math.ceil(myBuff.until - snap.time)}s` : (snap.mode === 'aram' ? '🌉 ARAM · 1 đường' : '');
  $('hpFill').style.width = `${clamp(me.hp / me.maxHp * 100, 0, 100)}%`;
  $('hpText').textContent = `${Math.ceil(me.hp)} / ${me.maxHp}`;
  $('mpFill').style.width = `${clamp(me.mana / me.maxMana * 100, 0, 100)}%`;
  $('mpText').textContent = `${Math.floor(me.mana)} / ${me.maxMana}`;
  $('lvlBadge').textContent = `Lv ${me.level}`;
  $('goldText').textContent = `💰 ${Math.floor(me.gold)}`;
  $('kdaText').textContent = `${me.kills} ⚔️ ${me.deaths} 💀 · ${me.cs || 0} CS`;
  $('itemLine').textContent = Object.entries(me.items).filter(([, n]) => n > 0).map(([id, n]) => `${ITEMS[id].icon}${n > 1 ? '×' + n : ''}`).join(' ');
  $('portrait').textContent = HERO_ICON[me.hero] || '⚔️';
  const def = HEROES[me.hero];
  for (const slot of ['Q', 'W', 'E', 'R']) {
    const abDef = def.abilities[slot];
    const el = $(`ab-${slot.toLowerCase()}`);
    const cd = me.cds[slot] || 0;
    const cdEl = el.querySelector('.abCd');
    cdEl.style.height = cd > 0 ? `${clamp(cd / abDef.cd * 100, 0, 100)}%` : '0%';
    el.querySelector('.abIcon').childNodes[0].textContent = abDef.icon;
    let num = el.querySelector('.cdNum');
    if (cd > 0.4) {
      if (!num) { num = document.createElement('div'); num.className = 'cdNum'; el.querySelector('.abIcon').appendChild(num); }
      num.textContent = Math.ceil(cd);
    } else if (num) num.remove();
    el.classList.toggle('noMana', me.mana < abDef.mana || !me.alive);
  }
  $('deathOverlay').classList.toggle('hidden', me.alive || snap.phase === 'ended');
  if (!me.alive) $('respawnIn').textContent = Math.ceil(me.respawnIn);
  refreshShop(me);
  if (!$('scoreboard').classList.contains('hidden')) renderScoreboard(snap);
}

// ---------------------------------------------------------------- server transports
function onServerMessage(msg) {
  if (!msg) return;
  if (msg.t === 'welcome') {
    mySlot = msg.slot;
    toast(`🌐 Đã vào phòng (Đội ${msg.team === 0 ? 'Xanh 🔵' : 'Đỏ 🔴'})`, 3500);
  } else if (msg.t === 'state') {
    if (msg.events) handleEvents(msg.events);
    applySnapshot(msg.snap);
  } else if (msg.t === 'toast') {
    toast(msg.text);
    if (/Đã mua/.test(msg.text)) sfx.buy();
  } else if (msg.t === 'error') {
    toast(msg.text, 4000);
  }
}
function sendInput(input) {
  if (mode === 'local' && localCore) localCore.handleMessage('local', { t: 'input', input });
  else if (mode === 'online' && ws && ws.readyState === 1) ws.send(JSON.stringify({ t: 'input', input }));
}
function sendPing() {
  if (!snapshot || mySlot == null) return;
  const me = snapshot.heroes[mySlot];
  const payload = { t: 'ping', x: me.x, z: me.z, label: 'ping' };
  if (mode === 'local' && localCore) localCore.handleMessage('local', payload);
  else if (mode === 'online' && ws && ws.readyState === 1) ws.send(JSON.stringify(payload));
}
function sendRestart() {
  if (mode === 'local' && localCore) { localCore.reset(); localCore.broadcast(); }
  else if (mode === 'online' && ws && ws.readyState === 1) ws.send(JSON.stringify({ t: 'restart' }));
}

// ---------------------------------------------------------------- match flow
function cleanupEntries() {
  for (const e of heroEntries.values()) { scene.remove(e.group); scene.remove(e.bar); scene.remove(e.nameSp); }
  heroEntries.clear();
  for (const e of minionEntries.values()) { scene.remove(e.group); scene.remove(e.bar); }
  minionEntries.clear();
  for (const e of projEntries.values()) scene.remove(e.mesh);
  projEntries.clear();
  // monster/tower entries are rebuilt implicitly by kind; remove all to be safe on hero change
  for (const e of monsterEntries.values()) { scene.remove(e.group); scene.remove(e.bar); if (e.label) scene.remove(e.label); }
  monsterEntries.clear();
  for (const e of towerEntries.values()) { scene.remove(e.group); scene.remove(e.bar); }
  towerEntries.clear();
  for (const e of relicEntries.values()) scene.remove(e.group);
  relicEntries.clear();
  for (const p of pingMarks) p.until = 0;
  pingMarks.length = 0;
}
function startMatchUI() {
  cleanupEntries();
  snapshot = null; mySlot = null; moveTarget = null; shopSig = '';
  $('lobby').classList.add('hidden');
  $('endScreen').classList.add('hidden');
  $('hud').classList.remove('hidden');
  $('touchUI').classList.toggle('hidden', !isTouch);
  matchActive = true; pausedLocal = false; localAcc = 0;
  camLocked = true; zoom = 1;
  $('loading').classList.add('hidden');
}
function backToMenu() {
  matchActive = false; mode = null;
  if (ws) { try { ws.close(); } catch {} ws = null; }
  localCore = null;
  cleanupEntries();
  snapshot = null; mySlot = null;
  $('hud').classList.add('hidden');
  $('endScreen').classList.add('hidden');
  $('lobby').classList.remove('hidden');
  $('feed').innerHTML = '';
}
function lobbyMsg(text) { $('lobbyMsg').textContent = text; }

async function startLocal() {
  const name = ($('inpName').value || 'Người Chơi').trim() || 'Người Chơi';
  lobbyMsg('Đang tạo trận đấu với bot…');
  try { await sleep(30); } catch {}
  startMatchUI();
  mode = 'local';
  localCore = createRoomCore({ mode: selectedMode });
  const added = localCore.addClient('local', onServerMessage, { name, hero: selectedHero });
  mySlot = added ? added.slot : 0;
  localCore.broadcast();
  toast(selectedMode === 'aram' ? '🌉 ARAM vs Bot — phá Nhà Chính đội Đỏ!' : '🤖 Chế độ Bot — phá Nhà Chính đội Đỏ!');
}
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function startOnline(code) {
  const name = ($('inpName').value || 'Người Chơi').trim() || 'Người Chơi';
  let room = code;
  $('loading').classList.remove('hidden');
  lobbyMsg('Đang kết nối tới Cloudflare…');
  try {
    if (!room) {
      const res = await fetch(`/api/room?mode=${selectedMode}`, { method: 'POST' });
      if (!res.ok) throw new Error('Máy chủ chưa được deploy (POST /api/room lỗi ' + res.status + '). Hãy deploy Worker theo README, hoặc chơi chế độ Bot.');
      const data = await res.json();
      room = data.code;
    }
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = `${proto}//${location.host}/api/room/${room}/ws?name=${encodeURIComponent(name)}&hero=${encodeURIComponent(selectedHero)}&mode=${selectedMode}`;
    if (ws) { try { ws.close(); } catch {} }
    ws = new WebSocket(url);
    mode = 'online'; roomCode = room;
    ws.addEventListener('open', () => {
      startMatchUI();
      matchActive = true; mode = 'online';
      roomCode = room;
      toast(`🌐 Phòng ${room} — chia sẻ mã này cho bạn bè!`);
      lobbyMsg(`Phòng ${room} đã sẵn sàng.`);
    });
    ws.addEventListener('message', (ev) => {
      try { onServerMessage(JSON.parse(ev.data)); } catch {}
    });
    ws.addEventListener('error', () => {
      $('loading').classList.add('hidden');
      lobbyMsg('Không kết nối được tới phòng. Kiểm tra mã phòng / Worker đã deploy chưa, hoặc thử Chơi với Bot.');
      if (matchActive) toast('⚠️ Mất kết nối máy chủ!');
    });
    ws.addEventListener('close', () => {
      if (matchActive && mode === 'online' && snapshot && snapshot.phase !== 'ended') toast('⚠️ Kết nối bị ngắt', 4000);
    });
  } catch (e) {
    $('loading').classList.add('hidden');
    lobbyMsg(e.message || 'Lỗi kết nối.');
  }
}

// ---------------------------------------------------------------- input
const raycaster = new THREE.Raycaster();
const groundPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
function groundPointFromEvent(e) {
  const rect = canvas.getBoundingClientRect();
  const nx = ((e.clientX - rect.left) / rect.width) * 2 - 1;
  const ny = -((e.clientY - rect.top) / rect.height) * 2 + 1;
  raycaster.setFromCamera(new THREE.Vector2(nx, ny), camera);
  const pt = new THREE.Vector3();
  return raycaster.ray.intersectPlane(groundPlane, pt) ? pt : null;
}
canvas.addEventListener('contextmenu', (e) => e.preventDefault());
canvas.addEventListener('pointerdown', (e) => {
  if (!matchActive) return;
  const pt = groundPointFromEvent(e);
  if (!pt) return;
  aimPoint = pt;
  if (e.pointerType === 'mouse' && (e.button === 0 || e.button === 2)) {
    moveTarget = { x: clamp(pt.x, -WORLD, WORLD), z: clamp(pt.z, -WORLD, WORLD) };
    marker.position.set(moveTarget.x, 0.15, moveTarget.z);
    marker.visible = true;
  } else if (e.pointerType !== 'mouse') {
    moveTarget = { x: clamp(pt.x, -WORLD, WORLD), z: clamp(pt.z, -WORLD, WORLD) };
    marker.position.set(moveTarget.x, 0.15, moveTarget.z);
    marker.visible = true;
  }
});
canvas.addEventListener('pointermove', (e) => {
  if (!matchActive || e.pointerType !== 'mouse') return;
  const pt = groundPointFromEvent(e);
  if (pt) aimPoint = pt;
});
canvas.addEventListener('wheel', (e) => {
  if (!matchActive) return;
  zoom = clamp(zoom + Math.sign(e.deltaY) * 0.08, 0.65, 1.6);
}, { passive: true });

addEventListener('keydown', (e) => {
  if (['Space', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.code)) e.preventDefault();
  keys.add(e.code);
  if (!matchActive) return;
  if (e.code === 'KeyQ') pendingCasts.push('Q');
  if (e.code === 'KeyW' && !keys.has('KeyW')) { /* W often movement; ability only when not moving? MOBA: QWER abilities, WASD movement conflicts — abilities take priority on tap */ }
  if (e.code === 'KeyE') pendingCasts.push('E');
  if (e.code === 'KeyR') pendingCasts.push('R');
  if (e.code === 'KeyB') $('shop').classList.toggle('hidden');
  if (e.code === 'Escape') $('shop').classList.add('hidden');
});
addEventListener('keyup', (e) => keys.delete(e.code));

// QWER-as-ability vs WASD movement: on keyboard, W conflicts. Solution used in
// web MOBAs: movement = WASD, abilities = Q/E/R + F for W-slot? To keep both,
// W casts only on a quick tap (press-release <250ms with little movement),
// while holding W moves. Implement tap detection:
let wDownAt = 0;
addEventListener('keydown', (e) => {
  if (e.code === 'KeyW') wDownAt = performance.now();
});
addEventListener('keyup', (e) => {
  if (e.code === 'KeyW' && matchActive && performance.now() - wDownAt < 220) pendingCasts.push('W');
});
// Also number keys 1-4 as abilities (mobile keyboards friendly)
addEventListener('keydown', (e) => {
  const map = { Digit1: 'Q', Digit2: 'W', Digit3: 'E', Digit4: 'R' };
  if (map[e.code] && matchActive) pendingCasts.push(map[e.code]);
});

function computeInput() {
  const me = snapshot && mySlot != null ? snapshot.heroes[mySlot] : null;
  const px = me ? me.x : 0, pz = me ? me.z : 0;
  let mx = 0, mz = 0;
  // keyboard WASD / arrows
  if (keys.has('KeyA') || keys.has('ArrowLeft')) mx -= 1;
  if (keys.has('KeyD') || keys.has('ArrowRight')) mx += 1;
  if (keys.has('KeyS') || keys.has('ArrowDown')) mz += 1;
  // W = forward only while held beyond tap window handled by tap-cast above;
  // still treat held W as forward movement:
  if (keys.has('KeyW') || keys.has('ArrowUp')) mz -= 1;
  if (mx !== 0 || mz !== 0) {
    moveTarget = null; marker.visible = false;
  } else if (joyVec.x !== 0 || joyVec.z !== 0) {
    mx = joyVec.x; mz = joyVec.z;
    moveTarget = null; marker.visible = false;
  } else if (moveTarget && me && me.alive) {
    const dx = moveTarget.x - px, dz = moveTarget.z - pz;
    const d = Math.hypot(dx, dz);
    if (d < 1.3) { moveTarget = null; marker.visible = false; }
    else { mx = dx / d; mz = dz / d; }
  }
  // aim
  let ax = 0, az = 0, gx = null, gz = null;
  if (aimPoint && !isTouch) {
    ax = aimPoint.x - px; az = aimPoint.z - pz;
    gx = clamp(aimPoint.x, -WORLD, WORLD); gz = clamp(aimPoint.z, -WORLD, WORLD);
  } else if (mx !== 0 || mz !== 0) {
    ax = mx; az = mz;
  } else if (me) {
    ax = me.face; az = me.faceZ;
  }
  const attack = keys.has('Space') || keys.has('KeyJ') || touchAttack;
  const cast = pendingCasts.splice(0, pendingCasts.length);
  return { mx, mz, ax, az, gx, gz, attack, cast: cast.length ? cast : undefined };
}

// touch joystick
(function initJoystick() {
  const joy = $('joystick'), stick = $('stick');
  let pid = null;
  const setFromEvent = (e) => {
    const r = joy.getBoundingClientRect();
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    let dx = e.clientX - cx, dy = e.clientY - cy;
    const max = 46;
    const d = Math.hypot(dx, dy);
    if (d > max) { dx = dx / d * max; dy = dy / d * max; }
    stick.style.transform = `translate(calc(-50% + ${dx}px), calc(-50% + ${dy}px))`;
    joyVec = { x: dx / max, z: dy / max };
    if (Math.hypot(joyVec.x, joyVec.z) < 0.12) joyVec = { x: 0, z: 0 };
  };
  const reset = () => { pid = null; joyVec = { x: 0, z: 0 }; stick.style.transform = 'translate(-50%,-50%)'; };
  joy.addEventListener('pointerdown', (e) => { pid = e.pointerId; joy.setPointerCapture(pid); setFromEvent(e); e.preventDefault(); });
  joy.addEventListener('pointermove', (e) => { if (e.pointerId === pid) setFromEvent(e); });
  joy.addEventListener('pointerup', reset);
  joy.addEventListener('pointercancel', reset);
})();
document.querySelectorAll('.tbtn[data-cast]').forEach((btn) => {
  btn.addEventListener('pointerdown', (e) => { e.preventDefault(); if (matchActive) pendingCasts.push(btn.dataset.cast); });
});
$('btnAttack').addEventListener('pointerdown', (e) => { e.preventDefault(); touchAttack = true; });
addEventListener('pointerup', () => { touchAttack = false; });

// minimap click -> move / ping
mmCanvas.addEventListener('pointerdown', (e) => {
  if (!matchActive) return;
  const r = mmCanvas.getBoundingClientRect();
  const nx = (e.clientX - r.left) / r.width, nz = (e.clientY - r.top) / r.height;
  const wx = clamp(nx * 130 - 65, -WORLD, WORLD), wz = clamp(nz * 130 - 65, -WORLD, WORLD);
  moveTarget = { x: wx, z: wz };
  marker.position.set(wx, 0.15, wz); marker.visible = true;
});

// ---------------------------------------------------------------- lobby wiring
function buildHeroCards() {
  const wrap = $('heroCards');
  wrap.innerHTML = '';
  for (const def of Object.values(HEROES)) {
    const btn = document.createElement('button');
    btn.className = 'heroCard' + (def.id === selectedHero ? ' sel' : '');
    btn.dataset.hero = def.id;
    const abList = ['Q', 'W', 'E', 'R'].map((s) => `${def.abilities[s].icon} ${s}: ${def.abilities[s].name}`).join('<br>');
    btn.innerHTML = `<div class="hIcon">${HERO_ICON[def.id]}</div><h4>${def.name}</h4><div class="hTitle">${def.title}</div><p>${def.desc}</p><div class="hAb">${abList}</div><div class="stats">❤️ ${def.hp} · ⚔️ ${def.ad} · 🎯 ${def.range} · 🏃 ${def.speed}</div>`;
    btn.onclick = () => {
      selectedHero = def.id;
      document.querySelectorAll('.heroCard').forEach((c) => c.classList.toggle('sel', c.dataset.hero === selectedHero));
      beep(880, 0.07, 'sine', 0.04);
    };
    wrap.appendChild(btn);
  }
}
buildHeroCards();
buildShop();
function selectMode(m) {
  selectedMode = m === 'aram' ? 'aram' : 'normal';
  document.querySelectorAll('.modeCard').forEach((c) => c.classList.toggle('sel', c.dataset.mode === selectedMode));
  $('btnReroll').classList.toggle('hidden', selectedMode !== 'aram');
  $('modeHint').textContent = selectedMode === 'aram'
    ? '🌉 ARAM: cả trận chỉ 1 đường giữa, xuất phát cấp 3 với 1400 vàng, không có quái rừng, không hồi máu ở căn cứ — chỉ mua đồ khi chết và nhặt bình 💚 để hồi phục.'
    : '🗺️ Đấu Trường: 3 đường, quái rừng và Rồng Vực Thẳm, mua đồ + hồi máu ở căn cứ.';
}
document.querySelectorAll('.modeCard').forEach((c) => {
  c.onclick = () => { selectMode(c.dataset.mode); beep(760, 0.07, 'sine', 0.04); };
});
$('btnReroll').onclick = () => {
  const ids = Object.keys(HEROES).filter((id) => id !== selectedHero);
  selectedHero = ids[(Math.random() * ids.length) | 0];
  document.querySelectorAll('.heroCard').forEach((c) => c.classList.toggle('sel', c.dataset.hero === selectedHero));
  beep(660, 0.08, 'sine', 0.05);
  setTimeout(() => beep(990, 0.1, 'sine', 0.05), 90);
};
selectMode('normal');
// Keep Space/Enter from re-triggering the last clicked button mid-match.
document.addEventListener('click', (e) => { if (e.target && e.target.tagName === 'BUTTON') e.target.blur(); });
$('btnBot').onclick = () => startLocal();
$('btnCreate').onclick = () => startOnline(null);
$('btnJoin').onclick = () => {
  const code = ($('inpCode').value || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
  if (code.length < 4) { lobbyMsg('Nhập mã phòng 4 ký tự trước đã nhé.'); return; }
  startOnline(code);
};
$('inpCode').addEventListener('keydown', (e) => { if (e.code === 'Enter') $('btnJoin').click(); });
$('btnAgain').onclick = () => { $('endScreen').classList.add('hidden'); sendRestart(); toast('🔄 Trận mới bắt đầu!'); };
$('btnMenu2').onclick = () => backToMenu();
$('btnShop').onclick = () => $('shop').classList.toggle('hidden');
$('shopClose').onclick = () => $('shop').classList.add('hidden');
$('btnPing').onclick = () => sendPing();
$('btnCam').onclick = () => { camLocked = !camLocked; $('btnCam').textContent = camLocked ? '🎥' : '🗺️'; toast(camLocked ? 'Camera khoá theo tướng' : 'Camera toàn cảnh'); };
$('btnScore').onclick = () => toggleScoreboard();
addEventListener('keydown', (e) => {
  if (e.code === 'Tab' && matchActive) { e.preventDefault(); if (!e.repeat) toggleScoreboard(); }
});

// ---------------------------------------------------------------- resize
function resize() {
  const w = innerWidth, h = innerHeight;
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
}
addEventListener('resize', resize);
resize();

// ---------------------------------------------------------------- animation / render loop
// threejs-fundamentals/performance (r186): THREE.Timer replaces the deprecated
// Clock, renderer.setAnimationLoop replaces requestAnimationFrame recursion,
// and per-frame vectors are allocated once outside the loop.
const timer = new THREE.Timer();
timer.connect(document); // freezes delta while the tab is hidden
let elapsed = 0;
const camTarget = new THREE.Vector3(0, 0, 0);
const camDesired = new THREE.Vector3();
const camOverview = new THREE.Vector3();
function animate() {
  timer.update();
  const dt = Math.min(timer.getDelta(), 0.05);
  elapsed += dt;

  // local simulation ticks (fixed 20Hz to match server)
  if (mode === 'local' && localCore && matchActive && !pausedLocal) {
    localAcc += dt;
    let guard = 0;
    while (localAcc >= 0.05 && guard++ < 5) {
      localCore.tick(0.05);
      localCore.broadcast();
      localAcc -= 0.05;
    }
    if (guard >= 5) localAcc = 0;
  }

  // send inputs at ~22Hz
  if (matchActive && snapshot && performance.now() - lastInputSent > 45) {
    lastInputSent = performance.now();
    sendInput(computeInput());
  }

  const lerpK = 1 - Math.exp(-dt * 11);
  // heroes animation
  for (const e of heroEntries.values()) {
    const dx = e.tx - e.x, dz = e.tz - e.z;
    const moving = Math.hypot(dx, dz) > 0.05;
    e.x += dx * lerpK; e.z += dz * lerpK;
    e.group.position.set(e.x, 0, e.z);
    if (e.barVisible !== undefined) updateBar(e, e.barPct ?? 1, !!e.barVisible);
    if (e.nameSp) e.nameSp.position.set(e.x, 4.1, e.z);
    e.group.rotation.y = Math.atan2(e.face || (moving ? dx : 0), e.faceZ || (moving ? dz : 1));
    const u = e.group.userData;
    // Procedural walk cycle on the hip/shoulder pivots (threejs-animation):
    // legs swing in counter-phase, free arm counter-swings, body bobs + leans.
    e.moveBlend = (e.moveBlend || 0) + ((moving ? 1 : 0) - (e.moveBlend || 0)) * Math.min(1, dt * 10);
    e.walkPhase = (e.walkPhase || 0) + dt * 11 * e.moveBlend;
    const legSwing = Math.sin(e.walkPhase) * 0.62 * e.moveBlend;
    if (u.legL) u.legL.rotation.x = legSwing;
    if (u.legR) u.legR.rotation.x = -legSwing;
    if (u.armL) u.armL.rotation.x = e.modelHero === 'warrior' ? -legSwing * 0.3 : -legSwing * 0.75;
    if (u.body) {
      u.body.position.y = Math.abs(Math.sin(e.walkPhase)) * 0.09 * e.moveBlend + Math.sin(elapsed * 2 + e.slot) * 0.03 * (1 - e.moveBlend);
      u.body.rotation.x = e.moveBlend * 0.07;
    }
    if (u.arm) {
      if (e.swing > 0) {
        e.swing += dt * 4.5;
        const t = Math.min(e.swing, 1);
        u.arm.rotation.x = -Math.sin(t * Math.PI) * 1.7;
        if (e.swing >= 1) { e.swing = 0; u.arm.rotation.x = 0; }
      } else {
        u.arm.rotation.x = legSwing * 0.35; // gentle counter-swing while walking
      }
    }
    if (u.weapon && u.weapon.userData.orb) {
      const s = 1 + Math.sin(elapsed * 5 + e.slot) * 0.12;
      u.weapon.userData.orb.scale.setScalar(0.42 * s);
    }
  }
  for (const e of minionEntries.values()) {
    e.x += (e.tx - e.x) * lerpK; e.z += (e.tz - e.z) * lerpK;
    e.group.position.set(e.x, 0, e.z);
    if (e.barVisible !== undefined) updateBar(e, e.barPct ?? 1, !!e.barVisible);
    const u = e.group.userData;
    if (u.body) u.body.position.y = Math.abs(Math.sin(elapsed * 9 + e.phase)) * 0.09;
    if (u.legL) u.legL.rotation.x = Math.sin(elapsed * 10 + e.phase) * 0.55;
    if (u.legR) u.legR.rotation.x = -Math.sin(elapsed * 10 + e.phase) * 0.55;
    e.group.rotation.y = Math.atan2(e.tx - e.x, e.tz - e.z) || e.group.rotation.y;
  }
  for (const e of monsterEntries.values()) {
    e.x += (e.tx - e.x) * lerpK; e.z += (e.tz - e.z) * lerpK;
    e.group.position.set(e.x, 0, e.z);
    if (e.barVisible !== undefined) updateBar(e, e.barPct ?? 1, !!e.barVisible);
    if (e.label) e.label.position.set(e.x, e.barY + 0.85, e.z);
    const u = e.group.userData;
    const t = elapsed * 2 + e.phase;
    if (u && u.wings) {
      const flap = Math.sin(elapsed * 3.2) * 0.5;
      u.wings[0].rotation.x = -Math.PI / 2.4 + flap;
      u.wings[1].rotation.x = Math.PI / 2.4 - flap;
      if (u.body) u.body.position.y = Math.sin(elapsed * 1.8) * 0.35 + 0.2;
      if (u.neck) u.neck.rotation.y = Math.sin(elapsed * 0.7) * 0.35;
    }
    if (u && u.crystal) u.crystal.rotation.y += dt * 1.8;
    if (u && u.arms) { u.arms[0].rotation.z = Math.sin(t) * 0.14; u.arms[1].rotation.z = -Math.sin(t) * 0.14; }
    if (u && u.wolves) {
      u.wolves.forEach((w, wi) => {
        w.position.y = Math.abs(Math.sin(elapsed * 9 + e.phase + wi * 1.3)) * 0.09;
        const legs = w.userData.legs;
        if (legs) legs.forEach((leg, li) => { leg.rotation.x = Math.sin(elapsed * 9 + e.phase + wi * 1.3 + ((li === 0 || li === 3) ? 0 : Math.PI)) * 0.55; });
      });
    }
    if (u && u.body && !u.wings && !u.arms) u.body.position.y = Math.abs(Math.sin(elapsed * 3 + e.phase)) * 0.06;
  }
  for (const e of relicEntries.values()) {
    if (!e.group.visible) continue;
    const cross = e.group.userData.cross;
    cross.rotation.y += dt * 2.2;
    cross.position.y = 1.65 + Math.sin(elapsed * 2.2 + e.phase) * 0.16;
  }
  for (const e of towerEntries.values()) {
    const u = e.group.userData;
    if (u.crystal && u.crystal.visible) {
      u.crystal.rotation.y += dt * (e.tier === 3 ? 0.9 : 1.4);
      u.crystal.position.y = (e.tier === 3 ? 6.8 : 6.9) + Math.sin(elapsed * 2 + (e.x)) * 0.15;
    }
  }
  // river + marker pulse
  riverTex.offset.x -= dt * 0.06;
  if (marker.visible) marker.scale.setScalar(1.05 + Math.sin(elapsed * 7) * 0.18);
  // ping rings expiry handled in snapshot time; remove stale
  if (snapshot) for (let i = pingMarks.length - 1; i >= 0; i--) if (pingMarks[i].until < snapshot.time) pingMarks.splice(i, 1);

  updateFx(dt);

  // camera
  if (matchActive && snapshot && mySlot != null && snapshot.heroes[mySlot]) {
    const me = snapshot.heroes[mySlot];
    const e = heroEntries.get(mySlot);
    const fx = e ? e.x : me.x, fz = e ? e.z : me.z;
    if (camLocked) {
      camDesired.set(fx, 25 * zoom, fz + 17 * zoom);
      camera.position.lerp(camDesired, 1 - Math.exp(-dt * 5));
      camera.lookAt(fx, 0.8, fz - 1.5 * zoom);
      sun.target.position.set(fx, 0, fz);
    } else {
      camOverview.set(0, 62 * zoom, 46 * zoom);
      camera.position.lerp(camOverview, 1 - Math.exp(-dt * 3));
      camera.lookAt(0, 0, 0);
      sun.target.position.set(0, 0, 0);
    }
  } else {
    // lobby orbit
    const a = elapsed * 0.07;
    camera.position.set(Math.cos(a) * 52, 34, Math.sin(a) * 52);
    camera.lookAt(0, 0, 0);
  }
  renderer.render(scene, camera);
}
renderer.setAnimationLoop(animate);

// welcome toast behind lobby
setTimeout(() => { if (!matchActive) lobbyMsg('👋 Chọn tướng rồi bấm “Chơi với Bot” để vào trận ngay, hoặc Tạo Phòng Online.'); }, 400);
