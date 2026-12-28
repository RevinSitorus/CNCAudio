import { encodeAudioBufferToWav } from "./wav-encoder.js";

export const ROOM_PRESETS = {
  1: { id: 1, label: "Small Studio", lengthSec: 0.6, decay: 4.5 },
  2: { id: 2, label: "Live Room", lengthSec: 1.2, decay: 3.0 },
  3: { id: 3, label: "Large Hall", lengthSec: 2.0, decay: 2.2 },
  4: { id: 4, label: "Cathedral", lengthSec: 3.5, decay: 1.5 },
  5: { id: 5, label: "Ethereal", lengthSec: 5.0, decay: 1.0 },
};

const REVERB_HIGHPASS_HZ = 160;
const STRETCH_GAIN = 0.8;
const MASTER_GAIN = 0.85;
const LIMITER_THRESHOLD_DB = -3;
const LIMITER_KNEE_DB = 6;
const LIMITER_RATIO = 20;
const LIMITER_ATTACK_SEC = 0.002;
const LIMITER_RELEASE_SEC = 0.15;
const CROSSFADE_SEC = 0.03;
const FADE_SEC = 0.008;
const EXPORT_PADDING_SEC = 0.05;
const DEFAULT_STRETCH_URL = "https://cdn.jsdelivr.net/npm/signalsmith-stretch@1.3.2/+esm";

/**
 * Generates a deterministic stereo Impulse Response AudioBuffer for ConvolverNode.
 * @param {BaseAudioContext} context
 * @param {number} roomId
 * @param {number} durationSeconds
 * @returns {AudioBuffer}
 */
export function generateImpulseResponse(context, roomId, durationSeconds) {
  const preset = ROOM_PRESETS[Math.round(roomId)] ?? ROOM_PRESETS[3];
  const frameCount = Math.max(1, Math.floor(context.sampleRate * durationSeconds));
  const irBuffer = context.createBuffer(2, frameCount, context.sampleRate);

  let seed = (Math.round(roomId * 1000) | 0) >>> 0;
  const nextRandom = () => {
    seed = (seed + 0x6d2b79f5) >>> 0;
    let t = seed;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  for (let ch = 0; ch < 2; ch++) {
    const data = irBuffer.getChannelData(ch);
    for (let i = 0; i < frameCount; i++) {
      const progress = i / frameCount;
      const envelope = Math.pow(1 - progress, preset.decay);
      data[i] = (nextRandom() * 2 - 1) * envelope;
    }
  }

  return irBuffer;
}

function computeCombinedSemitones(speed, pitchSemitones) {
  return 12 * Math.log2(speed) + pitchSemitones;
}

function createSoftClipCurve(samples = 4096) {
  const curve = new Float32Array(samples);
  const knee = 0.9;
  const headroom = 1 - knee;
  for (let i = 0; i < samples; i++) {
    const x = (i * 2) / (samples - 1) - 1;
    const absX = Math.abs(x);
    if (absX <= knee) {
      curve[i] = x;
    } else {
      const excess = absX - knee;
      curve[i] = Math.sign(x) * (knee + headroom * Math.tanh(excess / headroom));
    }
  }
  return curve;
}

const SOFT_CLIP_CURVE = createSoftClipCurve();

function createMasterLimiterChain(context) {
  const limiter = context.createDynamicsCompressor();
  limiter.threshold.value = LIMITER_THRESHOLD_DB;
  limiter.knee.value = LIMITER_KNEE_DB;
  limiter.ratio.value = LIMITER_RATIO;
  limiter.attack.value = LIMITER_ATTACK_SEC;
  limiter.release.value = LIMITER_RELEASE_SEC;

  const softClipper = context.createWaveShaper();
  softClipper.curve = SOFT_CLIP_CURVE;
  softClipper.oversample = "2x";

  limiter.connect(softClipper);
  return { limiter, softClipper };
}

function normalizeBufferPeak(buffer, targetPeak = 0.98) {
  let maxPeak = 0;
  for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
    const data = buffer.getChannelData(ch);
    for (let i = 0; i < data.length; i++) {
      if (Number.isFinite(data[i])) {
        maxPeak = Math.max(maxPeak, Math.abs(data[i]));
      }
    }
  }
  const scale = maxPeak > targetPeak ? targetPeak / maxPeak : 1;
  for (let ch = 0; ch < buffer.numberOfChannels; ch++) {
    const data = buffer.getChannelData(ch);
    for (let i = 0; i < data.length; i++) {
      data[i] = Number.isFinite(data[i]) ? data[i] * scale : 0;
    }
  }
}

/**
 * Clean-room Web Audio DSP processor supporting Tape/Stretch speed & pitch,
 * algorithmic ConvolverNode reverb presets, and OfflineAudioContext WAV export.
 */
export class AudioProcessor {
  constructor(options = {}) {
    this.stretchModuleUrl = options.stretchModuleUrl ?? DEFAULT_STRETCH_URL;
    this.onStateChange = options.onStateChange ?? (() => {});
    this.onEnded = options.onEnded ?? (() => {});

    this.buffer = null;
    this.fileName = "";
    this.status = "idle"; // idle | decoding | ready | playing | rendering

    // DSP parameters
    this.speed = 0.85;
    this.pitch = 0;
    this.roomId = 3;
    this.reverbMix = 40;
    this.decaySeconds = ROOM_PRESETS[3].lengthSec;
    this.reverbTailEnabled = true;
    this.gain = 1;

    // Runtime audio context & nodes
    this.ctx = null;
    this.engineMode = null; // "tape" | "stretch"
    this.tapeBus = null;
    this.tapeSource = null; // { source, gain }
    this.stretchNode = null;
    this.stretchGain = null;
    this.reverbHighpass = null;
    this.convolver = null;
    this.wetGain = null;
    this.dryGain = null;
    this.masterGain = null;
    this.analyser = null;
    this.analyserFrequencyData = null;
    this.analyserTimeData = null;
    this.limiter = null;
    this.softClipper = null;

    // Playback clock state (in source samples)
    this.currentSample = 0;
    this.anchorSample = 0;
    this.anchorCtxTime = 0;
    this.activeSpeed = this.speed;
    this.stretchScheduleTimer = null;
    this.stretchStopTimer = null;
    this.transitioningTo = null;
  }

  _emitState() {
    this.onStateChange({
      status: this.status,
      fileName: this.fileName,
      duration: this.getDuration(),
      currentTime: this.getCurrentTime(),
    });
  }

  _ensureContext() {
    if (!this.ctx) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (this.buffer) {
        try {
          this.ctx = new AudioCtx({ sampleRate: this.buffer.sampleRate });
        } catch {
          this.ctx = new AudioCtx();
        }
      } else {
        this.ctx = new AudioCtx();
      }
    }
    return this.ctx;
  }

  async _createStretchNode(targetCtx) {
    const mod = await import(this.stretchModuleUrl);
    const SignalsmithStretch = mod.default ?? mod.SignalsmithStretch ?? mod;
    return SignalsmithStretch(targetCtx, {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [2],
    });
  }

  async _prepareStretchChannels(targetCtx, audioBuffer) {
    let source = audioBuffer;
    if (targetCtx.sampleRate !== audioBuffer.sampleRate) {
      const offline = new OfflineAudioContext(
        Math.min(2, audioBuffer.numberOfChannels),
        Math.ceil(audioBuffer.duration * targetCtx.sampleRate),
        targetCtx.sampleRate
      );
      const src = offline.createBufferSource();
      src.buffer = audioBuffer;
      src.connect(offline.destination);
      src.start();
      source = await offline.startRendering();
    }
    const channels = [];
    const count = Math.min(2, source.numberOfChannels);
    for (let ch = 0; ch < count; ch++) {
      channels.push(source.getChannelData(ch));
    }
    return channels;
  }

  _scheduleStretch(node, params) {
    return node.schedule({ ...params, outputTime: params.output });
  }

  _disposeStretchNode(node, ctx) {
    if (!node) return;
    try {
      node.disconnect();
    } catch {}
    if (ctx) {
      this._scheduleStretch(node, { active: false, output: ctx.currentTime }).catch(() => {});
    }
    if (typeof node.dropBuffers === "function") {
      Promise.race([
        node.dropBuffers().catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 500)),
      ]).finally(() => {
        try {
          node.port?.close();
        } catch {}
      });
    }
  }

  _teardownGraph() {
    if (this.stretchScheduleTimer !== null) {
      clearTimeout(this.stretchScheduleTimer);
      this.stretchScheduleTimer = null;
    }
    if (this.stretchStopTimer !== null) {
      clearTimeout(this.stretchStopTimer);
      this.stretchStopTimer = null;
    }
    if (this.tapeSource) {
      this.tapeSource.source.onended = null;
      try {
        this.tapeSource.source.stop();
      } catch {}
      this.tapeSource.source.disconnect();
      this.tapeSource.gain.disconnect();
      this.tapeSource = null;
    }
    if (this.stretchNode) {
      this._disposeStretchNode(this.stretchNode, this.ctx);
      this.stretchNode = null;
    }
    for (const node of [
      this.tapeBus,
      this.stretchGain,
      this.reverbHighpass,
      this.convolver,
      this.wetGain,
      this.dryGain,
      this.masterGain,
      this.analyser,
      this.limiter,
      this.softClipper,
    ]) {
      if (node) {
        try {
          node.disconnect();
        } catch {}
      }
    }
    this.tapeBus = null;
    this.stretchGain = null;
    this.reverbHighpass = null;
    this.convolver = null;
    this.wetGain = null;
    this.dryGain = null;
    this.masterGain = null;
    this.analyser = null;
    this.analyserFrequencyData = null;
    this.analyserTimeData = null;
    this.limiter = null;
    this.softClipper = null;
    this.engineMode = null;
  }

  async _buildLiveGraph() {
    const ctx = this._ensureContext();
    if (ctx.state === "suspended") {
      await ctx.resume();
    }

    const wantStretch = this.pitch !== 0;
    if (
      this.masterGain &&
      ((!wantStretch && this.engineMode === "tape" && this.tapeBus) ||
        (wantStretch && this.engineMode === "stretch" && this.stretchNode))
    ) {
      return;
    }

    this._teardownGraph();

    let stretchNode = null;
    let stretchGain = null;
    let tapeBus = null;

    if (wantStretch) {
      stretchNode = await this._createStretchNode(ctx);
      const channels = await this._prepareStretchChannels(ctx, this.buffer);
      await stretchNode.addBuffers(channels);
      stretchGain = ctx.createGain();
      stretchGain.gain.value = STRETCH_GAIN;
      stretchNode.connect(stretchGain);
    } else {
      tapeBus = ctx.createGain();
    }

    const sourceBus = stretchGain ?? tapeBus;

    // Parallel Dry + Wet Reverb -> Master Bus (0.85)
    const dryGain = ctx.createGain();
    dryGain.gain.value = Math.max(0, 1 - this.reverbMix / 200);

    const reverbHighpass = ctx.createBiquadFilter();
    reverbHighpass.type = "highpass";
    reverbHighpass.frequency.value = REVERB_HIGHPASS_HZ;

    const convolver = ctx.createConvolver();
    convolver.buffer = generateImpulseResponse(ctx, this.roomId, this.decaySeconds);

    const wetGain = ctx.createGain();
    wetGain.gain.value = this.reverbMix / 100;

    const masterGain = ctx.createGain();
    masterGain.gain.value = MASTER_GAIN * this.gain;

    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    analyser.smoothingTimeConstant = 0.65;
    const analyserFrequencyData = new Uint8Array(analyser.frequencyBinCount);
    const analyserTimeData = new Uint8Array(analyser.fftSize);

    const { limiter, softClipper } = createMasterLimiterChain(ctx);

    sourceBus.connect(dryGain).connect(masterGain);
    sourceBus.connect(reverbHighpass).connect(convolver).connect(wetGain).connect(masterGain);
    masterGain.connect(analyser).connect(limiter);
    softClipper.connect(ctx.destination);

    this.engineMode = wantStretch ? "stretch" : "tape";
    this.tapeBus = tapeBus;
    this.stretchNode = stretchNode;
    this.stretchGain = stretchGain;
    this.reverbHighpass = reverbHighpass;
    this.convolver = convolver;
    this.wetGain = wetGain;
    this.dryGain = dryGain;
    this.masterGain = masterGain;
    this.analyser = analyser;
    this.analyserFrequencyData = analyserFrequencyData;
    this.analyserTimeData = analyserTimeData;
    this.limiter = limiter;
    this.softClipper = softClipper;
  }

  _startTapeAt(sampleIndex, fadeSec = FADE_SEC) {
    const ctx = this.ctx;
    if (!ctx || !this.tapeBus || !this.buffer) return;

    const now = ctx.currentTime;
    if (this.tapeSource) {
      const prev = this.tapeSource;
      prev.source.onended = () => {
        prev.source.disconnect();
        prev.gain.disconnect();
      };
      prev.gain.gain.cancelScheduledValues(now);
      prev.gain.gain.setValueAtTime(prev.gain.gain.value, now);
      prev.gain.gain.linearRampToValueAtTime(0, now + fadeSec);
      try {
        prev.source.stop(now + fadeSec + 0.001);
      } catch {
        prev.source.disconnect();
        prev.gain.disconnect();
      }
    }

    const source = ctx.createBufferSource();
    source.buffer = this.buffer;
    source.playbackRate.value = this.speed;

    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0, now);
    gain.gain.linearRampToValueAtTime(1, now + fadeSec);
    source.connect(gain).connect(this.tapeBus);

    const entry = { source, gain };
    this.tapeSource = entry;

    source.onended = () => {
      source.disconnect();
      gain.disconnect();
      if (this.tapeSource === entry) {
        this.tapeSource = null;
        this.currentSample = 0;
        this.status = "ready";
        this._emitState();
        this.onEnded();
      }
    };

    const offsetSec = sampleIndex / this.buffer.sampleRate;
    const durationSec = (this.buffer.length - sampleIndex) / this.buffer.sampleRate;
    source.start(now, offsetSec, durationSec);
  }

  _estimateCurrentSample() {
    if (!this.buffer) return 0;
    if (this.status !== "playing" || !this.ctx) return this.currentSample;
    const elapsed = this.ctx.currentTime - this.anchorCtxTime;
    const est = this.anchorSample + elapsed * this.buffer.sampleRate * this.activeSpeed;
    return Math.max(0, Math.min(this.buffer.length - 1, Math.floor(est)));
  }

  async loadFile(file) {
    this.pause();
    this._teardownGraph();
    this.status = "decoding";
    this.fileName = file.name;
    this._emitState();

    const arrayBuffer = await file.arrayBuffer();
    const ctx = this._ensureContext();
    if (ctx.state === "suspended") {
      await ctx.resume();
    }

    this.buffer = await ctx.decodeAudioData(arrayBuffer);
    this.currentSample = 0;
    this.anchorSample = 0;
    this.status = "ready";
    this._emitState();
  }

  getDuration() {
    return this.buffer ? this.buffer.duration : 0;
  }

  getCurrentTime() {
    if (!this.buffer) return 0;
    const sample = this._estimateCurrentSample();
    if (this.status === "playing" && this.engineMode === "stretch" && sample >= this.buffer.length - 1) {
      this._scheduleStretch(this.stretchNode, { active: false, output: this.ctx.currentTime });
      this.currentSample = 0;
      this.status = "ready";
      this._emitState();
      this.onEnded();
      return 0;
    }
    return sample / this.buffer.sampleRate;
  }

  async play() {
    if (!this.buffer || this.status === "playing") return;

    await this._buildLiveGraph();
    const ctx = this.ctx;
    if (ctx.state === "suspended") {
      await ctx.resume();
    }

    const startSample =
      this.currentSample >= this.buffer.length - 1 ? 0 : Math.max(0, this.currentSample);
    this.currentSample = startSample;
    this.anchorSample = startSample;
    this.anchorCtxTime = ctx.currentTime;
    this.activeSpeed = this.speed;

    if (this.engineMode === "stretch" && this.stretchNode && this.stretchGain) {
      const now = ctx.currentTime;
      const playDuration = (this.buffer.length - startSample) / this.buffer.sampleRate / this.speed;
      const fade = Math.min(FADE_SEC, playDuration / 2);

      this.stretchGain.gain.cancelScheduledValues(now);
      this.stretchGain.gain.setValueAtTime(0, now);
      this.stretchGain.gain.linearRampToValueAtTime(STRETCH_GAIN, now + fade);
      this.stretchGain.gain.setValueAtTime(STRETCH_GAIN, now + playDuration - fade);
      this.stretchGain.gain.linearRampToValueAtTime(0, now + playDuration);

      await this._scheduleStretch(this.stretchNode, {
        active: true,
        input: startSample / this.buffer.sampleRate,
        output: now,
        rate: this.speed,
        semitones: computeCombinedSemitones(this.speed, this.pitch),
      });
    } else {
      this._startTapeAt(startSample);
    }

    this.status = "playing";
    this._emitState();
  }

  pause() {
    if (this.status !== "playing") return;
    this.currentSample = this._estimateCurrentSample();

    if (this.stretchScheduleTimer !== null) {
      clearTimeout(this.stretchScheduleTimer);
      this.stretchScheduleTimer = null;
    }

    if (this.ctx && this.stretchNode && this.stretchGain) {
      const now = this.ctx.currentTime;
      this.stretchGain.gain.cancelScheduledValues(now);
      this.stretchGain.gain.setValueAtTime(this.stretchGain.gain.value, now);
      this.stretchGain.gain.linearRampToValueAtTime(0, now + FADE_SEC);
      const node = this.stretchNode;
      const ctx = this.ctx;
      this.stretchStopTimer = setTimeout(() => {
        this.stretchStopTimer = null;
        if (this.stretchNode === node) {
          this._scheduleStretch(node, { active: false, output: ctx.currentTime });
        }
      }, 10);
    }

    if (this.tapeSource && this.ctx) {
      const { source, gain } = this.tapeSource;
      const now = this.ctx.currentTime;
      source.onended = () => {
        source.disconnect();
        gain.disconnect();
      };
      gain.gain.cancelScheduledValues(now);
      gain.gain.setValueAtTime(gain.gain.value, now);
      gain.gain.linearRampToValueAtTime(0, now + FADE_SEC);
      try {
        source.stop(now + FADE_SEC + 0.001);
      } catch {
        source.disconnect();
        gain.disconnect();
      }
      this.tapeSource = null;
    }

    this.status = "ready";
    this._emitState();
  }

  seek(seconds) {
    if (!this.buffer) return;
    const clampedSec = Math.max(0, Math.min(this.buffer.duration - 0.001, seconds));
    const targetSample = Math.floor(clampedSec * this.buffer.sampleRate);
    this.currentSample = targetSample;
    this.anchorSample = targetSample;

    if (this.status !== "playing" || !this.ctx) {
      this._emitState();
      return;
    }

    const now = this.ctx.currentTime;
    this.anchorCtxTime = now;

    if (this.engineMode === "tape") {
      this._startTapeAt(targetSample);
    } else if (this.engineMode === "stretch" && this.stretchNode && this.stretchGain) {
      this._rescheduleStretchAt(targetSample, now);
    }
    this._emitState();
  }

  _rescheduleStretchAt(sampleIndex, ctxTime) {
    const gainParam = this.stretchGain.gain;
    const endTime =
      ctxTime + FADE_SEC + (this.buffer.length - sampleIndex) / this.buffer.sampleRate / this.speed;

    gainParam.cancelScheduledValues(ctxTime);
    gainParam.setValueAtTime(gainParam.value, ctxTime);
    if (endTime - ctxTime <= 0.023) {
      gainParam.linearRampToValueAtTime(0, Math.max(ctxTime + 0.001, endTime));
    } else {
      gainParam.linearRampToValueAtTime(0, ctxTime + 0.007);
      gainParam.linearRampToValueAtTime(STRETCH_GAIN, ctxTime + 0.015);
      gainParam.setValueAtTime(STRETCH_GAIN, endTime - 0.008);
      gainParam.linearRampToValueAtTime(0, endTime);
    }

    if (this.stretchScheduleTimer !== null) {
      clearTimeout(this.stretchScheduleTimer);
    }
    const node = this.stretchNode;
    this.stretchScheduleTimer = setTimeout(() => {
      this.stretchScheduleTimer = null;
      if (!this.ctx || this.stretchNode !== node || this.status !== "playing") return;
      const elapsed = this.ctx.currentTime - ctxTime;
      const updatedSample = Math.min(
        this.buffer.length - 1,
        sampleIndex + elapsed * this.buffer.sampleRate * this.speed
      );
      this._scheduleStretch(node, {
        active: true,
        input: updatedSample / this.buffer.sampleRate,
        output: this.ctx.currentTime,
        rate: this.speed,
        semitones: computeCombinedSemitones(this.speed, this.pitch),
      });
    }, 8);
  }

  setSpeed(newSpeed) {
    const clamped = Math.max(0.5, Math.min(2.0, newSpeed));
    if (this.status === "playing" && this.ctx && this.buffer) {
      const now = this.ctx.currentTime;
      this.anchorSample = this._estimateCurrentSample();
      this.anchorCtxTime = now;
      this.currentSample = this.anchorSample;
    }
    this.speed = clamped;
    this.activeSpeed = clamped;

    if (this.status === "playing" && this.ctx) {
      if (this.engineMode === "tape" && this.tapeSource) {
        this.tapeSource.source.playbackRate.setTargetAtTime(clamped, this.ctx.currentTime, 0.012);
      } else if (this.engineMode === "stretch" && this.stretchNode) {
        this._rescheduleStretchAt(this.anchorSample, this.ctx.currentTime);
      }
    }
  }

  async setPitch(newPitch) {
    const clamped = Math.max(-12, Math.min(12, newPitch));
    const prevPitch = this.pitch;
    this.pitch = clamped;

    if (this.status !== "playing" || !this.ctx || !this.buffer) return;

    const targetMode = clamped === 0 ? "tape" : "stretch";
    if (this.engineMode === targetMode) {
      if (targetMode === "stretch" && prevPitch !== clamped && this.stretchNode) {
        const now = this.ctx.currentTime;
        const sample = this._estimateCurrentSample();
        this.anchorSample = sample;
        this.anchorCtxTime = now;
        this._rescheduleStretchAt(sample, now);
      }
      return;
    }

    // Live crossfade between "tape" and "stretch" (30 ms)
    if (this.transitioningTo === targetMode) return;
    this.transitioningTo = targetMode;

    try {
      const ctx = this.ctx;
      const sample = this._estimateCurrentSample();

      if (targetMode === "tape") {
        const oldStretch = this.stretchNode;
        const oldGain = this.stretchGain;
        const tapeBus = ctx.createGain();
        tapeBus.connect(this.dryGain);
        tapeBus.connect(this.reverbHighpass);

        this.tapeBus = tapeBus;
        this.engineMode = "tape";
        this._startTapeAt(sample, CROSSFADE_SEC);

        const now = ctx.currentTime;
        oldGain.gain.cancelScheduledValues(now);
        oldGain.gain.setValueAtTime(oldGain.gain.value, now);
        oldGain.gain.linearRampToValueAtTime(0, now + CROSSFADE_SEC);

        this.stretchNode = null;
        this.stretchGain = null;
        this.anchorSample = sample;
        this.anchorCtxTime = now;

        setTimeout(() => {
          oldGain.disconnect();
          this._disposeStretchNode(oldStretch, ctx);
        }, (CROSSFADE_SEC + 0.005) * 1000);
      } else {
        const stretchNode = await this._createStretchNode(ctx);
        const channels = await this._prepareStretchChannels(ctx, this.buffer);
        await stretchNode.addBuffers(channels);
        if (this.status !== "playing" || this.pitch === 0) {
          this._disposeStretchNode(stretchNode, ctx);
          return;
        }

        const now = ctx.currentTime;
        const curSample = this._estimateCurrentSample();
        const remSec = (this.buffer.length - curSample) / this.buffer.sampleRate / this.speed;
        const fadeIn = Math.min(CROSSFADE_SEC, remSec / 2);
        const fadeOut = Math.min(FADE_SEC, remSec / 2);

        const stretchGain = ctx.createGain();
        stretchGain.gain.setValueAtTime(0, now);
        stretchGain.gain.linearRampToValueAtTime(STRETCH_GAIN, now + fadeIn);
        stretchGain.gain.setValueAtTime(STRETCH_GAIN, now + remSec - fadeOut);
        stretchGain.gain.linearRampToValueAtTime(0, now + remSec);

        stretchNode.connect(stretchGain);
        stretchGain.connect(this.dryGain);
        stretchGain.connect(this.reverbHighpass);

        await this._scheduleStretch(stretchNode, {
          active: true,
          input: curSample / this.buffer.sampleRate,
          output: now,
          rate: this.speed,
          semitones: computeCombinedSemitones(this.speed, this.pitch),
        });

        if (this.tapeSource) {
          const oldTape = this.tapeSource;
          const oldBus = this.tapeBus;
          oldTape.gain.gain.cancelScheduledValues(now);
          oldTape.gain.gain.setValueAtTime(oldTape.gain.gain.value, now);
          oldTape.gain.gain.linearRampToValueAtTime(0, now + fadeIn);
          oldTape.source.onended = () => {
            oldTape.source.disconnect();
            oldTape.gain.disconnect();
            oldBus?.disconnect();
          };
          try {
            oldTape.source.stop(now + fadeIn + 0.001);
          } catch {}
          this.tapeSource = null;
          this.tapeBus = null;
        }

        this.stretchNode = stretchNode;
        this.stretchGain = stretchGain;
        this.engineMode = "stretch";
        this.anchorSample = curSample;
        this.anchorCtxTime = now;
      }
    } finally {
      this.transitioningTo = null;
    }
  }

  setRoomPreset(roomId, syncDecay = true) {
    this.roomId = roomId;
    if (syncDecay && ROOM_PRESETS[roomId]) {
      this.decaySeconds = ROOM_PRESETS[roomId].lengthSec;
    }
    if (this.convolver && this.ctx) {
      this.convolver.buffer = generateImpulseResponse(this.ctx, this.roomId, this.decaySeconds);
    }
  }

  setDecaySeconds(seconds) {
    this.decaySeconds = Math.max(0.5, Math.min(20, seconds));
    if (this.convolver && this.ctx) {
      this.convolver.buffer = generateImpulseResponse(this.ctx, this.roomId, this.decaySeconds);
    }
  }

  setReverbMix(mixPercent) {
    this.reverbMix = Math.max(0, Math.min(100, mixPercent));
    if (this.ctx && this.wetGain && this.dryGain) {
      const now = this.ctx.currentTime;
      this.wetGain.gain.setTargetAtTime(this.reverbMix / 100, now, 0.05);
      this.dryGain.gain.setTargetAtTime(Math.max(0, 1 - this.reverbMix / 200), now, 0.05);
    }
  }

  /**
   * Sets output gain (0 = mute, 100 = default, values above 100 add up to 12 dB per 100 points).
   * Applied smoothly on top of MASTER_GAIN during live playback and used on WAV export.
   * @param {number} percent
   */
  setGain(percent) {
    const numericPercent = Number(percent);
    const clampedPercent = Math.max(
      0,
      Math.min(300, Number.isFinite(numericPercent) ? numericPercent : 100)
    );
    this.gain =
      clampedPercent <= 100
        ? clampedPercent / 100
        : 10 ** (((clampedPercent - 100) / 100) * (12 / 20));
    if (this.ctx && this.masterGain) {
      this.masterGain.gain.setTargetAtTime(MASTER_GAIN * this.gain, this.ctx.currentTime, 0.02);
    }
  }

  getVisualizerData() {
    if (!this.analyser || !this.analyserFrequencyData || !this.analyserTimeData) {
      return null;
    }

    this.analyser.getByteFrequencyData(this.analyserFrequencyData);
    this.analyser.getByteTimeDomainData(this.analyserTimeData);

    let bassTotal = 0;
    const bassEnd = Math.min(12, this.analyserFrequencyData.length);
    for (let i = 1; i < bassEnd; i++) {
      bassTotal += this.analyserFrequencyData[i] / 255;
    }

    let levelSquares = 0;
    for (const sample of this.analyserTimeData) {
      const normalized = (sample - 128) / 128;
      levelSquares += normalized * normalized;
    }

    return {
      level: Math.sqrt(levelSquares / this.analyserTimeData.length),
      bass: bassTotal / Math.max(1, bassEnd - 1),
    };
  }

  /**
   * Renders the full processed audio (including reverb tail) offline and encodes to 16-bit WAV.
   * @returns {Promise<{ blob: Blob, filename: string }>}
   */
  async exportWav() {
    if (!this.buffer) {
      throw new Error("No audio loaded");
    }
    this.pause();
    this.status = "rendering";
    this._emitState();

    try {
      const sampleRate = this.buffer.sampleRate;
      const drySeconds = this.buffer.length / sampleRate / this.speed;
      const tailSeconds =
        this.reverbTailEnabled && this.reverbMix > 0 ? Math.max(0, this.decaySeconds) : 0;
      const outputFrames = Math.ceil(sampleRate * (drySeconds + tailSeconds + EXPORT_PADDING_SEC));

      const offline = new OfflineAudioContext(2, outputFrames, sampleRate);

      let sourceNode = null;
      let sourceBus = null;

      if (this.pitch === 0) {
        sourceNode = offline.createBufferSource();
        sourceNode.buffer = this.buffer;
        sourceNode.playbackRate.value = this.speed;
        sourceBus = sourceNode;
      } else {
        const channels = [];
        for (let ch = 0; ch < this.buffer.numberOfChannels; ch++) {
          channels.push(this.buffer.getChannelData(ch));
        }
        const stretch = await this._createStretchNode(offline);
        await stretch.addBuffers(channels);

        const stretchGain = offline.createGain();
        stretchGain.gain.setValueAtTime(0, 0);
        stretchGain.gain.linearRampToValueAtTime(STRETCH_GAIN, FADE_SEC);
        stretchGain.gain.setValueAtTime(STRETCH_GAIN, drySeconds - FADE_SEC);
        stretchGain.gain.linearRampToValueAtTime(0, drySeconds);

        stretch.connect(stretchGain);
        sourceBus = stretchGain;

        await this._scheduleStretch(stretch, {
          active: true,
          input: 0,
          output: 0,
          rate: this.speed,
          semitones: computeCombinedSemitones(this.speed, this.pitch),
        });
      }

      const dryGain = offline.createGain();
      dryGain.gain.value = Math.max(0, 1 - this.reverbMix / 200);

      const reverbHighpass = offline.createBiquadFilter();
      reverbHighpass.type = "highpass";
      reverbHighpass.frequency.value = REVERB_HIGHPASS_HZ;

      const convolver = offline.createConvolver();
      convolver.buffer = generateImpulseResponse(offline, this.roomId, this.decaySeconds);

      const wetGain = offline.createGain();
      wetGain.gain.value = this.reverbMix / 100;

      const masterGain = offline.createGain();
      masterGain.gain.value = MASTER_GAIN * this.gain;

      const { limiter, softClipper } = createMasterLimiterChain(offline);

      sourceBus.connect(dryGain).connect(masterGain);
      sourceBus.connect(reverbHighpass).connect(convolver).connect(wetGain).connect(masterGain);
      masterGain.connect(limiter);
      softClipper.connect(offline.destination);

      if (sourceNode) {
        sourceNode.start(0);
      }

      const rendered = await offline.startRendering();
      normalizeBufferPeak(rendered, 0.98);

      // 10 ms linear fade-out at the tail end
      const fadeSamples = Math.min(Math.round(rendered.sampleRate * 0.01), rendered.length);
      for (let ch = 0; ch < rendered.numberOfChannels; ch++) {
        const data = rendered.getChannelData(ch);
        for (let i = 0; i < fadeSamples; i++) {
          data[data.length - fadeSamples + i] *=
            (fadeSamples - 1 - i) / Math.max(1, fadeSamples - 1);
        }
      }

      const blob = encodeAudioBufferToWav(rendered);
      const baseName = this.fileName.replace(/\.[^.]+$/, "") || "audio";
      const speedPct = Math.round(this.speed * 100);
      const filename =
        this.pitch === 0
          ? `${baseName} (tape ${speedPct}%).wav`
          : `${baseName} (speed ${speedPct}% ${this.pitch >= 0 ? "+" : ""}${this.pitch.toFixed(1)}st).wav`;

      return { blob, filename };
    } finally {
      this.status = this.buffer ? "ready" : "idle";
      this._emitState();
    }
  }

  dispose() {
    this.pause();
    this._teardownGraph();
    if (this.ctx) {
      this.ctx.close().catch(() => {});
      this.ctx = null;
    }
  }
}
