import type { PeerMeshLike } from './lobby-types.ts';

export type VideoSourceKind = 'camera' | 'screen';

export interface VideoTrackLike {
  readonly id: string;
  readonly kind: string;
  enabled: boolean;
  stop(): void;
  addEventListener?(type: string, listener: () => void): void;
  removeEventListener?(type: string, listener: () => void): void;
}

export interface VideoStreamLike {
  readonly id: string;
  getTracks(): VideoTrackLike[];
  getVideoTracks(): VideoTrackLike[];
  getAudioTracks(): VideoTrackLike[];
  addTrack?(track: VideoTrackLike): void;
}

export interface VideoRtcPeerConnectionLike {
  readonly connectionState?: string;
  readonly iceConnectionState?: string;
  readonly remoteDescription: RTCSessionDescriptionInit | null;
  addTrack(track: VideoTrackLike, ...streams: VideoStreamLike[]): unknown;
  createOffer(): Promise<RTCSessionDescriptionInit>;
  createAnswer(): Promise<RTCSessionDescriptionInit>;
  setLocalDescription(desc: RTCSessionDescriptionInit): Promise<void>;
  setRemoteDescription(desc: RTCSessionDescriptionInit): Promise<void>;
  addIceCandidate(candidate: RTCIceCandidateInit): Promise<void>;
  addEventListener(
    type: 'icecandidate',
    listener: (event: {
      candidate: { toJSON(): RTCIceCandidateInit } | null;
    }) => void
  ): void;
  addEventListener(
    type: 'track',
    listener: (event: {
      track: VideoTrackLike;
      streams?: readonly VideoStreamLike[];
    }) => void
  ): void;
  addEventListener(
    type: 'connectionstatechange' | 'iceconnectionstatechange',
    listener: () => void
  ): void;
  close(): void;
}

export type VideoRtcPeerConnectionConstructor = new (
  config?: RTCConfiguration
) => VideoRtcPeerConnectionLike;

export interface ActiveVideoStream {
  key: string; // e.g. 'local:camera', 'local:screen', '<clientId>:camera', '<clientId>:screen'
  ownerClientId: string;
  isLocal: boolean;
  kind: VideoSourceKind;
  streamId: string;
  stream: VideoStreamLike;
  hasAudio: boolean;
}

type VideoWireMessage =
  | {
      __voiceVideo: 'offer';
      kind: VideoSourceKind;
      streamId: string;
      sdp: RTCSessionDescriptionInit;
    }
  | {
      __voiceVideo: 'answer';
      kind: VideoSourceKind;
      streamId: string;
      sdp: RTCSessionDescriptionInit;
    }
  | {
      __voiceVideo: 'ice';
      kind: VideoSourceKind;
      streamId: string;
      direction: 'to-viewer' | 'to-sender';
      candidate: RTCIceCandidateInit;
    }
  | {
      __voiceVideo: 'stop';
      kind: VideoSourceKind;
      streamId: string;
    };

interface OutboundShare {
  kind: VideoSourceKind;
  streamId: string;
  stream: VideoStreamLike;
  pcs: Map<
    string,
    {
      pc: VideoRtcPeerConnectionLike;
      pendingIce: RTCIceCandidateInit[];
    }
  >;
  endedCleanup: Array<() => void>;
}

interface InboundShare {
  fromClientId: string;
  kind: VideoSourceKind;
  streamId: string;
  pc: VideoRtcPeerConnectionLike;
  pendingIce: RTCIceCandidateInit[];
  stream: VideoStreamLike | null;
}

export interface VideoMediaManagerConfig {
  localClientId: string;
  mesh: PeerMeshLike;
  rtcConfiguration?: RTCConfiguration;
  RTCPeerConnection?: VideoRtcPeerConnectionConstructor;
  getUserMedia?: (constraints: MediaStreamConstraints) => Promise<VideoStreamLike>;
  getDisplayMedia?: (
    constraints: DisplayMediaStreamOptions
  ) => Promise<VideoStreamLike>;
  createMediaStream?: (tracks: VideoTrackLike[]) => VideoStreamLike;
}

export function supportsScreenShare(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    Boolean(navigator.mediaDevices) &&
    typeof navigator.mediaDevices.getDisplayMedia === 'function'
  );
}

export function supportsCamera(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    Boolean(navigator.mediaDevices) &&
    typeof navigator.mediaDevices.getUserMedia === 'function'
  );
}

function isVideoWireMessage(data: unknown): data is VideoWireMessage {
  return (
    Boolean(data) &&
    typeof data === 'object' &&
    '__voiceVideo' in (data as Record<string, unknown>) &&
    typeof (data as VideoWireMessage).__voiceVideo === 'string'
  );
}

/**
 * Manages P2P camera video and screen sharing over Lobby's authenticated PeerMesh.
 *
 * Uses sender-initiated unidirectional RTCPeerConnections per active `(owner, kind)`
 * share so:
 * - There is zero offer glare (sharer always offers, viewer always answers).
 * - Starting/stopping camera or screen never interrupts the live voice audio connection.
 * - Simultaneous camera + screen shares from any number of peers work independently.
 * - Late-joining peers automatically receive offers for active shares on `onPeerReady`.
 */
export class VideoMediaManager {
  #config: VideoMediaManagerConfig;
  #pcCtor: VideoRtcPeerConnectionConstructor;
  #outbound: Map<VideoSourceKind, OutboundShare> = new Map();
  #inbound: Map<string, InboundShare> = new Map(); // key: `${fromClientId}:${kind}`
  #listeners: Set<(streams: ActiveVideoStream[]) => void> = new Set();
  #unsubMesh: Array<() => void> = [];
  #facingMode: 'user' | 'environment' = 'user';
  #streamCounter: number = 0;
  #destroyed: boolean = false;

  constructor(config: VideoMediaManagerConfig) {
    this.#config = config;
    this.#pcCtor =
      config.RTCPeerConnection ??
      (globalThis.RTCPeerConnection as unknown as VideoRtcPeerConnectionConstructor);

    this.#unsubMesh = [
      config.mesh.onMessage((fromClientId, channel, data) => {
        if (this.#destroyed || channel !== 'ordered') return;
        if (isVideoWireMessage(data)) {
          void this.#handleMessage(fromClientId, data);
        }
      }),
      config.mesh.onPeerReady((entry) => {
        if (this.#destroyed || entry.clientId === this.#config.localClientId) {
          return;
        }
        // Automatically offer all currently active local shares to the newly connected peer.
        for (const share of this.#outbound.values()) {
          void this.#offerShareToPeer(share, entry.clientId);
        }
      }),
      config.mesh.onPeerLeft((clientId) => {
        if (this.#destroyed) return;
        this.#handlePeerLeft(clientId);
      }),
    ];
  }

  get facingMode(): 'user' | 'environment' {
    return this.#facingMode;
  }

  isSharing(kind: VideoSourceKind): boolean {
    return this.#outbound.has(kind);
  }

  getStreams(): ActiveVideoStream[] {
    const result: ActiveVideoStream[] = [];
    for (const share of this.#outbound.values()) {
      result.push({
        key: `local:${share.kind}`,
        ownerClientId: this.#config.localClientId,
        isLocal: true,
        kind: share.kind,
        streamId: share.streamId,
        stream: share.stream,
        hasAudio: share.stream.getAudioTracks().length > 0,
      });
    }
    for (const [key, inbound] of this.#inbound.entries()) {
      if (!inbound.stream) continue;
      result.push({
        key,
        ownerClientId: inbound.fromClientId,
        isLocal: false,
        kind: inbound.kind,
        streamId: inbound.streamId,
        stream: inbound.stream,
        hasAudio: inbound.stream.getAudioTracks().length > 0,
      });
    }
    return result;
  }

  onChange(listener: (streams: ActiveVideoStream[]) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  async startCamera(
    options?:
      | {
          facingMode?: 'user' | 'environment';
          videoConstraints?: boolean | MediaTrackConstraints;
        }
      | 'user'
      | 'environment'
  ): Promise<void> {
    if (this.#destroyed) return;
    const opts =
      typeof options === 'string' ? { facingMode: options } : (options ?? {});
    if (opts.facingMode) {
      this.#facingMode = opts.facingMode;
    }

    const getUserMedia =
      this.#config.getUserMedia ??
      (typeof navigator !== 'undefined' && navigator.mediaDevices?.getUserMedia
        ? (c: MediaStreamConstraints) =>
            navigator.mediaDevices.getUserMedia(
              c
            ) as unknown as Promise<VideoStreamLike>
        : null);
    if (!getUserMedia) {
      throw new Error('Camera access is unavailable in this browser.');
    }

    const stream = await getUserMedia({
      audio: false,
      video: opts.videoConstraints ?? {
        facingMode: this.#facingMode,
        width: { ideal: 1280 },
        height: { ideal: 720 },
        frameRate: { ideal: 30 },
      },
    });

    if (this.#destroyed) {
      this.#stopStreamTracks(stream);
      return;
    }

    this.#activateOutboundShare('camera', stream);
  }

  async flipCamera(): Promise<void> {
    if (!this.isSharing('camera')) return;
    const nextFacing = this.#facingMode === 'user' ? 'environment' : 'user';
    this.stopShare('camera');
    await this.startCamera(nextFacing);
  }

  async startScreenShare(includeAudio: boolean = true): Promise<void> {
    if (this.#destroyed) return;
    const getDisplayMedia =
      this.#config.getDisplayMedia ??
      (typeof navigator !== 'undefined' &&
      navigator.mediaDevices?.getDisplayMedia
        ? (c: DisplayMediaStreamOptions) =>
            navigator.mediaDevices.getDisplayMedia(
              c
            ) as unknown as Promise<VideoStreamLike>
        : null);
    if (!getDisplayMedia) {
      throw new Error('Screen sharing is not supported in this browser.');
    }

    let stream: VideoStreamLike;
    try {
      stream = await getDisplayMedia({
        video: {
          frameRate: { ideal: 30 },
        },
        audio: includeAudio,
      });
    } catch (err) {
      // Retry video-only if audio capture isn't supported on the platform.
      if (
        includeAudio &&
        err instanceof Error &&
        err.name !== 'NotAllowedError' &&
        err.name !== 'AbortError'
      ) {
        stream = await getDisplayMedia({ video: true, audio: false });
      } else {
        throw err;
      }
    }

    if (this.#destroyed) {
      this.#stopStreamTracks(stream);
      return;
    }

    this.#activateOutboundShare('screen', stream);
  }

  stopShare(kind: VideoSourceKind): void {
    const share = this.#outbound.get(kind);
    if (!share) return;
    this.#outbound.delete(kind);

    for (const cleanup of share.endedCleanup) {
      cleanup();
    }
    for (const entry of share.pcs.values()) {
      try {
        entry.pc.close();
      } catch {
        // Ignore close errors.
      }
    }
    share.pcs.clear();
    this.#stopStreamTracks(share.stream);

    if (!this.#destroyed) {
      this.#config.mesh.broadcast('ordered', {
        __voiceVideo: 'stop',
        kind,
        streamId: share.streamId,
      } satisfies VideoWireMessage);
      this.#emit();
    }
  }

  destroy(): void {
    if (this.#destroyed) return;
    this.#destroyed = true;

    for (const kind of Array.from(this.#outbound.keys())) {
      this.stopShare(kind);
    }
    for (const inbound of this.#inbound.values()) {
      try {
        inbound.pc.close();
      } catch {
        // Ignore close errors.
      }
    }
    this.#inbound.clear();

    for (const unsub of this.#unsubMesh) {
      unsub();
    }
    this.#unsubMesh = [];
    this.#listeners.clear();
  }

  // ---------------- Internals ----------------

  #activateOutboundShare(kind: VideoSourceKind, stream: VideoStreamLike): void {
    if (this.#outbound.has(kind)) {
      this.stopShare(kind);
    }

    const streamId = `${this.#config.localClientId}-${kind}-${++this.#streamCounter}`;
    const share: OutboundShare = {
      kind,
      streamId,
      stream,
      pcs: new Map(),
      endedCleanup: [],
    };

    // Stop sharing automatically when user clicks the browser's "Stop sharing" bar
    // or unplugs their camera.
    for (const track of stream.getVideoTracks()) {
      const onEnded = () => {
        if (this.#outbound.get(kind)?.streamId === streamId) {
          this.stopShare(kind);
        }
      };
      if (typeof track.addEventListener === 'function') {
        track.addEventListener('ended', onEnded);
        share.endedCleanup.push(() => {
          track.removeEventListener?.('ended', onEnded);
        });
      }
    }

    this.#outbound.set(kind, share);
    this.#emit();

    // Send offers to every peer currently ready in the mesh.
    for (const peerId of this.#config.mesh.getReadyPeerIds()) {
      if (peerId !== this.#config.localClientId) {
        void this.#offerShareToPeer(share, peerId);
      }
    }
  }

  async #offerShareToPeer(
    share: OutboundShare,
    targetClientId: string
  ): Promise<void> {
    if (this.#destroyed || this.#outbound.get(share.kind) !== share) return;

    const existing = share.pcs.get(targetClientId);
    if (existing) {
      try {
        existing.pc.close();
      } catch {
        // Ignore.
      }
      share.pcs.delete(targetClientId);
    }

    const pc = new this.#pcCtor(this.#config.rtcConfiguration);
    const record = { pc, pendingIce: [] as RTCIceCandidateInit[] };
    share.pcs.set(targetClientId, record);

    for (const track of share.stream.getTracks()) {
      pc.addTrack(track, share.stream);
    }

    pc.addEventListener('icecandidate', (event) => {
      if (
        event.candidate &&
        !this.#destroyed &&
        share.pcs.get(targetClientId)?.pc === pc
      ) {
        this.#config.mesh.sendTo(targetClientId, 'ordered', {
          __voiceVideo: 'ice',
          kind: share.kind,
          streamId: share.streamId,
          direction: 'to-viewer',
          candidate: event.candidate.toJSON(),
        } satisfies VideoWireMessage);
      }
    });

    try {
      const offer = await pc.createOffer();
      if (this.#destroyed || share.pcs.get(targetClientId)?.pc !== pc) return;
      await pc.setLocalDescription(offer);
      if (this.#destroyed || share.pcs.get(targetClientId)?.pc !== pc) return;

      this.#config.mesh.sendTo(targetClientId, 'ordered', {
        __voiceVideo: 'offer',
        kind: share.kind,
        streamId: share.streamId,
        sdp: offer,
      } satisfies VideoWireMessage);
    } catch {
      if (share.pcs.get(targetClientId)?.pc === pc) {
        pc.close();
        share.pcs.delete(targetClientId);
      }
    }
  }

  async #handleMessage(
    fromClientId: string,
    msg: VideoWireMessage
  ): Promise<void> {
    if (fromClientId === this.#config.localClientId) return;

    switch (msg.__voiceVideo) {
      case 'offer': {
        await this.#acceptOffer(fromClientId, msg.kind, msg.streamId, msg.sdp);
        return;
      }
      case 'answer': {
        const share = this.#outbound.get(msg.kind);
        if (!share || share.streamId !== msg.streamId) return;
        const rec = share.pcs.get(fromClientId);
        if (!rec) return;
        try {
          await rec.pc.setRemoteDescription(msg.sdp);
          await this.#flushIce(rec.pc, rec.pendingIce);
        } catch {
          // Ignore stale answer errors.
        }
        return;
      }
      case 'ice': {
        if (msg.direction === 'to-sender') {
          const share = this.#outbound.get(msg.kind);
          if (!share || share.streamId !== msg.streamId) return;
          const rec = share.pcs.get(fromClientId);
          if (!rec) return;
          if (rec.pc.remoteDescription) {
            try {
              await rec.pc.addIceCandidate(msg.candidate);
            } catch {
              // Ignore stale ICE.
            }
          } else {
            rec.pendingIce.push(msg.candidate);
          }
        } else {
          const key = `${fromClientId}:${msg.kind}`;
          const inbound = this.#inbound.get(key);
          if (!inbound || inbound.streamId !== msg.streamId) return;
          if (inbound.pc.remoteDescription) {
            try {
              await inbound.pc.addIceCandidate(msg.candidate);
            } catch {
              // Ignore stale ICE.
            }
          } else {
            inbound.pendingIce.push(msg.candidate);
          }
        }
        return;
      }
      case 'stop': {
        const key = `${fromClientId}:${msg.kind}`;
        const inbound = this.#inbound.get(key);
        if (inbound && inbound.streamId === msg.streamId) {
          this.#closeInbound(key);
          this.#emit();
        }
        return;
      }
    }
  }

  async #acceptOffer(
    fromClientId: string,
    kind: VideoSourceKind,
    streamId: string,
    offer: RTCSessionDescriptionInit
  ): Promise<void> {
    const key = `${fromClientId}:${kind}`;
    this.#closeInbound(key);

    const pc = new this.#pcCtor(this.#config.rtcConfiguration);
    const inbound: InboundShare = {
      fromClientId,
      kind,
      streamId,
      pc,
      pendingIce: [],
      stream: null,
    };
    this.#inbound.set(key, inbound);

    pc.addEventListener('icecandidate', (event) => {
      if (
        event.candidate &&
        !this.#destroyed &&
        this.#inbound.get(key) === inbound
      ) {
        this.#config.mesh.sendTo(fromClientId, 'ordered', {
          __voiceVideo: 'ice',
          kind,
          streamId,
          direction: 'to-sender',
          candidate: event.candidate.toJSON(),
        } satisfies VideoWireMessage);
      }
    });

    pc.addEventListener('track', (event) => {
      if (this.#destroyed || this.#inbound.get(key) !== inbound) return;
      if (event.streams && event.streams.length > 0) {
        inbound.stream = event.streams[0];
      } else if (inbound.stream && typeof inbound.stream.addTrack === 'function') {
        inbound.stream.addTrack(event.track);
      } else if (this.#config.createMediaStream) {
        inbound.stream = this.#config.createMediaStream([event.track]);
      } else if (
        typeof MediaStream !== 'undefined' &&
        typeof MediaStreamTrack !== 'undefined' &&
        event.track instanceof MediaStreamTrack
      ) {
        inbound.stream = new MediaStream([
          event.track,
        ]) as unknown as VideoStreamLike;
      } else {
        const tracks = [event.track];
        inbound.stream = {
          id: streamId,
          getTracks: () => tracks,
          getVideoTracks: () => tracks.filter((t) => t.kind === 'video'),
          getAudioTracks: () => tracks.filter((t) => t.kind === 'audio'),
          addTrack: (t) => tracks.push(t),
        };
      }
      this.#emit();
    });

    const onStateChange = () => {
      if (this.#inbound.get(key) !== inbound) return;
      const st = pc.connectionState;
      const iceSt = pc.iceConnectionState;
      if (st === 'failed' || st === 'closed' || iceSt === 'failed') {
        this.#closeInbound(key);
        this.#emit();
      }
    };
    pc.addEventListener('connectionstatechange', onStateChange);
    pc.addEventListener('iceconnectionstatechange', onStateChange);

    try {
      await pc.setRemoteDescription(offer);
      if (this.#destroyed || this.#inbound.get(key) !== inbound) return;
      await this.#flushIce(pc, inbound.pendingIce);
      const answer = await pc.createAnswer();
      if (this.#destroyed || this.#inbound.get(key) !== inbound) return;
      await pc.setLocalDescription(answer);
      this.#config.mesh.sendTo(fromClientId, 'ordered', {
        __voiceVideo: 'answer',
        kind,
        streamId,
        sdp: answer,
      } satisfies VideoWireMessage);
    } catch {
      if (this.#inbound.get(key) === inbound) {
        this.#closeInbound(key);
        this.#emit();
      }
    }
  }

  async #flushIce(
    pc: VideoRtcPeerConnectionLike,
    queue: RTCIceCandidateInit[]
  ): Promise<void> {
    const items = queue.splice(0);
    for (const candidate of items) {
      try {
        await pc.addIceCandidate(candidate);
      } catch {
        // Ignore stale ICE candidates.
      }
    }
  }

  #closeInbound(key: string): void {
    const inbound = this.#inbound.get(key);
    if (!inbound) return;
    this.#inbound.delete(key);
    try {
      inbound.pc.close();
    } catch {
      // Ignore close errors.
    }
  }

  #handlePeerLeft(clientId: string): void {
    let changed = false;
    for (const share of this.#outbound.values()) {
      const rec = share.pcs.get(clientId);
      if (rec) {
        share.pcs.delete(clientId);
        try {
          rec.pc.close();
        } catch {
          // Ignore.
        }
      }
    }
    for (const kind of ['camera', 'screen'] as const) {
      const key = `${clientId}:${kind}`;
      if (this.#inbound.has(key)) {
        this.#closeInbound(key);
        changed = true;
      }
    }
    if (changed) {
      this.#emit();
    }
  }

  #stopStreamTracks(stream: VideoStreamLike): void {
    for (const track of stream.getTracks()) {
      try {
        track.stop();
      } catch {
        // Ignore.
      }
    }
  }

  #emit(): void {
    const snapshot = this.getStreams();
    for (const listener of this.#listeners) {
      listener(snapshot);
    }
  }
}
