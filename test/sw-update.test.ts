import { describe, expect, test } from '@jest/globals';

import {
  ServiceWorkerUpdater,
  type ServiceWorkerContainerLike,
  type ServiceWorkerLike,
  type ServiceWorkerRegistrationLike,
} from '../src/sw-update.ts';

class FakeServiceWorker implements ServiceWorkerLike {
  state: ServiceWorkerState;
  readonly messages: unknown[] = [];
  #listeners: Array<() => void> = [];

  constructor(initialState: ServiceWorkerState = 'installing') {
    this.state = initialState;
  }

  postMessage(message: unknown): void {
    this.messages.push(message);
  }

  addEventListener(type: 'statechange', listener: () => void): void {
    if (type === 'statechange') {
      this.#listeners.push(listener);
    }
  }

  setState(next: ServiceWorkerState): void {
    this.state = next;
    for (const listener of this.#listeners) {
      listener();
    }
  }
}

class FakeRegistration implements ServiceWorkerRegistrationLike {
  waiting: FakeServiceWorker | null = null;
  installing: FakeServiceWorker | null = null;
  updateCalls = 0;
  #updateListeners: Array<() => void> = [];

  async update(): Promise<void> {
    this.updateCalls += 1;
  }

  addEventListener(type: 'updatefound', listener: () => void): void {
    if (type === 'updatefound') {
      this.#updateListeners.push(listener);
    }
  }

  emitUpdateFound(worker: FakeServiceWorker): void {
    this.installing = worker;
    for (const listener of this.#updateListeners) {
      listener();
    }
  }
}

class FakeContainer implements ServiceWorkerContainerLike {
  controller: FakeServiceWorker | null;
  readonly registration: FakeRegistration;
  registeredScriptUrl: string | null = null;
  #controllerListeners: Array<() => void> = [];

  constructor(
    controller: FakeServiceWorker | null,
    registration = new FakeRegistration()
  ) {
    this.controller = controller;
    this.registration = registration;
  }

  async register(scriptURL: string): Promise<ServiceWorkerRegistrationLike> {
    this.registeredScriptUrl = scriptURL;
    return this.registration;
  }

  addEventListener(type: 'controllerchange', listener: () => void): void {
    if (type === 'controllerchange') {
      this.#controllerListeners.push(listener);
    }
  }

  emitControllerChange(nextController: FakeServiceWorker): void {
    this.controller = nextController;
    for (const listener of this.#controllerListeners) {
      listener();
    }
  }
}

describe('ServiceWorkerUpdater', () => {
  test('does not notify on first-ever service worker install', async () => {
    const container = new FakeContainer(null);
    let updates = 0;
    let reloads = 0;
    const updater = new ServiceWorkerUpdater({
      container,
      scriptUrl: './sw.js',
      onUpdateAvailable: () => {
        updates += 1;
      },
      reload: () => {
        reloads += 1;
      },
    });

    await updater.register();
    const worker = new FakeServiceWorker('installing');
    container.registration.emitUpdateFound(worker);
    worker.setState('installed');
    worker.setState('activated');
    container.emitControllerChange(worker);

    expect(container.registeredScriptUrl).toBe('./sw.js');
    expect(updates).toBe(0);
    expect(reloads).toBe(0);
  });

  test('notifies immediately when an updated worker is already waiting', async () => {
    const active = new FakeServiceWorker('activated');
    const waiting = new FakeServiceWorker('installed');
    const reg = new FakeRegistration();
    reg.waiting = waiting;
    const container = new FakeContainer(active, reg);

    let updates = 0;
    let reloads = 0;
    const updater = new ServiceWorkerUpdater({
      container,
      scriptUrl: './sw.js',
      onUpdateAvailable: () => {
        updates += 1;
      },
      reload: () => {
        reloads += 1;
      },
    });

    await updater.register();
    expect(updates).toBe(1);
    expect(reloads).toBe(0);

    updater.applyUpdate();
    expect(waiting.messages).toEqual([{ type: 'SKIP_WAITING' }]);
    expect(reloads).toBe(0);

    // Reload happens once controllerchange fires, and only once.
    container.emitControllerChange(waiting);
    container.emitControllerChange(waiting);
    expect(reloads).toBe(1);
  });

  test('notifies when a new worker finishes installing under an active controller', async () => {
    const active = new FakeServiceWorker('activated');
    const container = new FakeContainer(active);

    let updates = 0;
    const updater = new ServiceWorkerUpdater({
      container,
      scriptUrl: './sw.js',
      onUpdateAvailable: () => {
        updates += 1;
      },
      reload: () => {},
    });

    await updater.register();
    expect(updates).toBe(0);

    const nextWorker = new FakeServiceWorker('installing');
    container.registration.emitUpdateFound(nextWorker);
    expect(updates).toBe(0);

    nextWorker.setState('installed');
    expect(updates).toBe(1);
  });

  test('shows banner instead of force-reloading on unexpected controllerchange', async () => {
    const active = new FakeServiceWorker('activated');
    const container = new FakeContainer(active);

    let updates = 0;
    let reloads = 0;
    const updater = new ServiceWorkerUpdater({
      container,
      scriptUrl: './sw.js',
      onUpdateAvailable: () => {
        updates += 1;
      },
      reload: () => {
        reloads += 1;
      },
    });

    await updater.register();
    const promoted = new FakeServiceWorker('activated');
    container.emitControllerChange(promoted);

    expect(updates).toBe(1);
    expect(reloads).toBe(0);

    // Clicking Reload when there is no waiting worker reloads directly.
    updater.applyUpdate();
    expect(reloads).toBe(1);
  });

  test('respects dismiss for current worker and re-notifies for a newer worker', async () => {
    const active = new FakeServiceWorker('activated');
    const waiting1 = new FakeServiceWorker('installed');
    const reg = new FakeRegistration();
    reg.waiting = waiting1;
    const container = new FakeContainer(active, reg);

    let updates = 0;
    const updater = new ServiceWorkerUpdater({
      container,
      scriptUrl: './sw.js',
      onUpdateAvailable: () => {
        updates += 1;
      },
      reload: () => {},
    });

    await updater.register();
    expect(updates).toBe(1);

    updater.dismiss();

    const waiting2 = new FakeServiceWorker('installing');
    reg.emitUpdateFound(waiting2);
    waiting2.setState('installed');
    expect(updates).toBe(2);
  });

  test('throttles manual update checks by minCheckIntervalMs', async () => {
    const active = new FakeServiceWorker('activated');
    const container = new FakeContainer(active);
    let currentTime = 10_000;

    const updater = new ServiceWorkerUpdater({
      container,
      scriptUrl: './sw.js',
      onUpdateAvailable: () => {},
      reload: () => {},
      now: () => currentTime,
      minCheckIntervalMs: 60_000,
    });

    await updater.register();
    expect(container.registration.updateCalls).toBe(0);

    currentTime += 30_000;
    updater.checkForUpdate();
    expect(container.registration.updateCalls).toBe(0);

    currentTime += 30_000;
    updater.checkForUpdate();
    expect(container.registration.updateCalls).toBe(1);

    currentTime += 10_000;
    updater.checkForUpdate();
    expect(container.registration.updateCalls).toBe(1);
  });
});
