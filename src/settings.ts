import type { VadMode, VoiceTransmissionMode } from './lobby-types.ts';

export type CreatableRoomVisibility = 'friends' | 'private';

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface StoredPeerAudio {
  volume: number; // 0..2 (1 = 100%)
  muted: boolean;
}

export type ThemePreference = 'system' | 'dark' | 'light';
export type LayoutMode = 'tiled' | 'spotlight';

export interface VoiceAppSettings {
  theme: ThemePreference;
  layoutMode: LayoutMode;
  mode: VoiceTransmissionMode;
  vadMode: VadMode;
  vadThreshold: number; // RMS 0.001..0.35
  vadHoldMs: number; // 50..1200
  pttKey: string; // KeyboardEvent.code, e.g. 'Space'
  masterVolume: number; // 0..2
  muted: boolean;
  echoCancellation: boolean;
  noiseSuppression: boolean;
  autoGainControl: boolean;
  audioInputId: string;
  audioOutputId: string;
  videoInputId: string;
  defaultVisibility: CreatableRoomVisibility;
  peerAudio: Record<string, StoredPeerAudio>;
}

export const SETTINGS_STORAGE_KEY = 'lobby-voice:settings:v1';

export const DEFAULT_SETTINGS: VoiceAppSettings = {
  theme: 'system',
  layoutMode: 'tiled',
  mode: 'voice-activity',
  vadMode: 'auto',
  vadThreshold: 0.010,
  vadHoldMs: 300,
  pttKey: 'Space',
  masterVolume: 1,
  muted: false,
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
  audioInputId: '',
  audioOutputId: '',
  videoInputId: '',
  defaultVisibility: 'friends',
  peerAudio: {},
};

const VALID_THEMES: readonly ThemePreference[] = ['system', 'dark', 'light'];
const VALID_LAYOUTS: readonly LayoutMode[] = ['tiled', 'spotlight'];
const VALID_VAD_MODES: readonly VadMode[] = ['auto', 'manual'];

const VALID_MODES: readonly VoiceTransmissionMode[] = [
  'voice-activity',
  'push-to-talk',
  'open',
];

const VALID_VISIBILITIES: readonly CreatableRoomVisibility[] = [
  'friends',
  'private',
];

export const METER_MAX_RMS = 0.35;
const METER_GAMMA = 0.45;

export function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

/**
 * Perceptual curve mapping RMS (0..METER_MAX_RMS) to a 0..100 meter percentage
 * so quiet speech and room noise floor have fine resolution for tuning VAD.
 */
export function rmsToMeterPercent(rms: number): number {
  const norm = clamp(rms / METER_MAX_RMS, 0, 1);
  return Math.pow(norm, METER_GAMMA) * 100;
}

/**
 * Inverse of rmsToMeterPercent: maps a 0..100 slider position back to an RMS threshold.
 */
export function meterPercentToRms(percent: number): number {
  const norm = clamp(percent / 100, 0, 1);
  const rms = Math.pow(norm, 1 / METER_GAMMA) * METER_MAX_RMS;
  return Math.round(clamp(rms, 0.001, METER_MAX_RMS) * 10000) / 10000;
}

export function getPeerStorageKey(peer: {
  userId?: number;
  username?: string;
  clientId: string;
}): string {
  if (typeof peer.userId === 'number' && Number.isFinite(peer.userId)) {
    return `u:${peer.userId}`;
  }
  if (peer.username && peer.username.trim().length > 0) {
    return `n:${peer.username.trim().toLowerCase()}`;
  }
  return `c:${peer.clientId}`;
}

export function formatKeyCode(code: string): string {
  if (!code) return 'Space';
  if (code === 'Space') return 'Space';
  if (code.startsWith('Key') && code.length === 4) return code.slice(3);
  if (code.startsWith('Digit') && code.length === 6) return code.slice(5);
  if (code === 'ShiftLeft') return 'Left Shift';
  if (code === 'ShiftRight') return 'Right Shift';
  if (code === 'ControlLeft') return 'Left Ctrl';
  if (code === 'ControlRight') return 'Right Ctrl';
  if (code === 'AltLeft') return 'Left Alt';
  if (code === 'AltRight') return 'Right Alt';
  if (code === 'Backquote') return '`';
  return code;
}

export function sanitizeSettings(raw: unknown): VoiceAppSettings {
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_SETTINGS, peerAudio: {} };
  }
  const obj = raw as Record<string, unknown>;
  const theme = VALID_THEMES.includes(obj.theme as ThemePreference)
    ? (obj.theme as ThemePreference)
    : DEFAULT_SETTINGS.theme;
  const layoutMode = VALID_LAYOUTS.includes(obj.layoutMode as LayoutMode)
    ? (obj.layoutMode as LayoutMode)
    : DEFAULT_SETTINGS.layoutMode;
  const mode = VALID_MODES.includes(obj.mode as VoiceTransmissionMode)
    ? (obj.mode as VoiceTransmissionMode)
    : DEFAULT_SETTINGS.mode;
  const vadMode = VALID_VAD_MODES.includes(obj.vadMode as VadMode)
    ? (obj.vadMode as VadMode)
    : DEFAULT_SETTINGS.vadMode;
  const defaultVisibility = VALID_VISIBILITIES.includes(
    obj.defaultVisibility as CreatableRoomVisibility
  )
    ? (obj.defaultVisibility as CreatableRoomVisibility)
    : DEFAULT_SETTINGS.defaultVisibility;

  const peerAudio: Record<string, StoredPeerAudio> = {};
  if (obj.peerAudio && typeof obj.peerAudio === 'object') {
    for (const [key, val] of Object.entries(
      obj.peerAudio as Record<string, unknown>
    )) {
      if (!val || typeof val !== 'object') continue;
      const entry = val as Record<string, unknown>;
      const volume =
        typeof entry.volume === 'number' && Number.isFinite(entry.volume)
          ? clamp(entry.volume, 0, 2)
          : 1;
      const muted = Boolean(entry.muted);
      if (volume !== 1 || muted) {
        peerAudio[key] = { volume, muted };
      }
    }
  }

  return {
    theme,
    layoutMode,
    mode,
    vadMode,
    vadThreshold:
      typeof obj.vadThreshold === 'number' && Number.isFinite(obj.vadThreshold)
        ? clamp(obj.vadThreshold, 0.001, METER_MAX_RMS)
        : DEFAULT_SETTINGS.vadThreshold,
    vadHoldMs:
      typeof obj.vadHoldMs === 'number' && Number.isFinite(obj.vadHoldMs)
        ? Math.round(clamp(obj.vadHoldMs, 50, 1200))
        : DEFAULT_SETTINGS.vadHoldMs,
    pttKey:
      typeof obj.pttKey === 'string' && obj.pttKey.trim().length > 0
        ? obj.pttKey.trim()
        : DEFAULT_SETTINGS.pttKey,
    masterVolume:
      typeof obj.masterVolume === 'number' && Number.isFinite(obj.masterVolume)
        ? clamp(obj.masterVolume, 0, 2)
        : DEFAULT_SETTINGS.masterVolume,
    muted: Boolean(obj.muted),
    echoCancellation:
      typeof obj.echoCancellation === 'boolean'
        ? obj.echoCancellation
        : DEFAULT_SETTINGS.echoCancellation,
    noiseSuppression:
      typeof obj.noiseSuppression === 'boolean'
        ? obj.noiseSuppression
        : DEFAULT_SETTINGS.noiseSuppression,
    autoGainControl:
      typeof obj.autoGainControl === 'boolean'
        ? obj.autoGainControl
        : DEFAULT_SETTINGS.autoGainControl,
    audioInputId:
      typeof obj.audioInputId === 'string' ? obj.audioInputId : '',
    audioOutputId:
      typeof obj.audioOutputId === 'string' ? obj.audioOutputId : '',
    videoInputId:
      typeof obj.videoInputId === 'string' ? obj.videoInputId : '',
    defaultVisibility,
    peerAudio,
  };
}

export class SettingsStore {
  #storage: StorageLike | null;
  #storageKey: string;
  #settings: VoiceAppSettings;
  #listeners: Set<(settings: VoiceAppSettings) => void> = new Set();

  constructor(
    storage?: StorageLike | null,
    storageKey: string = SETTINGS_STORAGE_KEY
  ) {
    this.#storage =
      storage !== undefined
        ? storage
        : typeof localStorage !== 'undefined'
          ? localStorage
          : null;
    this.#storageKey = storageKey;
    this.#settings = this.#load();
  }

  #load(): VoiceAppSettings {
    if (!this.#storage) {
      return { ...DEFAULT_SETTINGS, peerAudio: {} };
    }
    try {
      const raw = this.#storage.getItem(this.#storageKey);
      if (!raw) return { ...DEFAULT_SETTINGS, peerAudio: {} };
      return sanitizeSettings(JSON.parse(raw));
    } catch {
      return { ...DEFAULT_SETTINGS, peerAudio: {} };
    }
  }

  #persist(): void {
    if (!this.#storage) return;
    try {
      this.#storage.setItem(this.#storageKey, JSON.stringify(this.#settings));
    } catch {
      // Ignore private browsing / storage quota errors.
    }
  }

  #emit(): void {
    const snapshot = this.get();
    for (const listener of this.#listeners) {
      listener(snapshot);
    }
  }

  get(): VoiceAppSettings {
    return {
      ...this.#settings,
      peerAudio: { ...this.#settings.peerAudio },
    };
  }

  update(patch: Partial<Omit<VoiceAppSettings, 'peerAudio'>>): VoiceAppSettings {
    this.#settings = sanitizeSettings({
      ...this.#settings,
      ...patch,
      peerAudio: this.#settings.peerAudio,
    });
    this.#persist();
    this.#emit();
    return this.get();
  }

  getPeerAudio(peerKey: string): StoredPeerAudio {
    const existing = this.#settings.peerAudio[peerKey];
    return existing ? { ...existing } : { volume: 1, muted: false };
  }

  setPeerAudio(
    peerKey: string,
    patch: Partial<StoredPeerAudio>
  ): StoredPeerAudio {
    const current = this.getPeerAudio(peerKey);
    const next: StoredPeerAudio = {
      volume:
        patch.volume !== undefined
          ? clamp(patch.volume, 0, 2)
          : current.volume,
      muted: patch.muted !== undefined ? Boolean(patch.muted) : current.muted,
    };
    const nextMap = { ...this.#settings.peerAudio };
    if (next.volume === 1 && !next.muted) {
      delete nextMap[peerKey];
    } else {
      nextMap[peerKey] = next;
    }
    this.#settings = {
      ...this.#settings,
      peerAudio: nextMap,
    };
    this.#persist();
    this.#emit();
    return next;
  }

  reset(): VoiceAppSettings {
    this.#settings = { ...DEFAULT_SETTINGS, peerAudio: {} };
    this.#persist();
    this.#emit();
    return this.get();
  }

  onChange(listener: (settings: VoiceAppSettings) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }
}
