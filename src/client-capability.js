/**
 * Owns an optional client capability without making application boot await it.
 * The caller supplies the real Remote mount and explicitly injected service
 * binding; this module does not reach through Cordis dependency boundaries.
 */
export function createClientCapability({
  mount,
  bind,
  onError = () => {},
  timeoutMs = 15_000,
  setTimer = (callback, delay) => globalThis.setTimeout(callback, delay),
  clearTimer = timer => globalThis.clearTimeout(timer),
} = {}) {
  const listeners = new Set();
  let snapshot = Object.freeze({ status: 'idle', message: '', canRetry: false });
  let current;
  let disposed = false;

  function report(error) {
    try { void Promise.resolve(onError(error)).catch(() => {}); }
    catch { /* Diagnostic handlers cannot fail the owner. */ }
  }

  function messageOf(error) {
    try { return String(error?.message ?? error ?? 'Client capability is unavailable').slice(0, 2048); }
    catch { return 'Client capability is unavailable'; }
  }

  function publish(status, message = '', service) {
    snapshot = Object.freeze({
      status,
      message,
      ...(status === 'ready' ? { service } : {}),
      canRetry: status === 'error' && !disposed && current?.pending === false,
    });
    for (const listener of [...listeners]) {
      try { void Promise.resolve(listener()).catch(report); } catch (error) { report(error); }
    }
  }

  function stopTimer(attempt) {
    if (!attempt.timerArmed) return;
    attempt.timerArmed = false;
    try { clearTimer(attempt.timer); } catch (error) { report(error); }
  }

  function active(attempt) {
    return !disposed && current === attempt && !attempt.abandoned;
  }

  // Calls may arrive before mount resolves, during bind, or after a timeout.
  // Serialize cleanup and only release resources that have become available.
  function release(attempt) {
    attempt.cleanup = attempt.cleanup.then(async () => {
      if (attempt.bindingInProgress) return;
      if (attempt.bindingDispose && !attempt.bindingReleased) {
        attempt.bindingReleased = true;
        try { await attempt.bindingDispose(); } catch (error) { report(error); }
      }
      if (attempt.unmount && !attempt.mountReleased) {
        attempt.mountReleased = true;
        try { await attempt.unmount(); } catch (error) { report(error); }
      }
    }).catch(report);
    return attempt.cleanup;
  }

  function fail(attempt, error) {
    if (!active(attempt)) return;
    attempt.abandoned = true;
    attempt.failure = error;
    stopTimer(attempt);
    publish('error', messageOf(error));
    report(error);
    void release(attempt);
  }

  async function run(attempt) {
    try {
      const unmount = await Promise.resolve().then(() => mount());
      if (typeof unmount !== 'function') throw new TypeError('Capability mount must return an unmount function');
      attempt.unmount = unmount;
      if (!active(attempt)) return;

      let binding;
      attempt.bindingInProgress = true;
      try { binding = bind(); }
      finally { attempt.bindingInProgress = false; }
      if (typeof binding?.dispose !== 'function') throw new TypeError('Capability bind must provide a disposer');
      attempt.bindingDispose = () => binding.dispose();
      const ready = binding.ready;
      if (!ready || typeof ready.then !== 'function') throw new TypeError('Capability bind must provide a ready Promise');
      // Always observe ready, including a synchronous owner disposal from bind.
      // A late service is discarded after its binding and mount are released.
      if (!active(attempt)) void release(attempt);
      const service = await ready;
      if (!active(attempt)) return;
      if (service === undefined || service === null) throw new TypeError('Capability binding resolved without a service');
      stopTimer(attempt);
      publish('ready', '', service);
    } catch (error) {
      fail(attempt, error);
    } finally {
      if (attempt.abandoned || disposed || current !== attempt) await release(attempt);
      attempt.pending = false;
      if (!disposed && current === attempt && snapshot.status === 'error') {
        publish('error', snapshot.message);
      }
    }
  }

  function begin() {
    const attempt = {
      pending: true,
      abandoned: false,
      timerArmed: false,
      bindingInProgress: false,
      bindingReleased: false,
      mountReleased: false,
      cleanup: Promise.resolve(),
    };
    current = attempt;
    publish('loading');
    // Subscribers may synchronously dispose their owner when loading begins.
    if (!active(attempt)) {
      attempt.pending = false;
      return;
    }
    try {
      if (!Number.isFinite(timeoutMs) || timeoutMs < 0) throw new TypeError('Capability timeout must be a non-negative finite number');
      attempt.timer = setTimer(() => {
        if (active(attempt) && snapshot.status === 'loading') {
          fail(attempt, new Error(`Client capability did not become ready within ${timeoutMs} ms`));
        }
      }, timeoutMs);
      attempt.timerArmed = true;
    } catch (error) {
      attempt.pending = false;
      fail(attempt, error);
      return;
    }
    // Custom timers may invoke their callback synchronously.
    if (!active(attempt)) {
      stopTimer(attempt);
      attempt.pending = false;
      if (!disposed && current === attempt && snapshot.status === 'error') publish('error', snapshot.message);
      return;
    }
    // Deliberately not returned from start/retry: application activation never
    // waits for mounting, injection, or a disconnected capability.
    void run(attempt).catch(error => {
      report(error);
      if (active(attempt)) fail(attempt, error);
    });
  }

  return Object.freeze({
    getSnapshot() { return snapshot; },
    subscribe(listener) {
      if (disposed || typeof listener !== 'function') return () => {};
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    start() {
      if (!disposed && snapshot.status === 'idle') begin();
    },
    retry() {
      if (!disposed && snapshot.canRetry && current?.pending === false) begin();
    },
    dispose() {
      if (!disposed) {
        disposed = true;
        if (current) {
          current.abandoned = true;
          stopTimer(current);
        }
        publish('disposed');
        listeners.clear();
      }
      // An unresolved mount cannot delay owner teardown. Its eventual result
      // is still observed and released by run().
      return current ? release(current) : Promise.resolve();
    },
  });
}
