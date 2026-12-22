export interface ServiceWorkerLike {
  readonly state: ServiceWorkerState;
  postMessage(message: unknown): void;
  addEventListener(type: 'statechange', listener: () => void): void;
}

export interface ServiceWorkerRegistrationLike {
  readonly waiting: ServiceWorkerLike | null;
  readonly installing: ServiceWorkerLike | null;
  update(): Promise<unknown>;
  addEventListener(type: 'updatefound', listener: () => void): void;
}

export interface ServiceWorkerContainerLike {
  readonly controller: ServiceWorkerLike | null;
  register(scriptURL: string): Promise<ServiceWorkerRegistrationLike>;
  addEventListener(type: 'controllerchange', listener: () => void): void;
}

export interface ServiceWorkerUpdaterOptions {
  container: ServiceWorkerContainerLike;
  scriptUrl: string;
  onUpdateAvailable: () => void;
  reload: () => void;
  now?: () => number;
  minCheckIntervalMs?: number;
}

/**
 * Coordinates service worker registration, update detection, and user-initiated
 * activation/reload without unexpectedly interrupting active sessions.
 */
export class ServiceWorkerUpdater {
  readonly #container: ServiceWorkerContainerLike;
  readonly #scriptUrl: string;
  readonly #onUpdateAvailable: () => void;
  readonly #reload: () => void;
  readonly #now: () => number;
  readonly #minCheckIntervalMs: number;

  #hadController: boolean;
  #registration: ServiceWorkerRegistrationLike | null = null;
  #reloadRequested: boolean = false;
  #reloading: boolean = false;
  #dismissedToken: ServiceWorkerLike | symbol | null = null;
  #activeToken: ServiceWorkerLike | symbol | null = null;
  #lastCheckTime: number = 0;

  constructor(options: ServiceWorkerUpdaterOptions) {
    this.#container = options.container;
    this.#scriptUrl = options.scriptUrl;
    this.#onUpdateAvailable = options.onUpdateAvailable;
    this.#reload = options.reload;
    this.#now = options.now ?? (() => Date.now());
    this.#minCheckIntervalMs = options.minCheckIntervalMs ?? 60_000;
    this.#hadController = this.#container.controller !== null;

    this.#container.addEventListener('controllerchange', () => {
      if (this.#reloadRequested) {
        this.#triggerReload();
      } else if (this.#hadController) {
        this.#notifyUpdate(Symbol('controllerchange'));
      } else {
        this.#hadController = true;
      }
    });
  }

  async register(): Promise<void> {
    const registration = await this.#container.register(this.#scriptUrl);
    this.#registration = registration;
    this.#lastCheckTime = this.#now();

    if (registration.waiting && this.#container.controller) {
      this.#notifyUpdate(registration.waiting);
    }
    if (registration.installing) {
      this.#watchInstalling(registration.installing);
    }
    registration.addEventListener('updatefound', () => {
      if (registration.installing) {
        this.#watchInstalling(registration.installing);
      }
    });
  }

  checkForUpdate(): void {
    if (!this.#registration) return;
    const now = this.#now();
    if (now - this.#lastCheckTime < this.#minCheckIntervalMs) {
      return;
    }
    this.#lastCheckTime = now;
    void this.#registration.update().catch(() => {
      // Ignore update check failures while offline.
    });
  }

  applyUpdate(): void {
    this.#reloadRequested = true;
    const waiting = this.#registration?.waiting ?? null;
    if (waiting) {
      waiting.postMessage({ type: 'SKIP_WAITING' });
    } else {
      this.#triggerReload();
    }
  }

  dismiss(): void {
    this.#dismissedToken =
      this.#activeToken ?? this.#registration?.waiting ?? Symbol('dismissed');
  }

  #watchInstalling(worker: ServiceWorkerLike): void {
    worker.addEventListener('statechange', () => {
      if (worker.state === 'installed' && this.#container.controller) {
        this.#notifyUpdate(worker);
      }
    });
  }

  #notifyUpdate(token: ServiceWorkerLike | symbol): void {
    if (this.#dismissedToken === token) {
      return;
    }
    this.#activeToken = token;
    this.#onUpdateAvailable();
  }

  #triggerReload(): void {
    if (this.#reloading) return;
    this.#reloading = true;
    this.#reload();
  }
}
