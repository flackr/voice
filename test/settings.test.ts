import { describe, expect, test } from '@jest/globals';
import {
  DEFAULT_SETTINGS,
  formatKeyCode,
  getPeerStorageKey,
  meterPercentToRms,
  rmsToMeterPercent,
  SettingsStore,
  type StorageLike,
} from '../src/settings.ts';

class MemoryStorage implements StorageLike {
  #map = new Map<string, string>();
  getItem(key: string): string | null {
    return this.#map.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.#map.set(key, value);
  }
  removeItem(key: string): void {
    this.#map.delete(key);
  }
}

describe('SettingsStore & audio curves', () => {
  test('persists voice settings and per-peer volumes across reloads', () => {
    const storage = new MemoryStorage();
    const store1 = new SettingsStore(storage);

    expect(store1.get()).toEqual(DEFAULT_SETTINGS);

    store1.update({
      theme: 'light',
      layoutMode: 'spotlight',
      mode: 'push-to-talk',
      vadMode: 'manual',
      pttKey: 'KeyV',
      vadThreshold: 0.04,
      vadHoldMs: 450,
      masterVolume: 1.35,
      muted: true,
      echoCancellation: false,
      audioInputId: 'mic-usb-1',
      audioOutputId: 'speakerphone-1',
      videoInputId: 'cam-front-1',
      defaultVisibility: 'private',
    });

    store1.setPeerAudio('u:42', { volume: 1.6 });
    store1.setPeerAudio('u:99', { muted: true });

    const store2 = new SettingsStore(storage);
    const loaded = store2.get();
    expect(loaded.theme).toBe('light');
    expect(loaded.layoutMode).toBe('spotlight');
    expect(loaded.mode).toBe('push-to-talk');
    expect(loaded.vadMode).toBe('manual');
    expect(loaded.pttKey).toBe('KeyV');
    expect(loaded.vadThreshold).toBe(0.04);
    expect(loaded.vadHoldMs).toBe(450);
    expect(loaded.masterVolume).toBe(1.35);
    expect(loaded.muted).toBe(true);
    expect(loaded.echoCancellation).toBe(false);
    expect(loaded.audioInputId).toBe('mic-usb-1');
    expect(loaded.audioOutputId).toBe('speakerphone-1');
    expect(loaded.videoInputId).toBe('cam-front-1');
    expect(loaded.defaultVisibility).toBe('private');
    expect(store2.getPeerAudio('u:42')).toEqual({ volume: 1.6, muted: false });
    expect(store2.getPeerAudio('u:99')).toEqual({ volume: 1, muted: true });
    expect(store2.getPeerAudio('u:unknown')).toEqual({
      volume: 1,
      muted: false,
    });

    // Resetting peer back to default 100% + unmuted prunes the entry.
    store2.setPeerAudio('u:42', { volume: 1, muted: false });
    expect(store2.get().peerAudio['u:42']).toBeUndefined();
  });

  test('sanitizes corrupt or out-of-range stored values safely', () => {
    const storage = new MemoryStorage();
    storage.setItem(
      'lobby-voice:settings:v1',
      JSON.stringify({
        theme: 'neon',
        layoutMode: 'cascade',
        mode: 'invalid-mode',
        vadMode: 'bogus',
        defaultVisibility: 'public',
        vadThreshold: 99,
        vadHoldMs: -50,
        masterVolume: 50,
        peerAudio: {
          'u:7': { volume: -2, muted: 1 },
        },
      })
    );

    const store = new SettingsStore(storage);
    const s = store.get();
    expect(s.theme).toBe('system');
    expect(s.layoutMode).toBe('tiled');
    expect(s.mode).toBe('voice-activity');
    expect(s.vadMode).toBe('auto');
    expect(s.defaultVisibility).toBe('friends');
    expect(s.vadThreshold).toBeLessThanOrEqual(0.35);
    expect(s.vadHoldMs).toBe(50);
    expect(s.masterVolume).toBe(2);
    expect(store.getPeerAudio('u:7')).toEqual({ volume: 0, muted: true });
  });

  test('perceptual RMS <-> meter percentage mapping is monotonic and invertible', () => {
    for (const pct of [10, 25, 45, 70, 95]) {
      const rms = meterPercentToRms(pct);
      const roundTrip = rmsToMeterPercent(rms);
      expect(Math.abs(roundTrip - pct)).toBeLessThan(0.5);
    }
    expect(rmsToMeterPercent(0)).toBe(0);
    expect(rmsToMeterPercent(0.025)).toBeGreaterThan(20);
  });

  test('derives stable peer storage keys and readable key labels', () => {
    expect(
      getPeerStorageKey({ userId: 7, username: 'alice', clientId: 'c1' })
    ).toBe('u:7');
    expect(getPeerStorageKey({ username: 'Bob', clientId: 'c2' })).toBe(
      'n:bob'
    );
    expect(getPeerStorageKey({ clientId: 'c3' })).toBe('c:c3');

    expect(formatKeyCode('Space')).toBe('Space');
    expect(formatKeyCode('KeyV')).toBe('V');
    expect(formatKeyCode('ShiftLeft')).toBe('Left Shift');
  });
});
