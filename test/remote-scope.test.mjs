/**
 * Real Cordis + Gateway + Typert integration, with only the network carrier replaced.
 * Set DSH_REAL_SDK_ROOT to a directory containing the matching DSH SDK node_modules.
 * No SDK is downloaded; absent optional SDK dependencies are reported as a skip.
 */
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { createRequire } from 'node:module';
import { mkdtemp, readFile, rmdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const explicitRoot = process.env.DSH_REAL_SDK_ROOT;
const resolveFrom = createRequire(explicitRoot ? join(explicitRoot, 'sdk-probe.cjs') : import.meta.url);
let dependencies;
let missing;
try {
  dependencies = {
    cordis: resolveFrom.resolve('@deepseek-ai/cordis'),
    gateway: resolveFrom.resolve('@deepseek-ai/dsh-api-gateway/client'),
    registry: resolveFrom.resolve('@deepseek-ai/dsh-typert-registry/client'),
    protocol: resolveFrom.resolve('@deepseek-ai/dsh-typert-protocol/remote-info'),
    zod: resolveFrom.resolve('zod'),
  };
} catch (error) {
  if (explicitRoot) throw error;
  missing = 'Matching real DSH SDK unavailable; set DSH_REAL_SDK_ROOT to run cold integration.';
}

if (missing) {
  test('real DSH Remote namespace cold integration', { skip: missing }, () => {});
} else {
  const { Context } = await import(pathToFileURL(dependencies.cordis));
  const Gateway = await import(pathToFileURL(dependencies.gateway));
  const Registry = await import(pathToFileURL(dependencies.registry));
  const temporary = await mkdtemp(join(tmpdir(), 'dsh-remote-scope-'));
  const temporaryModule = join(temporary, 'remote.mjs');
  after(async () => {
    await unlink(temporaryModule).catch((error) => { if (error.code !== 'ENOENT') throw error; });
    await rmdir(temporary);
  });
  // Alias only the two dependency specifiers to the real SDK's public modules.
  // The contribution source itself comes from the current artifact, not a snapshot.
  const source = await readFile(join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'remote.js'), 'utf8');
  const aliases = { zod: dependencies.zod, '@deepseek-ai/dsh-typert-protocol/remote-info': dependencies.protocol };
  const linked = source.replace(/(from\s*)(['"])(zod|@deepseek-ai\/dsh-typert-protocol\/remote-info)\2/g,
    (_match, prefix, _quote, name) => `${prefix}${JSON.stringify(pathToFileURL(aliases[name]).href)}`);
  await writeFile(temporaryModule, linked, 'utf8');
  const { REMOTE } = await import(pathToFileURL(temporaryModule));

  async function freshClient() {
    const ctx = new Context();
    const calls = [];
    const forbidNetwork = () => { throw new Error('External network forbidden in SDK integration test'); };
    ctx.provide('connection', {
      interactions: 'none', isLoopback: true,
      rpc: {
        open: forbidNetwork,
        async call(channel, endpoint, payload) {
          calls.push({ channel, endpoint, payload });
          return { ok: true, value: { root: 'C:/test/tasks', tasks: [] } };
        },
      },
      openWebSocket: forbidNetwork,
      generation: { getSnapshot: () => undefined },
      start: () => ({ stop() {} }),
    });
    await ctx.plugin(Registry);
    await ctx.plugin(Gateway);
    return { ctx, calls };
  }

  test('real cold SDK rejects a mounted Remote namespace accessed without injection', async () => {
    const { ctx, calls } = await freshClient();
    const entry = ctx.plugin({
      inject: ['remote'],
      async apply(child) {
        await child.remote.$mount(REMOTE);
        const service = child.remote.dailyWorkspace;
        assert.ok(service);
      },
    });
    try {
      await assert.rejects(Promise.resolve(entry), /cannot get property "remote\.dailyWorkspace" without inject/);
      assert.equal(entry.state, 3);
      assert.equal(calls.length, 0);
    } finally { await ctx.fiber.dispose(); }
  });

  test('real cold SDK exposes the explicitly injected Remote and cleans it on unload', async () => {
    const { ctx, calls } = await freshClient();
    let result;
    const entry = ctx.plugin({
      inject: ['remote'],
      async apply(child) {
        const unmount = await child.remote.$mount(REMOTE);
        const ui = child.inject(['remote.dailyWorkspace'], async (scoped) => {
          result = await scoped.remote.dailyWorkspace.list({ archived: 'exclude' });
        });
        await ui;
        return async () => { await ui.dispose(); await unmount(); };
      },
    });
    try {
      await entry;
      assert.equal(entry.state, 2);
      assert.deepEqual(result, { ok: true, value: { root: 'C:/test/tasks', tasks: [] } });
      assert.equal(calls.length, 1);
      assert.equal(calls[0].channel, '/api');
      assert.equal(calls[0].endpoint, 'dailyWorkspace/list');
      assert.deepEqual(calls[0].payload.args.request, { archived: 'exclude' });
      await entry.dispose();
      assert.equal(ctx.get('remote.dailyWorkspace'), undefined);
      assert.equal(ctx.typert.remotes.get('dailyWorkspace/list'), undefined);
    } finally { await ctx.fiber.dispose(); }
  });
}
