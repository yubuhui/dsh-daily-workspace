import React from 'react';
import { REMOTE } from './remote.js';
import { registerWebChat } from './web-chat-client.js';
import { registerTaskPanel } from './tasks-client.js';
import { createClientCapability } from './client-capability.js';

export const inject = ['slots', 'locale', 'remote', 'uiWorkspace'];
export function apply(ctx) {
  const capability = createClientCapability({
    mount: () => ctx.remote.$mount(REMOTE),
    bind: () => {
      let service;
      const binding = ctx.inject(['remote.dailyWorkspace'], scope => {
        service = scope.remote.dailyWorkspace;
      });
      return {
        ready: Promise.resolve(binding).then(() => service),
        dispose: () => binding.dispose(),
      };
    },
    onError: error => {
      ctx.logger.warn('Temporary task interface initialization failed: %s', error?.message ?? String(error));
    },
  });
  ctx.effect(() => () => capability.dispose(), 'daily-workspace: task capability');
  registerWebChat(ctx, React);
  registerTaskPanel(ctx, React, capability);
  // Optional task capability failures remain local to its panel, never web boot.
  queueMicrotask(() => { void capability.start(); });
}
