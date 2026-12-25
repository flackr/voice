import type { VadMode } from './lobby-types.ts';
import { clamp } from './settings.ts';

import { acquireAudioInputStream, type AcquiredAudioInput } from './audio-input.ts';

export interface VadSampleResult {
  rms: number;
  peak: number;
  gateOpen: boolean;
  effectiveThreshold: number;
  noiseFloor: number;
}

/**
 * Pure RMS & voice-activity gate evaluator matching Lobby's VoiceChat VAD logic
 * (both adaptive Auto-VAD and Manual threshold modes) plus decaying peak hold
 * for accurate threshold visualization in Settings.
 */
export class VadGateEvaluator {
  #mode: VadMode;
  #threshold: number;
  #holdMs: number;
  #peakDecayPerMs: number;
  #gateOpen: boolean = false;
  #lastAboveMs: number = -Infinity;
  #peak: number = 0;
  #lastSampleMs: number | null = null;

  // Adaptive auto-VAD state (mirrors Lobby AdaptiveVadTracker)
  #adaptiveInit: boolean = false;
  #noiseFloor: number = 0.002;
  #openMinRms: number = 0.002;
  #onsetStartMs: number | null = null;
  #continuousOpenMs: number = 0;

  constructor(options?: {
    mode?: VadMode;
    threshold?: number;
    holdMs?: number;
    peakDecayPerMs?: number;
  }) {
    this.#mode =
      options?.mode ?? (options?.threshold !== undefined ? 'manual' : 'auto');
    this.#threshold = clamp(options?.threshold ?? 0.025, 0, 1);
    this.#holdMs = Math.max(0, options?.holdMs ?? 300);
    this.#peakDecayPerMs = Math.max(0, options?.peakDecayPerMs ?? 0.00018);
  }

  get mode(): VadMode {
    return this.#mode;
  }

  get noiseFloor(): number {
    return this.#noiseFloor;
  }

  get openThreshold(): number {
    return clamp(this.#noiseFloor * 2.4 + 0.0025, 0.0035, 0.18);
  }

  get closeThreshold(): number {
    const open = this.openThreshold;
    return clamp(this.#noiseFloor * 1.65 + 0.0012, 0.0035 * 0.55, open * 0.82);
  }

  get effectiveThreshold(): number {
    return this.#mode === 'auto' ? this.openThreshold : this.#threshold;
  }

  setConfig(config: {
    mode?: VadMode;
    threshold?: number;
    holdMs?: number;
  }): void {
    if (config.mode !== undefined) {
      if (this.#mode !== config.mode) {
        this.#mode = config.mode;
        if (config.mode === 'auto') {
          this.#resetAdaptive();
        }
      }
    }
    if (config.threshold !== undefined) {
      this.#threshold = clamp(config.threshold, 0, 1);
    }
    if (config.holdMs !== undefined) {
      this.#holdMs = Math.max(0, config.holdMs);
    }
  }

  #resetAdaptive(): void {
    this.#adaptiveInit = false;
    this.#noiseFloor = 0.002;
    this.#openMinRms = 0.002;
    this.#onsetStartMs = null;
    this.#continuousOpenMs = 0;
  }

  reset(): void {
    this.#gateOpen = false;
    this.#lastAboveMs = -Infinity;
    this.#peak = 0;
    this.#lastSampleMs = null;
    this.#resetAdaptive();
  }

  evaluate(rms: number, nowMs: number): VadSampleResult {
    const level = clamp(rms, 0, 1);
    const dt =
      this.#lastSampleMs === null ? 0 : Math.max(0, nowMs - this.#lastSampleMs);
    const adaptiveDt = clamp(dt, 0, 1000);
    this.#lastSampleMs = nowMs;

    if (level >= this.#peak) {
      this.#peak = level;
    } else {
      this.#peak = Math.max(level, this.#peak - dt * this.#peakDecayPerMs);
    }

    if (this.#mode === 'auto') {
      if (!this.#adaptiveInit) {
        this.#adaptiveInit = true;
        this.#noiseFloor = clamp(level, 0.0005, 0.025);
        this.#openMinRms = level;
      }

      const openThreshold = this.openThreshold;
      if (!this.#gateOpen) {
        if (level >= openThreshold) {
          if (level >= openThreshold * 2.5) {
            this.#gateOpen = true;
            this.#lastAboveMs = nowMs;
            this.#continuousOpenMs = 0;
            this.#openMinRms = level;
            this.#onsetStartMs = null;
          } else {
            if (this.#onsetStartMs === null) {
              this.#onsetStartMs = nowMs;
            }
            if (nowMs - this.#onsetStartMs >= 45) {
              this.#gateOpen = true;
              this.#lastAboveMs = nowMs;
              this.#continuousOpenMs = 0;
              this.#openMinRms = level;
              this.#onsetStartMs = null;
            }
          }
        } else {
          this.#onsetStartMs = null;
          if (adaptiveDt > 0) {
            const tau = level < this.#noiseFloor ? 250 : 1200;
            const alpha = 1 - Math.exp(-adaptiveDt / tau);
            this.#noiseFloor = clamp(
              this.#noiseFloor + (level - this.#noiseFloor) * alpha,
              0.0005,
              0.12
            );
          }
        }
      } else {
        this.#continuousOpenMs += adaptiveDt;
        if (adaptiveDt > 0 && level < this.#noiseFloor) {
          const alphaDown = 1 - Math.exp(-adaptiveDt / 250);
          this.#noiseFloor += (level - this.#noiseFloor) * alphaDown;
        }
        if (level < this.#openMinRms) {
          this.#openMinRms = level;
        } else if (adaptiveDt > 0) {
          const alphaMin = 1 - Math.exp(-adaptiveDt / 1500);
          this.#openMinRms += (level - this.#openMinRms) * alphaMin;
        }
        if (
          adaptiveDt > 0 &&
          this.#continuousOpenMs >= 3000 &&
          this.#openMinRms > this.#noiseFloor
        ) {
          const alphaStuck = 1 - Math.exp(-adaptiveDt / 1800);
          this.#noiseFloor +=
            (this.#openMinRms - this.#noiseFloor) * alphaStuck;
        }
        this.#noiseFloor = clamp(this.#noiseFloor, 0.0005, 0.12);

        const closeThreshold = this.closeThreshold;
        if (level >= closeThreshold) {
          this.#lastAboveMs = nowMs;
        } else if (nowMs - this.#lastAboveMs >= this.#holdMs) {
          this.#gateOpen = false;
          this.#continuousOpenMs = 0;
          this.#onsetStartMs = null;
        }
      }
    } else {
      if (level >= this.#threshold) {
        this.#lastAboveMs = nowMs;
        this.#gateOpen = true;
      } else if (this.#gateOpen && nowMs - this.#lastAboveMs >= this.#holdMs) {
        this.#gateOpen = false;
      }
    }

    return {
      rms: level,
      peak: this.#peak,
      gateOpen: this.#gateOpen,
      effectiveThreshold: this.effectiveThreshold,
      noiseFloor: this.#noiseFloor,
    };
  }
}

export function computeRms(samples: ArrayLike<number>): number {
  if (samples.length === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < samples.length; i++) {
    const v = samples[i];
    sumSq += v * v;
  }
  return Math.sqrt(sumSq / samples.length);
}

export interface SelfTestAudioConstraints {
  echoCancellation: boolean;
  noiseSuppression: boolean;
  autoGainControl: boolean;
  deviceId?: string;
}

export interface MicSelfTestOptions {
  vadMode?: VadMode;
  threshold: number;
  holdMs: number;
  loopback: boolean;
  masterVolume: number;
  outputDeviceId?: string;
  audioConstraints: SelfTestAudioConstraints;
  onSample: (result: VadSampleResult) => void;
  onStop?: () => void;
}

/**
 * Interactive microphone self-test harness for Settings.
 * Captures local mic audio, measures real-time RMS level and VAD gate state,
 * and optionally loops back gated audio so the user can hear exactly what
 * peers will hear at the chosen threshold.
 */
export class MicSelfTest {
  #running: boolean = false;
  #loopback: boolean = false;
  #masterVolume: number = 1;
  #evaluator: VadGateEvaluator = new VadGateEvaluator();
  #stream: MediaStream | null = null;
  #audioContext: AudioContext | null = null;
  #source: MediaStreamAudioSourceNode | null = null;
  #analyserFilter: BiquadFilterNode | null = null;
  #analyser: AnalyserNode | null = null;
  #loopbackGain: GainNode | null = null;
  #samples: Float32Array<ArrayBuffer> = new Float32Array(256);
  #rafId: number | null = null;
  #onSample: ((result: VadSampleResult) => void) | null = null;
  #onStop: (() => void) | null = null;
  #activeInputLabel: string = '';
  #activeInputDeviceId: string = '';
  #fellBackToDefault: boolean = false;
  #deviceMismatch: boolean = false;

  get running(): boolean {
    return this.#running;
  }

  get loopback(): boolean {
    return this.#loopback;
  }

  get activeInputLabel(): string {
    return this.#activeInputLabel;
  }

  get activeInputDeviceId(): string {
    return this.#activeInputDeviceId;
  }

  get fellBackToDefault(): boolean {
    return this.#fellBackToDefault;
  }

  get deviceMismatch(): boolean {
    return this.#deviceMismatch;
  }

  async start(options: MicSelfTestOptions): Promise<AcquiredAudioInput> {
    this.stop();

    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices ||
      typeof navigator.mediaDevices.getUserMedia !== 'function'
    ) {
      throw new Error('Microphone access is unavailable in this browser.');
    }

    const AudioCtx =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext })
        .webkitAudioContext;
    if (!AudioCtx) {
      throw new Error('Web Audio API is unavailable in this browser.');
    }

    // Create & resume AudioContext synchronously inside the user click gesture.
    const audioContext = new AudioCtx() as AudioContext & {
      setSinkId?: (sinkId: string) => Promise<void>;
    };
    const resumePromise =
      audioContext.state === 'suspended'
        ? audioContext.resume().catch(() => {})
        : Promise.resolve();
    if (options.outputDeviceId && typeof audioContext.setSinkId === 'function') {
      void audioContext.setSinkId(options.outputDeviceId).catch(() => {});
    }

    let acquired: AcquiredAudioInput;
    try {
      acquired = await acquireAudioInputStream({
        deviceId: options.audioConstraints.deviceId,
        echoCancellation: options.audioConstraints.echoCancellation,
        noiseSuppression: options.audioConstraints.noiseSuppression,
        autoGainControl: options.audioConstraints.autoGainControl,
      });
    } catch (err) {
      void audioContext.close();
      throw err;
    }
    const stream = acquired.stream;
    this.#activeInputLabel = acquired.activeLabel;
    this.#activeInputDeviceId = acquired.activeDeviceId;
    this.#fellBackToDefault = acquired.fellBackToDefault;
    this.#deviceMismatch = acquired.deviceMismatch;

    await resumePromise;

    const source = audioContext.createMediaStreamSource(stream);
    const analyser = audioContext.createAnalyser();
    analyser.fftSize = 512;
    analyser.smoothingTimeConstant = 0.25;

    let analyserFilter: BiquadFilterNode | null = null;
    if (typeof audioContext.createBiquadFilter === 'function') {
      // Speech-band bandpass (~350 Hz - 3400 Hz) feeds the VAD analyser ONLY so
      // low-frequency fan/desk rumble and hiss don't bias the meter while
      // loopback playback stays full-bandwidth and natural.
      analyserFilter = audioContext.createBiquadFilter();
      analyserFilter.type = 'bandpass';
      analyserFilter.frequency.value = 1100;
      analyserFilter.Q.value = 0.65;
      source.connect(analyserFilter);
      analyserFilter.connect(analyser);
    } else {
      source.connect(analyser);
    }

    const loopbackGain = audioContext.createGain();
    loopbackGain.gain.value = 0;

    source.connect(loopbackGain);
    loopbackGain.connect(audioContext.destination);

    this.#audioContext = audioContext;
    this.#stream = stream;
    this.#source = source;
    this.#analyserFilter = analyserFilter;
    this.#analyser = analyser;
    this.#loopbackGain = loopbackGain;
    this.#samples = new Float32Array(analyser.fftSize);
    this.#loopback = options.loopback;
    this.#masterVolume = clamp(options.masterVolume, 0, 2);
    this.#onSample = options.onSample;
    this.#onStop = options.onStop ?? null;
    this.#evaluator.reset();
    this.#evaluator.setConfig({
      mode: options.vadMode ?? 'auto',
      threshold: options.threshold,
      holdMs: options.holdMs,
    });
    this.#running = true;

    const tick = () => {
      if (!this.#running || !this.#analyser) return;
      this.#analyser.getFloatTimeDomainData(this.#samples);
      const rms = computeRms(this.#samples);
      const result = this.#evaluator.evaluate(rms, performance.now());

      if (this.#loopbackGain && this.#audioContext) {
        const targetGain =
          this.#loopback && result.gateOpen
            ? clamp(this.#masterVolume, 0, 1.5)
            : 0;
        this.#loopbackGain.gain.setTargetAtTime(
          targetGain,
          this.#audioContext.currentTime,
          0.015
        );
      }

      this.#onSample?.(result);
      this.#rafId = requestAnimationFrame(tick);
    };

    this.#rafId = requestAnimationFrame(tick);
    return acquired;
  }

  updateConfig(config: {
    vadMode?: VadMode;
    threshold?: number;
    holdMs?: number;
    loopback?: boolean;
    masterVolume?: number;
    outputDeviceId?: string;
  }): void {
    this.#evaluator.setConfig({
      mode: config.vadMode,
      threshold: config.threshold,
      holdMs: config.holdMs,
    });
    if (config.loopback !== undefined) {
      this.#loopback = config.loopback;
      if (!this.#loopback && this.#loopbackGain && this.#audioContext) {
        this.#loopbackGain.gain.setTargetAtTime(
          0,
          this.#audioContext.currentTime,
          0.01
        );
      }
    }
    if (config.masterVolume !== undefined) {
      this.#masterVolume = clamp(config.masterVolume, 0, 2);
    }
    if (config.outputDeviceId !== undefined && this.#audioContext) {
      const ctx = this.#audioContext as AudioContext & {
        setSinkId?: (sinkId: string) => Promise<void>;
      };
      if (typeof ctx.setSinkId === 'function') {
        void ctx.setSinkId(config.outputDeviceId).catch(() => {});
      }
    }
  }

  stop(): void {
    if (!this.#running && !this.#stream && !this.#audioContext) {
      return;
    }
    this.#running = false;
    if (this.#rafId !== null) {
      cancelAnimationFrame(this.#rafId);
      this.#rafId = null;
    }
    try {
      this.#source?.disconnect();
    } catch {
      // Ignore disconnect errors.
    }
    try {
      this.#analyserFilter?.disconnect();
    } catch {
      // Ignore disconnect errors.
    }
    try {
      this.#loopbackGain?.disconnect();
    } catch {
      // Ignore disconnect errors.
    }
    if (this.#stream) {
      for (const track of this.#stream.getTracks()) {
        track.stop();
      }
    }
    if (this.#audioContext) {
      void this.#audioContext.close().catch(() => {});
    }
    this.#stream = null;
    this.#audioContext = null;
    this.#source = null;
    this.#analyserFilter = null;
    this.#analyser = null;
    this.#loopbackGain = null;
    this.#activeInputLabel = '';
    this.#activeInputDeviceId = '';
    this.#fellBackToDefault = false;
    this.#deviceMismatch = false;
    this.#evaluator.reset();
    const onStop = this.#onStop;
    this.#onSample = null;
    this.#onStop = null;
    onStop?.();
  }
}
