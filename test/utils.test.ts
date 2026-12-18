import { describe, expect, test } from '@jest/globals';
import type { VoicePeerState } from '../src/lobby-types.ts';
import {
  buildInviteUrl,
  formatVolumePercent,
  getInitials,
  getRoomCodeFromUrl,
  parseMessageSegments,
  sortParticipantsStable,
} from '../src/utils.ts';

describe('Voice UI utility helpers', () => {
  test('parses and builds shareable room invite URLs', () => {
    expect(getRoomCodeFromUrl('https://example.com/voice/?room=ab12cd')).toBe(
      'AB12CD'
    );
    expect(getRoomCodeFromUrl('https://example.com/voice/#room=xyz999')).toBe(
      'XYZ999'
    );
    expect(getRoomCodeFromUrl('https://example.com/voice/')).toBe('');

    expect(
      buildInviteUrl('https://example.com/voice/?code=abc&state=123', 'squad1')
    ).toBe('https://example.com/voice/?room=SQUAD1');
  });

  test('formats initials and volume percentages cleanly', () => {
    expect(getInitials('Alice Smith')).toBe('AS');
    expect(getInitials('bob')).toBe('BO');
    expect(getInitials('')).toBe('?');
    expect(formatVolumePercent(1.256)).toBe('126%');
  });

  test('sorts participants stably by display name regardless of speaking state', () => {
    const base = {
      voiceJoined: true,
      sending: true,
      connected: true,
      connectionState: 'connected' as const,
      remoteMuted: false,
      remoteMode: 'voice-activity' as const,
      volume: 1,
      muted: false,
      pan: 0,
      distance: 0,
      attenuation: 1,
      effectiveGain: 1,
      effectivePan: 0,
    };
    const peers: VoicePeerState[] = [
      { ...base, clientId: 'c3', alias: 'Zara', speaking: true },
      { ...base, clientId: 'c1', alias: 'alice', speaking: false },
      { ...base, clientId: 'c2', alias: 'Bob', speaking: true },
    ];
    expect(sortParticipantsStable(peers).map((p) => p.clientId)).toEqual([
      'c1',
      'c2',
      'c3',
    ]);
  });

  test('parses chat messages into safe text and URL link segments', () => {
    expect(
      parseMessageSegments('Check out https://lobby.serializer.ca/stats, cool!')
    ).toEqual([
      { type: 'text', value: 'Check out ' },
      {
        type: 'link',
        value: 'https://lobby.serializer.ca/stats',
        href: 'https://lobby.serializer.ca/stats',
      },
      { type: 'text', value: ', cool!' },
    ]);
    expect(parseMessageSegments('plain message')).toEqual([
      { type: 'text', value: 'plain message' },
    ]);
  });
});
