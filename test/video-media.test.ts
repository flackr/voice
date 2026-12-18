import { describe, expect, test } from '@jest/globals';
import type {
  MeshChannelName,
  PeerDirectoryEntry,
  PeerMeshLike,
} from '../src/lobby-types.ts';
import {
  VideoMediaManager,
  type VideoRtcPeerConnectionLike,
  type VideoStreamLike,
  type VideoTrackLike,
} from '../src/video-media.ts';

class MockTrack implements VideoTrackLike {
  readonly id: string;
  readonly kind: string;
  enabled: boolean = true;
  stopped: boolean = false;
  #listeners = new Map<string, Set<() => void>>();

  constructor(id: string, kind: 'video' | 'audio') {
    this.id = id;
    this.kind = kind;
  }

  stop(): void {
    this.stopped = true;
  }

  addEventListener(type: string, listener: () => void): void {
    if (!this.#listeners.has(type)) {
      this.#listeners.set(type, new Set());
    }
    this.#listeners.get(type)!.add(listener);
  }

  removeEventListener(type: string, listener: () => void): void {
    this.#listeners.get(type)?.delete(listener);
  }

  triggerEnded(): void {
    for (const fn of Array.from(this.#listeners.get('ended') ?? [])) {
      fn();
    }
  }
}

class MockStream implements VideoStreamLike {
  readonly id: string;
  #tracks: VideoTrackLike[];

  constructor(id: string, tracks: VideoTrackLike[]) {
    this.id = id;
    this.#tracks = [...tracks];
  }

  getTracks(): VideoTrackLike[] {
    return [...this.#tracks];
  }

  getVideoTracks(): VideoTrackLike[] {
    return this.#tracks.filter((t) => t.kind === 'video');
  }

  getAudioTracks(): VideoTrackLike[] {
    return this.#tracks.filter((t) => t.kind === 'audio');
  }

  addTrack(track: VideoTrackLike): void {
    this.#tracks.push(track);
  }
}

class MockMeshHub {
  #meshes = new Map<string, MockPeerMesh>();

  createMesh(clientId: string): MockPeerMesh {
    const mesh = new MockPeerMesh(clientId, this);
    this.#meshes.set(clientId, mesh);
    return mesh;
  }

  connectPair(aId: string, bId: string): void {
    const a = this.#meshes.get(aId)!;
    const b = this.#meshes.get(bId)!;
    a.registerPeer({ clientId: bId, alias: bId });
    b.registerPeer({ clientId: aId, alias: aId });
  }

  disconnectPeer(clientId: string): void {
    this.#meshes.delete(clientId);
    for (const mesh of this.#meshes.values()) {
      mesh.notifyPeerLeft(clientId);
    }
  }

  deliver(
    fromClientId: string,
    toClientId: string,
    channel: MeshChannelName,
    data: unknown
  ): void {
    this.#meshes.get(toClientId)?.receive(fromClientId, channel, data);
  }

  broadcast(
    fromClientId: string,
    channel: MeshChannelName,
    data: unknown
  ): void {
    for (const [id, mesh] of this.#meshes.entries()) {
      if (id !== fromClientId) {
        mesh.receive(fromClientId, channel, data);
      }
    }
  }
}

class MockPeerMesh implements PeerMeshLike {
  #clientId: string;
  #hub: MockMeshHub;
  #peers = new Map<string, PeerDirectoryEntry>();
  #msgListeners = new Set<
    (from: string, channel: MeshChannelName, data: unknown) => void
  >();
  #readyListeners = new Set<(entry: PeerDirectoryEntry) => void>();
  #leftListeners = new Set<(clientId: string) => void>();

  constructor(clientId: string, hub: MockMeshHub) {
    this.#clientId = clientId;
    this.#hub = hub;
  }

  registerPeer(entry: PeerDirectoryEntry): void {
    this.#peers.set(entry.clientId, entry);
    for (const fn of this.#readyListeners) fn(entry);
  }

  notifyPeerLeft(clientId: string): void {
    this.#peers.delete(clientId);
    for (const fn of this.#leftListeners) fn(clientId);
  }

  receive(from: string, channel: MeshChannelName, data: unknown): void {
    for (const fn of this.#msgListeners) fn(from, channel, data);
  }

  onMessage(
    listener: (from: string, channel: MeshChannelName, data: unknown) => void
  ): () => void {
    this.#msgListeners.add(listener);
    return () => this.#msgListeners.delete(listener);
  }

  onPeerReady(listener: (entry: PeerDirectoryEntry) => void): () => void {
    this.#readyListeners.add(listener);
    return () => this.#readyListeners.delete(listener);
  }

  onPeerLeft(listener: (clientId: string) => void): () => void {
    this.#leftListeners.add(listener);
    return () => this.#leftListeners.delete(listener);
  }

  getPeerEntry(clientId: string): PeerDirectoryEntry | undefined {
    return this.#peers.get(clientId);
  }

  getAllPeerEntries(): PeerDirectoryEntry[] {
    return Array.from(this.#peers.values());
  }

  getReadyPeerIds(): string[] {
    return Array.from(this.#peers.keys());
  }

  sendTo(
    targetClientId: string,
    channel: MeshChannelName,
    data: unknown
  ): boolean {
    this.#hub.deliver(this.#clientId, targetClientId, channel, data);
    return true;
  }

  broadcast(channel: MeshChannelName, data: unknown): void {
    this.#hub.broadcast(this.#clientId, channel, data);
  }
}

class MockVideoPC implements VideoRtcPeerConnectionLike {
  connectionState: string = 'new';
  iceConnectionState: string = 'new';
  remoteDescription: RTCSessionDescriptionInit | null = null;
  closed: boolean = false;
  addedIce: RTCIceCandidateInit[] = [];
  #localTracks: VideoTrackLike[] = [];
  #localStream: VideoStreamLike | null = null;
  #iceListeners = new Set<
    (event: { candidate: { toJSON(): RTCIceCandidateInit } | null }) => void
  >();
  #trackListeners = new Set<
    (event: {
      track: VideoTrackLike;
      streams?: readonly VideoStreamLike[];
    }) => void
  >();
  #stateListeners = new Set<() => void>();

  addTrack(track: VideoTrackLike, ...streams: VideoStreamLike[]): void {
    this.#localTracks.push(track);
    if (streams[0]) this.#localStream = streams[0];
  }

  async createOffer(): Promise<RTCSessionDescriptionInit> {
    const trackMeta = this.#localTracks.map((t) => `${t.kind}:${t.id}`).join(',');
    return {
      type: 'offer',
      sdp: `v=0;stream=${this.#localStream?.id ?? 's'};tracks=${trackMeta}`,
    };
  }

  async createAnswer(): Promise<RTCSessionDescriptionInit> {
    return { type: 'answer', sdp: 'v=0;answer' };
  }

  async setLocalDescription(): Promise<void> {
    queueMicrotask(() => {
      if (this.closed) return;
      for (const fn of this.#iceListeners) {
        fn({
          candidate: {
            toJSON: () => ({ candidate: 'candidate:mock', sdpMid: '0' }),
          },
        });
      }
    });
  }

  async setRemoteDescription(desc: RTCSessionDescriptionInit): Promise<void> {
    this.remoteDescription = desc;
    this.connectionState = 'connected';
    this.iceConnectionState = 'connected';

    if (desc.type === 'offer' && desc.sdp) {
      const streamMatch = desc.sdp.match(/stream=([^;]+)/);
      const tracksMatch = desc.sdp.match(/tracks=(.*)$/);
      const streamId = streamMatch?.[1] ?? 'remote';
      const parsedTracks = (tracksMatch?.[1] ?? '')
        .split(',')
        .filter(Boolean)
        .map((pair) => {
          const [kind, id] = pair.split(':');
          return new MockTrack(id, kind as 'video' | 'audio');
        });
      const remoteStream = new MockStream(streamId, parsedTracks);
      queueMicrotask(() => {
        if (this.closed) return;
        for (const track of parsedTracks) {
          for (const fn of this.#trackListeners) {
            fn({ track, streams: [remoteStream] });
          }
        }
      });
    }
  }

  async addIceCandidate(candidate: RTCIceCandidateInit): Promise<void> {
    this.addedIce.push(candidate);
  }

  addEventListener(type: string, listener: (...args: never[]) => void): void {
    if (type === 'icecandidate') {
      this.#iceListeners.add(
        listener as (event: {
          candidate: { toJSON(): RTCIceCandidateInit } | null;
        }) => void
      );
    } else if (type === 'track') {
      this.#trackListeners.add(
        listener as (event: {
          track: VideoTrackLike;
          streams?: readonly VideoStreamLike[];
        }) => void
      );
    } else {
      this.#stateListeners.add(listener as () => void);
    }
  }

  close(): void {
    this.closed = true;
    this.connectionState = 'closed';
  }
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 8; i++) {
    await Promise.resolve();
  }
}

describe('VideoMediaManager (camera & screen share)', () => {
  test('supports simultaneous two-way camera, screen share with audio, late joiners, track ended, and peer disconnect', async () => {
    const hub = new MockMeshHub();
    const aliceMesh = hub.createMesh('alice');
    const bobMesh = hub.createMesh('bob');
    hub.connectPair('alice', 'bob');

    const aliceCamTrack = new MockTrack('a-cam-v', 'video');
    const aliceScreenV = new MockTrack('a-scr-v', 'video');
    const aliceScreenA = new MockTrack('a-scr-a', 'audio');
    const bobCamTrack = new MockTrack('b-cam-v', 'video');

    const alice = new VideoMediaManager({
      localClientId: 'alice',
      mesh: aliceMesh,
      RTCPeerConnection: MockVideoPC,
      getUserMedia: async () => new MockStream('alice-cam', [aliceCamTrack]),
      getDisplayMedia: async () =>
        new MockStream('alice-scr', [aliceScreenV, aliceScreenA]),
    });

    const bob = new VideoMediaManager({
      localClientId: 'bob',
      mesh: bobMesh,
      RTCPeerConnection: MockVideoPC,
      getUserMedia: async () => new MockStream('bob-cam', [bobCamTrack]),
    });

    // Both Alice and Bob start camera, and Alice also shares screen with audio.
    await alice.startCamera();
    await bob.startCamera();
    await alice.startScreenShare(true);
    await flushMicrotasks();

    // Alice sees her camera, her screen, and Bob's camera.
    expect(alice.getStreams().map((s) => s.key).sort()).toEqual([
      'bob:camera',
      'local:camera',
      'local:screen',
    ]);

    // Bob sees his camera, Alice's camera, and Alice's screen (with audio).
    const bobStreams = bob.getStreams();
    expect(bobStreams.map((s) => s.key).sort()).toEqual([
      'alice:camera',
      'alice:screen',
      'local:camera',
    ]);
    expect(bobStreams.find((s) => s.key === 'alice:screen')?.hasAudio).toBe(
      true
    );

    // Late joiner Carol automatically receives offers for all active shares!
    const carolMesh = hub.createMesh('carol');
    const carol = new VideoMediaManager({
      localClientId: 'carol',
      mesh: carolMesh,
      RTCPeerConnection: MockVideoPC,
    });
    hub.connectPair('alice', 'carol');
    hub.connectPair('bob', 'carol');
    await flushMicrotasks();

    expect(carol.getStreams().map((s) => s.key).sort()).toEqual([
      'alice:camera',
      'alice:screen',
      'bob:camera',
    ]);

    // Clicking browser's built-in "Stop sharing" fires track 'ended' -> cleans up everywhere!
    aliceScreenV.triggerEnded();
    await flushMicrotasks();

    expect(alice.isSharing('screen')).toBe(false);
    expect(aliceScreenV.stopped).toBe(true);
    expect(aliceScreenA.stopped).toBe(true);
    expect(bob.getStreams().map((s) => s.key).sort()).toEqual([
      'alice:camera',
      'local:camera',
    ]);
    expect(carol.getStreams().map((s) => s.key).sort()).toEqual([
      'alice:camera',
      'bob:camera',
    ]);

    // When Bob leaves the room, Alice & Carol immediately drop Bob's camera stream.
    hub.disconnectPeer('bob');
    await flushMicrotasks();
    expect(alice.getStreams().map((s) => s.key)).toEqual(['local:camera']);
    expect(carol.getStreams().map((s) => s.key)).toEqual(['alice:camera']);

    alice.destroy();
    bob.destroy();
    carol.destroy();
  });

  test('flipCamera switches facingMode cleanly', async () => {
    const hub = new MockMeshHub();
    const mesh = hub.createMesh('alice');
    const seenFacing: string[] = [];

    const manager = new VideoMediaManager({
      localClientId: 'alice',
      mesh,
      RTCPeerConnection: MockVideoPC,
      getUserMedia: async (c) => {
        const v = c.video as MediaTrackConstraints;
        seenFacing.push(String(v.facingMode));
        return new MockStream(`cam-${seenFacing.length}`, [
          new MockTrack(`t-${seenFacing.length}`, 'video'),
        ]);
      },
    });

    await manager.startCamera();
    expect(manager.facingMode).toBe('user');
    await manager.flipCamera();
    expect(manager.facingMode).toBe('environment');
    expect(seenFacing).toEqual(['user', 'environment']);

    manager.destroy();
  });
});
