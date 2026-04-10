// The Agora — audio system.
// Each agent gets its own synth voice with a PannerNode positioned at its
// current 3D location. When an agent speaks, we turn the text into a
// melody: one note per syllable, pitch derived from the character codes,
// length proportional to the word. The whole mix runs through a master
// AnalyserNode whose FFT output drives the visual energy of the scene.

const SCALE = [0, 2, 4, 5, 7, 9, 11, 12, 14, 16]; // major scale, two octaves

export class AgoraAudio {
  constructor() {
    this.enabled = false;
    this.ctx = null;
    this.master = null;
    this.analyser = null;
    this.listener = null;
    this.agents = {}; // id -> { panner, gain }
    this.freqData = null;
    this.bass = 0;
    this.treble = 0;
    this.overall = 0;
  }

  init() {
    if (this.ctx) return;
    const AC = window.AudioContext || window.webkitAudioContext;
    this.ctx = new AC();
    this.master = this.ctx.createGain();
    this.master.gain.value = 0.5;

    // Gentle reverb via a convolver with a synthetic impulse.
    this.reverb = this.ctx.createConvolver();
    this.reverb.buffer = this._impulseResponse(2.4, 2.8);
    const reverbGain = this.ctx.createGain();
    reverbGain.gain.value = 0.25;

    this.analyser = this.ctx.createAnalyser();
    this.analyser.fftSize = 512;
    this.analyser.smoothingTimeConstant = 0.78;
    this.freqData = new Uint8Array(this.analyser.frequencyBinCount);

    // Listener for positional audio.
    if (this.ctx.listener.positionX) {
      this.ctx.listener.positionX.value = 0;
      this.ctx.listener.positionY.value = 0;
      this.ctx.listener.positionZ.value = 22;
      this.ctx.listener.forwardX.value = 0;
      this.ctx.listener.forwardY.value = 0;
      this.ctx.listener.forwardZ.value = -1;
      this.ctx.listener.upX.value = 0;
      this.ctx.listener.upY.value = 1;
      this.ctx.listener.upZ.value = 0;
    }

    // Wet + dry paths, both into master analyser.
    this.master.connect(this.analyser);
    this.analyser.connect(this.ctx.destination);
    this.master.connect(this.reverb);
    this.reverb.connect(reverbGain);
    reverbGain.connect(this.analyser);
  }

  _impulseResponse(seconds, decay) {
    const rate = this.ctx.sampleRate;
    const length = rate * seconds;
    const buf = this.ctx.createBuffer(2, length, rate);
    for (let ch = 0; ch < 2; ch++) {
      const d = buf.getChannelData(ch);
      for (let i = 0; i < length; i++) {
        d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / length, decay);
      }
    }
    return buf;
  }

  registerAgent(agent) {
    if (!this.ctx) return;
    if (this.agents[agent.id]) return;
    const panner = this.ctx.createPanner();
    panner.panningModel = 'HRTF';
    panner.distanceModel = 'inverse';
    panner.refDistance = 4;
    panner.rolloffFactor = 1.2;
    panner.maxDistance = 60;

    const gain = this.ctx.createGain();
    gain.gain.value = 0;
    gain.connect(panner);
    panner.connect(this.master);
    this.agents[agent.id] = { panner, gain, agent };
  }

  updateAgentPosition(id, x, y, z) {
    const entry = this.agents[id];
    if (!entry) return;
    const p = entry.panner;
    if (p.positionX) {
      p.positionX.value = x;
      p.positionY.value = y;
      p.positionZ.value = z;
    } else {
      p.setPosition(x, y, z);
    }
  }

  setEnabled(on) {
    if (on && !this.ctx) this.init();
    if (this.ctx && this.ctx.state === 'suspended') this.ctx.resume();
    this.enabled = on;
    if (this.master) this.master.gain.value = on ? 0.55 : 0;
  }

  // Turn a message into a sung melody. One note per small chunk of text,
  // pitch chosen from a scale offset by a character-hash, voice timbre from
  // the agent's waveform.
  singMessage(agent, text) {
    if (!this.enabled || !this.ctx) return;
    const entry = this.agents[agent.id];
    if (!entry) return;
    const now = this.ctx.currentTime;

    // Break text into chunks of roughly syllable length.
    const chunks = this._syllabify(text).slice(0, 26);
    const noteDur = 0.13;
    const start = now + 0.03;

    for (let i = 0; i < chunks.length; i++) {
      const chunk = chunks[i];
      const t = start + i * noteDur;
      const seed = this._hash(chunk);
      const degree = SCALE[seed % SCALE.length];
      const freq = agent.base_freq * Math.pow(2, degree / 12);

      const osc = this.ctx.createOscillator();
      osc.type = agent.waveform;
      osc.frequency.value = freq;

      // A little sub-osc an octave below for body.
      const sub = this.ctx.createOscillator();
      sub.type = 'sine';
      sub.frequency.value = freq / 2;

      const g = this.ctx.createGain();
      g.gain.setValueAtTime(0, t);
      g.gain.linearRampToValueAtTime(0.35, t + 0.012);
      g.gain.exponentialRampToValueAtTime(0.001, t + noteDur * 0.95);

      // Slight detune for liveliness.
      osc.detune.value = (seed % 7) - 3;

      // Low-pass to keep it warm.
      const filter = this.ctx.createBiquadFilter();
      filter.type = 'lowpass';
      filter.frequency.value = 1800 + (seed % 20) * 60;
      filter.Q.value = 1;

      osc.connect(filter);
      sub.connect(filter);
      filter.connect(g);
      g.connect(entry.gain);
      entry.gain.gain.setValueAtTime(1, t);

      osc.start(t);
      sub.start(t);
      osc.stop(t + noteDur);
      sub.stop(t + noteDur);
    }

    // Fade entry gain up quickly and down after the melody finishes so we
    // don't get DC offset / clicks.
    entry.gain.gain.setValueAtTime(1, start);
    entry.gain.gain.setValueAtTime(1, start + chunks.length * noteDur);
    entry.gain.gain.linearRampToValueAtTime(0.0001, start + chunks.length * noteDur + 0.05);
  }

  _syllabify(text) {
    // Very rough: split on vowel groups, then also on whitespace.
    const clean = text.toLowerCase().replace(/[^a-z\s]/g, ' ');
    const out = [];
    for (const word of clean.split(/\s+/)) {
      if (!word) continue;
      const pieces = word.match(/[^aeiouy]*[aeiouy]+(?:[^aeiouy]*$|[^aeiouy](?=[^aeiouy]))?/g);
      if (pieces && pieces.length) out.push(...pieces);
      else out.push(word);
    }
    return out.length ? out : ['·'];
  }

  _hash(s) {
    let h = 2166136261;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = (h * 16777619) >>> 0;
    }
    return h;
  }

  sampleFreq() {
    if (!this.analyser) { this.bass = 0; this.treble = 0; this.overall = 0; return; }
    this.analyser.getByteFrequencyData(this.freqData);
    const n = this.freqData.length;
    let b = 0, t = 0, o = 0;
    const split = Math.floor(n * 0.15);
    for (let i = 0; i < n; i++) {
      const v = this.freqData[i] / 255;
      o += v;
      if (i < split) b += v;
      else t += v;
    }
    this.bass = b / split;
    this.treble = t / (n - split);
    this.overall = o / n;
  }
}
