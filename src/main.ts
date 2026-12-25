import { acquireAudioInputStream } from './audio-input.ts';
import {
  computeStageLayout,
  resolveSpotlightTarget,
  type SpotlightCandidate,
} from './grid-layout.ts';
import {
  addFriendByInput,
  closeRoomById,
  fetchFriends,
  getLobbyGlobal,
  LOBBY_SERVER_URL,
  removeFriendById,
  type AuthTokenResponse,
  type ChatMessageEntry,
  type FriendEntry,
  type LobbyClientLike,
  type LobbyRoomLike,
  type RoomConnectionEvent,
  type RoomSummary,
  type VadMode,
  type VideoChatLike,
  type VoicePeerState,
  type VoiceTransmissionMode,
} from './lobby-types.ts';
import { MicSelfTest, VadGateEvaluator, type VadSampleResult } from './self-test.ts';
import {
  formatKeyCode,
  getPeerStorageKey,
  meterPercentToRms,
  rmsToMeterPercent,
  SettingsStore,
  type CreatableRoomVisibility,
  type LayoutMode,
  type ThemePreference,
  type VoiceAppSettings,
} from './settings.ts';
import { ServiceWorkerUpdater } from './sw-update.ts';
import {
  supportsCamera,
  supportsScreenShare,
  VideoMediaManager,
  type ActiveVideoStream,
} from './video-media.ts';
import {
  buildInviteUrl,
  formatChatTime,
  formatVolumePercent,
  getAvatarHue,
  getInitials,
  getRoomCodeFromUrl,
  isEditableElement,
  parseMessageSegments,
  setRoomCodeInUrl,
  sortParticipantsStable,
} from './utils.ts';

interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

interface BadgeSpec {
  className: string;
  text: string;
}

interface SpeakerTileDom {
  key: string;
  isLocal: boolean;
  peerClientId: string | null;
  root: HTMLDivElement;
  videoHost: HTMLDivElement;
  actions: HTMLDivElement;
  fitBtn: HTMLButtonElement;
  flipBtn: HTMLButtonElement | null;
  audioBtn: HTMLButtonElement | null;
  pinBtn: HTMLButtonElement;
  avatarWrap: HTMLDivElement;
  avatarEl: HTMLDivElement;
  speakingBars: HTMLSpanElement;
  muteBadge: HTMLSpanElement;
  infoEl: HTMLDivElement;
  nameEl: HTMLDivElement;
  badgesEl: HTMLDivElement;
  lastFit: 'cover' | 'contain' | null;
  lastBadgesSig: string;
  lastAvatarKey: string;
  lastAvatarText: string;
  currentCamStream: ActiveVideoStream | null;
  hasVideo: boolean;
}

interface SpotlightAvatarDom {
  avatarWrap: HTMLDivElement;
  avatarEl: HTMLDivElement;
  speakingBars: HTMLSpanElement;
  muteBadge: HTMLSpanElement;
  nameEl: HTMLDivElement;
  lastAvatarKey: string;
  lastAvatarText: string;
}

function el<T extends HTMLElement = HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) {
    throw new Error(`Missing required DOM element: #${id}`);
  }
  return node as T;
}

class VoiceApp {
  #settings = new SettingsStore();
  #selfTest = new MicSelfTest();
  #roomMeterEvaluator = new VadGateEvaluator();

  #client: LobbyClientLike | null = null;
  #auth: AuthTokenResponse | null = null;
  #activeRoom: LobbyRoomLike | null = null;
  #videoMedia: VideoChatLike | null = null;
  #fallbackVideoMedia: VideoMediaManager | null = null;
  #videoStreams: ActiveVideoStream[] = [];
  #videoElements: Map<string, HTMLVideoElement> = new Map();
  #videoFitByKey: Map<string, 'cover' | 'contain'> = new Map();
  #pinnedSpotlightId: string | null = null;
  #tempSpotlightId: string | null = null;
  #lastActiveSpeakerId: string | null = null;
  #tiledSpotlightMinimized: boolean = false;
  #revealedTileKey: string | null = null;
  #spotlightControlsRevealed: boolean = false;
  #tileDomByKey: Map<string, SpeakerTileDom> = new Map();
  #spotlightAvatarDom: SpotlightAvatarDom | null = null;
  #lastSpotlightFitSvg: 'cover' | 'contain' | null = null;
  #lastSwitcherSig: string = '';
  #lastMinimizedSig: string = '';
  #lastConnectionEvent: RoomConnectionEvent | null = null;
  #micMeterTimerId: number | null = null;
  #chatMessages: ChatMessageEntry[] = [];
  #seenChatIds: Set<string> = new Set();
  #unreadChatCount: number = 0;
  #audioInputs: MediaDeviceInfo[] = [];
  #audioOutputs: MediaDeviceInfo[] = [];
  #videoInputs: MediaDeviceInfo[] = [];
  #rooms: RoomSummary[] = [];
  #friends: FriendEntry[] = [];
  #participants: VoicePeerState[] = [];
  #unsubRoom: Array<() => void> = [];
  #appliedPeerAudioKeys: Set<string> = new Set();

  #selectedVisibility: CreatableRoomVisibility = 'friends';
  #selectedPeerClientId: string | null = null;
  #selfTestLoopback: boolean = false;
  #bindingPttKey: boolean = false;
  #receiveOnlyMode: boolean = false;
  #deferredInstallPrompt: BeforeInstallPromptEvent | null = null;
  #stageLayoutRafId: number | null = null;
  #roomAudioStream: MediaStream | null = null;
  #activeRoomMicLabel: string = '';
  #activeRoomMicFallback: boolean = false;
  #activeRoomMicMismatch: boolean = false;

  constructor() {
    this.#selectedVisibility = this.#settings.get().defaultVisibility;
    this.#roomMeterEvaluator.setConfig({
      mode: this.#settings.get().vadMode,
      threshold: this.#settings.get().vadThreshold,
      holdMs: this.#settings.get().vadHoldMs,
    });
  }

  async init(): Promise<void> {
    // Normalize /index.html (e.g. from older installed PWA shortcuts) to the
    // canonical directory URL so website and installed PWA share one Lobby scope.
    if (/\/index\.html?$/i.test(window.location.pathname)) {
      const canonical = new URL(window.location.href);
      canonical.pathname = canonical.pathname.replace(/\/index\.html?$/i, '/');
      window.history.replaceState({}, '', canonical.toString());
    }

    this.#registerServiceWorker();
    this.#applyTheme(this.#settings.get().theme);
    this.#bindViewportSync();
    this.#bindEvents();
    this.#syncSettingsUi(this.#settings.get());
    this.#syncLayoutMenuUi();
    this.#syncVisibilityButtons();
    this.#updateAuthInviteBanner();
    void this.#refreshDevices();

    this.#setAuthLoading(true, 'Checking session…');

    try {
      this.#ensureLobbyClient();
    } catch (err) {
      this.#setAuthLoading(false);
      this.#showAuthError(
        err instanceof Error ? err.message : 'Failed to initialize Lobby SDK.'
      );
      this.#showView('auth');
      return;
    }

    // 1. Handle OAuth redirect callback if returning from Lobby sign-in.
    try {
      const callbackAuth = await this.#client!.handleRedirectCallback();
      if (callbackAuth) {
        this.#setAuthLoading(false);
        await this.#onSignedIn(callbackAuth);
        return;
      }
    } catch (err) {
      this.#setAuthLoading(false);
      this.#showAuthError(
        err instanceof Error ? err.message : 'Sign-in failed.'
      );
      this.#showView('auth');
      return;
    }

    // 2. Restore persisted session if still valid.
    try {
      const restored = await this.#client!.restoreSession();
      if (restored) {
        this.#setAuthLoading(false);
        await this.#onSignedIn(restored);
        return;
      }
    } catch {
      // Ignore restore errors and show sign-in view.
    }

    this.#setAuthLoading(false);
    this.#showView('auth');
  }

  #ensureLobbyClient(): LobbyClientLike {
    if (this.#client) return this.#client;
    const lobby = getLobbyGlobal();
    const canonicalBaseUrl = new URL('./', window.location.href).href;
    this.#client = new lobby.LobbyClient({
      serverUrl: LOBBY_SERVER_URL,
      baseUrl: canonicalBaseUrl,
      persistSession: true,
      logLevel: 'warn',
    });
    return this.#client;
  }

  #setAuthLoading(loading: boolean, label: string = 'Continue with Lobby'): void {
    const btn = el<HTMLButtonElement>('btn-sign-in');
    btn.disabled = loading;
    btn.textContent = loading ? label : 'Continue with Lobby';
  }

  // ---------------- View & Modal Navigation ----------------

  #showView(view: 'auth' | 'lobby' | 'room'): void {
    el('auth-view').classList.toggle('hidden', view !== 'auth');
    el('lobby-view').classList.toggle('hidden', view !== 'lobby');
    el('room-view').classList.toggle('hidden', view !== 'room');
    if (view === 'room') {
      this.#scheduleSpeakerGridLayout();
    }
  }

  #setLobbyTab(tab: 'rooms' | 'friends'): void {
    el('tab-rooms').classList.toggle('active', tab === 'rooms');
    el('tab-friends').classList.toggle('active', tab === 'friends');
    el('panel-rooms').classList.toggle('active', tab === 'rooms');
    el('panel-friends').classList.toggle('active', tab === 'friends');
  }

  #openSettingsModal(): void {
    this.#syncSettingsUi(this.#settings.get());
    this.#syncSelfTestControls();
    this.#renderActiveMicHint();
    void this.#refreshDevices();
    el('settings-modal').classList.remove('hidden');
  }

  #closeSettingsModal(): void {
    this.#bindingPttKey = false;
    this.#selfTest.stop();
    this.#syncSelfTestControls();
    el('settings-modal').classList.add('hidden');
  }

  #openInviteModal(): void {
    if (!this.#activeRoom) return;
    const room = this.#activeRoom.room;
    const code = room.code || '';
    el('invite-code-value').textContent = code || '—';

    const visNote = el('invite-visibility-note');
    if (room.visibility === 'friends') {
      visNote.textContent = 'Friends auto-allowed';
      visNote.className = 'tag tag-friends';
    } else if (room.visibility === 'public') {
      visNote.textContent = 'Public room';
      visNote.className = 'tag tag-public';
    } else {
      visNote.textContent = 'Link / code required';
      visNote.className = 'tag tag-private';
    }

    const canNativeShare = typeof navigator.share === 'function';
    el('btn-native-share').classList.toggle('hidden', !canNativeShare);

    this.#renderInviteFriendsList();
    el('invite-modal').classList.remove('hidden');
    void this.#refreshFriends();
  }

  #closeInviteModal(): void {
    el('invite-modal').classList.add('hidden');
  }

  #openPeerModal(clientId: string): void {
    const peer = this.#participants.find((p) => p.clientId === clientId);
    if (!peer) return;
    this.#selectedPeerClientId = clientId;
    this.#renderPeerModal(peer);
    el('peer-modal').classList.remove('hidden');
  }

  #closePeerModal(): void {
    this.#selectedPeerClientId = null;
    el('peer-modal').classList.add('hidden');
  }

  #openChatModal(): void {
    this.#unreadChatCount = 0;
    this.#syncChatUnreadBadge();
    this.#renderChatMessages();
    el('chat-modal').classList.remove('hidden');
    window.setTimeout(() => {
      const list = el('chat-messages');
      list.scrollTop = list.scrollHeight;
      el<HTMLInputElement>('chat-input').focus();
    }, 30);
  }

  #closeChatModal(): void {
    el('chat-modal').classList.add('hidden');
  }

  // ---------------- Feedback Helpers ----------------

  #toast(message: string, isError: boolean = false): void {
    const container = el('toast-container');
    const toast = document.createElement('div');
    toast.className = isError ? 'toast toast-error' : 'toast';
    toast.textContent = message;
    container.appendChild(toast);
    window.setTimeout(() => {
      toast.remove();
    }, 2800);
  }

  #showAuthError(message: string): void {
    const box = el('auth-error');
    box.textContent = message;
    box.classList.toggle('hidden', !message);
  }

  #showLobbyError(message: string): void {
    const box = el('lobby-error');
    box.textContent = message;
    box.classList.toggle('hidden', !message);
  }

  #showRoomBanner(message: string): void {
    const box = el('room-banner');
    box.textContent = message;
    box.classList.toggle('hidden', !message);
  }

  #updateAuthInviteBanner(): void {
    const code = getRoomCodeFromUrl(window.location.href);
    const banner = el('auth-invite-banner');
    if (code) {
      banner.textContent = `Invite detected for room ${code} — sign in to join automatically.`;
      banner.classList.remove('hidden');
    } else {
      banner.textContent = '';
      banner.classList.add('hidden');
    }
  }

  // ---------------- Auth Lifecycle ----------------

  async #startSignIn(): Promise<void> {
    this.#showAuthError('');
    let client: LobbyClientLike;
    try {
      client = this.#ensureLobbyClient();
    } catch (err) {
      this.#showAuthError(
        err instanceof Error
          ? `${err.message} Try reloading the page.`
          : 'Unable to initialize Lobby sign-in. Try reloading the page.'
      );
      return;
    }
    this.#setAuthLoading(true, 'Redirecting to Lobby…');
    try {
      await client.startRedirectAuth({
        scopes: ['profile', 'rooms', 'friends'],
      });
    } catch (err) {
      this.#setAuthLoading(false);
      this.#showAuthError(
        err instanceof Error ? err.message : 'Unable to start Lobby sign-in.'
      );
    }
  }

  async #onSignedIn(auth: AuthTokenResponse): Promise<void> {
    this.#auth = auth;
    this.#showAuthError('');
    this.#showLobbyError('');
    el('user-pill').textContent = `${auth.user.alias} (@${auth.user.username})`;
    this.#showView('lobby');

    const hasFriendsWrite =
      Array.isArray(auth.scopes) && auth.scopes.includes('friends');
    el('friends-scope-banner').classList.toggle('hidden', hasFriendsWrite);

    void this.#refreshFriends();

    const inviteCode = getRoomCodeFromUrl(window.location.href);
    if (inviteCode) {
      await this.#enterRoom({ code: inviteCode });
      if (this.#activeRoom) return;
    }

    await this.#refreshRooms();
  }

  async #handleLogout(): Promise<void> {
    if (this.#activeRoom) {
      await this.#leaveActiveRoom();
    }
    setRoomCodeInUrl(null);
    if (this.#client) {
      await this.#client.logout();
    }
    this.#auth = null;
    this.#rooms = [];
    this.#friends = [];
    this.#updateAuthInviteBanner();
    this.#showView('auth');
  }

  // ---------------- Rooms & Friends Data ----------------

  async #refreshRooms(): Promise<void> {
    if (!this.#client) return;
    try {
      this.#showLobbyError('');
      this.#rooms = await this.#client.listRooms();
      this.#renderRoomList();
    } catch (err) {
      this.#showLobbyError(
        err instanceof Error ? err.message : 'Failed to load rooms.'
      );
    }
  }

  async #refreshFriends(): Promise<void> {
    if (!this.#client || !this.#auth) return;
    try {
      this.#friends = await fetchFriends(this.#client);
      el('friends-count-badge').textContent = String(this.#friends.length);
      this.#renderFriendsList();
      if (!el('invite-modal').classList.contains('hidden')) {
        this.#renderInviteFriendsList();
      }
      if (this.#selectedPeerClientId) {
        const peer = this.#participants.find(
          (p) => p.clientId === this.#selectedPeerClientId
        );
        if (peer) this.#renderPeerModal(peer);
      }
    } catch {
      // If session lacks friends:read or offline, keep quiet until user acts.
    }
  }

  async #addFriend(rawUsername: string): Promise<boolean> {
    if (!this.#client) return false;
    const username = rawUsername.trim().replace(/^@+/, '');
    if (!username) return false;
    try {
      const friend = await addFriendByInput(this.#client, { username });
      this.#toast(`Added ${friend.alias} (@${friend.username})`);
      await this.#refreshFriends();
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to add friend.';
      if (/scope|first-party|403/i.test(msg)) {
        el('friends-scope-banner').classList.remove('hidden');
      }
      this.#toast(msg, true);
      return false;
    }
  }

  async #addFriendByUserId(userId: number, label: string): Promise<boolean> {
    if (!this.#client) return false;
    try {
      await addFriendByInput(this.#client, { userId });
      this.#toast(`Added ${label} to friends`);
      await this.#refreshFriends();
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to add friend.';
      this.#toast(msg, true);
      return false;
    }
  }

  async #removeFriend(userId: number, label: string): Promise<void> {
    if (!this.#client) return;
    try {
      await removeFriendById(this.#client, userId);
      this.#toast(`Removed ${label}`);
      await this.#refreshFriends();
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : 'Failed to remove friend.';
      this.#toast(msg, true);
    }
  }

  #isFriend(userId?: number): boolean {
    if (typeof userId !== 'number') return false;
    return this.#friends.some((f) => f.user_id === userId);
  }

  // ---------------- Lobby Rendering ----------------

  #renderRoomList(): void {
    const list = el('room-list');
    list.innerHTML = '';

    if (this.#rooms.length === 0) {
      const empty = document.createElement('li');
      empty.className = 'empty-state';
      empty.textContent = 'No open voice rooms yet — create one above!';
      list.appendChild(empty);
      return;
    }

    for (const room of this.#rooms) {
      const li = document.createElement('li');
      li.className = 'list-row';

      const main = document.createElement('div');
      main.className = 'list-row-main';

      const text = document.createElement('div');
      text.className = 'list-row-text';

      const title = document.createElement('div');
      title.className = 'list-row-title';
      title.textContent = room.name;

      const sub = document.createElement('div');
      sub.className = 'list-row-sub';

      const visTag = document.createElement('span');
      visTag.className = `tag tag-${room.visibility}`;
      visTag.textContent =
        room.visibility === 'private'
          ? 'Invite Only'
          : room.visibility === 'friends'
            ? 'Friends'
            : 'Public';
      sub.appendChild(visTag);

      const activeCount = room.active_players ?? 0;
      const countSpan = document.createElement('span');
      countSpan.textContent =
        activeCount === 1 ? '1 online' : `${activeCount} online`;
      sub.appendChild(countSpan);

      if (room.code) {
        const codeSpan = document.createElement('span');
        codeSpan.className = 'mono-value';
        codeSpan.textContent = room.code;
        sub.appendChild(codeSpan);
      }

      text.append(title, sub);
      main.appendChild(text);

      const actions = document.createElement('div');
      actions.className = 'list-row-actions';

      if (this.#auth && room.creator_user_id === this.#auth.user.id) {
        const closeBtn = document.createElement('button');
        closeBtn.type = 'button';
        closeBtn.className = 'btn btn-ghost btn-xs';
        closeBtn.textContent = 'Close';
        closeBtn.addEventListener('click', async () => {
          if (!this.#client) return;
          try {
            await closeRoomById(this.#client, room.id);
            this.#toast(`Closed "${room.name}"`);
            await this.#refreshRooms();
          } catch (err) {
            this.#toast(
              err instanceof Error ? err.message : 'Failed to close room.',
              true
            );
          }
        });
        actions.appendChild(closeBtn);
      }

      const joinBtn = document.createElement('button');
      joinBtn.type = 'button';
      joinBtn.className = 'btn btn-primary btn-sm';
      joinBtn.textContent = 'Join';
      joinBtn.addEventListener('click', () => {
        void this.#enterRoom({ roomId: room.id });
      });
      actions.appendChild(joinBtn);

      li.append(main, actions);
      list.appendChild(li);
    }
  }

  #renderFriendsList(): void {
    const list = el('friends-list');
    list.innerHTML = '';

    if (this.#friends.length === 0) {
      const empty = document.createElement('li');
      empty.className = 'empty-state';
      empty.textContent =
        'No friends yet. Add someone by their @username above.';
      list.appendChild(empty);
      return;
    }

    for (const friend of this.#friends) {
      const li = document.createElement('li');
      li.className = 'list-row';

      const main = document.createElement('div');
      main.className = 'list-row-main';

      const avatar = this.#createAvatarEl(
        friend.alias || friend.username,
        `u:${friend.user_id}`,
        true
      );
      const text = document.createElement('div');
      text.className = 'list-row-text';

      const title = document.createElement('div');
      title.className = 'list-row-title';
      title.textContent = friend.alias;

      const sub = document.createElement('div');
      sub.className = 'list-row-sub';
      sub.textContent = `@${friend.username}`;

      text.append(title, sub);
      main.append(avatar, text);

      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'btn btn-ghost btn-xs';
      removeBtn.textContent = 'Remove';
      removeBtn.addEventListener('click', () => {
        void this.#removeFriend(friend.user_id, friend.alias);
      });

      li.append(main, removeBtn);
      list.appendChild(li);
    }
  }

  #renderInviteFriendsList(): void {
    const list = el('invite-friends-list');
    list.innerHTML = '';

    if (this.#friends.length === 0) {
      const empty = document.createElement('li');
      empty.className = 'empty-state';
      empty.textContent =
        'Add friends above so they can see your Friends rooms automatically.';
      list.appendChild(empty);
      return;
    }

    const room = this.#activeRoom?.room;
    for (const friend of this.#friends) {
      const li = document.createElement('li');
      li.className = 'list-row';

      const main = document.createElement('div');
      main.className = 'list-row-main';

      const avatar = this.#createAvatarEl(
        friend.alias || friend.username,
        `u:${friend.user_id}`,
        true
      );
      const text = document.createElement('div');
      text.className = 'list-row-text';

      const title = document.createElement('div');
      title.className = 'list-row-title';
      title.textContent = friend.alias;

      const sub = document.createElement('div');
      sub.className = 'list-row-sub';
      const inRoom = this.#participants.some((p) => p.userId === friend.user_id);
      sub.textContent = inRoom
        ? `@${friend.username} · In this room`
        : room?.visibility === 'friends'
          ? `@${friend.username} · Can join from room list`
          : `@${friend.username}`;

      text.append(title, sub);
      main.append(avatar, text);

      const actionBtn = document.createElement('button');
      actionBtn.type = 'button';
      actionBtn.className = inRoom
        ? 'btn btn-ghost btn-xs'
        : 'btn btn-secondary btn-xs';
      actionBtn.disabled = inRoom;
      actionBtn.textContent = inRoom ? 'Joined' : 'Share Invite';
      actionBtn.addEventListener('click', () => {
        void this.#shareRoomInvite(friend.alias);
      });

      li.append(main, actionBtn);
      list.appendChild(li);
    }
  }

  // ---------------- Room Lifecycle ----------------

  async #createAndJoinRoom(): Promise<void> {
    if (!this.#client) return;
    const input = el<HTMLInputElement>('room-name-input');
    const name = input.value.trim() || 'Room';

    const btn = el<HTMLButtonElement>('btn-create-room');
    btn.disabled = true;
    try {
      this.#showLobbyError('');
      this.#settings.update({ defaultVisibility: this.#selectedVisibility });
      const created = await this.#client.createRoom({
        name,
        visibility: this.#selectedVisibility,
        persistenceMode: 'p2p_only',
      });
      input.value = '';
      await this.#enterRoom({ roomId: created.id });
    } catch (err) {
      this.#showLobbyError(
        err instanceof Error ? err.message : 'Failed to create room.'
      );
    } finally {
      btn.disabled = false;
    }
  }

  async #enterRoom(options: { roomId?: number; code?: string }): Promise<void> {
    if (!this.#client) return;
    if (this.#activeRoom) {
      await this.#leaveActiveRoom();
    }

    try {
      this.#showLobbyError('');
      const room = await this.#client.joinRoom(options);
      this.#activeRoom = room;
      this.#appliedPeerAudioKeys.clear();
      this.#receiveOnlyMode = false;
      this.#pinnedSpotlightId = null;
      this.#tempSpotlightId = null;
      this.#lastActiveSpeakerId = null;
      this.#tiledSpotlightMinimized = false;
      this.#revealedTileKey = null;
      this.#spotlightControlsRevealed = false;
      this.#videoFitByKey.clear();
      this.#chatMessages = [];
      this.#seenChatIds.clear();
      this.#unreadChatCount = 0;
      this.#syncChatUnreadBadge();

      // Prefer native Lobby SDK room.video (includes /stats media bandwidth tracking);
      // fall back to local VideoMediaManager only if an older cached lobby.min.js is loaded.
      let unsubVideo: () => void;
      if (room.video) {
        this.#videoMedia = room.video;
        this.#fallbackVideoMedia = null;
        this.#videoStreams = room.video.getStreams() as ActiveVideoStream[];
        unsubVideo = room.video.on('streams', (streams) => {
          this.#handleVideoStreamsChanged(streams as ActiveVideoStream[]);
        });
      } else {
        const fallback = new VideoMediaManager({
          localClientId: room.clientId,
          mesh: room.mesh,
          rtcConfiguration: room.rtcConfiguration,
        });
        this.#fallbackVideoMedia = fallback;
        this.#videoMedia = fallback as unknown as VideoChatLike;
        this.#videoStreams = [];
        unsubVideo = fallback.onChange((streams) => {
          this.#handleVideoStreamsChanged(streams);
        });
      }

      const unsubChat: Array<() => void> = [];
      if (room.state) {
        room.state.setDefaults({ messages: [] });
        const syncMessages = () => {
          const raw = room.state?.messages.get();
          this.#handleChatMessagesUpdated(Array.isArray(raw) ? raw : []);
        };
        unsubChat.push(room.state.messages.on(syncMessages));
        syncMessages();
      }

      if (room.room.code) {
        setRoomCodeInUrl(room.room.code);
      }

      el('room-title').textContent = room.room.name;
      this.#showRoomBanner('');
      this.#updateRoomConnectionStatus({
        status: room.connectionStatus,
        broadcasterClientId: null,
        epoch: room.epoch,
        attempt: 0,
      });

      const meshStatusUnsubs: Array<() => void> = [
        room.mesh.onPeerReady(() => {
          this.#refreshRoomConnectionDot();
        }),
        room.mesh.onPeerLeft(() => {
          this.#refreshRoomConnectionDot();
        }),
      ];
      if (typeof room.mesh.onPeerUpgraded === 'function') {
        meshStatusUnsubs.push(
          room.mesh.onPeerUpgraded(() => {
            this.#refreshRoomConnectionDot();
          })
        );
      }

      this.#unsubRoom = [
        room.onConnectionChange((event) => {
          this.#updateRoomConnectionStatus(event);
        }),
        room.onPeerPingUpdate(() => {
          this.#refreshRoomConnectionDot();
          this.#renderSpeakerGrid();
        }),
        room.voice.on('statechange', () => {
          this.#refreshRoomConnectionDot();
          this.#syncRoomDock();
          this.#renderSpotlight();
          this.#renderSpeakerGrid();
        }),
        ...meshStatusUnsubs,
        room.voice.on('level', (level, speaking, effectiveThreshold) => {
          this.#handleRoomMicLevel(level, speaking, effectiveThreshold);
        }),
        room.voice.on('participants', (participants) => {
          this.#participants = sortParticipantsStable(participants);
          this.#applyStoredPeerAudio(this.#participants);
          this.#syncRemoteScreenAudioVolumes();
          this.#renderSpotlight();
          this.#renderSpeakerGrid();
          if (this.#selectedPeerClientId) {
            const selected = this.#participants.find(
              (p) => p.clientId === this.#selectedPeerClientId
            );
            if (selected) {
              this.#renderPeerModal(selected);
            } else {
              this.#closePeerModal();
            }
          }
          if (!el('invite-modal').classList.contains('hidden')) {
            this.#renderInviteFriendsList();
          }
        }),
        unsubVideo,
        ...unsubChat,
      ];

      this.#participants = sortParticipantsStable(room.voice.getParticipants());
      this.#applyStoredPeerAudio(this.#participants);
      this.#showView('room');
      this.#syncRoomDock();
      this.#renderSpotlight();
      this.#renderSpeakerGrid();

      // Auto-connect voice audio on room entry.
      await this.#connectVoiceInRoom(false);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to join room.';
      this.#showLobbyError(msg);
      this.#toast(msg, true);
      if (options.code) {
        setRoomCodeInUrl(null);
      }
    }
  }

  #releaseRoomAudioStream(): void {
    this.#stopMicMeterPolling();
    if (this.#roomAudioStream) {
      for (const track of this.#roomAudioStream.getTracks()) {
        track.stop();
      }
      this.#roomAudioStream = null;
    }
    this.#activeRoomMicLabel = '';
    this.#activeRoomMicFallback = false;
    this.#activeRoomMicMismatch = false;
    this.#renderActiveMicHint();
  }

  #renderActiveMicHint(): void {
    const hint = document.getElementById('audio-input-hint');
    if (!hint) return;
    if (this.#selfTest.running) {
      const label = this.#selfTest.activeInputLabel || 'Default Microphone';
      if (this.#selfTest.fellBackToDefault) {
        hint.textContent = `Mic test active: ${label} (selected microphone unavailable — fell back to default).`;
      } else if (this.#selfTest.deviceMismatch) {
        hint.textContent = `Mic test active: ${label} (OS/browser overrode selected microphone).`;
      } else {
        hint.textContent = `Mic test active: ${label}`;
      }
      return;
    }
    if (this.#activeRoom?.voice.connected && !this.#receiveOnlyMode && this.#activeRoomMicLabel) {
      if (this.#activeRoomMicFallback) {
        hint.textContent = `Active in room: ${this.#activeRoomMicLabel} (selected microphone unavailable — fell back to default).`;
      } else if (this.#activeRoomMicMismatch) {
        hint.textContent = `Active in room: ${this.#activeRoomMicLabel} (OS/browser overrode selected microphone).`;
      } else {
        hint.textContent = `Active in room: ${this.#activeRoomMicLabel}`;
      }
      return;
    }
    hint.textContent =
      'Choose a specific microphone or follow your system default.';
  }

  async #connectVoiceInRoom(receiveOnly: boolean): Promise<void> {
    const room = this.#activeRoom;
    if (!room) return;
    const s = this.#settings.get();

    // Stop standalone mic test before opening the room's voice stream.
    if (this.#selfTest.running) {
      this.#selfTest.stop();
      this.#syncSelfTestControls();
    }

    // Release any previously owned microphone track before opening a new one.
    this.#releaseRoomAudioStream();

    try {
      this.#showRoomBanner('');
      this.#receiveOnlyMode = receiveOnly;
      let stream: MediaStream | undefined;
      if (!receiveOnly) {
        const acquired = await acquireAudioInputStream({
          deviceId: s.audioInputId || undefined,
          echoCancellation: s.echoCancellation,
          noiseSuppression: s.noiseSuppression,
          autoGainControl: s.autoGainControl,
        });
        stream = acquired.stream;
        this.#roomAudioStream = acquired.stream;
        this.#activeRoomMicLabel = acquired.activeLabel;
        this.#activeRoomMicFallback = acquired.fellBackToDefault;
        this.#activeRoomMicMismatch = acquired.deviceMismatch;
        if (acquired.fellBackToDefault) {
          this.#toast(
            `Saved microphone unavailable — using ${acquired.activeLabel || 'System Default'}.`
          );
        } else if (acquired.deviceMismatch) {
          this.#toast(
            `OS/browser routed audio to ${acquired.activeLabel || 'System Default'}.`
          );
        }
      }
      await room.voice.connect({
        mode: s.mode,
        muted: s.muted,
        receiveOnly,
        ...(stream ? { stream } : {}),
        vadMode: s.vadMode,
        vadThreshold: s.vadThreshold,
        vadHoldMs: s.vadHoldMs,
        masterVolume: s.masterVolume,
        outputDeviceId: s.audioOutputId || undefined,
      });
      this.#applyStoredPeerAudio(room.voice.getParticipants());
      this.#renderActiveMicHint();
      void this.#refreshDevices();
      this.#syncRoomDock();
      this.#renderSpeakerGrid();
    } catch (err) {
      this.#releaseRoomAudioStream();
      if (!receiveOnly) {
        // Fallback cleanly to listen-only so the user can still hear friends.
        const msg =
          err instanceof Error ? err.message : 'Microphone unavailable.';
        this.#showRoomBanner(
          `Mic unavailable (${msg}). Joined in listen-only mode — tap Audio to retry.`
        );
        try {
          await this.#connectVoiceInRoom(true);
        } catch {
          // Leave disconnected if even receive-only fails.
        }
      } else {
        this.#showRoomBanner(
          err instanceof Error ? err.message : 'Failed to connect voice.'
        );
      }
    }
  }

  async #leaveActiveRoom(): Promise<void> {
    const room = this.#activeRoom;
    this.#cleanupRoomState();
    setRoomCodeInUrl(null);
    if (room) {
      try {
        await room.leave();
      } catch {
        // Ignore leave errors.
      }
    }
    this.#showView('lobby');
    await this.#refreshRooms();
  }

  #cleanupRoomState(): void {
    this.#stopMicMeterPolling();
    this.#releaseRoomAudioStream();
    for (const unsub of this.#unsubRoom) {
      unsub();
    }
    this.#unsubRoom = [];
    this.#fallbackVideoMedia?.destroy();
    this.#fallbackVideoMedia = null;
    this.#videoMedia = null;
    this.#videoStreams = [];
    this.#exitSpotlightFullscreenIfActive();
    for (const video of this.#videoElements.values()) {
      this.#exitPipIfTarget(video);
      video.pause();
      video.srcObject = null;
    }
    this.#videoElements.clear();
    this.#videoFitByKey.clear();
    this.#pinnedSpotlightId = null;
    this.#tempSpotlightId = null;
    this.#lastActiveSpeakerId = null;
    this.#tiledSpotlightMinimized = false;
    this.#revealedTileKey = null;
    this.#spotlightControlsRevealed = false;
    this.#tileDomByKey.clear();
    this.#spotlightAvatarDom = null;
    this.#lastSpotlightFitSvg = null;
    this.#lastSwitcherSig = '';
    this.#lastMinimizedSig = '';
    this.#lastConnectionEvent = null;
    el('speaker-grid').innerHTML = '';
    el('spotlight-avatar-host').innerHTML = '';
    el('spotlight-switcher').innerHTML = '';
    el('minimized-shares').innerHTML = '';
    this.#closeLayoutMenu();
    this.#chatMessages = [];
    this.#seenChatIds.clear();
    this.#unreadChatCount = 0;
    this.#syncChatUnreadBadge();
    el('spotlight-stage').classList.add('hidden');
    el('minimized-shares').classList.add('hidden');
    this.#activeRoom = null;
    this.#participants = [];
    this.#appliedPeerAudioKeys.clear();
    this.#receiveOnlyMode = false;
    this.#closePeerModal();
    this.#closeInviteModal();
    this.#closeChatModal();
  }

  #applyStoredPeerAudio(participants: readonly VoicePeerState[]): void {
    const room = this.#activeRoom;
    if (!room) return;
    for (const peer of participants) {
      if (this.#appliedPeerAudioKeys.has(peer.clientId)) continue;
      this.#appliedPeerAudioKeys.add(peer.clientId);
      const stored = this.#settings.getPeerAudio(getPeerStorageKey(peer));
      if (stored.volume !== 1 || stored.muted) {
        room.voice.setPeerAudio(peer.clientId, {
          volume: stored.volume,
          muted: stored.muted,
        });
      }
    }
  }

  // ---------------- Video & Screen Share UI ----------------

  #handleVideoStreamsChanged(streams: ActiveVideoStream[]): void {
    const prevScreenKeys = new Set(
      this.#videoStreams.filter((s) => s.kind === 'screen').map((s) => s.key)
    );
    this.#videoStreams = streams;

    // Clean up cached <video> elements for stopped streams.
    const activeKeys = new Set(streams.map((s) => s.key));
    for (const [key, video] of this.#videoElements.entries()) {
      if (!activeKeys.has(key)) {
        this.#exitPipIfTarget(video);
        video.pause();
        video.srcObject = null;
        this.#videoElements.delete(key);
        this.#videoFitByKey.delete(key);
      }
    }

    // Auto-spotlight any newly started screen share (unless user hard-pinned something in spotlight mode).
    const newScreen = streams.find(
      (s) => s.kind === 'screen' && !prevScreenKeys.has(s.key)
    );
    if (newScreen) {
      this.#tiledSpotlightMinimized = false;
      if (!this.#pinnedSpotlightId) {
        this.#tempSpotlightId = null;
      }
      if (this.#settings.get().layoutMode === 'tiled') {
        this.#pinnedSpotlightId = `screen:${newScreen.key}`;
      }
    } else {
      const clearIfStoppedScreen = (id: string | null): string | null => {
        if (!id || !id.startsWith('screen:')) return id;
        const streamKey = id.slice('screen:'.length);
        return activeKeys.has(streamKey) ? id : null;
      };
      this.#pinnedSpotlightId = clearIfStoppedScreen(this.#pinnedSpotlightId);
      this.#tempSpotlightId = clearIfStoppedScreen(this.#tempSpotlightId);
      if (
        this.#settings.get().layoutMode === 'tiled' &&
        this.#pinnedSpotlightId?.startsWith('participant:')
      ) {
        // In tiled mode, a spotlighted camera tile is released if that camera stopped.
        const who = this.#pinnedSpotlightId.slice('participant:'.length);
        const camKey = who === 'local' ? 'local:camera' : `${who}:camera`;
        if (!activeKeys.has(camKey)) {
          this.#pinnedSpotlightId = null;
        }
      }
    }

    this.#syncRoomDock();
    this.#renderSpotlight();
    this.#renderSpeakerGrid();
  }

  #getStreamOwnerName(stream: ActiveVideoStream): string {
    if (stream.isLocal) {
      return this.#auth?.user.alias || 'You';
    }
    const peer = this.#participants.find(
      (p) => p.clientId === stream.ownerClientId
    );
    if (peer) return peer.alias || peer.username || 'Participant';
    const meshEntry = this.#activeRoom?.mesh.getPeerEntry(stream.ownerClientId);
    return meshEntry?.alias || meshEntry?.username || 'Participant';
  }

  #getStreamLabel(stream: ActiveVideoStream): string {
    const owner = stream.isLocal ? 'Your' : `${this.#getStreamOwnerName(stream)}'s`;
    return stream.kind === 'screen' ? `${owner} Screen` : `${owner} Camera`;
  }

  #getOrCreateVideoElement(stream: ActiveVideoStream): HTMLVideoElement {
    let video = this.#videoElements.get(stream.key);
    if (!video) {
      video = document.createElement('video');
      video.autoplay = true;
      video.playsInline = true;
      this.#videoElements.set(stream.key, video);
    }

    if (video.srcObject !== (stream.stream as unknown as MediaStream)) {
      video.srcObject = stream.stream as unknown as MediaStream;
      void video.play().catch(() => {
        // Ignore autoplay rejection.
      });
    }

    const shouldMirror =
      stream.isLocal &&
      stream.kind === 'camera' &&
      this.#videoMedia?.facingMode === 'user';
    video.classList.toggle('mirrored', shouldMirror);

    const fit = this.#getVideoFit(stream);
    video.classList.toggle('fit-contain', fit === 'contain');
    video.classList.toggle('fit-cover', fit === 'cover');

    // Local previews and camera videos are always muted (voice audio goes through room.voice).
    // Remote screen shares with system/tab audio obey masterVolume * peer volume & peer mute.
    if (stream.isLocal || stream.kind === 'camera' || !stream.hasAudio) {
      video.muted = true;
    } else {
      const peer = this.#participants.find(
        (p) => p.clientId === stream.ownerClientId
      );
      const peerMuted = peer?.muted ?? false;
      const peerVol = peer?.volume ?? 1;
      const masterVol = this.#settings.get().masterVolume;
      video.muted = peerMuted;
      video.volume = Math.min(1, Math.max(0, masterVol * peerVol));
      const outputId = this.#settings.get().audioOutputId;
      const sinkVideo = video as HTMLVideoElement & {
        setSinkId?: (id: string) => Promise<void>;
      };
      if (outputId && typeof sinkVideo.setSinkId === 'function') {
        void sinkVideo.setSinkId(outputId).catch(() => {});
      }
    }

    return video;
  }

  #syncRemoteScreenAudioVolumes(): void {
    for (const stream of this.#videoStreams) {
      if (!stream.isLocal && stream.kind === 'screen' && stream.hasAudio) {
        this.#getOrCreateVideoElement(stream);
      }
    }
  }

  #getVideoFit(stream: ActiveVideoStream): 'cover' | 'contain' {
    return (
      this.#videoFitByKey.get(stream.key) ??
      (stream.kind === 'screen' ? 'contain' : 'cover')
    );
  }

  #toggleVideoFit(stream: ActiveVideoStream): void {
    const next = this.#getVideoFit(stream) === 'cover' ? 'contain' : 'cover';
    this.#videoFitByKey.set(stream.key, next);
    const video = this.#videoElements.get(stream.key);
    if (video) {
      video.classList.toggle('fit-contain', next === 'contain');
      video.classList.toggle('fit-cover', next === 'cover');
    }
    this.#renderSpotlight();
    this.#renderSpeakerGrid();
  }

  #createFramingIconSvg(fit: 'cover' | 'contain'): string {
    if (fit === 'contain') {
      // Currently showing full video (contain) -> icon suggests expanding to fill (cover)
      return `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/></svg>`;
    }
    // Currently cropped to fill (cover) -> icon suggests fitting full video inside frame (contain)
    return `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><rect x="7" y="7" width="10" height="10" rx="1"/></svg>`;
  }

  #syncLayoutMenuUi(): void {
    const mode = this.#settings.get().layoutMode;
    const btn = el('btn-layout-menu');
    btn.classList.toggle('is-active', mode === 'spotlight');
    btn.title =
      mode === 'spotlight'
        ? 'Layout: Spotlight (click to change)'
        : 'Layout: Tiled (click to change)';
    for (const opt of document.querySelectorAll<HTMLButtonElement>(
      '#layout-menu .layout-option'
    )) {
      const isSelected = opt.dataset.layout === mode;
      opt.classList.toggle('active', isSelected);
      opt.setAttribute('aria-checked', String(isSelected));
    }
  }

  #toggleLayoutMenu(): void {
    const menu = el('layout-menu');
    const isHidden = menu.classList.toggle('hidden');
    el('btn-layout-menu').setAttribute('aria-expanded', String(!isHidden));
  }

  #closeLayoutMenu(): void {
    const menu = document.getElementById('layout-menu');
    if (menu && !menu.classList.contains('hidden')) {
      menu.classList.add('hidden');
      document
        .getElementById('btn-layout-menu')
        ?.setAttribute('aria-expanded', 'false');
    }
  }

  #setLayoutMode(mode: LayoutMode): void {
    this.#settings.update({ layoutMode: mode });
    this.#tempSpotlightId = null;
    this.#tiledSpotlightMinimized = false;
    this.#revealedTileKey = null;
    this.#spotlightControlsRevealed = false;
    this.#tileDomByKey.clear();
    this.#spotlightAvatarDom = null;
    this.#lastSpotlightFitSvg = null;
    this.#lastSwitcherSig = '';
    this.#lastMinimizedSig = '';
    this.#lastConnectionEvent = null;
    el('speaker-grid').innerHTML = '';
    el('spotlight-avatar-host').innerHTML = '';
    el('spotlight-switcher').innerHTML = '';
    el('minimized-shares').innerHTML = '';
    this.#closeLayoutMenu();
    this.#syncLayoutMenuUi();
    this.#renderSpotlight();
    this.#renderSpeakerGrid();
  }

  #resolveCurrentSpotlight(): {
    targetId: string | null;
    isPinned: boolean;
    isTempFocused: boolean;
    screenStream: ActiveVideoStream | null;
    videoStream: ActiveVideoStream | null;
    participant: VoicePeerState | null;
    isLocal: boolean;
    speaking: boolean;
    label: string;
  } {
    const room = this.#activeRoom;
    const layoutMode = this.#settings.get().layoutMode;

    const cameraByKey = new Map<string, ActiveVideoStream>();
    const screenByKey = new Map<string, ActiveVideoStream>();
    for (const s of this.#videoStreams) {
      if (s.kind === 'camera') cameraByKey.set(s.key, s);
      if (s.kind === 'screen') screenByKey.set(s.key, s);
    }

    const candidates: SpotlightCandidate[] = [];
    for (const s of screenByKey.values()) {
      candidates.push({
        id: `screen:${s.key}`,
        kind: 'screen',
        isLocal: s.isLocal,
        hasVideo: true,
      });
    }
    if (room && this.#auth) {
      const localSpeaking = room.voice.connected && room.voice.isSpeaking;
      candidates.push({
        id: 'participant:local',
        kind: 'participant',
        isLocal: true,
        speaking: localSpeaking,
        hasVideo: cameraByKey.has('local:camera'),
      });
      for (const peer of this.#participants) {
        candidates.push({
          id: `participant:${peer.clientId}`,
          kind: 'participant',
          isLocal: false,
          speaking: peer.voiceJoined && peer.speaking && !peer.muted,
          hasVideo: cameraByKey.has(`${peer.clientId}:camera`),
        });
      }
    }

    const resolved = resolveSpotlightTarget({
      layoutMode,
      candidates,
      pinnedId: this.#pinnedSpotlightId,
      tempFocusedId: this.#tempSpotlightId,
      lastActiveSpeakerId: this.#lastActiveSpeakerId,
      tiledSpotlightMinimized: this.#tiledSpotlightMinimized,
    });
    this.#lastActiveSpeakerId = resolved.nextLastActiveSpeakerId;

    if (!resolved.targetId) {
      return {
        targetId: null,
        isPinned: false,
        isTempFocused: false,
        screenStream: null,
        videoStream: null,
        participant: null,
        isLocal: false,
        speaking: false,
        label: '',
      };
    }

    if (resolved.targetId.startsWith('screen:')) {
      const streamKey = resolved.targetId.slice('screen:'.length);
      const screenStream = screenByKey.get(streamKey) ?? null;
      return {
        targetId: resolved.targetId,
        isPinned: resolved.isPinned,
        isTempFocused: resolved.isTempFocused,
        screenStream,
        videoStream: screenStream,
        participant: screenStream && !screenStream.isLocal
          ? (this.#participants.find(
              (p) => p.clientId === screenStream.ownerClientId
            ) ?? null)
          : null,
        isLocal: Boolean(screenStream?.isLocal),
        speaking: false,
        label: screenStream ? this.#getStreamLabel(screenStream) : 'Screen Share',
      };
    }

    if (resolved.targetId === 'participant:local') {
      const localCam = cameraByKey.get('local:camera') ?? null;
      const localSpeaking = Boolean(room?.voice.connected && room.voice.isSpeaking);
      return {
        targetId: resolved.targetId,
        isPinned: resolved.isPinned,
        isTempFocused: resolved.isTempFocused,
        screenStream: null,
        videoStream: localCam,
        participant: null,
        isLocal: true,
        speaking: localSpeaking,
        label: `${this.#auth?.user.alias || 'You'} (You)`,
      };
    }

    const clientId = resolved.targetId.slice('participant:'.length);
    const peer =
      this.#participants.find((p) => p.clientId === clientId) ?? null;
    const peerCam = cameraByKey.get(`${clientId}:camera`) ?? null;
    const peerSpeaking = Boolean(
      peer && peer.voiceJoined && peer.speaking && !peer.muted
    );
    return {
      targetId: resolved.targetId,
      isPinned: resolved.isPinned,
      isTempFocused: resolved.isTempFocused,
      screenStream: null,
      videoStream: peerCam,
      participant: peer,
      isLocal: false,
      speaking: peerSpeaking,
      label: peer?.alias || peer?.username || 'Participant',
    };
  }

  #exitSpotlightFullscreenIfActive(): void {
    const stage = el('spotlight-stage');
    const doc = document as Document & {
      webkitFullscreenElement?: Element | null;
      webkitExitFullscreen?: () => Promise<void> | void;
    };
    const fsEl = doc.fullscreenElement ?? doc.webkitFullscreenElement ?? null;
    if (fsEl && (fsEl === stage || stage.contains(fsEl))) {
      if (typeof doc.exitFullscreen === 'function') {
        void doc.exitFullscreen().catch(() => {});
      } else if (typeof doc.webkitExitFullscreen === 'function') {
        try {
          void Promise.resolve(doc.webkitExitFullscreen()).catch(() => {});
        } catch {
          // Ignore legacy fullscreen exit errors.
        }
      }
    }
  }

  #exitPipIfTarget(target: Element): void {
    const doc = document as Document & {
      pictureInPictureElement?: Element | null;
      exitPictureInPicture?: () => Promise<void>;
    };
    const pipEl = doc.pictureInPictureElement ?? null;
    if (
      pipEl &&
      (pipEl === target || target.contains(pipEl)) &&
      typeof doc.exitPictureInPicture === 'function'
    ) {
      void doc.exitPictureInPicture().catch(() => {});
    }
  }

  #ensureSpotlightAvatarDom(avatarHost: HTMLElement): SpotlightAvatarDom {
    if (this.#spotlightAvatarDom) {
      return this.#spotlightAvatarDom;
    }
    const avatarWrap = document.createElement('div');
    avatarWrap.className = 'avatar-wrap';

    const avatarEl = document.createElement('div');
    avatarEl.className = 'avatar';

    const speakingBars = this.#createSpeakingBars();
    speakingBars.classList.add('hidden');

    const muteBadge = document.createElement('span');
    muteBadge.className = 'tile-mute-badge hidden';
    muteBadge.textContent = '🔇';

    avatarWrap.append(avatarEl, speakingBars, muteBadge);

    const nameEl = document.createElement('div');
    nameEl.className = 'speaker-name';

    avatarHost.append(avatarWrap, nameEl);

    const dom: SpotlightAvatarDom = {
      avatarWrap,
      avatarEl,
      speakingBars,
      muteBadge,
      nameEl,
      lastAvatarKey: '',
      lastAvatarText: '',
    };
    this.#spotlightAvatarDom = dom;
    return dom;
  }

  #updateAvatarAppearance(
    avatarEl: HTMLElement,
    name: string,
    hueKey: string,
    prevKey: string,
    prevText: string
  ): { avatarKey: string; avatarText: string } {
    const initials = getInitials(name);
    if (prevKey !== hueKey) {
      const hue = getAvatarHue(hueKey);
      avatarEl.style.background = `linear-gradient(135deg, hsl(${hue}, 68%, 48%), hsl(${(hue + 38) % 360}, 68%, 38%))`;
    }
    if (prevText !== initials) {
      avatarEl.textContent = initials;
    }
    return { avatarKey: hueKey, avatarText: initials };
  }

  #renderSpotlight(): void {
    const stage = el('spotlight-stage');
    const frame = el('spotlight-frame');
    const host = el('spotlight-video-host');
    const avatarHost = el('spotlight-avatar-host');
    const switcher = el('spotlight-switcher');
    const minimizedBar = el('minimized-shares');

    const layoutMode = this.#settings.get().layoutMode;
    const spotlight = this.#resolveCurrentSpotlight();
    const screenShares = this.#videoStreams.filter((s) => s.kind === 'screen');

    if (!spotlight.targetId) {
      this.#exitSpotlightFullscreenIfActive();
      this.#exitPipIfTarget(host);
      stage.classList.add('hidden');
      if (host.firstChild) {
        host.textContent = '';
      }
      avatarHost.classList.add('hidden');

      // Show restore pills if any screen shares are active while minimized in tiled mode.
      if (screenShares.length > 0) {
        const minSig = screenShares
          .map((s) => `${s.key}:${this.#getStreamLabel(s)}`)
          .join('|');
        if (minSig !== this.#lastMinimizedSig) {
          this.#lastMinimizedSig = minSig;
          minimizedBar.innerHTML = '';
          for (const share of screenShares) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'share-chip';
            btn.innerHTML = `<span class="share-chip-dot"></span>`;
            btn.appendChild(document.createTextNode(`View ${this.#getStreamLabel(share)}`));
            btn.addEventListener('click', () => {
              this.#pinnedSpotlightId = `screen:${share.key}`;
              this.#tiledSpotlightMinimized = false;
              this.#renderSpotlight();
              this.#renderSpeakerGrid();
            });
            minimizedBar.appendChild(btn);
          }
        }
        minimizedBar.classList.remove('hidden');
      } else {
        minimizedBar.classList.add('hidden');
        if (this.#lastMinimizedSig !== '') {
          this.#lastMinimizedSig = '';
          minimizedBar.innerHTML = '';
        }
      }
      this.#updateSpeakerGridLayout();
      return;
    }

    minimizedBar.classList.add('hidden');
    if (this.#lastMinimizedSig !== '') {
      this.#lastMinimizedSig = '';
      minimizedBar.innerHTML = '';
    }
    stage.classList.remove('hidden');

    const hasVideo = Boolean(spotlight.videoStream);
    frame.classList.toggle('has-video', hasVideo);
    frame.classList.toggle('speaking', spotlight.speaking);
    frame.classList.toggle('controls-visible', this.#spotlightControlsRevealed);

    const labelEl = el('spotlight-label');
    if (labelEl.textContent !== spotlight.label) {
      labelEl.textContent = spotlight.label;
    }
    el('spotlight-pin-indicator').classList.toggle('hidden', !spotlight.isPinned);

    if (spotlight.videoStream) {
      avatarHost.classList.add('hidden');
      host.classList.remove('hidden');
      const video = this.#getOrCreateVideoElement(spotlight.videoStream);
      if (video.parentElement !== host) {
        host.textContent = '';
        host.appendChild(video);
      }
    } else {
      this.#exitSpotlightFullscreenIfActive();
      this.#exitPipIfTarget(host);
      if (host.firstChild) {
        host.textContent = '';
      }
      host.classList.add('hidden');
      avatarHost.classList.remove('hidden');

      const dom = this.#ensureSpotlightAvatarDom(avatarHost);
      const room = this.#activeRoom;
      let avatarName = spotlight.label;
      let avatarKey = 'default';
      let showMute = false;
      if (spotlight.isLocal && this.#auth) {
        avatarName = this.#auth.user.alias;
        avatarKey = `u:${this.#auth.user.id}`;
        const localMuted =
          !room?.voice.connected || room.voice.muted || this.#receiveOnlyMode;
        showMute = !spotlight.speaking && localMuted;
      } else if (spotlight.participant) {
        const peer = spotlight.participant;
        avatarName = peer.alias || peer.username || peer.clientId;
        avatarKey = getPeerStorageKey(peer);
        showMute = !spotlight.speaking && (peer.muted || peer.remoteMuted);
      }
      const nextAv = this.#updateAvatarAppearance(
        dom.avatarEl,
        avatarName,
        avatarKey,
        dom.lastAvatarKey,
        dom.lastAvatarText
      );
      dom.lastAvatarKey = nextAv.avatarKey;
      dom.lastAvatarText = nextAv.avatarText;
      dom.speakingBars.classList.toggle('hidden', !spotlight.speaking);
      dom.muteBadge.classList.toggle('hidden', !showMute);
      if (dom.nameEl.textContent !== spotlight.label) {
        dom.nameEl.textContent = spotlight.label;
      }
    }

    // Update overlay action buttons in spotlight view (only mutate when changed).
    const pinBtn = el('btn-spotlight-pin');
    pinBtn.classList.toggle('is-active', spotlight.isPinned);
    pinBtn.setAttribute('aria-pressed', String(spotlight.isPinned));
    const pinTitle = spotlight.isPinned ? 'Unpin from spotlight' : 'Pin to spotlight';
    if (pinBtn.title !== pinTitle) {
      pinBtn.title = pinTitle;
      pinBtn.setAttribute('aria-label', pinTitle);
    }

    const fitBtn = el('btn-spotlight-fit');
    if (spotlight.videoStream) {
      const fit = this.#getVideoFit(spotlight.videoStream);
      fitBtn.classList.remove('hidden');
      fitBtn.classList.toggle('is-active', fit === 'contain');
      fitBtn.setAttribute('aria-pressed', String(fit === 'contain'));
      const fitTitle =
        fit === 'contain'
          ? 'Framing: Fit full video (click to fill frame)'
          : 'Framing: Fill frame (click to fit full video)';
      if (fitBtn.title !== fitTitle) {
        fitBtn.title = fitTitle;
        fitBtn.setAttribute('aria-label', fitTitle);
      }
      if (this.#lastSpotlightFitSvg !== fit) {
        this.#lastSpotlightFitSvg = fit;
        fitBtn.innerHTML = this.#createFramingIconSvg(fit);
      }
    } else {
      fitBtn.classList.add('hidden');
    }

    const canFlipLocalCam = Boolean(
      spotlight.videoStream &&
        spotlight.videoStream.isLocal &&
        spotlight.videoStream.kind === 'camera'
    );
    el('btn-spotlight-flip').classList.toggle('hidden', !canFlipLocalCam);

    const hasRemotePeer = Boolean(!spotlight.isLocal && spotlight.participant);
    el('btn-spotlight-peer').classList.toggle('hidden', !hasRemotePeer);

    const canPip =
      hasVideo &&
      'pictureInPictureEnabled' in document &&
      Boolean(
        (document as Document & { pictureInPictureEnabled?: boolean })
          .pictureInPictureEnabled
      );
    el('btn-spotlight-pip').classList.toggle('hidden', !canPip);
    el('btn-spotlight-fullscreen').classList.toggle('hidden', !hasVideo);
    // Minimize button is only shown in Tiled layout mode (Spotlight mode always shows the spotlight view).
    el('btn-spotlight-close').classList.toggle(
      'hidden',
      layoutMode === 'spotlight'
    );

    // Switcher pills when multiple screen shares exist, or when a screen share is
    // active while another participant is spotlighted in Spotlight mode.
    const showSwitcher =
      screenShares.length > 1 ||
      (screenShares.length === 1 &&
        spotlight.targetId !== `screen:${screenShares[0].key}`);
    if (showSwitcher) {
      const swSig = `${layoutMode}|${spotlight.targetId}|${screenShares
        .map((s) => `${s.key}:${this.#getStreamLabel(s)}`)
        .join(',')}`;
      if (swSig !== this.#lastSwitcherSig) {
        this.#lastSwitcherSig = swSig;
        switcher.innerHTML = '';
        for (const share of screenShares) {
          const shareTargetId = `screen:${share.key}`;
          const chip = document.createElement('button');
          chip.type = 'button';
          chip.className = `share-chip${shareTargetId === spotlight.targetId ? ' active' : ''}`;
          chip.innerHTML = `<span class="share-chip-dot"></span>`;
          chip.appendChild(document.createTextNode(this.#getStreamLabel(share)));
          chip.addEventListener('click', (e) => {
            e.stopPropagation();
            if (this.#settings.get().layoutMode === 'spotlight') {
              if (this.#pinnedSpotlightId) {
                this.#pinnedSpotlightId = shareTargetId;
              } else {
                this.#tempSpotlightId = shareTargetId;
              }
              this.#spotlightControlsRevealed = true;
            } else {
              this.#pinnedSpotlightId = shareTargetId;
              this.#tiledSpotlightMinimized = false;
            }
            this.#renderSpotlight();
            this.#renderSpeakerGrid();
          });
          switcher.appendChild(chip);
        }
      }
      switcher.classList.remove('hidden');
    } else {
      switcher.classList.add('hidden');
      if (this.#lastSwitcherSig !== '') {
        this.#lastSwitcherSig = '';
        switcher.innerHTML = '';
      }
    }
    this.#updateSpeakerGridLayout();
  }

  async #toggleCamera(): Promise<void> {
    if (!this.#videoMedia) return;
    if (this.#videoMedia.isSharing('camera')) {
      this.#videoMedia.stopShare('camera');
      return;
    }
    const videoInputId = this.#settings.get().videoInputId;
    try {
      await this.#videoMedia.startCamera(
        videoInputId
          ? {
              videoConstraints: {
                deviceId: { ideal: videoInputId },
                width: { ideal: 1280 },
                height: { ideal: 720 },
                frameRate: { ideal: 30 },
              },
            }
          : {}
      );
      void this.#refreshDevices();
    } catch (err) {
      this.#toast(
        err instanceof Error ? err.message : 'Unable to access camera.',
        true
      );
    }
  }

  async #toggleScreenShare(): Promise<void> {
    if (!this.#videoMedia) return;
    if (this.#videoMedia.isSharing('screen')) {
      this.#videoMedia.stopShare('screen');
      return;
    }
    try {
      await this.#videoMedia.startScreenShare(true);
    } catch (err) {
      if (err instanceof Error && err.name === 'NotAllowedError') {
        return; // User cancelled screen picker.
      }
      this.#toast(
        err instanceof Error ? err.message : 'Unable to start screen share.',
        true
      );
    }
  }

  // ---------------- Ephemeral Room Text Chat ----------------

  #syncChatUnreadBadge(): void {
    const badge = el('chat-unread-badge');
    if (this.#unreadChatCount > 0) {
      badge.textContent =
        this.#unreadChatCount > 99 ? '99+' : String(this.#unreadChatCount);
      badge.classList.remove('hidden');
    } else {
      badge.textContent = '0';
      badge.classList.add('hidden');
    }
  }

  #handleChatMessagesUpdated(messages: ChatMessageEntry[]): void {
    const chatClosed = el('chat-modal').classList.contains('hidden');
    const localUserId = this.#auth?.user.id;
    let newlyArrivedRemote = 0;

    for (const msg of messages) {
      if (!msg || typeof msg.id !== 'string') continue;
      if (!this.#seenChatIds.has(msg.id)) {
        this.#seenChatIds.add(msg.id);
        if (chatClosed && msg.userId !== localUserId) {
          newlyArrivedRemote++;
        }
      }
    }

    this.#chatMessages = messages;
    if (newlyArrivedRemote > 0) {
      this.#unreadChatCount += newlyArrivedRemote;
      this.#syncChatUnreadBadge();
    }
    if (!chatClosed) {
      this.#renderChatMessages();
    }
  }

  #renderChatMessages(): void {
    const list = el('chat-messages');
    const nearBottom =
      list.scrollHeight - list.scrollTop - list.clientHeight < 60;
    list.innerHTML = '';

    if (this.#chatMessages.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'chat-empty';
      empty.textContent =
        'No messages yet — drop a link or quick note for the room.';
      list.appendChild(empty);
      return;
    }

    const localUserId = this.#auth?.user.id;
    for (const msg of this.#chatMessages) {
      const row = document.createElement('div');
      const isMine = localUserId !== undefined && msg.userId === localUserId;
      row.className = isMine ? 'chat-msg mine' : 'chat-msg';

      const meta = document.createElement('div');
      meta.className = 'chat-msg-meta';
      const author = document.createElement('span');
      author.textContent = isMine ? 'You' : msg.alias || 'Participant';
      const time = document.createElement('span');
      time.textContent = formatChatTime(msg.ts);
      meta.append(author, time);

      const bubble = document.createElement('div');
      bubble.className = 'chat-msg-bubble';
      for (const seg of parseMessageSegments(msg.text || '')) {
        if (seg.type === 'link' && seg.href) {
          const a = document.createElement('a');
          a.href = seg.href;
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
          a.textContent = seg.value;
          bubble.appendChild(a);
        } else {
          bubble.appendChild(document.createTextNode(seg.value));
        }
      }

      row.append(meta, bubble);
      list.appendChild(row);
    }

    if (nearBottom) {
      list.scrollTop = list.scrollHeight;
    }
  }

  async #sendChatMessage(): Promise<void> {
    const room = this.#activeRoom;
    const auth = this.#auth;
    if (!room?.state || !auth) return;

    const input = el<HTMLInputElement>('chat-input');
    const text = input.value.trim();
    if (!text) return;

    input.value = '';
    const entry: ChatMessageEntry = {
      id: `${room.clientId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      userId: auth.user.id,
      alias: auth.user.alias,
      text,
      ts: Date.now(),
    };
    this.#seenChatIds.add(entry.id);

    try {
      await room.state.ordered.messages.push(entry);
    } catch (err) {
      this.#toast(
        err instanceof Error ? err.message : 'Failed to send message.',
        true
      );
    }
  }

  // ---------------- Room UI Rendering ----------------

  #isUsingRelay(): boolean {
    const room = this.#activeRoom;
    if (!room) return false;
    const mesh = room.mesh;
    if (typeof mesh.getRelayedPeerIds === 'function') {
      if (mesh.getRelayedPeerIds().length > 0) return true;
    }
    const peerIds = new Set<string>(mesh.getReadyPeerIds());
    for (const peer of this.#participants) {
      peerIds.add(peer.clientId);
    }
    for (const id of peerIds) {
      if (mesh.isPeerRelayed?.(id) || mesh.isPeerUsingTurn?.(id)) {
        return true;
      }
    }
    return false;
  }

  #updateRoomConnectionStatus(event: RoomConnectionEvent): void {
    this.#lastConnectionEvent = event;
    this.#refreshRoomConnectionDot();
  }

  #refreshRoomConnectionDot(): void {
    const dot = el('room-status-dot');
    const room = this.#activeRoom;
    const status = this.#lastConnectionEvent?.status ?? room?.connectionStatus;
    const attempt = this.#lastConnectionEvent?.attempt ?? 0;

    let cls = 'status-dot status-disconnected';
    let label = 'Disconnected';

    if (!room || status === 'disconnected') {
      cls = 'status-dot status-disconnected';
      label = 'Disconnected';
    } else if (status === 'reconnecting') {
      cls = 'status-dot status-reconnecting';
      label = attempt > 1 ? `Reconnecting (${attempt})…` : 'Reconnecting…';
    } else if (!room.voice.connected) {
      cls = 'status-dot status-reconnecting';
      label = 'Connecting…';
    } else if (this.#isUsingRelay()) {
      cls = 'status-dot status-relayed';
      label = 'Connected via Relay';
    } else {
      cls = 'status-dot status-connected';
      label = 'Connected (Direct P2P)';
    }

    if (dot.className !== cls) {
      dot.className = cls;
    }
    if (dot.title !== label) {
      dot.title = label;
      dot.setAttribute('aria-label', label);
    }
  }

  #createAvatarEl(
    name: string,
    seed: string,
    small: boolean = false
  ): HTMLDivElement {
    const avatar = document.createElement('div');
    avatar.className = small ? 'avatar avatar-sm' : 'avatar';
    const hue = getAvatarHue(seed);
    avatar.style.background = `linear-gradient(135deg, hsl(${hue}, 68%, 48%), hsl(${(hue + 38) % 360}, 68%, 38%))`;
    avatar.textContent = getInitials(name);
    return avatar;
  }

  #getOrCreateSpeakerTileDom(
    key: string,
    isLocal: boolean,
    peerClientId: string | null
  ): SpeakerTileDom {
    const existing = this.#tileDomByKey.get(key);
    if (existing) return existing;

    const root = document.createElement('div');
    root.className = 'speaker-tile';
    root.dataset.tileKey = key;

    const videoHost = document.createElement('div');
    videoHost.className = 'tile-video-host hidden';

    const actions = document.createElement('div');
    actions.className = 'tile-video-actions hidden';

    const fitBtn = document.createElement('button');
    fitBtn.type = 'button';
    fitBtn.className = 'tile-mini-btn';

    let flipBtn: HTMLButtonElement | null = null;
    let audioBtn: HTMLButtonElement | null = null;

    if (isLocal) {
      flipBtn = document.createElement('button');
      flipBtn.type = 'button';
      flipBtn.className = 'tile-mini-btn';
      flipBtn.title = 'Switch camera';
      flipBtn.setAttribute('aria-label', 'Switch camera');
      flipBtn.innerHTML = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 0 1 15.36-6.36L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-15.36 6.36L3 16"/><path d="M8 16H3v5"/></svg>`;
      flipBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        void this.#videoMedia?.flipCamera().catch((err) => {
          this.#toast(
            err instanceof Error ? err.message : 'Unable to switch camera.',
            true
          );
        });
      });
    } else {
      audioBtn = document.createElement('button');
      audioBtn.type = 'button';
      audioBtn.className = 'tile-mini-btn';
      audioBtn.innerHTML = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="4" y1="21" x2="4" y2="14"/><line x1="4" y1="10" x2="4" y2="3"/><line x1="12" y1="21" x2="12" y2="12"/><line x1="12" y1="8" x2="12" y2="3"/><line x1="20" y1="21" x2="20" y2="16"/><line x1="20" y1="12" x2="20" y2="3"/><line x1="1" y1="14" x2="7" y2="14"/><line x1="9" y1="8" x2="15" y2="8"/><line x1="17" y1="16" x2="23" y2="16"/></svg>`;
    }

    const pinBtn = document.createElement('button');
    pinBtn.type = 'button';
    pinBtn.className = 'tile-mini-btn';
    pinBtn.title = 'Pin to spotlight';
    pinBtn.setAttribute('aria-label', 'Pin to spotlight');
    pinBtn.innerHTML = `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="17" x2="12" y2="22"/><path d="M5 17h14v-1.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6h1a2 2 0 0 0 0-4H8a2 2 0 0 0 0 4h1v4.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24Z"/></svg>`;

    if (isLocal && flipBtn) {
      actions.append(fitBtn, flipBtn, pinBtn);
    } else if (audioBtn) {
      actions.append(audioBtn, fitBtn, pinBtn);
    }

    const avatarWrap = document.createElement('div');
    avatarWrap.className = 'avatar-wrap';

    const avatarEl = document.createElement('div');
    avatarEl.className = 'avatar';

    const speakingBars = this.#createSpeakingBars();
    speakingBars.classList.add('hidden');

    const muteBadge = document.createElement('span');
    muteBadge.className = 'tile-mute-badge hidden';
    muteBadge.textContent = '🔇';

    avatarWrap.append(avatarEl, speakingBars, muteBadge);

    const infoEl = document.createElement('div');
    infoEl.className = 'tile-info';

    const nameEl = document.createElement('div');
    nameEl.className = 'speaker-name';

    const badgesEl = document.createElement('div');
    badgesEl.className = 'speaker-badges';

    infoEl.append(nameEl, badgesEl);
    root.append(videoHost, actions, avatarWrap, infoEl);

    const dom: SpeakerTileDom = {
      key,
      isLocal,
      peerClientId,
      root,
      videoHost,
      actions,
      fitBtn,
      flipBtn,
      audioBtn,
      pinBtn,
      avatarWrap,
      avatarEl,
      speakingBars,
      muteBadge,
      infoEl,
      nameEl,
      badgesEl,
      lastFit: null,
      lastBadgesSig: '',
      lastAvatarKey: '',
      lastAvatarText: '',
      currentCamStream: null,
      hasVideo: false,
    };

    const spotlightId = isLocal
      ? 'participant:local'
      : `participant:${peerClientId}`;

    const activateTile = () => {
      const isSpotlightMode = this.#settings.get().layoutMode === 'spotlight';
      if (isSpotlightMode && !this.#pinnedSpotlightId) {
        this.#tempSpotlightId = spotlightId;
        this.#spotlightControlsRevealed = true;
        this.#revealedTileKey = null;
        this.#renderSpotlight();
        this.#renderSpeakerGrid();
      } else if (dom.hasVideo) {
        const nextRevealed = this.#revealedTileKey === key ? null : key;
        if (this.#revealedTileKey && this.#revealedTileKey !== key) {
          this.#tileDomByKey
            .get(this.#revealedTileKey)
            ?.root.classList.remove('controls-visible');
        }
        this.#revealedTileKey = nextRevealed;
        dom.root.classList.toggle('controls-visible', nextRevealed === key);
      } else if (!isLocal && peerClientId) {
        this.#openPeerModal(peerClientId);
      }
    };

    root.addEventListener('click', (e) => {
      if ((e.target as HTMLElement | null)?.closest('.tile-mini-btn')) return;
      e.stopPropagation();
      activateTile();
    });
    root.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        activateTile();
      }
    });

    fitBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (dom.currentCamStream) {
        this.#toggleVideoFit(dom.currentCamStream);
      }
    });

    if (audioBtn && peerClientId) {
      audioBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.#openPeerModal(peerClientId);
      });
    }

    pinBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.#pinnedSpotlightId = spotlightId;
      this.#tempSpotlightId = null;
      this.#tiledSpotlightMinimized = false;
      this.#revealedTileKey = null;
      this.#spotlightControlsRevealed = true;
      this.#renderSpotlight();
      this.#renderSpeakerGrid();
    });

    this.#tileDomByKey.set(key, dom);
    return dom;
  }

  #reconcileTileBadges(dom: SpeakerTileDom, badges: readonly BadgeSpec[]): void {
    const sig = badges.map((b) => `${b.className}:${b.text}`).join('|');
    if (sig === dom.lastBadgesSig) return;
    dom.lastBadgesSig = sig;
    dom.badgesEl.textContent = '';
    for (const b of badges) {
      const span = document.createElement('span');
      span.className = b.className;
      span.textContent = b.text;
      dom.badgesEl.appendChild(span);
    }
  }

  #syncTileVideoAndButtons(
    dom: SpeakerTileDom,
    camStream: ActiveVideoStream | null,
    showVideo: boolean,
    displayName: string
  ): void {
    dom.hasVideo = showVideo;
    dom.currentCamStream = showVideo ? camStream : null;
    dom.root.classList.toggle('has-video', showVideo);
    dom.videoHost.classList.toggle('hidden', !showVideo);
    dom.actions.classList.toggle('hidden', !showVideo);
    dom.avatarWrap.classList.toggle('hidden', showVideo);

    if (showVideo && camStream) {
      const video = this.#getOrCreateVideoElement(camStream);
      if (video.parentElement !== dom.videoHost) {
        dom.videoHost.textContent = '';
        dom.videoHost.appendChild(video);
      }
      const fit = this.#getVideoFit(camStream);
      dom.fitBtn.classList.toggle('is-active', fit === 'contain');
      dom.fitBtn.setAttribute('aria-pressed', String(fit === 'contain'));
      const fitTitle =
        fit === 'contain'
          ? 'Framing: Fit full video (click to fill frame)'
          : 'Framing: Fill frame (click to fit full video)';
      if (dom.fitBtn.title !== fitTitle) {
        dom.fitBtn.title = fitTitle;
        dom.fitBtn.setAttribute('aria-label', fitTitle);
      }
      if (dom.lastFit !== fit) {
        dom.lastFit = fit;
        dom.fitBtn.innerHTML = this.#createFramingIconSvg(fit);
      }
      if (dom.audioBtn) {
        const audioTitle = `Volume & options for ${displayName}`;
        if (dom.audioBtn.title !== audioTitle) {
          dom.audioBtn.title = audioTitle;
          dom.audioBtn.setAttribute('aria-label', audioTitle);
        }
      }
      const pinAria = dom.isLocal
        ? 'Pin your camera to spotlight'
        : `Pin ${displayName}'s video to spotlight`;
      if (dom.pinBtn.getAttribute('aria-label') !== pinAria) {
        dom.pinBtn.setAttribute('aria-label', pinAria);
      }
    } else if (dom.videoHost.firstChild) {
      dom.videoHost.textContent = '';
    }
  }

  #renderSpeakerGrid(): void {
    const room = this.#activeRoom;
    if (!room || !this.#auth) return;

    const grid = el('speaker-grid');
    const layoutMode = this.#settings.get().layoutMode;
    const spotlight = this.#resolveCurrentSpotlight();
    const cameraByKey = new Map<string, ActiveVideoStream>();
    for (const s of this.#videoStreams) {
      if (s.kind === 'camera') {
        cameraByKey.set(s.key, s);
      }
    }

    const totalCount = 1 + this.#participants.length;
    const countText = String(totalCount);
    const countEl = el('room-count-text');
    if (countEl.textContent !== countText) {
      countEl.textContent = countText;
      const countTitle =
        totalCount === 1 ? '1 participant in room' : `${totalCount} participants in room`;
      countEl.parentElement?.setAttribute('title', countTitle);
      countEl.parentElement?.setAttribute('aria-label', countTitle);
    }

    const isSpotlightMode = layoutMode === 'spotlight';
    const presentKeys = new Set<string>(['local']);
    for (const peer of this.#participants) {
      presentKeys.add(`peer:${peer.clientId}`);
    }

    // Prune DOM nodes for participants who have left the room.
    for (const [key, dom] of this.#tileDomByKey.entries()) {
      if (!presentKeys.has(key)) {
        dom.root.remove();
        this.#tileDomByKey.delete(key);
        if (this.#revealedTileKey === key) {
          this.#revealedTileKey = null;
        }
      }
    }

    const orderedVisibleDoms: SpeakerTileDom[] = [];

    // 1. Local user tile (omitted from small strip when local user is in the Spotlight main view)
    const localSpotlightId = 'participant:local';
    if (!(isSpotlightMode && spotlight.targetId === localSpotlightId)) {
      const dom = this.#getOrCreateSpeakerTileDom('local', true, null);
      const localSpeaking = room.voice.connected && room.voice.isSpeaking;
      const localMuted =
        !room.voice.connected || room.voice.muted || this.#receiveOnlyMode;
      const localCam = cameraByKey.get('local:camera') ?? null;
      const showLocalVideoInTile =
        Boolean(localCam) && spotlight.videoStream?.key !== 'local:camera';
      const localSelectable = isSpotlightMode || showLocalVideoInTile;

      dom.root.classList.toggle('selectable', localSelectable);
      dom.root.classList.toggle('speaking', localSpeaking);
      dom.root.classList.toggle('locally-muted', false);
      dom.root.classList.toggle(
        'controls-visible',
        showLocalVideoInTile && this.#revealedTileKey === 'local'
      );
      const localRole = isSpotlightMode ? 'button' : 'listitem';
      if (dom.root.getAttribute('role') !== localRole) {
        dom.root.setAttribute('role', localRole);
      }
      if (localSelectable) {
        if (dom.root.tabIndex !== 0) dom.root.tabIndex = 0;
      } else {
        dom.root.removeAttribute('tabindex');
      }

      const localNameText = `${this.#auth.user.alias} (You)`;
      if (dom.nameEl.textContent !== localNameText) {
        dom.nameEl.textContent = localNameText;
      }

      const badges: BadgeSpec[] = [];
      if (!room.voice.connected) {
        badges.push({ className: 'mini-pill', text: 'Audio Off' });
      } else if (this.#receiveOnlyMode) {
        badges.push({ className: 'mini-pill', text: 'Listening' });
      } else if (room.voice.muted) {
        badges.push({ className: 'mini-pill mini-pill-danger', text: 'Muted' });
      } else if (localSpeaking) {
        badges.push({
          className: 'mini-pill mini-pill-speaking',
          text: 'Speaking',
        });
      } else if (room.voice.mode === 'push-to-talk') {
        badges.push({
          className: 'mini-pill mini-pill-accent',
          text: `PTT (${formatKeyCode(this.#settings.get().pttKey)})`,
        });
      } else if (room.voice.mode === 'open') {
        badges.push({ className: 'mini-pill mini-pill-accent', text: 'Open Mic' });
      }
      if (localCam && spotlight.videoStream?.key === 'local:camera') {
        badges.push({
          className: 'mini-pill mini-pill-accent',
          text: 'In Spotlight',
        });
      }
      this.#reconcileTileBadges(dom, badges);

      const nextAv = this.#updateAvatarAppearance(
        dom.avatarEl,
        this.#auth.user.alias,
        `u:${this.#auth.user.id}`,
        dom.lastAvatarKey,
        dom.lastAvatarText
      );
      dom.lastAvatarKey = nextAv.avatarKey;
      dom.lastAvatarText = nextAv.avatarText;
      dom.speakingBars.classList.toggle('hidden', !localSpeaking);
      dom.muteBadge.classList.toggle('hidden', localSpeaking || !localMuted);
      const localMuteTitle = this.#receiveOnlyMode ? 'Listen only' : 'Muted';
      if (dom.muteBadge.title !== localMuteTitle) {
        dom.muteBadge.title = localMuteTitle;
      }

      this.#syncTileVideoAndButtons(
        dom,
        localCam,
        showLocalVideoInTile,
        localNameText
      );
      orderedVisibleDoms.push(dom);
    }

    // 2. Remote peer tiles (omitted from small strip when that peer is in the Spotlight main view)
    for (const peer of this.#participants) {
      const peerSpotlightId = `participant:${peer.clientId}`;
      if (isSpotlightMode && spotlight.targetId === peerSpotlightId) {
        continue;
      }

      const peerTileKey = `peer:${peer.clientId}`;
      const dom = this.#getOrCreateSpeakerTileDom(
        peerTileKey,
        false,
        peer.clientId
      );
      const isSpeaking = peer.voiceJoined && peer.speaking && !peer.muted;
      const peerCamKey = `${peer.clientId}:camera`;
      const peerCam = cameraByKey.get(peerCamKey) ?? null;
      const showPeerVideoInTile =
        Boolean(peerCam) && spotlight.videoStream?.key !== peerCamKey;

      dom.root.classList.toggle('selectable', true);
      dom.root.classList.toggle('speaking', isSpeaking);
      dom.root.classList.toggle('locally-muted', peer.muted);
      dom.root.classList.toggle(
        'controls-visible',
        showPeerVideoInTile && this.#revealedTileKey === peerTileKey
      );
      if (dom.root.getAttribute('role') !== 'button') {
        dom.root.setAttribute('role', 'button');
      }
      if (dom.root.tabIndex !== 0) {
        dom.root.tabIndex = 0;
      }

      const displayName = peer.alias || peer.username || 'Participant';
      const ariaLabel = `${displayName}, volume ${formatVolumePercent(peer.volume)}`;
      if (dom.root.getAttribute('aria-label') !== ariaLabel) {
        dom.root.setAttribute('aria-label', ariaLabel);
      }
      if (dom.nameEl.textContent !== displayName) {
        dom.nameEl.textContent = displayName;
      }

      const badges: BadgeSpec[] = [];
      if (peer.muted) {
        badges.push({
          className: 'mini-pill mini-pill-danger',
          text: 'Muted by you',
        });
      } else if (!peer.voiceJoined) {
        badges.push({ className: 'mini-pill', text: 'No audio' });
      } else if (!peer.connected) {
        badges.push({ className: 'mini-pill', text: 'Connecting…' });
      } else if (peer.remoteMuted) {
        badges.push({ className: 'mini-pill', text: 'Mic muted' });
      } else if (isSpeaking) {
        badges.push({
          className: 'mini-pill mini-pill-speaking',
          text: 'Speaking',
        });
      }

      if (!peer.muted && Math.round(peer.volume * 100) !== 100) {
        badges.push({
          className: 'mini-pill mini-pill-accent',
          text: `Vol ${formatVolumePercent(peer.volume)}`,
        });
      }

      const rtt =
        typeof room.getPeerPing === 'function'
          ? room.getPeerPing(peer.clientId)
          : null;
      if (typeof rtt === 'number') {
        badges.push({ className: 'mini-pill', text: `${rtt} ms` });
      }
      this.#reconcileTileBadges(dom, badges);

      const nextAv = this.#updateAvatarAppearance(
        dom.avatarEl,
        peer.alias || peer.username || peer.clientId,
        getPeerStorageKey(peer),
        dom.lastAvatarKey,
        dom.lastAvatarText
      );
      dom.lastAvatarKey = nextAv.avatarKey;
      dom.lastAvatarText = nextAv.avatarText;
      dom.speakingBars.classList.toggle('hidden', !isSpeaking);
      const showPeerMute = !isSpeaking && (peer.muted || peer.remoteMuted);
      dom.muteBadge.classList.toggle('hidden', !showPeerMute);
      const peerMuteTitle = peer.muted ? 'Muted by you' : 'Peer muted mic';
      if (dom.muteBadge.title !== peerMuteTitle) {
        dom.muteBadge.title = peerMuteTitle;
      }

      this.#syncTileVideoAndButtons(
        dom,
        peerCam,
        showPeerVideoInTile,
        displayName
      );
      orderedVisibleDoms.push(dom);
    }

    // Reconcile grid children in-place: detach tiles moved to Spotlight, and only
    // insert/move a node when its position actually changed (preserves :hover & video!).
    const visibleRoots = new Set(orderedVisibleDoms.map((d) => d.root));
    for (const child of Array.from(grid.children)) {
      if (!visibleRoots.has(child as HTMLDivElement)) {
        child.remove();
      }
    }
    for (let i = 0; i < orderedVisibleDoms.length; i++) {
      const targetRoot = orderedVisibleDoms[i].root;
      if (grid.children[i] !== targetRoot) {
        grid.insertBefore(targetRoot, grid.children[i] ?? null);
      }
    }

    grid.classList.toggle('hidden', orderedVisibleDoms.length === 0);

    const hintText =
      this.#participants.length === 0
        ? 'You are the only one here — tap Invite to bring friends in.'
        : 'Tap any participant to adjust their volume or add them as a friend.';
    const hintEl = el('stage-hint');
    if (hintEl.textContent !== hintText) {
      hintEl.textContent = hintText;
    }

    this.#updateSpeakerGridLayout();
  }

  #scheduleSpeakerGridLayout(): void {
    if (this.#stageLayoutRafId !== null) return;
    this.#stageLayoutRafId = window.requestAnimationFrame(() => {
      this.#stageLayoutRafId = null;
      this.#updateSpeakerGridLayout();
    });
  }

  #updateSpeakerGridLayout(): void {
    const stage = document.querySelector<HTMLElement>('.speaker-stage');
    const grid = el('speaker-grid');
    if (!stage) return;

    const spotlight = this.#resolveCurrentSpotlight();
    const hasSpotlight = Boolean(spotlight.targetId);
    stage.classList.toggle('has-spotlight', hasSpotlight);

    const tileCount = grid.children.length;
    const stageStyles = window.getComputedStyle(stage);
    const padX =
      (parseFloat(stageStyles.paddingLeft) || 0) +
      (parseFloat(stageStyles.paddingRight) || 0);
    const padY =
      (parseFloat(stageStyles.paddingTop) || 0) +
      (parseFloat(stageStyles.paddingBottom) || 0);
    const stageGap = parseFloat(stageStyles.rowGap) || 14;

    const stageWidth = Math.max(0, stage.clientWidth - padX);
    const stageHeight = Math.max(0, stage.clientHeight - padY);
    if (stageWidth === 0 || stageHeight === 0) return;

    let reservedChromeHeight = 0;
    const hint = el('stage-hint');
    if (!hasSpotlight && hint.offsetHeight > 0) {
      reservedChromeHeight += hint.offsetHeight + stageGap;
    }
    const minimizedBar = el('minimized-shares');
    if (
      !minimizedBar.classList.contains('hidden') &&
      minimizedBar.offsetHeight > 0
    ) {
      reservedChromeHeight += minimizedBar.offsetHeight + stageGap;
    }
    const switcher = el('spotlight-switcher');
    if (
      hasSpotlight &&
      !switcher.classList.contains('hidden') &&
      switcher.offsetHeight > 0
    ) {
      reservedChromeHeight += switcher.offsetHeight + 8;
    }

    const layout = computeStageLayout({
      stageWidth,
      stageHeight,
      tileCount,
      hasSpotlight,
      reservedChromeHeight,
    });

    const isSideRail =
      hasSpotlight && layout.spotlightTilesPlacement === 'right';
    stage.classList.toggle('spotlight-side', isSideRail);

    if (hasSpotlight && layout.spotlightHeight > 0) {
      stage.style.setProperty('--spotlight-w', `${layout.spotlightWidth}px`);
      stage.style.setProperty('--spotlight-h', `${layout.spotlightHeight}px`);
    } else {
      stage.style.removeProperty('--spotlight-w');
      stage.style.removeProperty('--spotlight-h');
    }

    if (isSideRail && layout.railWidth > 0) {
      grid.style.setProperty('--rail-w', `${layout.railWidth}px`);
    } else {
      grid.style.removeProperty('--rail-w');
    }

    grid.style.setProperty('--grid-cols', String(layout.columns));
    grid.style.setProperty('--tile-w', `${layout.tileWidth}px`);
    grid.style.setProperty('--tile-h', `${layout.tileHeight}px`);
    grid.style.setProperty('--tile-gap', `${layout.gap}px`);
    stage.classList.toggle('is-scrollable', !layout.fitsWithoutScroll);
  }

  #createSpeakingBars(): HTMLSpanElement {
    const span = document.createElement('span');
    span.className = 'speaking-bars';
    span.setAttribute('aria-hidden', 'true');
    span.innerHTML = '<i></i><i></i><i></i>';
    return span;
  }

  #syncMicMeterPolling(): void {
    const room = this.#activeRoom;
    const shouldPoll =
      Boolean(room?.voice.connected) &&
      !this.#receiveOnlyMode &&
      room?.voice.mode !== 'voice-activity' &&
      typeof room?.voice.sampleVoiceActivity === 'function';

    if (shouldPoll && this.#micMeterTimerId === null) {
      this.#micMeterTimerId = window.setInterval(() => {
        this.#activeRoom?.voice.sampleVoiceActivity?.();
      }, 50);
    } else if (!shouldPoll && this.#micMeterTimerId !== null) {
      this.#stopMicMeterPolling();
    }
  }

  #stopMicMeterPolling(): void {
    if (this.#micMeterTimerId !== null) {
      window.clearInterval(this.#micMeterTimerId);
      this.#micMeterTimerId = null;
    }
  }

  #syncRoomDock(): void {
    this.#syncMicMeterPolling();
    const room = this.#activeRoom;
    const settings = this.#settings.get();
    const connected = Boolean(room?.voice.connected);
    const muted = room ? room.voice.muted : settings.muted;
    const mode = room ? room.voice.mode : settings.mode;
    const pttActive = Boolean(room?.voice.pushToTalkActive);

    // Mute button (also retries acquiring mic if currently in receive-only fallback or disconnected)
    const effectiveMuted = !connected || this.#receiveOnlyMode || muted;
    const muteBtn = el('btn-mute');
    muteBtn.classList.toggle('is-muted', effectiveMuted);
    muteBtn.setAttribute('aria-pressed', String(effectiveMuted));
    el('icon-mic-on').classList.toggle('hidden', effectiveMuted);
    el('icon-mic-off').classList.toggle('hidden', !effectiveMuted);
    el('btn-mute-label').textContent = this.#receiveOnlyMode
      ? 'Retry Mic'
      : effectiveMuted
        ? 'Unmute'
        : 'Mute';

    // Camera button
    const camBtn = el('btn-camera-toggle');
    camBtn.classList.toggle('hidden', !supportsCamera());
    const camOn = Boolean(this.#videoMedia?.isSharing('camera'));
    camBtn.classList.toggle('is-sharing', camOn);
    camBtn.setAttribute('aria-pressed', String(camOn));
    el('btn-camera-label').textContent = camOn ? 'Cam On' : 'Video';

    // Screen share button
    const screenBtn = el('btn-screen-toggle');
    screenBtn.classList.toggle('hidden', !supportsScreenShare());
    const screenOn = Boolean(this.#videoMedia?.isSharing('screen'));
    screenBtn.classList.toggle('is-sharing', screenOn);
    screenBtn.setAttribute('aria-pressed', String(screenOn));
    el('btn-screen-label').textContent = screenOn ? 'Sharing' : 'Screen';

    // Push-to-Talk button
    const pttBtn = el('btn-ptt');
    pttBtn.classList.toggle('hidden', mode !== 'push-to-talk');
    pttBtn.classList.toggle('is-active', pttActive);
    el('btn-ptt-label').textContent = pttActive
      ? 'Talking…'
      : `Hold (${formatKeyCode(settings.pttKey)})`;

    // Mode & threshold marker
    const liveThreshold =
      settings.vadMode === 'auto'
        ? (room?.voice.effectiveVadThreshold ??
          this.#roomMeterEvaluator.effectiveThreshold)
        : settings.vadThreshold;
    const threshPct = rmsToMeterPercent(liveThreshold);
    const dockThreshold = el('dock-meter-threshold');
    dockThreshold.style.left = `${threshPct.toFixed(1)}%`;
    dockThreshold.classList.toggle('hidden', mode !== 'voice-activity');

    el('dock-mode-label').textContent =
      mode === 'voice-activity'
        ? 'Voice Activity'
        : mode === 'push-to-talk'
          ? `Push to Talk · ${formatKeyCode(settings.pttKey)}`
          : 'Open Mic';

    const speakingLabel = el('dock-speaking-label');
    if (!connected) {
      speakingLabel.textContent = 'Disconnected';
      speakingLabel.classList.remove('live');
      el('dock-meter-fill').style.width = '0%';
      el('dock-meter-fill').classList.remove('gate-open');
    } else if (muted || this.#receiveOnlyMode) {
      speakingLabel.textContent = this.#receiveOnlyMode ? 'Listen Only' : 'Muted';
      speakingLabel.classList.remove('live');
    } else if (room?.voice.isSpeaking) {
      speakingLabel.textContent = 'Transmitting';
      speakingLabel.classList.add('live');
    } else {
      speakingLabel.textContent = 'Silent';
      speakingLabel.classList.remove('live');
    }
  }

  #handleRoomMicLevel(
    level: number,
    speaking: boolean,
    effectiveThreshold?: number
  ): void {
    const pct = rmsToMeterPercent(level);
    const fill = el('dock-meter-fill');
    fill.style.width = `${pct.toFixed(1)}%`;
    fill.classList.toggle('gate-open', speaking);

    const settings = this.#settings.get();
    const activeThreshold =
      settings.vadMode === 'auto'
        ? (effectiveThreshold ??
          this.#activeRoom?.voice.effectiveVadThreshold ??
          this.#roomMeterEvaluator.effectiveThreshold)
        : settings.vadThreshold;
    const dockThreshold = el('dock-meter-threshold');
    dockThreshold.style.left = `${rmsToMeterPercent(activeThreshold).toFixed(1)}%`;

    const speakingLabel = el('dock-speaking-label');
    if (this.#activeRoom?.voice.muted || this.#receiveOnlyMode) {
      speakingLabel.textContent = this.#receiveOnlyMode ? 'Listen Only' : 'Muted';
      speakingLabel.classList.remove('live');
    } else if (speaking) {
      speakingLabel.textContent = 'Transmitting';
      speakingLabel.classList.add('live');
    } else {
      speakingLabel.textContent = 'Silent';
      speakingLabel.classList.remove('live');
    }

    // Mirror live room mic level into the Settings self-test meter when Settings
    // is open and the standalone loopback test isn't actively running!
    if (
      !this.#selfTest.running &&
      !el('settings-modal').classList.contains('hidden')
    ) {
      const sample = this.#roomMeterEvaluator.evaluate(level, performance.now());
      this.#renderSelfTestSample(
        {
          ...sample,
          effectiveThreshold:
            effectiveThreshold ??
            this.#activeRoom?.voice.effectiveVadThreshold ??
            sample.effectiveThreshold,
          gateOpen:
            settings.mode === 'voice-activity' ? speaking : sample.gateOpen,
        },
        true
      );
    }
  }

  #renderPeerModal(peer: VoicePeerState): void {
    const name = peer.alias || peer.username || 'Participant';
    const avatar = el('peer-sheet-avatar');
    const hue = getAvatarHue(getPeerStorageKey(peer));
    avatar.style.background = `linear-gradient(135deg, hsl(${hue}, 68%, 48%), hsl(${(hue + 38) % 360}, 68%, 38%))`;
    avatar.textContent = getInitials(name);

    el('peer-sheet-name').textContent = name;
    const subParts: string[] = [];
    if (peer.username) subParts.push(`@${peer.username}`);
    if (peer.voiceJoined) {
      subParts.push(peer.connected ? 'Voice connected' : 'Connecting voice…');
    } else {
      subParts.push('Not in voice');
    }
    const rtt =
      typeof this.#activeRoom?.getPeerPing === 'function'
        ? this.#activeRoom.getPeerPing(peer.clientId)
        : null;
    if (typeof rtt === 'number') subParts.push(`${rtt} ms`);
    el('peer-sheet-sub').textContent = subParts.join(' · ');

    const pct = Math.round(peer.volume * 100);
    el<HTMLInputElement>('peer-volume-slider').value = String(pct);
    el('peer-volume-value').textContent = `${pct}%`;

    const muteBtn = el('btn-peer-mute');
    muteBtn.textContent = peer.muted ? 'Unmute User' : 'Mute User';
    muteBtn.classList.toggle('btn-danger', peer.muted);
    muteBtn.classList.toggle('btn-secondary', !peer.muted);

    const friendBtn = el<HTMLButtonElement>('btn-peer-friend');
    if (typeof peer.userId !== 'number') {
      friendBtn.classList.add('hidden');
    } else {
      friendBtn.classList.remove('hidden');
      const alreadyFriend = this.#isFriend(peer.userId);
      friendBtn.textContent = alreadyFriend ? 'Remove Friend' : 'Add Friend';
      friendBtn.classList.toggle('btn-secondary', alreadyFriend);
      friendBtn.classList.toggle('btn-primary', !alreadyFriend);
    }
  }

  // ---------------- Invite & Share Helpers ----------------

  async #shareRoomInvite(friendName?: string): Promise<void> {
    const code = this.#activeRoom?.room.code;
    const roomName = this.#activeRoom?.room.name || 'Voice Room';
    if (!code) {
      this.#toast('This room has no invite code.', true);
      return;
    }
    const inviteUrl = buildInviteUrl(window.location.href, code);
    const shareText = friendName
      ? `Hey ${friendName}, join my voice room "${roomName}": ${inviteUrl}`
      : `Join my voice room "${roomName}" (code ${code})`;

    if (typeof navigator.share === 'function') {
      try {
        await navigator.share({
          title: `Voice — ${roomName}`,
          text: shareText,
          url: inviteUrl,
        });
        return;
      } catch (err) {
        if (err instanceof Error && err.name === 'AbortError') return;
      }
    }

    await this.#copyToClipboard(
      inviteUrl,
      friendName
        ? `Invite link copied for ${friendName}`
        : 'Invite link copied!'
    );
  }

  async #copyToClipboard(text: string, successMessage: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      this.#toast(successMessage);
    } catch {
      this.#toast(text);
    }
  }

  // ---------------- Settings & Self-Test ----------------

  #applyTheme(theme: ThemePreference): void {
    const root = document.documentElement;
    if (theme === 'dark' || theme === 'light') {
      root.dataset.theme = theme;
    } else {
      delete root.dataset.theme;
    }

    const isLight =
      theme === 'light' ||
      (theme === 'system' &&
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-color-scheme: light)').matches);
    const meta = document.getElementById('meta-theme-color');
    if (meta) {
      meta.setAttribute('content', isLight ? '#f3f6fb' : '#0d1117');
    }
  }

  #syncSettingsUi(s: VoiceAppSettings): void {
    this.#applyTheme(s.theme);
    this.#syncLayoutMenuUi();

    for (const btn of document.querySelectorAll<HTMLButtonElement>(
      '.theme-row .seg-btn[data-theme-choice]'
    )) {
      btn.classList.toggle('active', btn.dataset.themeChoice === s.theme);
    }

    for (const btn of document.querySelectorAll<HTMLButtonElement>(
      '.mode-card[data-mode]'
    )) {
      btn.classList.toggle('active', btn.dataset.mode === s.mode);
    }

    el('ptt-key-row').classList.toggle('hidden', s.mode !== 'push-to-talk');
    el('btn-bind-ptt-key').textContent = this.#bindingPttKey
      ? 'Press any key…'
      : formatKeyCode(s.pttKey);

    for (const btn of document.querySelectorAll<HTMLButtonElement>(
      '.seg-btn[data-vad-mode]'
    )) {
      btn.classList.toggle('active', btn.dataset.vadMode === s.vadMode);
    }

    const isAutoVad = s.vadMode === 'auto';
    el('vad-sensitivity-hint').textContent = isAutoVad
      ? 'Automatically adapts to your mic volume and background noise.'
      : "Speak normally and slide the threshold line just above your room's background noise.";
    el('vad-threshold-group').classList.toggle('is-auto', isAutoVad);
    const threshSlider = el<HTMLInputElement>('vad-threshold-slider');
    threshSlider.disabled = isAutoVad;

    const threshPct = Math.round(rmsToMeterPercent(s.vadThreshold));
    threshSlider.value = String(threshPct);

    const displayedThreshold = isAutoVad
      ? (this.#activeRoom?.voice.effectiveVadThreshold ??
        this.#roomMeterEvaluator.effectiveThreshold)
      : s.vadThreshold;
    el('vad-threshold-value').textContent = isAutoVad
      ? `Auto · ${displayedThreshold.toFixed(3)}`
      : s.vadThreshold.toFixed(3);
    el('selftest-meter-threshold').style.left = `${rmsToMeterPercent(displayedThreshold).toFixed(1)}%`;

    el<HTMLInputElement>('vad-hold-slider').value = String(s.vadHoldMs);
    el('vad-hold-value').textContent = `${s.vadHoldMs} ms`;

    const masterPct = Math.round(s.masterVolume * 100);
    el<HTMLInputElement>('master-volume-slider').value = String(masterPct);
    el('master-volume-value').textContent = `${masterPct}%`;

    el<HTMLInputElement>('toggle-echo').checked = s.echoCancellation;
    el<HTMLInputElement>('toggle-noise').checked = s.noiseSuppression;
    el<HTMLInputElement>('toggle-agc').checked = s.autoGainControl;

    this.#roomMeterEvaluator.setConfig({
      mode: s.vadMode,
      threshold: s.vadThreshold,
      holdMs: s.vadHoldMs,
    });
    if (this.#selfTest.running) {
      this.#selfTest.updateConfig({
        vadMode: s.vadMode,
        threshold: s.vadThreshold,
        holdMs: s.vadHoldMs,
        masterVolume: s.masterVolume,
      });
    }

    if (this.#activeRoom) {
      this.#activeRoom.voice.setMode(s.mode);
      this.#activeRoom.voice.setVadConfig({
        mode: s.vadMode,
        threshold: s.vadThreshold,
        holdMs: s.vadHoldMs,
      });
      this.#activeRoom.voice.setMasterVolume(s.masterVolume);
      this.#syncRemoteScreenAudioVolumes();
      this.#syncRoomDock();
      this.#renderSpeakerGrid();
    }
  }

  #syncSelfTestControls(): void {
    const running = this.#selfTest.running;
    const toggleBtn = el('btn-selftest-toggle');
    toggleBtn.textContent = running ? 'Stop Mic Test' : 'Start Mic Test';
    toggleBtn.classList.toggle('btn-danger', running);
    toggleBtn.classList.toggle('btn-primary', !running);

    const lbBtn = el('btn-selftest-loopback');
    lbBtn.textContent = this.#selfTestLoopback
      ? 'Hear Myself: On'
      : 'Hear Myself: Off';
    lbBtn.setAttribute('aria-pressed', String(this.#selfTestLoopback));
    lbBtn.classList.toggle('btn-primary', this.#selfTestLoopback);
    lbBtn.classList.toggle('btn-secondary', !this.#selfTestLoopback);

    if (!running && !this.#activeRoom?.voice.connected) {
      el('selftest-meter-fill').style.width = '0%';
      el('selftest-meter-fill').classList.remove('gate-open');
      el('selftest-meter-peak').classList.remove('visible');
      el('selftest-rms-readout').textContent = 'Level: 0.000';
      const pill = el('selftest-gate-pill');
      pill.textContent = 'Idle';
      pill.className = 'gate-pill gate-closed';
    }
  }

  #renderSelfTestSample(sample: VadSampleResult, fromRoom: boolean): void {
    const pct = rmsToMeterPercent(sample.rms);
    const peakPct = rmsToMeterPercent(sample.peak);
    const threshPct = rmsToMeterPercent(sample.effectiveThreshold);

    const fill = el('selftest-meter-fill');
    fill.style.width = `${pct.toFixed(1)}%`;
    fill.classList.toggle('gate-open', sample.gateOpen);

    const peak = el('selftest-meter-peak');
    peak.style.left = `${peakPct.toFixed(1)}%`;
    peak.classList.toggle('visible', sample.peak > 0.002);

    el('selftest-meter-threshold').style.left = `${threshPct.toFixed(1)}%`;
    if (this.#settings.get().vadMode === 'auto') {
      el('vad-threshold-value').textContent =
        `Auto · ${sample.effectiveThreshold.toFixed(3)}`;
    }

    el('selftest-rms-readout').textContent = `Level: ${sample.rms.toFixed(3)}`;

    const pill = el('selftest-gate-pill');
    if (sample.gateOpen) {
      pill.textContent = fromRoom ? 'Live · Gate Open' : 'Gate Open';
      pill.className = 'gate-pill gate-open';
    } else {
      pill.textContent = fromRoom ? 'Live · Silent' : 'Gate Closed';
      pill.className = 'gate-pill gate-closed';
    }
  }

  async #toggleSelfTest(): Promise<void> {
    const errEl = el('selftest-error');
    errEl.classList.add('hidden');
    errEl.textContent = '';

    if (this.#selfTest.running) {
      this.#selfTest.stop();
      this.#syncSelfTestControls();
      return;
    }

    const s = this.#settings.get();
    try {
      const acquired = await this.#selfTest.start({
        vadMode: s.vadMode,
        threshold: s.vadThreshold,
        holdMs: s.vadHoldMs,
        loopback: this.#selfTestLoopback,
        masterVolume: s.masterVolume,
        outputDeviceId: s.audioOutputId || undefined,
        audioConstraints: {
          echoCancellation: s.echoCancellation,
          noiseSuppression: s.noiseSuppression,
          autoGainControl: s.autoGainControl,
          deviceId: s.audioInputId || undefined,
        },
        onSample: (sample) => {
          this.#renderSelfTestSample(sample, false);
        },
        onStop: () => {
          this.#syncSelfTestControls();
          this.#renderActiveMicHint();
        },
      });
      if (acquired.fellBackToDefault) {
        this.#toast(
          `Saved microphone unavailable — testing ${acquired.activeLabel || 'System Default'}.`
        );
      } else if (acquired.deviceMismatch) {
        this.#toast(
          `OS/browser routed mic test to ${acquired.activeLabel || 'System Default'}.`
        );
      }
      this.#renderActiveMicHint();
      void this.#refreshDevices();
      this.#syncSelfTestControls();
    } catch (err) {
      errEl.textContent =
        err instanceof Error ? err.message : 'Unable to access microphone.';
      errEl.classList.remove('hidden');
      this.#syncSelfTestControls();
      this.#renderActiveMicHint();
    }
  }

  #syncVisibilityButtons(): void {
    for (const btn of document.querySelectorAll<HTMLButtonElement>(
      '.visibility-row .seg-btn'
    )) {
      btn.classList.toggle(
        'active',
        btn.dataset.visibility === this.#selectedVisibility
      );
    }
  }

  // ---------------- Viewport & Media Devices ----------------

  #bindViewportSync(): void {
    const syncViewport = () => {
      const vv = window.visualViewport;
      if (vv) {
        document.documentElement.style.setProperty(
          '--vvh',
          `${Math.round(vv.height)}px`
        );
        document.documentElement.style.setProperty(
          '--vvt',
          `${Math.round(vv.offsetTop)}px`
        );
      } else {
        document.documentElement.style.setProperty(
          '--vvh',
          `${window.innerHeight}px`
        );
        document.documentElement.style.setProperty('--vvt', '0px');
      }

      if (!el('chat-modal').classList.contains('hidden')) {
        const list = el('chat-messages');
        list.scrollTop = list.scrollHeight;
      }
      if (!el('room-view').classList.contains('hidden')) {
        this.#scheduleSpeakerGridLayout();
      }
    };

    syncViewport();
    window.addEventListener('resize', syncViewport);
    window.visualViewport?.addEventListener('resize', syncViewport);
    window.visualViewport?.addEventListener('scroll', syncViewport);
    document.addEventListener('fullscreenchange', () => {
      if (!el('room-view').classList.contains('hidden')) {
        this.#scheduleSpeakerGridLayout();
      }
    });

    const stage = document.querySelector<HTMLElement>('.speaker-stage');
    if (stage && typeof ResizeObserver === 'function') {
      const ro = new ResizeObserver(() => {
        if (!el('room-view').classList.contains('hidden')) {
          this.#scheduleSpeakerGridLayout();
        }
      });
      ro.observe(stage);
    }
  }

  #supportsAudioOutputSelection(): boolean {
    const audioCtxProto = (
      globalThis as unknown as {
        AudioContext?: { prototype?: Record<string, unknown> };
      }
    ).AudioContext?.prototype;
    const mediaElProto = (
      globalThis as unknown as {
        HTMLMediaElement?: { prototype?: Record<string, unknown> };
      }
    ).HTMLMediaElement?.prototype;
    return Boolean(
      (audioCtxProto && typeof audioCtxProto.setSinkId === 'function') ||
        (mediaElProto && typeof mediaElProto.setSinkId === 'function')
    );
  }

  async #refreshDevices(): Promise<void> {
    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices?.enumerateDevices
    ) {
      return;
    }

    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      this.#audioInputs = devices.filter(
        (d) => d.kind === 'audioinput' && d.deviceId
      );
      this.#audioOutputs = devices.filter(
        (d) => d.kind === 'audiooutput' && d.deviceId
      );
      this.#videoInputs = devices.filter(
        (d) => d.kind === 'videoinput' && d.deviceId
      );
      this.#renderDeviceSelects();
    } catch {
      // Ignore enumerateDevices errors when permissions are restricted.
    }
  }

  #populateDeviceSelect(
    selectEl: HTMLSelectElement,
    devices: readonly MediaDeviceInfo[],
    defaultLabel: string,
    fallbackPrefix: string,
    selectedId: string
  ): void {
    selectEl.innerHTML = '';
    const defaultOpt = document.createElement('option');
    defaultOpt.value = '';
    defaultOpt.textContent = defaultLabel;
    selectEl.appendChild(defaultOpt);

    const seen = new Set<string>();
    let idx = 1;
    for (const dev of devices) {
      if (dev.deviceId === 'default' || seen.has(dev.deviceId)) continue;
      seen.add(dev.deviceId);
      const opt = document.createElement('option');
      opt.value = dev.deviceId;
      opt.textContent = dev.label || `${fallbackPrefix} ${idx}`;
      selectEl.appendChild(opt);
      idx++;
    }

    selectEl.value = seen.has(selectedId) ? selectedId : '';
  }

  #renderDeviceSelects(): void {
    const s = this.#settings.get();
    this.#populateDeviceSelect(
      el<HTMLSelectElement>('select-audio-input'),
      this.#audioInputs,
      'System Default',
      'Microphone',
      s.audioInputId
    );
    this.#populateDeviceSelect(
      el<HTMLSelectElement>('select-video-input'),
      this.#videoInputs,
      'Default Camera',
      'Camera',
      s.videoInputId
    );

    const outSelect = el<HTMLSelectElement>('select-audio-output');
    const outHint = el('audio-output-hint');
    const canRouteOutput = this.#supportsAudioOutputSelection();
    this.#populateDeviceSelect(
      outSelect,
      this.#audioOutputs,
      'System Default',
      'Speaker',
      s.audioOutputId
    );
    outSelect.disabled = !canRouteOutput;

    if (!canRouteOutput) {
      outHint.textContent =
        'Speakerphone / audio output routing is controlled by your OS on this browser (e.g. Control Center on iOS).';
      outHint.classList.remove('hidden');
    } else if (this.#audioOutputs.length === 0) {
      outHint.textContent =
        'Grant microphone permission or join a room to list available speakers & Bluetooth outputs.';
      outHint.classList.remove('hidden');
    } else {
      outHint.textContent = '';
      outHint.classList.add('hidden');
    }
  }

  async #applyAudioOutputDevice(deviceId: string): Promise<void> {
    if (this.#activeRoom?.voice.setOutputDevice) {
      await this.#activeRoom.voice.setOutputDevice(deviceId);
    }
    for (const stream of this.#videoStreams) {
      if (!stream.isLocal && stream.kind === 'screen' && stream.hasAudio) {
        const video = this.#videoElements.get(stream.key) as
          | (HTMLVideoElement & { setSinkId?: (id: string) => Promise<void> })
          | undefined;
        if (video && typeof video.setSinkId === 'function') {
          void video.setSinkId(deviceId).catch(() => {});
        }
      }
    }
    if (this.#selfTest.running) {
      this.#selfTest.updateConfig({ outputDeviceId: deviceId });
    }
  }

  // ---------------- PWA Install & Service Worker ----------------

  #syncInstallButtons(): void {
    const show = this.#deferredInstallPrompt !== null;
    el('btn-install-auth').classList.toggle('hidden', !show);
    el('btn-install-lobby').classList.toggle('hidden', !show);
    el('btn-install-settings').classList.toggle('hidden', !show);
  }

  async #triggerInstallPrompt(): Promise<void> {
    if (!this.#deferredInstallPrompt) return;
    await this.#deferredInstallPrompt.prompt();
    const choice = await this.#deferredInstallPrompt.userChoice;
    if (choice.outcome === 'accepted') {
      this.#deferredInstallPrompt = null;
      this.#syncInstallButtons();
    }
  }

  #showUpdateBanner(): void {
    const reloadBtn = el<HTMLButtonElement>('btn-sw-reload');
    reloadBtn.disabled = false;
    reloadBtn.textContent = 'Reload';
    el('sw-update-banner').classList.remove('hidden');
  }

  #hideUpdateBanner(): void {
    el('sw-update-banner').classList.add('hidden');
  }

  #registerServiceWorker(): void {
    if (!('serviceWorker' in navigator)) return;

    const updater = new ServiceWorkerUpdater({
      container: navigator.serviceWorker,
      scriptUrl: './sw.js',
      onUpdateAvailable: () => {
        this.#showUpdateBanner();
      },
      reload: () => {
        window.location.reload();
      },
    });

    el('btn-sw-reload').addEventListener('click', () => {
      const reloadBtn = el<HTMLButtonElement>('btn-sw-reload');
      reloadBtn.disabled = true;
      reloadBtn.textContent = 'Reloading…';
      updater.applyUpdate();
    });
    el('btn-sw-dismiss').addEventListener('click', () => {
      updater.dismiss();
      this.#hideUpdateBanner();
    });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        updater.checkForUpdate();
      }
    });

    window.addEventListener('load', () => {
      updater.register().catch(() => {
        // Ignore SW registration failures on non-HTTPS dev origins.
      });
    });
  }

  // ---------------- DOM Event Wiring ----------------

  #bindEvents(): void {
    // PWA install prompt
    window.addEventListener('beforeinstallprompt', (event) => {
      event.preventDefault();
      this.#deferredInstallPrompt = event as BeforeInstallPromptEvent;
      this.#syncInstallButtons();
    });
    window.addEventListener('appinstalled', () => {
      this.#deferredInstallPrompt = null;
      this.#syncInstallButtons();
      this.#toast('Voice app installed!');
    });

    for (const id of [
      'btn-install-auth',
      'btn-install-lobby',
      'btn-install-settings',
    ]) {
      el(id).addEventListener('click', () => {
        void this.#triggerInstallPrompt();
      });
    }

    // Auth view
    el('btn-sign-in').addEventListener('click', () => {
      void this.#startSignIn();
    });
    el('btn-auth-settings').addEventListener('click', () => {
      this.#openSettingsModal();
    });

    // Lobby topbar & tabs
    el('btn-lobby-settings').addEventListener('click', () => {
      this.#openSettingsModal();
    });
    el('btn-logout').addEventListener('click', () => {
      void this.#handleLogout();
    });
    el('tab-rooms').addEventListener('click', () => {
      this.#setLobbyTab('rooms');
    });
    el('tab-friends').addEventListener('click', () => {
      this.#setLobbyTab('friends');
    });

    // Room creation & join
    for (const btn of document.querySelectorAll<HTMLButtonElement>(
      '.visibility-row .seg-btn'
    )) {
      btn.addEventListener('click', () => {
        const vis = btn.dataset.visibility;
        if (vis === 'friends' || vis === 'private') {
          this.#selectedVisibility = vis;
          this.#syncVisibilityButtons();
        }
      });
    }

    el('create-room-form').addEventListener('submit', (e) => {
      e.preventDefault();
      void this.#createAndJoinRoom();
    });

    el('join-code-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const input = el<HTMLInputElement>('join-code-input');
      const code = input.value.trim().toUpperCase();
      if (!code) return;
      input.value = '';
      void this.#enterRoom({ code });
    });

    el('btn-refresh-rooms').addEventListener('click', () => {
      void this.#refreshRooms();
    });

    // Friends panel
    el('btn-refresh-friends').addEventListener('click', () => {
      void this.#refreshFriends();
    });
    el('add-friend-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const input = el<HTMLInputElement>('add-friend-input');
      if (await this.#addFriend(input.value)) {
        input.value = '';
      }
    });
    el('btn-reauth-friends').addEventListener('click', () => {
      void this.#startSignIn();
    });

    // Active room controls
    el('btn-leave-top').addEventListener('click', () => {
      void this.#leaveActiveRoom();
    });
    el('btn-leave-dock').addEventListener('click', () => {
      void this.#leaveActiveRoom();
    });
    el('btn-layout-menu').addEventListener('click', (e) => {
      e.stopPropagation();
      this.#toggleLayoutMenu();
    });
    for (const opt of document.querySelectorAll<HTMLButtonElement>(
      '#layout-menu .layout-option'
    )) {
      opt.addEventListener('click', (e) => {
        e.stopPropagation();
        const mode = opt.dataset.layout;
        if (mode === 'tiled' || mode === 'spotlight') {
          this.#setLayoutMode(mode);
        }
      });
    }
    el('btn-open-chat').addEventListener('click', () => {
      this.#openChatModal();
    });
    el('btn-close-chat').addEventListener('click', () => {
      this.#closeChatModal();
    });
    el('chat-modal').addEventListener('click', (e) => {
      if (e.target === el('chat-modal')) this.#closeChatModal();
    });
    el('chat-form').addEventListener('submit', (e) => {
      e.preventDefault();
      void this.#sendChatMessage();
    });
    el('btn-open-invite').addEventListener('click', () => {
      this.#openInviteModal();
    });
    el('btn-room-settings').addEventListener('click', () => {
      this.#openSettingsModal();
    });

    el('btn-mute').addEventListener('click', () => {
      const room = this.#activeRoom;
      if (room && (!room.voice.connected || this.#receiveOnlyMode)) {
        this.#settings.update({ muted: false });
        if (room.voice.connected) {
          room.voice.disconnect();
        }
        this.#releaseRoomAudioStream();
        void this.#connectVoiceInRoom(false);
        return;
      }
      const nextMuted = !this.#settings.get().muted;
      this.#settings.update({ muted: nextMuted });
      room?.voice.setMuted(nextMuted);
      this.#syncRoomDock();
      this.#renderSpeakerGrid();
    });

    el('btn-camera-toggle').addEventListener('click', () => {
      void this.#toggleCamera();
    });

    el('btn-screen-toggle').addEventListener('click', () => {
      void this.#toggleScreenShare();
    });

    el('speaker-grid').addEventListener(
      'wheel',
      (e) => {
        const stage = document.querySelector<HTMLElement>('.speaker-stage');
        if (
          !stage ||
          !stage.classList.contains('has-spotlight') ||
          stage.classList.contains('spotlight-side') ||
          !stage.classList.contains('is-scrollable')
        ) {
          return;
        }
        if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
          el('speaker-grid').scrollLeft += e.deltaY;
          e.preventDefault();
        }
      },
      { passive: false }
    );

    el('spotlight-frame').addEventListener('click', (e) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest('.spotlight-btn')) return;
      e.stopPropagation();
      this.#spotlightControlsRevealed = !this.#spotlightControlsRevealed;
      el('spotlight-frame').classList.toggle(
        'controls-visible',
        this.#spotlightControlsRevealed
      );
    });

    el('btn-spotlight-pin').addEventListener('click', (e) => {
      e.stopPropagation();
      const spotlight = this.#resolveCurrentSpotlight();
      if (!spotlight.targetId) return;
      if (this.#pinnedSpotlightId === spotlight.targetId) {
        this.#pinnedSpotlightId = null;
        this.#tempSpotlightId = null;
      } else {
        this.#pinnedSpotlightId = spotlight.targetId;
        this.#tempSpotlightId = null;
      }
      this.#spotlightControlsRevealed = true;
      this.#renderSpotlight();
      this.#renderSpeakerGrid();
    });

    el('btn-spotlight-fit').addEventListener('click', (e) => {
      e.stopPropagation();
      const spotlight = this.#resolveCurrentSpotlight();
      if (spotlight.videoStream) {
        this.#toggleVideoFit(spotlight.videoStream);
      }
    });

    el('btn-spotlight-flip').addEventListener('click', (e) => {
      e.stopPropagation();
      void this.#videoMedia?.flipCamera().catch((err) => {
        this.#toast(
          err instanceof Error ? err.message : 'Unable to switch camera.',
          true
        );
      });
    });

    el('btn-spotlight-peer').addEventListener('click', (e) => {
      e.stopPropagation();
      const spotlight = this.#resolveCurrentSpotlight();
      if (spotlight.participant) {
        this.#openPeerModal(spotlight.participant.clientId);
      }
    });

    el('btn-spotlight-close').addEventListener('click', (e) => {
      e.stopPropagation();
      this.#tiledSpotlightMinimized = true;
      this.#pinnedSpotlightId = null;
      this.#tempSpotlightId = null;
      this.#spotlightControlsRevealed = false;
      this.#renderSpotlight();
      this.#renderSpeakerGrid();
    });

    el('btn-spotlight-fullscreen').addEventListener('click', (e) => {
      e.stopPropagation();
      const frame = el('spotlight-frame');
      if (document.fullscreenElement) {
        void document.exitFullscreen().catch(() => {});
      } else if (typeof frame.requestFullscreen === 'function') {
        void frame.requestFullscreen().catch(() => {});
      }
    });

    el('btn-spotlight-pip').addEventListener('click', (e) => {
      e.stopPropagation();
      const video = el('spotlight-video-host').querySelector('video') as
        | (HTMLVideoElement & {
            requestPictureInPicture?: () => Promise<unknown>;
          })
        | null;
      if (video && typeof video.requestPictureInPicture === 'function') {
        void video.requestPictureInPicture().catch(() => {});
      }
    });

    // Clicking or tapping outside tiles / spotlight / layout menu hides revealed
    // overlay buttons, closes the layout menu, and releases temporary spotlight focus.
    document.addEventListener('click', (e) => {
      const target = e.target as HTMLElement | null;
      if (!target) return;
      if (!target.closest('.layout-picker-wrap')) {
        this.#closeLayoutMenu();
      }
      const inTile = Boolean(target.closest('.speaker-tile'));
      const inSpotlight = Boolean(
        target.closest('#spotlight-frame') ||
          target.closest('#spotlight-switcher')
      );
      let needsRender = false;
      if (!inTile && this.#revealedTileKey !== null) {
        this.#revealedTileKey = null;
        for (const t of document.querySelectorAll('.speaker-tile.controls-visible')) {
          t.classList.remove('controls-visible');
        }
      }
      if (!inSpotlight && this.#spotlightControlsRevealed) {
        this.#spotlightControlsRevealed = false;
        document
          .getElementById('spotlight-frame')
          ?.classList.remove('controls-visible');
      }
      if (
        !inTile &&
        !inSpotlight &&
        this.#tempSpotlightId !== null &&
        !target.closest('.modal-backdrop')
      ) {
        this.#tempSpotlightId = null;
        needsRender = true;
      }
      if (needsRender && this.#activeRoom) {
        this.#renderSpotlight();
        this.#renderSpeakerGrid();
      }
    });

    // Push-to-Talk touch/mouse button
    const pttBtn = el('btn-ptt');
    const setPtt = (active: boolean) => {
      if (!this.#activeRoom?.voice.connected) return;
      if (this.#activeRoom.voice.mode !== 'push-to-talk') return;
      this.#activeRoom.voice.setPushToTalkActive(active);
      this.#syncRoomDock();
    };
    pttBtn.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      pttBtn.setPointerCapture?.(e.pointerId);
      setPtt(true);
    });
    pttBtn.addEventListener('pointerup', () => setPtt(false));
    pttBtn.addEventListener('pointercancel', () => setPtt(false));
    pttBtn.addEventListener('lostpointercapture', () => setPtt(false));

    // Global keyboard: PTT hotkey + PTT key binding + Escape closes modals
    window.addEventListener('keydown', (e) => {
      if (this.#bindingPttKey) {
        e.preventDefault();
        if (e.code === 'Escape') {
          this.#bindingPttKey = false;
          this.#syncSettingsUi(this.#settings.get());
          return;
        }
        this.#bindingPttKey = false;
        this.#settings.update({ pttKey: e.code });
        this.#syncSettingsUi(this.#settings.get());
        return;
      }

      if (e.code === 'Escape') {
        if (!el('layout-menu').classList.contains('hidden')) {
          this.#closeLayoutMenu();
        } else if (!el('peer-modal').classList.contains('hidden')) {
          this.#closePeerModal();
        } else if (!el('invite-modal').classList.contains('hidden')) {
          this.#closeInviteModal();
        } else if (!el('chat-modal').classList.contains('hidden')) {
          this.#closeChatModal();
        } else if (!el('settings-modal').classList.contains('hidden')) {
          this.#closeSettingsModal();
        }
        return;
      }

      if (
        !e.repeat &&
        this.#activeRoom?.voice.connected &&
        this.#activeRoom.voice.mode === 'push-to-talk' &&
        e.code === this.#settings.get().pttKey &&
        !isEditableElement(e.target)
      ) {
        e.preventDefault();
        setPtt(true);
      }
    });

    window.addEventListener('keyup', (e) => {
      if (
        this.#activeRoom?.voice.connected &&
        this.#activeRoom.voice.mode === 'push-to-talk' &&
        e.code === this.#settings.get().pttKey
      ) {
        setPtt(false);
      }
    });

    window.addEventListener('blur', () => {
      if (this.#activeRoom?.voice.pushToTalkActive) {
        setPtt(false);
      }
    });

    // Peer volume sheet
    el('btn-close-peer-modal').addEventListener('click', () => {
      this.#closePeerModal();
    });
    el('peer-modal').addEventListener('click', (e) => {
      if (e.target === el('peer-modal')) this.#closePeerModal();
    });

    el<HTMLInputElement>('peer-volume-slider').addEventListener(
      'input',
      (e) => {
        const clientId = this.#selectedPeerClientId;
        const room = this.#activeRoom;
        if (!clientId || !room) return;
        const peer = this.#participants.find((p) => p.clientId === clientId);
        if (!peer) return;
        const pct = Number((e.target as HTMLInputElement).value);
        const volume = pct / 100;
        el('peer-volume-value').textContent = `${pct}%`;
        this.#settings.setPeerAudio(getPeerStorageKey(peer), { volume });
        room.voice.setPeerAudio(clientId, { volume });
      }
    );

    el('btn-peer-mute').addEventListener('click', () => {
      const clientId = this.#selectedPeerClientId;
      const room = this.#activeRoom;
      if (!clientId || !room) return;
      const peer = this.#participants.find((p) => p.clientId === clientId);
      if (!peer) return;
      const muted = !peer.muted;
      this.#settings.setPeerAudio(getPeerStorageKey(peer), { muted });
      room.voice.setPeerAudio(clientId, { muted });
    });

    el('btn-peer-reset-vol').addEventListener('click', () => {
      const clientId = this.#selectedPeerClientId;
      const room = this.#activeRoom;
      if (!clientId || !room) return;
      const peer = this.#participants.find((p) => p.clientId === clientId);
      if (!peer) return;
      this.#settings.setPeerAudio(getPeerStorageKey(peer), {
        volume: 1,
        muted: false,
      });
      room.voice.setPeerAudio(clientId, { volume: 1, muted: false });
    });

    el('btn-peer-friend').addEventListener('click', async () => {
      const clientId = this.#selectedPeerClientId;
      if (!clientId) return;
      const peer = this.#participants.find((p) => p.clientId === clientId);
      if (!peer || typeof peer.userId !== 'number') return;
      const label = peer.alias || peer.username || 'User';
      if (this.#isFriend(peer.userId)) {
        await this.#removeFriend(peer.userId, label);
      } else {
        await this.#addFriendByUserId(peer.userId, label);
      }
    });

    el('btn-peer-reconnect').addEventListener('click', () => {
      const clientId = this.#selectedPeerClientId;
      if (!clientId || !this.#activeRoom) return;
      this.#activeRoom.voice.reconnectPeer(clientId);
      this.#toast('Reconnecting audio with peer…');
    });

    // Invite sheet
    el('btn-close-invite').addEventListener('click', () => {
      this.#closeInviteModal();
    });
    el('invite-modal').addEventListener('click', (e) => {
      if (e.target === el('invite-modal')) this.#closeInviteModal();
    });
    el('btn-copy-code').addEventListener('click', () => {
      const code = this.#activeRoom?.room.code;
      if (code) void this.#copyToClipboard(code, `Copied room code ${code}`);
    });
    el('btn-copy-link').addEventListener('click', () => {
      const code = this.#activeRoom?.room.code;
      if (code) {
        const url = buildInviteUrl(window.location.href, code);
        void this.#copyToClipboard(url, 'Invite link copied!');
      }
    });
    el('btn-native-share').addEventListener('click', () => {
      void this.#shareRoomInvite();
    });
    el('invite-add-friend-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const input = el<HTMLInputElement>('invite-add-friend-input');
      if (await this.#addFriend(input.value)) {
        input.value = '';
      }
    });

    // Settings modal
    el('btn-close-settings').addEventListener('click', () => {
      this.#closeSettingsModal();
    });
    el('settings-modal').addEventListener('click', (e) => {
      if (e.target === el('settings-modal')) this.#closeSettingsModal();
    });

    for (const btn of document.querySelectorAll<HTMLButtonElement>(
      '.theme-row .seg-btn[data-theme-choice]'
    )) {
      btn.addEventListener('click', () => {
        const theme = btn.dataset.themeChoice as ThemePreference | undefined;
        if (!theme) return;
        this.#syncSettingsUi(this.#settings.update({ theme }));
      });
    }

    window
      .matchMedia?.('(prefers-color-scheme: light)')
      ?.addEventListener?.('change', () => {
        if (this.#settings.get().theme === 'system') {
          this.#applyTheme('system');
        }
      });

    for (const btn of document.querySelectorAll<HTMLButtonElement>(
      '.mode-card[data-mode]'
    )) {
      btn.addEventListener('click', () => {
        const mode = btn.dataset.mode as VoiceTransmissionMode | undefined;
        if (!mode) return;
        this.#syncSettingsUi(this.#settings.update({ mode }));
      });
    }

    el('btn-bind-ptt-key').addEventListener('click', () => {
      this.#bindingPttKey = !this.#bindingPttKey;
      this.#syncSettingsUi(this.#settings.get());
    });

    el('btn-selftest-toggle').addEventListener('click', () => {
      void this.#toggleSelfTest();
    });

    el('btn-selftest-loopback').addEventListener('click', () => {
      this.#selfTestLoopback = !this.#selfTestLoopback;
      if (this.#selfTest.running) {
        this.#selfTest.updateConfig({ loopback: this.#selfTestLoopback });
      }
      this.#syncSelfTestControls();
    });

    for (const btn of document.querySelectorAll<HTMLButtonElement>(
      '.seg-btn[data-vad-mode]'
    )) {
      btn.addEventListener('click', () => {
        const vadMode = btn.dataset.vadMode as VadMode | undefined;
        if (!vadMode) return;
        this.#syncSettingsUi(this.#settings.update({ vadMode }));
      });
    }

    el<HTMLInputElement>('vad-threshold-slider').addEventListener(
      'input',
      (e) => {
        const pct = Number((e.target as HTMLInputElement).value);
        const vadThreshold = meterPercentToRms(pct);
        this.#syncSettingsUi(
          this.#settings.update({ vadMode: 'manual', vadThreshold })
        );
      }
    );

    el<HTMLInputElement>('vad-hold-slider').addEventListener('input', (e) => {
      const vadHoldMs = Number((e.target as HTMLInputElement).value);
      this.#syncSettingsUi(this.#settings.update({ vadHoldMs }));
    });

    el<HTMLInputElement>('master-volume-slider').addEventListener(
      'input',
      (e) => {
        const pct = Number((e.target as HTMLInputElement).value);
        this.#syncSettingsUi(
          this.#settings.update({ masterVolume: pct / 100 })
        );
      }
    );

    el('btn-refresh-devices').addEventListener('click', () => {
      void this.#refreshDevices();
    });

    el<HTMLSelectElement>('select-audio-input').addEventListener(
      'change',
      async (e) => {
        const audioInputId = (e.target as HTMLSelectElement).value;
        this.#settings.update({ audioInputId });
        if (this.#selfTest.running) {
          this.#selfTest.stop();
          await this.#toggleSelfTest();
        }
        if (this.#activeRoom?.voice.connected && !this.#receiveOnlyMode) {
          this.#activeRoom.voice.disconnect();
          this.#releaseRoomAudioStream();
          await this.#connectVoiceInRoom(false);
          if (
            this.#activeRoomMicLabel &&
            !this.#activeRoomMicFallback &&
            !this.#activeRoomMicMismatch
          ) {
            this.#toast(`Switched microphone to ${this.#activeRoomMicLabel}.`);
          }
        }
        this.#renderActiveMicHint();
      }
    );

    el<HTMLSelectElement>('select-audio-output').addEventListener(
      'change',
      async (e) => {
        const audioOutputId = (e.target as HTMLSelectElement).value;
        this.#settings.update({ audioOutputId });
        await this.#applyAudioOutputDevice(audioOutputId);
      }
    );

    el<HTMLSelectElement>('select-video-input').addEventListener(
      'change',
      async (e) => {
        const videoInputId = (e.target as HTMLSelectElement).value;
        this.#settings.update({ videoInputId });
        if (this.#videoMedia?.isSharing('camera')) {
          this.#videoMedia.stopShare('camera');
          await this.#toggleCamera();
        }
      }
    );

    navigator.mediaDevices?.addEventListener?.('devicechange', () => {
      void this.#refreshDevices();
    });

    const onProcessingChange = async () => {
      const updated = this.#settings.update({
        echoCancellation: el<HTMLInputElement>('toggle-echo').checked,
        noiseSuppression: el<HTMLInputElement>('toggle-noise').checked,
        autoGainControl: el<HTMLInputElement>('toggle-agc').checked,
      });
      this.#syncSettingsUi(updated);
      if (this.#selfTest.running) {
        this.#selfTest.stop();
        await this.#toggleSelfTest();
      }
      if (this.#activeRoom?.voice.connected && !this.#receiveOnlyMode) {
        this.#activeRoom.voice.disconnect();
        this.#releaseRoomAudioStream();
        await this.#connectVoiceInRoom(false);
        this.#toast('Audio processing applied.');
      }
    };
    el('toggle-echo').addEventListener('change', () => {
      void onProcessingChange();
    });
    el('toggle-noise').addEventListener('change', () => {
      void onProcessingChange();
    });
    el('toggle-agc').addEventListener('change', () => {
      void onProcessingChange();
    });

    el('btn-reset-settings').addEventListener('click', () => {
      const reset = this.#settings.reset();
      this.#selectedVisibility = reset.defaultVisibility;
      this.#syncVisibilityButtons();
      this.#syncSettingsUi(reset);
      this.#renderDeviceSelects();
      this.#renderActiveMicHint();
      void this.#applyAudioOutputDevice('');
      this.#toast('Settings reset to defaults.');
    });
  }
}

const app = new VoiceApp();
void app.init();
