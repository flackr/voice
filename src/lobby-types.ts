export const LOBBY_SERVER_URL = 'https://lobby.serializer.ca';

export type AuthScope =
  | 'profile'
  | 'rooms'
  | 'rooms:read'
  | 'friends'
  | 'friends:read';

export type RoomVisibility = 'public' | 'friends' | 'private';
export type PersistenceMode = 'p2p_only' | 'persisted';
export type VoiceTransmissionMode = 'open' | 'push-to-talk' | 'voice-activity';
export type VadMode = 'auto' | 'manual';
export type VoiceConnectionState =
  | 'idle'
  | 'new'
  | 'connecting'
  | 'connected'
  | 'disconnected'
  | 'failed'
  | 'closed';

export type RoomConnectionStatus =
  | 'connected'
  | 'reconnecting'
  | 'disconnected';

export interface AuthUser {
  id: number;
  username: string;
  alias: string;
}

export interface AuthTokenResponse {
  token: string;
  tokenType: 'Bearer';
  baseUrl: string;
  scopes: AuthScope[];
  user: AuthUser;
  key: unknown | null;
  serverTime: number;
}

export interface FriendEntry {
  user_id: number;
  username: string;
  alias: string;
  created_at: string | Date;
}

export interface RoomSummary {
  id: number;
  code: string | null;
  creator_user_id: number;
  url: string;
  base_url: string | null;
  name: string;
  description: string | null;
  visibility: RoomVisibility;
  persistence_mode: PersistenceMode;
  broadcaster_epoch: number;
  play_time_ms?: number;
  active_players?: number;
  created_at: string | Date;
  updated_at: string | Date;
  closed_at: string | Date | null;
}

export interface PeerDirectoryEntry {
  clientId: string;
  userId?: number;
  username?: string;
  alias?: string;
}

export interface VoicePeerState {
  clientId: string;
  userId?: number;
  username?: string;
  alias?: string;
  voiceJoined: boolean;
  sending: boolean;
  connected: boolean;
  connectionState: VoiceConnectionState;
  speaking: boolean;
  remoteMuted: boolean;
  remoteMode: VoiceTransmissionMode;
  volume: number;
  muted: boolean;
  pan: number;
  distance: number;
  attenuation: number;
  effectiveGain: number;
  effectivePan: number;
}

export interface VoiceConnectOptions {
  mode?: VoiceTransmissionMode;
  muted?: boolean;
  receiveOnly?: boolean;
  stream?: MediaStream;
  audioConstraints?: boolean | MediaTrackConstraints;
  vadMode?: VadMode;
  vadThreshold?: number;
  vadHoldMs?: number;
  masterVolume?: number;
  outputDeviceId?: string;
}

export interface PeerAudioSettings {
  volume?: number;
  muted?: boolean;
  pan?: number;
}

export interface VoiceChatLike {
  readonly connected: boolean;
  readonly mode: VoiceTransmissionMode;
  readonly muted: boolean;
  readonly isSpeaking: boolean;
  readonly pushToTalkActive: boolean;
  readonly inputLevel: number;
  readonly masterVolume: number;
  readonly outputDeviceId?: string;
  readonly vadMode?: VadMode;
  readonly vadThreshold: number;
  readonly effectiveVadThreshold?: number;
  readonly vadNoiseFloor?: number;
  readonly vadHoldMs: number;
  connect(options?: VoiceConnectOptions): Promise<void>;
  disconnect(): void;
  setMuted(muted: boolean): void;
  setMode(mode: VoiceTransmissionMode): void;
  setPushToTalkActive(active: boolean): void;
  setVadConfig(config: {
    mode?: VadMode;
    threshold?: number;
    holdMs?: number;
  }): void;
  sampleVoiceActivity?(): number;
  setMasterVolume(volume: number): void;
  setOutputDevice?(deviceId: string): Promise<boolean>;
  setPeerAudio(clientId: string, settings: PeerAudioSettings): void;
  getParticipants(): VoicePeerState[];
  reconnectPeer(clientId: string): void;
  on(event: 'statechange', listener: () => void): () => void;
  on(
    event: 'level',
    listener: (
      level: number,
      speaking: boolean,
      effectiveThreshold?: number
    ) => void
  ): () => void;
  on(
    event: 'participants',
    listener: (participants: VoicePeerState[]) => void
  ): () => void;
}

export interface RoomConnectionEvent {
  status: RoomConnectionStatus;
  reason?: string;
  broadcasterClientId: string | null;
  epoch: number;
  attempt: number;
}

export interface PeerPingUpdateEvent {
  clientId: string;
  userId?: number;
  rttMs: number | null;
  pings: Record<string, number>;
}

export type MeshChannelName = 'ordered' | 'eventual' | 'transient';

export interface PeerMeshLike {
  onMessage(
    listener: (
      fromClientId: string,
      channel: MeshChannelName,
      data: unknown
    ) => void
  ): () => void;
  onPeerReady(listener: (entry: PeerDirectoryEntry) => void): () => void;
  onPeerUpgraded?(listener: (entry: PeerDirectoryEntry) => void): () => void;
  onPeerLeft(listener: (clientId: string) => void): () => void;
  getPeerEntry(clientId: string): PeerDirectoryEntry | undefined;
  getAllPeerEntries(): PeerDirectoryEntry[];
  getReadyPeerIds(): string[];
  getRelayedPeerIds?(): string[];
  isPeerRelayed?(clientId: string): boolean;
  isPeerUsingTurn?(clientId: string): boolean;
  sendTo(
    targetClientId: string,
    channel: MeshChannelName,
    data: unknown
  ): boolean;
  broadcast(channel: MeshChannelName, data: unknown): void;
}

export interface ChatMessageEntry {
  id: string;
  userId: number;
  alias: string;
  text: string;
  ts: number;
}

export interface SharedStateListNode<T> {
  get(): T[];
  push(item: T): Promise<void>;
  on(listener: (node: SharedStateListNode<T>) => void): () => void;
}

export interface RoomSharedStateLike {
  readonly ready: Promise<void>;
  readonly messages: SharedStateListNode<ChatMessageEntry>;
  readonly ordered: {
    readonly messages: SharedStateListNode<ChatMessageEntry>;
  };
  setDefaults(defaults: Record<string, unknown>): void;
}

export interface VideoChatLike {
  readonly facingMode: 'user' | 'environment';
  isSharing(kind: 'camera' | 'screen'): boolean;
  getStreams(): Array<{
    key: string;
    ownerClientId: string;
    userId?: number;
    username?: string;
    alias?: string;
    isLocal: boolean;
    kind: 'camera' | 'screen';
    streamId: string;
    stream: unknown;
    hasAudio: boolean;
  }>;
  startCamera(
    options?:
      | {
          facingMode?: 'user' | 'environment';
          videoConstraints?: boolean | MediaTrackConstraints;
        }
      | 'user'
      | 'environment'
  ): Promise<void>;
  flipCamera(): Promise<void>;
  startScreenShare(
    options?: { audio?: boolean } | boolean
  ): Promise<void>;
  stopShare(kind: 'camera' | 'screen'): void;
  on(
    event: 'streams',
    listener: (
      streams: Array<{
        key: string;
        ownerClientId: string;
        userId?: number;
        username?: string;
        alias?: string;
        isLocal: boolean;
        kind: 'camera' | 'screen';
        streamId: string;
        stream: unknown;
        hasAudio: boolean;
      }>
    ) => void
  ): () => void;
}

export interface LobbyRoomLike {
  readonly room: RoomSummary;
  readonly clientId: string;
  readonly userId: number;
  readonly isBroadcaster: boolean;
  readonly epoch: number;
  readonly connectionStatus: RoomConnectionStatus;
  readonly mesh: PeerMeshLike;
  readonly rtcConfiguration?: RTCConfiguration;
  readonly voice: VoiceChatLike;
  readonly video?: VideoChatLike;
  readonly state?: RoomSharedStateLike;
  getPeerPings(): Record<string, number>;
  getPeerPing(clientId: string): number | null;
  onConnectionChange(
    listener: (event: RoomConnectionEvent) => void
  ): () => void;
  onPeerPingUpdate(
    listener: (event: PeerPingUpdateEvent) => void
  ): () => void;
  leave(): Promise<void>;
}

export interface LobbyClientLike {
  readonly session: AuthTokenResponse | null;
  startRedirectAuth(options: { scopes: AuthScope[] }): Promise<string>;
  handleRedirectCallback(): Promise<AuthTokenResponse | null>;
  restoreSession(): Promise<AuthTokenResponse | null>;
  logout(): Promise<void>;
  listRooms(): Promise<RoomSummary[]>;
  createRoom(options: {
    name: string;
    description?: string;
    visibility?: RoomVisibility;
    persistenceMode?: PersistenceMode;
    code?: string;
  }): Promise<RoomSummary>;
  joinRoom(options: {
    roomId?: number;
    code?: string;
  }): Promise<LobbyRoomLike>;
  listFriends?(): Promise<FriendEntry[]>;
  addFriend?(input: {
    username?: string;
    userId?: number;
  }): Promise<FriendEntry>;
  removeFriend?(userId: number): Promise<boolean>;
  closeRoom?(roomId: number): Promise<RoomSummary>;
}

export interface LobbyGlobal {
  LobbyClient: new (config: {
    serverUrl: string;
    baseUrl?: string;
    persistSession?: boolean;
    logLevel?: 'silent' | 'error' | 'warn' | 'info' | 'debug';
  }) => LobbyClientLike;
}

declare global {
  interface Window {
    lobby?: LobbyGlobal;
  }
}

export function getLobbyGlobal(): LobbyGlobal {
  if (!window.lobby) {
    throw new Error(
      `Lobby SDK failed to load from ${LOBBY_SERVER_URL}/lobby.min.js`
    );
  }
  return window.lobby;
}

/**
 * Friends & room management helpers that use native LobbyClient methods when
 * present and gracefully fall back to direct REST requests if an older cached
 * copy of lobby.min.js is loaded.
 */
export async function fetchFriends(
  client: LobbyClientLike
): Promise<FriendEntry[]> {
  if (typeof client.listFriends === 'function') {
    return client.listFriends();
  }
  const token = client.session?.token;
  if (!token) throw new Error('Not signed in');
  const res = await fetch(`${LOBBY_SERVER_URL}/api/friends`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { message?: string };
    throw new Error(body.message || `Failed to load friends (${res.status})`);
  }
  const data = (await res.json()) as { friends: FriendEntry[] };
  return data.friends;
}

export async function addFriendByInput(
  client: LobbyClientLike,
  input: { username?: string; userId?: number }
): Promise<FriendEntry> {
  if (typeof client.addFriend === 'function') {
    return client.addFriend(input);
  }
  const token = client.session?.token;
  if (!token) throw new Error('Not signed in');
  const res = await fetch(`${LOBBY_SERVER_URL}/api/friends`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(input),
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { message?: string };
    throw new Error(body.message || `Failed to add friend (${res.status})`);
  }
  const data = (await res.json()) as { friend: FriendEntry };
  return data.friend;
}

export async function removeFriendById(
  client: LobbyClientLike,
  userId: number
): Promise<boolean> {
  if (typeof client.removeFriend === 'function') {
    return client.removeFriend(userId);
  }
  const token = client.session?.token;
  if (!token) throw new Error('Not signed in');
  const res = await fetch(
    `${LOBBY_SERVER_URL}/api/friends/${encodeURIComponent(String(userId))}`,
    {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    }
  );
  if (res.status === 404) return false;
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { message?: string };
    throw new Error(body.message || `Failed to remove friend (${res.status})`);
  }
  return true;
}

export async function closeRoomById(
  client: LobbyClientLike,
  roomId: number
): Promise<void> {
  if (typeof client.closeRoom === 'function') {
    await client.closeRoom(roomId);
    return;
  }
  const token = client.session?.token;
  if (!token) throw new Error('Not signed in');
  const res = await fetch(
    `${LOBBY_SERVER_URL}/api/rooms/${encodeURIComponent(String(roomId))}`,
    {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    }
  );
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { message?: string };
    throw new Error(body.message || `Failed to close room (${res.status})`);
  }
}
