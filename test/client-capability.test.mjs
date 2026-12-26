import test from 'node:test';
import assert from 'node:assert/strict';
import { createClientCapability } from '../src/client-capability.js';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function timers() {
  let sequence = 0;
  const waiting = new Map();
  const callbacks = [];
  return {
    setTimer(callback) {
      const id = ++sequence;
      waiting.set(id, callback);
      callbacks.push(callback);
      return id;
    },
    clearTimer(id) { waiting.delete(id); },
    fire() {
      const item = waiting.entries().next().value;
      assert.ok(item, 'a capability deadline is scheduled');
      waiting.delete(item[0]);
      item[1]();
    },
    get count() { return waiting.size; },
    callbacks,
  };
}

const flush = () => new Promise(resolve => setImmediate(resolve));

test('start is nonblocking and publishes ready only after mount and explicit binding', async () => {
  const timer = timers();
  const mounted = deferred();
  const bound = deferred();
  const events = [];
  const service = { id: 'injected-service' };
  const capability = createClientCapability({
    ...timer,
    mount: () => { events.push('mount'); return mounted.promise; },
    bind: () => { events.push('bind'); return { ready: bound.promise, dispose: () => events.push('unbind') }; },
  });
  const states = [];
  capability.subscribe(() => states.push(capability.getSnapshot().status));
  assert.equal(capability.start(), undefined);
  assert.deepEqual(capability.getSnapshot(), { status: 'loading', message: '', canRetry: false });
  await flush();
  assert.deepEqual(events, ['mount']);
  mounted.resolve(() => events.push('unmount'));
  await flush();
  assert.deepEqual(events, ['mount', 'bind']);
  assert.equal(capability.getSnapshot().status, 'loading');
  bound.resolve(service);
  await flush();
  assert.deepEqual(capability.getSnapshot(), { status: 'ready', message: '', service, canRetry: false });
  assert.deepEqual(states, ['loading', 'ready']);
  assert.equal(timer.count, 0);
  timer.callbacks[0]();
  assert.equal(capability.getSnapshot().status, 'ready');
  capability.start();
  capability.retry();
  assert.deepEqual(events, ['mount', 'bind']);
  await capability.dispose();
  await capability.dispose();
  assert.deepEqual(events, ['mount', 'bind', 'unbind', 'unmount']);
  assert.deepEqual(capability.getSnapshot(), { status: 'disposed', message: '', canRetry: false });
});

test('mount rejection is contained and a settled failure can be retried successfully', async () => {
  const timer = timers();
  const errors = [];
  let attempts = 0;
  let releases = 0;
  const service = {};
  const capability = createClientCapability({
    ...timer,
    mount: () => ++attempts === 1 ? Promise.reject(new Error('mount unavailable')) : Promise.resolve(() => releases++),
    bind: () => ({ ready: Promise.resolve(service), dispose() {} }),
    onError: error => errors.push(error.message),
  });
  assert.doesNotThrow(() => capability.start());
  await flush();
  assert.deepEqual(capability.getSnapshot(), { status: 'error', message: 'mount unavailable', canRetry: true });
  assert.deepEqual(errors, ['mount unavailable']);
  capability.retry();
  await flush();
  assert.equal(capability.getSnapshot().service, service);
  assert.equal(attempts, 2);
  await capability.dispose();
  assert.equal(releases, 1);
});

test('synchronous mount and bind exceptions never escape into the owner', async () => {
  for (const failure of ['mount', 'bind']) {
    const timer = timers();
    const events = [];
    const capability = createClientCapability({
      ...timer,
      mount() {
        if (failure === 'mount') throw new Error('synchronous mount');
        return Promise.resolve(() => events.push('unmount'));
      },
      bind() { throw new Error('synchronous bind'); },
    });
    assert.equal(capability.start(), undefined);
    await flush();
    assert.equal(capability.getSnapshot().status, 'error');
    assert.equal(capability.getSnapshot().canRetry, true);
    assert.match(capability.getSnapshot().message, /synchronous/);
    await capability.dispose();
    assert.deepEqual(events, failure === 'bind' ? ['unmount'] : []);
  }
});

test('binding rejection releases the binding before unmount and reports a local error', async () => {
  const timer = timers();
  const events = [];
  const capability = createClientCapability({
    ...timer,
    mount: async () => () => events.push('unmount'),
    bind: () => ({
      ready: Promise.reject(new Error('explicit injection unavailable')),
      dispose: async () => { events.push('unbind-start'); await Promise.resolve(); events.push('unbind-end'); },
    }),
  });
  capability.start();
  await flush();
  assert.deepEqual(events, ['unbind-start', 'unbind-end', 'unmount']);
  assert.equal(capability.getSnapshot().status, 'error');
  assert.equal(capability.getSnapshot().canRetry, true);
  await capability.dispose();
  assert.equal(events.length, 3);
});

test('a mount that never settles times out locally and cannot be retried concurrently', async () => {
  const timer = timers();
  const pending = deferred();
  let attempts = 0;
  let bindings = 0;
  let releases = 0;
  const capability = createClientCapability({
    ...timer,
    timeoutMs: 30,
    mount: () => { attempts++; return pending.promise; },
    bind: () => { bindings++; return { ready: Promise.resolve({}), dispose() {} }; },
  });
  capability.start();
  await flush();
  capability.start();
  capability.retry();
  assert.equal(attempts, 1);
  timer.fire();
  assert.equal(capability.getSnapshot().status, 'error');
  assert.match(capability.getSnapshot().message, /30 ms/);
  assert.equal(capability.getSnapshot().canRetry, false);
  capability.retry();
  assert.equal(attempts, 1);
  pending.resolve(() => releases++);
  await flush();
  assert.equal(releases, 1);
  assert.equal(bindings, 0);
  assert.equal(capability.getSnapshot().status, 'error');
  assert.equal(capability.getSnapshot().canRetry, true);
  await capability.dispose();
  assert.equal(releases, 1);
});

test('binding timeout releases resources and ignores the late service', async () => {
  const timer = timers();
  const ready = deferred();
  const events = [];
  const capability = createClientCapability({
    ...timer,
    mount: async () => () => events.push('unmount'),
    bind: () => ({ ready: ready.promise, dispose: () => events.push('unbind') }),
  });
  capability.start();
  await flush();
  timer.fire();
  await flush();
  assert.deepEqual(events, ['unbind', 'unmount']);
  assert.equal(capability.getSnapshot().canRetry, false);
  ready.resolve({ late: true });
  await flush();
  assert.equal(capability.getSnapshot().status, 'error');
  assert.equal(capability.getSnapshot().service, undefined);
  assert.equal(capability.getSnapshot().canRetry, true);
  await capability.dispose();
  assert.deepEqual(events, ['unbind', 'unmount']);
});

test('owner disposal does not wait for a pending mount and releases its late result once', async () => {
  const timer = timers();
  const mounted = deferred();
  let releases = 0;
  let bindings = 0;
  const capability = createClientCapability({
    ...timer,
    mount: () => mounted.promise,
    bind: () => { bindings++; return { ready: Promise.resolve({}), dispose() {} }; },
  });
  capability.start();
  await flush();
  await capability.dispose();
  assert.equal(capability.getSnapshot().status, 'disposed');
  assert.equal(timer.count, 0);
  mounted.resolve(() => releases++);
  await flush();
  assert.equal(releases, 1);
  assert.equal(bindings, 0);
  await capability.dispose();
  capability.retry();
  capability.start();
  assert.equal(releases, 1);
  assert.equal(capability.getSnapshot().status, 'disposed');
});

test('owner disposal during binding awaits binding cleanup before unmount and suppresses late readiness', async () => {
  const timer = timers();
  const ready = deferred();
  const bindingCleanup = deferred();
  const events = [];
  const capability = createClientCapability({
    ...timer,
    mount: async () => () => events.push('unmount'),
    bind: () => ({ ready: ready.promise, dispose: () => { events.push('unbind'); return bindingCleanup.promise; } }),
  });
  capability.start();
  await flush();
  const disposing = capability.dispose();
  await flush();
  assert.deepEqual(events, ['unbind']);
  ready.resolve({ stale: true });
  await flush();
  assert.equal(capability.getSnapshot().status, 'disposed');
  bindingCleanup.resolve();
  await disposing;
  await flush();
  assert.deepEqual(events, ['unbind', 'unmount']);
  await capability.dispose();
  assert.equal(events.length, 2);
});

test('cleanup rejection cannot block later cleanup or reject dispose', async () => {
  const timer = timers();
  const errors = [];
  const events = [];
  const capability = createClientCapability({
    ...timer,
    mount: async () => () => { events.push('unmount'); throw new Error('unmount failed'); },
    bind: () => ({ ready: Promise.resolve({}), dispose: async () => { events.push('unbind'); throw new Error('unbind failed'); } }),
    onError: error => errors.push(error.message),
  });
  capability.start();
  await flush();
  await assert.doesNotReject(capability.dispose());
  assert.deepEqual(events, ['unbind', 'unmount']);
  assert.deepEqual(errors, ['unbind failed', 'unmount failed']);
});

test('a stale timeout cannot fail a later successful retry', async () => {
  const timer = timers();
  let attempts = 0;
  const capability = createClientCapability({
    ...timer,
    mount: () => ++attempts === 1 ? Promise.reject(new Error('first')) : Promise.resolve(() => {}),
    bind: () => ({ ready: Promise.resolve({ current: true }), dispose() {} }),
  });
  capability.start();
  const staleTimeout = timer.callbacks[0];
  await flush();
  capability.retry();
  await flush();
  staleTimeout();
  assert.equal(capability.getSnapshot().status, 'ready');
  assert.equal(capability.getSnapshot().service.current, true);
  await capability.dispose();
});

test('subscriber and diagnostic-handler exceptions cannot escape or stop other subscribers', async () => {
  const timer = timers();
  const states = [];
  const capability = createClientCapability({
    ...timer,
    mount: async () => () => {},
    bind: () => ({ ready: Promise.resolve({}), dispose() {} }),
    onError() { throw new Error('logger failure'); },
  });
  const unsubscribe = capability.subscribe(() => { throw new Error('subscriber failure'); });
  capability.subscribe(() => states.push(capability.getSnapshot().status));
  assert.doesNotThrow(() => capability.start());
  await flush();
  assert.equal(capability.getSnapshot().status, 'ready');
  unsubscribe();
  await assert.doesNotReject(capability.dispose());
  assert.deepEqual(states, ['loading', 'ready', 'disposed']);
});

test('a binding disposer may reject pending readiness so a timed-out attempt becomes retryable', async () => {
  const timer = timers();
  const ready = deferred();
  let attempts = 0;
  const capability = createClientCapability({
    ...timer,
    mount: async () => () => {},
    bind: () => ++attempts === 1
      ? { ready: ready.promise, dispose: () => ready.reject(new Error('binding disposed')) }
      : { ready: Promise.resolve({ retried: true }), dispose() {} },
  });
  capability.start();
  await flush();
  timer.fire();
  await flush();
  assert.equal(capability.getSnapshot().status, 'error');
  assert.equal(capability.getSnapshot().canRetry, true);
  capability.retry();
  await flush();
  assert.equal(capability.getSnapshot().service.retried, true);
  await capability.dispose();
});

test('synchronous disposal from a loading subscriber never starts a mount', async () => {
  const timer = timers();
  let mounts = 0;
  const capability = createClientCapability({
    ...timer,
    mount: async () => { mounts++; return () => {}; },
    bind: () => ({ ready: Promise.resolve({}), dispose() {} }),
  });
  capability.subscribe(() => {
    if (capability.getSnapshot().status === 'loading') void capability.dispose();
  });
  capability.start();
  await flush();
  assert.equal(mounts, 0);
  assert.equal(capability.getSnapshot().status, 'disposed');
});

test('async subscribers and async diagnostics cannot create unhandled rejections', async () => {
  const timer = timers();
  const capability = createClientCapability({
    ...timer,
    mount: async () => () => {},
    bind: () => ({ ready: Promise.resolve({}), dispose() {} }),
    onError: async () => { throw new Error('async diagnostic failure'); },
  });
  capability.subscribe(async () => { throw new Error('async subscriber failure'); });
  capability.start();
  await flush();
  assert.equal(capability.getSnapshot().status, 'ready');
  await capability.dispose();
  await flush();
});
