import { describe, expect, test } from '@jest/globals';

import { acquireAudioInputStream } from '../src/audio-input.ts';

function fakeStream(label: string, deviceId: string): MediaStream {
  const track = {
    label,
    getSettings: () => ({ deviceId }),
    stop: () => {},
  };
  return {
    getAudioTracks: () => [track],
    getTracks: () => [track],
  } as unknown as MediaStream;
}

describe('acquireAudioInputStream', () => {
  test('uses exact deviceId constraint when a specific microphone is requested', async () => {
    const calls: MediaStreamConstraints[] = [];
    const res = await acquireAudioInputStream(
      {
        deviceId: 'yeti-123',
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      },
      async (constraints) => {
        calls.push(constraints);
        return fakeStream('Yeti Stereo Microphone', 'yeti-123');
      }
    );

    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        deviceId: { exact: 'yeti-123' },
      },
    });
    expect(res.activeLabel).toBe('Yeti Stereo Microphone');
    expect(res.activeDeviceId).toBe('yeti-123');
    expect(res.fellBackToDefault).toBe(false);
    expect(res.deviceMismatch).toBe(false);
  });

  test('falls back cleanly to system default when saved deviceId throws OverconstrainedError', async () => {
    const calls: MediaStreamConstraints[] = [];
    const res = await acquireAudioInputStream(
      {
        deviceId: 'unplugged-mic',
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
      async (constraints) => {
        calls.push(constraints);
        if (calls.length === 1) {
          const err = new Error('Device not found');
          err.name = 'OverconstrainedError';
          throw err;
        }
        return fakeStream('Built-in Microphone', 'default-mic');
      }
    );

    expect(calls).toHaveLength(2);
    expect((calls[0].audio as MediaTrackConstraints).deviceId).toEqual({
      exact: 'unplugged-mic',
    });
    expect((calls[1].audio as MediaTrackConstraints).deviceId).toBeUndefined();
    expect(res.fellBackToDefault).toBe(true);
    expect(res.activeLabel).toBe('Built-in Microphone');
    expect(res.deviceMismatch).toBe(false);
  });

  test('rethrows permission errors instead of retrying', async () => {
    let attempts = 0;
    await expect(
      acquireAudioInputStream(
        {
          deviceId: 'yeti-123',
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
        async () => {
          attempts += 1;
          const err = new Error('Permission denied');
          err.name = 'NotAllowedError';
          throw err;
        }
      )
    ).rejects.toThrow('Permission denied');
    expect(attempts).toBe(1);
  });

  test('detects OS/browser device mismatch when opened deviceId differs from requested', async () => {
    const res = await acquireAudioInputStream(
      {
        deviceId: 'yeti-123',
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
      async () => fakeStream('Built-in Microphone', 'other-mic')
    );

    expect(res.fellBackToDefault).toBe(false);
    expect(res.deviceMismatch).toBe(true);
    expect(res.activeLabel).toBe('Built-in Microphone');
  });
});
