// The Agora — client.
// Three.js scene, orb physics, GPU particle beams, audio, WebSocket sync,
// and the whole UI. One file so the flow is easy to follow.

import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';

import {
  ORB_VERT, ORB_FRAG,
  PARTICLE_VERT, PARTICLE_FRAG,
  STAR_VERT, STAR_FRAG,
} from '/shaders.js';
import { AgoraAudio } from '/audio.js';

// --------------------------------------------------------------------------
// constants & persistent state
// --------------------------------------------------------------------------

const LS_KEY = 'agora.state.v1';

const OBSERVER = {
  id: 'observer',
  name: 'Observer',
  color: '#b6bacc',
  hue: 0.0,
};

const loadLocalState = () => {
  try {
    return JSON.parse(localStorage.getItem(LS_KEY) || '{}');
  } catch { return {}; }
};
const saveLocalState = (s) => {
  try { localStorage.setItem(LS_KEY, JSON.stringify(s)); } catch {}
};

const localState = Object.assign({
  audio: false,
  cameraSaved: null,
  seenIds: [], // last messages shown, to avoid re-animating on reconnect
}, loadLocalState());

// --------------------------------------------------------------------------
// Three.js scene
// --------------------------------------------------------------------------

const canvas = document.getElementById('scene');
const renderer = new THREE.WebGLRenderer({
  canvas,
  antialias: true,
  alpha: false,
  powerPreference: 'high-performance',
});
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.setClearColor(0x05050c, 1);
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.1;

const scene = new THREE.Scene();
scene.fog = new THREE.FogExp2(0x05050c, 0.012);

const camera = new THREE.PerspectiveCamera(
  55, window.innerWidth / window.innerHeight, 0.1, 500
);
camera.position.set(0, 6, 26);

const controls = new OrbitControls(camera, canvas);
controls.enableDamping = true;
controls.dampingFactor = 0.06;
controls.minDistance = 10;
controls.maxDistance = 80;
controls.autoRotate = true;
controls.autoRotateSpeed = 0.35;

if (localState.cameraSaved) {
  const c = localState.cameraSaved;
  camera.position.set(c.px, c.py, c.pz);
  controls.target.set(c.tx, c.ty, c.tz);
  controls.update();
}

// Postprocessing bloom — crucial for the neon look.
const composer = new EffectComposer(renderer);
composer.addPass(new RenderPass(scene, camera));
const bloom = new UnrealBloomPass(
  new THREE.Vector2(window.innerWidth, window.innerHeight),
  1.15, // strength
  0.85, // radius
  0.08  // threshold
);
composer.addPass(bloom);
composer.addPass(new OutputPass());

// --------------------------------------------------------------------------
// Starfield background
// --------------------------------------------------------------------------

let starsMat;
const ringMaterials = [];

{
  const N = 3000;
  const geo = new THREE.BufferGeometry();
  const pos = new Float32Array(N * 3);
  const size = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    const r = 80 + Math.random() * 180;
    const theta = Math.random() * Math.PI * 2;
    const phi = Math.acos(2 * Math.random() - 1);
    pos[i * 3    ] = r * Math.sin(phi) * Math.cos(theta);
    pos[i * 3 + 1] = r * Math.sin(phi) * Math.sin(theta);
    pos[i * 3 + 2] = r * Math.cos(phi);
    size[i] = 0.6 + Math.random() * 2.2;
  }
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('aSize', new THREE.BufferAttribute(size, 1));
  const mat = new THREE.ShaderMaterial({
    vertexShader: STAR_VERT,
    fragmentShader: STAR_FRAG,
    uniforms: {
      uTime: { value: 0 },
      uPixelRatio: { value: renderer.getPixelRatio() },
    },
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  const stars = new THREE.Points(geo, mat);
  scene.add(stars);
  starsMat = mat;
}

// Gentle ambient + a hair of directional light (shaders do most of the work).
scene.add(new THREE.AmbientLight(0x334466, 0.4));
const keyLight = new THREE.DirectionalLight(0x99aaff, 0.35);
keyLight.position.set(20, 30, 20);
scene.add(keyLight);

// A subtle disk at the origin — the "stage"
{
  const ringGeo = new THREE.RingGeometry(2.2, 12, 128, 1);
  const ringMat = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    uniforms: { uTime: { value: 0 } },
    vertexShader: `
      varying vec2 vUv;
      void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }
    `,
    fragmentShader: `
      varying vec2 vUv;
      uniform float uTime;
      void main(){
        float r = length(vUv - 0.5) * 2.0;
        float rings = 0.5 + 0.5 * sin(r * 40.0 - uTime * 2.0);
        float mask = smoothstep(1.0, 0.2, r) * smoothstep(0.0, 0.2, r);
        vec3 col = mix(vec3(0.0, 0.9, 1.0), vec3(1.0, 0.24, 0.95), r);
        gl_FragColor = vec4(col * rings, mask * 0.08);
      }
    `,
  });
  const ring = new THREE.Mesh(ringGeo, ringMat);
  ring.rotation.x = -Math.PI / 2;
  ring.position.y = -7;
  scene.add(ring);
  ringMaterials.push(ringMat);
}

// --------------------------------------------------------------------------
// Agent orbs
// --------------------------------------------------------------------------

const agents = {}; // id -> { mesh, uniforms, label, pos, vel, speaking, energy, meta }

function makeOrb(agentMeta) {
  const hexColor = new THREE.Color(agentMeta.color);
  const uniforms = {
    uTime: { value: 0 },
    uEnergy: { value: 0 },
    uSpeaking: { value: 0 },
    uColor: { value: new THREE.Vector3(hexColor.r, hexColor.g, hexColor.b) },
  };
  const geo = new THREE.IcosahedronGeometry(1.6, 6);
  const mat = new THREE.ShaderMaterial({
    uniforms,
    vertexShader: ORB_VERT,
    fragmentShader: ORB_FRAG,
    transparent: true,
  });
  const mesh = new THREE.Mesh(geo, mat);
  mesh.position.set(agentMeta.pos_x, agentMeta.pos_y, agentMeta.pos_z);

  // A soft outer halo sphere for extra bloom.
  const haloGeo = new THREE.SphereGeometry(2.5, 32, 32);
  const haloMat = new THREE.MeshBasicMaterial({
    color: hexColor,
    transparent: true,
    opacity: 0.07,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });
  const halo = new THREE.Mesh(haloGeo, haloMat);
  mesh.add(halo);

  scene.add(mesh);

  // HTML label floating near the orb.
  const label = document.createElement('div');
  label.className = 'orb-label';
  label.style.cssText = `
    position: absolute; color: ${agentMeta.color};
    font: 10px ui-monospace, monospace;
    letter-spacing: 0.2em; text-transform: uppercase;
    text-shadow: 0 0 8px ${agentMeta.color};
    pointer-events: none; z-index: 4;
    transform: translate(-50%, -50%); white-space: nowrap;
  `;
  label.textContent = agentMeta.name;
  document.body.appendChild(label);

  return {
    meta: agentMeta,
    mesh,
    halo,
    haloMat,
    uniforms,
    label,
    pos: new THREE.Vector3(agentMeta.pos_x, agentMeta.pos_y, agentMeta.pos_z),
    vel: new THREE.Vector3(),
    speaking: 0,
    energy: 0,
    mood: 0,
    lastMessage: null,
  };
}

// --------------------------------------------------------------------------
// GPU particle system — a pool of MAX particles that get recycled as beams.
// --------------------------------------------------------------------------

const MAX_PARTICLES = 20000;
const particleGeo = new THREE.BufferGeometry();
const pStart = new Float32Array(MAX_PARTICLES * 3);
const pEnd   = new Float32Array(MAX_PARTICLES * 3);
const pCtrl  = new Float32Array(MAX_PARTICLES * 3);
const pSpawn = new Float32Array(MAX_PARTICLES);
const pLife  = new Float32Array(MAX_PARTICLES);
const pSize  = new Float32Array(MAX_PARTICLES);
const pColor = new Float32Array(MAX_PARTICLES * 3);

// Initialise lives to 0 so nothing renders until a beam is fired.
for (let i = 0; i < MAX_PARTICLES; i++) { pLife[i] = 1; pSpawn[i] = -999; }

particleGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(MAX_PARTICLES * 3), 3));
particleGeo.setAttribute('aStart', new THREE.BufferAttribute(pStart, 3));
particleGeo.setAttribute('aEnd',   new THREE.BufferAttribute(pEnd, 3));
particleGeo.setAttribute('aCtrl',  new THREE.BufferAttribute(pCtrl, 3));
particleGeo.setAttribute('aSpawn', new THREE.BufferAttribute(pSpawn, 1));
particleGeo.setAttribute('aLife',  new THREE.BufferAttribute(pLife, 1));
particleGeo.setAttribute('aSize',  new THREE.BufferAttribute(pSize, 1));
particleGeo.setAttribute('aColor', new THREE.BufferAttribute(pColor, 3));

const particleMat = new THREE.ShaderMaterial({
  uniforms: {
    uTime: { value: 0 },
    uPixelRatio: { value: renderer.getPixelRatio() },
  },
  vertexShader: PARTICLE_VERT,
  fragmentShader: PARTICLE_FRAG,
  transparent: true,
  depthWrite: false,
  blending: THREE.AdditiveBlending,
});

const particles = new THREE.Points(particleGeo, particleMat);
scene.add(particles);

let particleCursor = 0;

function emitBeam(from, to, color, count, energy = 0.6) {
  const cBase = new THREE.Color(color);
  const now = performance.now() * 0.001;
  // Midpoint with a random perpendicular offset for curvature.
  const mid = new THREE.Vector3().addVectors(from, to).multiplyScalar(0.5);
  const dir = new THREE.Vector3().subVectors(to, from);
  const dist = dir.length();
  dir.normalize();
  // Perpendicular vector.
  const up = Math.abs(dir.y) < 0.9 ? new THREE.Vector3(0, 1, 0) : new THREE.Vector3(1, 0, 0);
  const perp = new THREE.Vector3().crossVectors(dir, up).normalize();
  const perp2 = new THREE.Vector3().crossVectors(dir, perp).normalize();

  for (let k = 0; k < count; k++) {
    const i = particleCursor;
    particleCursor = (particleCursor + 1) % MAX_PARTICLES;
    const i3 = i * 3;

    // Slight jitter on start/end so they don't all launch from one pixel.
    const jx = (Math.random() - 0.5) * 0.3;
    const jy = (Math.random() - 0.5) * 0.3;
    const jz = (Math.random() - 0.5) * 0.3;

    pStart[i3    ] = from.x + jx;
    pStart[i3 + 1] = from.y + jy;
    pStart[i3 + 2] = from.z + jz;

    pEnd[i3    ] = to.x + (Math.random() - 0.5) * 0.6;
    pEnd[i3 + 1] = to.y + (Math.random() - 0.5) * 0.6;
    pEnd[i3 + 2] = to.z + (Math.random() - 0.5) * 0.6;

    // Control point: midpoint offset sideways + some random spread.
    const curveAmp = dist * (0.2 + Math.random() * 0.35);
    const ang = Math.random() * Math.PI * 2;
    const cx = mid.x + (Math.cos(ang) * perp.x + Math.sin(ang) * perp2.x) * curveAmp;
    const cy = mid.y + (Math.cos(ang) * perp.y + Math.sin(ang) * perp2.y) * curveAmp;
    const cz = mid.z + (Math.cos(ang) * perp.z + Math.sin(ang) * perp2.z) * curveAmp;
    pCtrl[i3    ] = cx;
    pCtrl[i3 + 1] = cy;
    pCtrl[i3 + 2] = cz;

    pSpawn[i] = now + Math.random() * 0.3;
    pLife[i]  = 1.2 + Math.random() * 1.3;
    pSize[i]  = 1.0 + Math.random() * (1.4 + energy * 1.6);

    // Tint variation
    const tint = 0.8 + Math.random() * 0.5;
    pColor[i3    ] = cBase.r * tint;
    pColor[i3 + 1] = cBase.g * tint;
    pColor[i3 + 2] = cBase.b * tint;
  }

  particleGeo.attributes.aStart.needsUpdate = true;
  particleGeo.attributes.aEnd.needsUpdate = true;
  particleGeo.attributes.aCtrl.needsUpdate = true;
  particleGeo.attributes.aSpawn.needsUpdate = true;
  particleGeo.attributes.aLife.needsUpdate = true;
  particleGeo.attributes.aSize.needsUpdate = true;
  particleGeo.attributes.aColor.needsUpdate = true;
}

// --------------------------------------------------------------------------
// Audio
// --------------------------------------------------------------------------

const audio = new AgoraAudio();

// --------------------------------------------------------------------------
// Physics — each orb orbits the origin, attracted weakly to its "home" vertex.
// Sentiment between speakers modulates attraction/repulsion, so the group
// drifts closer when harmonious and sprawls when arguing.
// --------------------------------------------------------------------------

const HOME_POSITIONS = {
  prometheus: new THREE.Vector3(6, 6, 6),
  cassandra:  new THREE.Vector3(-6, 6, -6),
  echo:       new THREE.Vector3(-6, -6, 6),
  vex:        new THREE.Vector3(6, -6, -6),
};

let collectiveMood = 0;

function stepPhysics(dt) {
  const ids = Object.keys(agents);
  for (const id of ids) {
    const a = agents[id];
    // Home spring
    const home = HOME_POSITIONS[id];
    if (!home) continue;
    const toHome = new THREE.Vector3().subVectors(home, a.pos);
    const homeK = 0.8;
    a.vel.addScaledVector(toHome, homeK * dt);

    // Pairwise forces — attraction if collective mood is positive, repulsion
    // if negative. Also attraction when both are "speaking" (dialogue).
    for (const id2 of ids) {
      if (id2 === id) continue;
      const b = agents[id2];
      const d = new THREE.Vector3().subVectors(b.pos, a.pos);
      const r = d.length() + 0.001;
      d.normalize();
      const bond = collectiveMood * 0.4 + (a.speaking + b.speaking) * 0.5;
      const f = bond * 0.6 - 1.4 / (r * r); // constant repulsion baseline
      a.vel.addScaledVector(d, f * dt);
    }

    // Gentle upward drift if energetic.
    a.vel.y += (a.energy * 0.2) * dt;

    // Damping.
    a.vel.multiplyScalar(Math.exp(-0.8 * dt));

    a.pos.addScaledVector(a.vel, dt);
    a.mesh.position.copy(a.pos);

    // Decay speaking/energy.
    a.speaking = Math.max(0, a.speaking - dt * 0.6);
    a.energy = Math.max(0, a.energy - dt * 0.35);
    a.uniforms.uSpeaking.value = a.speaking;
    a.uniforms.uEnergy.value = a.energy;

    audio.updateAgentPosition(id, a.pos.x, a.pos.y, a.pos.z);
  }

  // Collective mood relaxes back toward 0 over time.
  collectiveMood *= Math.exp(-0.1 * dt);
}

// --------------------------------------------------------------------------
// WebSocket
// --------------------------------------------------------------------------

let ws;
let running = true;
let lastSeenId = 0;

function connectWS() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  ws = new WebSocket(`${proto}://${location.host}`);
  ws.onopen = () => console.log('[agora] connected');
  ws.onclose = () => {
    console.log('[agora] disconnected, retrying…');
    setTimeout(connectWS, 1500);
  };
  ws.onerror = () => {};
  ws.onmessage = ev => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg.type === 'hello') {
      msg.agents.forEach(meta => {
        if (!agents[meta.id]) {
          const a = makeOrb(meta);
          agents[meta.id] = a;
          audio.registerAgent(meta);
        }
        renderAgentCard(meta);
      });
      running = msg.running;
      updatePlayButton();
      // Replay the tail of history without animating physics / audio.
      for (const m of msg.messages) addTranscriptLine(m, { animate: false });
      const last = msg.messages[msg.messages.length - 1];
      if (last) lastSeenId = last.id;
      updateStats();
    } else if (msg.type === 'message') {
      if (msg.message.id <= lastSeenId) return;
      lastSeenId = msg.message.id;
      handleNewMessage(msg.message);
    } else if (msg.type === 'status') {
      running = msg.running;
      updatePlayButton();
    }
  };
}
connectWS();

// --------------------------------------------------------------------------
// Incoming message → transcript, physics, beams, audio
// --------------------------------------------------------------------------

function handleNewMessage(m) {
  addTranscriptLine(m, { animate: true });
  updateStats();

  // Observer messages don't have an orb — they ripple from the center.
  if (m.agent_id === 'observer') {
    const center = new THREE.Vector3(0, 0, 0);
    for (const id of Object.keys(agents)) {
      emitBeam(center, agents[id].pos, OBSERVER.color, 120, 0.9);
    }
    // Shake the scene a touch.
    collectiveMood += m.sentiment * 0.3;
    return;
  }

  const speaker = agents[m.agent_id];
  if (!speaker) return;

  speaker.speaking = 1;
  speaker.energy = Math.max(speaker.energy, 0.6 + m.energy * 0.6);
  speaker.lastMessage = m.text;

  // Fire beams from speaker to every other orb (most density to direct target)
  for (const id of Object.keys(agents)) {
    if (id === m.agent_id) continue;
    const target = agents[id];
    const count = id === m.target_id ? 380 : 140;
    emitBeam(speaker.pos, target.pos, speaker.meta.color, count, m.energy);
  }

  // Audio — sing the message.
  audio.singMessage(speaker.meta, m.text);

  // Collective mood shifts with each message.
  collectiveMood = Math.max(-1, Math.min(1, collectiveMood * 0.85 + m.sentiment * 0.4));
  speaker.mood = m.sentiment;

  // Mark speaking in UI.
  for (const id of Object.keys(agents)) {
    const card = document.querySelector(`.agent-card[data-id="${id}"]`);
    if (card) card.classList.toggle('speaking', id === m.agent_id);
  }
}

// --------------------------------------------------------------------------
// UI — transcript, stats, agent cards, controls
// --------------------------------------------------------------------------

const transcriptBody = document.getElementById('transcript-body');
const statCount = document.getElementById('stat-count');
const statMood = document.getElementById('stat-mood');
const statEnergy = document.getElementById('stat-energy');
const statAudio = document.getElementById('stat-audio');
const agentsList = document.getElementById('agents-list');

let msgCount = 0;

function addTranscriptLine(m, { animate }) {
  const div = document.createElement('div');
  div.className = 'msg';
  const agent = agents[m.agent_id]?.meta || (m.agent_id === 'observer' ? OBSERVER : null);
  const color = agent?.color || '#ccc';
  if (m.agent_id === 'observer') div.classList.add('observer');
  div.innerHTML = `
    <div class="who" style="color:${color}">${agent?.name || m.agent_id}</div>
    <div class="text"></div>
  `;
  div.querySelector('.text').textContent = m.text;
  if (!animate) div.style.animation = 'none';
  transcriptBody.appendChild(div);
  while (transcriptBody.children.length > 80) {
    transcriptBody.removeChild(transcriptBody.firstChild);
  }
  transcriptBody.scrollTop = transcriptBody.scrollHeight;
  msgCount++;
}

function renderAgentCard(meta) {
  if (document.querySelector(`.agent-card[data-id="${meta.id}"]`)) return;
  const card = document.createElement('div');
  card.className = 'agent-card';
  card.dataset.id = meta.id;
  card.style.color = meta.color;
  card.innerHTML = `
    <div class="swatch"></div>
    <div class="meta">
      <div class="name">${meta.name}</div>
      <div class="mood">${meta.waveform} · ${Math.round(meta.base_freq)}hz</div>
    </div>
  `;
  card.addEventListener('click', () => {
    // nudge this agent to speak next
    if (ws && ws.readyState === 1) {
      ws.send(JSON.stringify({ type: 'nudge', agent: meta.id }));
    }
  });
  agentsList.appendChild(card);
}

function updateStats() {
  statCount.textContent = msgCount;
  const moodLabel = collectiveMood > 0.15 ? 'harmonious'
                  : collectiveMood < -0.15 ? 'contested'
                  : 'neutral';
  statMood.textContent = moodLabel;
  statMood.style.color = collectiveMood > 0.15 ? '#7bff4d'
                       : collectiveMood < -0.15 ? '#ff3df2' : '#b6bacc';
}

// controls
const btnPlay = document.getElementById('btn-play');
const btnAudio = document.getElementById('btn-audio');
const btnReplay = document.getElementById('btn-replay');
const btnResetCam = document.getElementById('btn-reset-cam');

function updatePlayButton() {
  btnPlay.textContent = running ? '⏸ pause' : '▶ play';
}

btnPlay.addEventListener('click', () => {
  const next = !running;
  ws.send(JSON.stringify({ type: next ? 'play' : 'pause' }));
});

btnAudio.addEventListener('click', () => {
  const on = !audio.enabled;
  audio.setEnabled(on);
  btnAudio.classList.toggle('active', on);
  statAudio.textContent = on ? 'on' : 'off';
  statAudio.style.color = on ? '#ff3df2' : '#8a90b0';
  localState.audio = on;
  saveLocalState(localState);
});

btnReplay.addEventListener('click', startReplay);

btnResetCam.addEventListener('click', () => {
  camera.position.set(0, 6, 26);
  controls.target.set(0, 0, 0);
});

// inject form
const injectForm = document.getElementById('inject-form');
const injectInput = document.getElementById('inject-input');
injectForm.addEventListener('submit', e => {
  e.preventDefault();
  const text = injectInput.value.trim();
  if (!text) return;
  ws.send(JSON.stringify({ type: 'inject', text }));
  injectInput.value = '';
});

// keyboard shortcuts
window.addEventListener('keydown', e => {
  if (document.activeElement === injectInput) return;
  if (e.code === 'Space') { e.preventDefault(); btnPlay.click(); }
  else if (e.code === 'KeyA') btnAudio.click();
  else if (e.code === 'KeyR') btnReplay.click();
  else if (e.code === 'KeyC') btnResetCam.click();
});

// --------------------------------------------------------------------------
// Replay mode — fetch full history and scrub through it visually.
// --------------------------------------------------------------------------

const replayBar = document.getElementById('replay-bar');
const replaySlider = document.getElementById('replay-slider');
const replayExit = document.getElementById('replay-exit');
let replayData = null;
let replayTimer = null;

async function startReplay() {
  const res = await fetch('/api/history');
  const json = await res.json();
  if (!json.messages.length) return;
  replayData = json.messages;
  replayBar.classList.remove('hidden');
  replaySlider.max = replayData.length - 1;
  replaySlider.value = 0;
  transcriptBody.innerHTML = '';
  msgCount = 0;
  playReplayFrom(0);
}

function playReplayFrom(i) {
  stopReplay(false);
  const step = () => {
    if (!replayData || i >= replayData.length) return;
    const m = replayData[i];
    handleNewMessage(m);
    replaySlider.value = i;
    i++;
    replayTimer = setTimeout(step, 900);
  };
  step();
}

function stopReplay(hide = true) {
  if (replayTimer) clearTimeout(replayTimer);
  replayTimer = null;
  if (hide) { replayBar.classList.add('hidden'); replayData = null; }
}

replaySlider.addEventListener('input', () => {
  if (!replayData) return;
  playReplayFrom(Number(replaySlider.value));
});
replayExit.addEventListener('click', () => stopReplay(true));

// --------------------------------------------------------------------------
// First-click overlay (required for Web Audio) + initial audio restore
// --------------------------------------------------------------------------

const firstClick = document.getElementById('first-click');
document.getElementById('enter-btn').addEventListener('click', () => {
  firstClick.classList.add('hidden');
  if (localState.audio) {
    audio.setEnabled(true);
    btnAudio.classList.add('active');
    statAudio.textContent = 'on';
    statAudio.style.color = '#ff3df2';
  }
  setTimeout(() => firstClick.remove(), 800);
});

// --------------------------------------------------------------------------
// Main loop
// --------------------------------------------------------------------------

const clock = new THREE.Clock();
const tmpProj = new THREE.Vector3();

function updateLabels() {
  for (const id of Object.keys(agents)) {
    const a = agents[id];
    tmpProj.copy(a.pos).project(camera);
    const x = (tmpProj.x * 0.5 + 0.5) * window.innerWidth;
    const y = (-tmpProj.y * 0.5 + 0.5) * window.innerHeight - 38;
    const behind = tmpProj.z > 1;
    a.label.style.display = behind ? 'none' : 'block';
    a.label.style.left = `${x}px`;
    a.label.style.top  = `${y}px`;
  }
}

function tick() {
  const dt = Math.min(clock.getDelta(), 0.05);
  const t = clock.elapsedTime;

  // Shader time uniforms
  for (const id of Object.keys(agents)) {
    agents[id].uniforms.uTime.value = t;
  }
  particleMat.uniforms.uTime.value = performance.now() * 0.001;
  if (starsMat) starsMat.uniforms.uTime.value = t;
  for (const m of ringMaterials) m.uniforms.uTime.value = t;

  // Audio reactivity
  audio.sampleFreq();
  const bassBoost = audio.enabled ? audio.bass * 1.4 : 0;
  const trebleBoost = audio.enabled ? audio.treble * 1.2 : 0;
  bloom.strength = 1.15 + bassBoost * 1.2 + Math.abs(collectiveMood) * 0.3;
  for (const id of Object.keys(agents)) {
    const a = agents[id];
    a.haloMat.opacity = 0.07 + a.speaking * 0.18 + trebleBoost * 0.06;
    const scale = 1 + a.speaking * 0.25 + bassBoost * 0.1;
    a.mesh.scale.setScalar(scale);
  }

  stepPhysics(dt);
  controls.update();
  updateLabels();

  composer.render();
  requestAnimationFrame(tick);
}

// Save camera state periodically
setInterval(() => {
  localState.cameraSaved = {
    px: camera.position.x, py: camera.position.y, pz: camera.position.z,
    tx: controls.target.x, ty: controls.target.y, tz: controls.target.z,
  };
  saveLocalState(localState);
}, 2000);

// resize
window.addEventListener('resize', () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
  composer.setSize(window.innerWidth, window.innerHeight);
  bloom.setSize(window.innerWidth, window.innerHeight);
});

updatePlayButton();
tick();
