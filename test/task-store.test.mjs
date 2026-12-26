import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { TaskStore, createTaskStore, TASK_STORE_LIMITS } from '../src/task-store.mjs';

async function fixture(t, options = {}) {
  const temporaryRoot = await fs.realpath(os.tmpdir());
  const owned = await fs.mkdtemp(path.join(temporaryRoot, 'dsh-task-store-test-'));
  t.after(async () => {
    const resolved = path.resolve(owned);
    const relative = path.relative(temporaryRoot, resolved);
    assert.ok(relative && !relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
    assert.ok(path.basename(resolved).startsWith('dsh-task-store-test-'));
    const info = await fs.lstat(resolved);
    assert.ok(info.isDirectory() && !info.isSymbolicLink());
    assert.equal(await fs.realpath(resolved), resolved);
    await fs.rm(resolved, { recursive: true, force: true });
  });
  const root = path.join(owned, 'tasks');
  return { owned, root, store: new TaskStore({ root, ...options }) };
}

const code = expected => error => error?.code === expected;

test('creates a task with isolated file partitions and v1 metadata', async t => {
  const { store, root } = await fixture(t);
  const task = await store.create({ requestId: 'create-1', title: '  临时任务 📝  ' });
  assert.equal(task.title, '临时任务 📝');
  assert.equal(task.version, 1);
  assert.equal(task.archived, false);
  assert.equal(task.requestId, 'create-1');
  assert.ok(path.isAbsolute(task.path));
  assert.match(path.relative(root, task.path).replaceAll(path.sep, '/'), /^\d{4}-\d{2}-\d{2}\/task-[0-9a-f-]{36}$/);
  assert.deepEqual((await fs.readdir(task.path)).sort(), ['inputs', 'outputs', 'task.json', 'work']);
  for (const name of ['inputs', 'work', 'outputs']) assert.ok((await fs.stat(path.join(task.path, name))).isDirectory());
  const metadata = JSON.parse(await fs.readFile(path.join(task.path, 'task.json'), 'utf8'));
  const { path: ignored, ...expected } = task;
  assert.deepEqual(metadata, expected);
  assert.deepEqual(await store.get(task.id), task);
});

test('serializes concurrent retries across instances and preserves identity after restart and date change', async t => {
  const { root, store } = await fixture(t, { now: () => new Date('2026-11-05T12:00:00.000Z') });
  const second = createTaskStore({ root: path.join(root, '.'), now: () => new Date('2026-11-06T12:00:00.000Z') });
  const rows = await Promise.all(Array.from({ length: 24 }, (_, i) => (i % 2 ? store : second).create({ requestId: 'retry-1', title: 'Original' })));
  assert.equal(new Set(rows.map(row => row.id)).size, 1);
  assert.equal(new Set(rows.map(row => row.path)).size, 1);
  await store.rename(rows[0].id, 'Renamed');
  const restarted = new TaskStore({ root, now: () => new Date('2026-12-01T12:00:00.000Z') });
  const retry = await restarted.create({ requestId: 'retry-1', title: 'Original' });
  assert.equal(retry.path, rows[0].path);
  assert.equal(retry.title, 'Renamed');
  assert.equal((await restarted.list()).length, 1);
});

test('parallel distinct requests never share a task directory', async t => {
  const { store } = await fixture(t);
  const rows = await Promise.all(Array.from({ length: 30 }, (_, index) => store.create({ requestId: `request-${index}`, title: 'Identical display title' })));
  assert.equal(new Set(rows.map(row => row.path)).size, 30);
  assert.equal((await store.list()).length, 30);
});

test('rename and archive retain user files, metadata bindings, and the directory', async t => {
  const { store, root } = await fixture(t);
  const initial = await store.create({ requestId: 'lifecycle-1', title: 'First' });
  const artifact = path.join(initial.path, 'outputs', 'user-result.txt');
  await fs.writeFile(artifact, 'do not remove', 'utf8');
  await store.bind(initial.id, { workspaceId: 'workspace-1' });
  await store.bind(initial.id, { sessionId: 'session-1' });
  const renamed = await store.rename(initial.id, 'Second');
  assert.equal(renamed.path, initial.path);
  assert.equal(renamed.createdAt, initial.createdAt);
  assert.equal(renamed.workspaceId, 'workspace-1');
  assert.equal(renamed.sessionId, 'session-1');
  const archived = await store.archive(initial.id);
  assert.equal(archived.archived, true);
  assert.deepEqual(await store.list(), []);
  assert.equal((await store.list({ archived: 'only' }))[0].id, initial.id);
  assert.equal((await new TaskStore({ root }).list({ archived: 'include' })).length, 1);
  assert.equal(await fs.readFile(artifact, 'utf8'), 'do not remove');
  await store.archive(initial.id, false);
  assert.equal((await store.list()).length, 1);
  assert.equal((await store.list({ archived: 'only' })).length, 0);
});

test('bindings are idempotent and reject a different session or workspace', async t => {
  const { store } = await fixture(t);
  const task = await store.create({ requestId: 'bindings', title: 'Binding' });
  const bound = await store.bind(task.id, { workspaceId: 'workspace-1', sessionId: 'session-1' });
  assert.deepEqual(await store.bind(task.id, { workspaceId: 'workspace-1' }), bound);
  await assert.rejects(store.bind(task.id, { sessionId: 'session-2' }), code('BINDING_CONFLICT'));
  await assert.rejects(store.bind(task.id, {}), code('INVALID_BINDING'));
  await assert.rejects(store.bind(task.id, { arbitrary: 'bad' }), code('INVALID_BINDING'));
  await assert.rejects(store.bind(task.id, { sessionId: '../outside' }), code('INVALID_IDENTIFIER'));
  assert.equal((await store.get(task.id)).sessionId, 'session-1');
});

test('validates paths, request ids, titles, filters, and task capacity', async t => {
  assert.throws(() => new TaskStore({ root: 'relative' }), code('INVALID_ROOT'));
  const { store } = await fixture(t, { maxTasks: 2 });
  await assert.rejects(store.create({ requestId: '../escape', title: 'Safe' }), code('INVALID_IDENTIFIER'));
  await assert.rejects(store.create({ requestId: 'safe', title: 'x'.repeat(TASK_STORE_LIMITS.titleCharacters + 1) }), code('INVALID_TITLE'));
  await assert.rejects(store.create({ requestId: 'safe', title: 'line\nbreak' }), code('INVALID_TITLE'));
  await assert.rejects(store.get('../../outside'), code('INVALID_TASK_ID'));
  await assert.rejects(store.list({ archived: true }), code('INVALID_FILTER'));
  await store.create({ requestId: 'first', title: 'First' });
  await store.create({ requestId: 'second', title: 'Second' });
  await assert.rejects(store.create({ requestId: 'third', title: 'Third' }), code('STORE_LIMIT'));
  assert.ok(await store.create({ requestId: 'first', title: 'First' }));
});

test('recovers a creation interrupted before metadata publication without deleting files', async t => {
  const { store, root } = await fixture(t, { now: () => new Date('2026-11-05T12:00:00.000Z') });
  const task = await store.create({ requestId: 'recover-1', title: 'Recovery' });
  await fs.rename(path.join(task.path, 'task.json'), path.join(task.path, '.task.json.interrupted.tmp'));
  await fs.writeFile(path.join(task.path, 'inputs', 'user.txt'), 'preserved', 'utf8');
  await fs.rmdir(path.join(task.path, 'work'));
  assert.deepEqual(await store.list(), []);
  await assert.rejects(store.get(task.id), code('TASK_INCOMPLETE'));
  const restarted = new TaskStore({ root, now: () => new Date('2026-11-06T12:00:00.000Z') });
  const recovered = await restarted.create({ requestId: 'recover-1', title: 'Recovery' });
  assert.equal(recovered.path, task.path);
  assert.equal(await fs.readFile(path.join(task.path, 'inputs', 'user.txt'), 'utf8'), 'preserved');
  assert.ok((await fs.stat(path.join(task.path, 'work'))).isDirectory());
  assert.ok((await fs.stat(path.join(task.path, '.task.json.interrupted.tmp'))).isFile());
});

test('rejects a symlink/junction root and date directory that leads outside the root', async t => {
  const { owned, root, store } = await fixture(t);
  const outside = path.join(owned, 'outside');
  await fs.mkdir(outside);
  const rootAlias = path.join(owned, 'root-alias');
  await fs.symlink(outside, rootAlias, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(new TaskStore({ root: rootAlias }).list(), code('UNSAFE_PATH'));
  await fs.mkdir(root);
  await fs.symlink(outside, path.join(root, '2026-11-05'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(store.list(), code('UNSAFE_PATH'));
  assert.deepEqual(await fs.readdir(outside), []);
});

test('rejects redirected partitions instead of reading or writing outside', async t => {
  const { owned, store } = await fixture(t);
  const task = await store.create({ requestId: 'partition-link', title: 'Links' });
  const outside = path.join(owned, 'outside');
  await fs.mkdir(outside);
  await fs.writeFile(path.join(outside, 'sentinel.txt'), 'outside data', 'utf8');
  await fs.rmdir(path.join(task.path, 'outputs'));
  await fs.symlink(outside, path.join(task.path, 'outputs'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(store.rename(task.id, 'Changed'), code('UNSAFE_PATH'));
  await assert.rejects(store.create({ requestId: 'partition-link', title: 'Links' }), code('UNSAFE_PATH'));
  assert.equal(await fs.readFile(path.join(outside, 'sentinel.txt'), 'utf8'), 'outside data');
});

test('rejects oversized, malformed, or mismatched task metadata', async t => {
  const { store } = await fixture(t);
  const task = await store.create({ requestId: 'metadata', title: 'Metadata' });
  const filename = path.join(task.path, 'task.json');
  const original = await fs.readFile(filename, 'utf8');
  await fs.writeFile(filename, ' '.repeat(TASK_STORE_LIMITS.metadataBytes + 1));
  await assert.rejects(store.get(task.id), code('METADATA_TOO_LARGE'));
  await fs.writeFile(filename, Buffer.from([0xff, 0xfe]));
  await assert.rejects(store.get(task.id), code('INVALID_METADATA'));
  await fs.writeFile(filename, JSON.stringify({ ...JSON.parse(original), requestId: 'another-request' }));
  await assert.rejects(store.get(task.id), code('INVALID_METADATA'));
  await fs.writeFile(filename, original);
  assert.equal((await store.get(task.id)).id, task.id);
});

test('detects duplicate task identities across date folders', async t => {
  const { root, store } = await fixture(t);
  const task = await store.create({ requestId: 'duplicate', title: 'Duplicate' });
  const firstDay = path.basename(path.dirname(task.path));
  const duplicateDay = firstDay === '2020-01-01' ? '2020-01-02' : '2020-01-01';
  const duplicate = path.join(root, duplicateDay, `task-${task.id}`);
  await fs.mkdir(duplicate, { recursive: true });
  await assert.rejects(store.list(), code('DUPLICATE_TASK'));
  await assert.rejects(store.create({ requestId: 'duplicate', title: 'Duplicate' }), code('DUPLICATE_TASK'));
});

test('failed operations do not poison the shared mutation queue', async t => {
  const { root, store } = await fixture(t);
  const task = await store.create({ requestId: 'queue', title: 'Queue' });
  await store.bind(task.id, { sessionId: 'session-original' });
  const other = new TaskStore({ root });
  const results = await Promise.allSettled([
    store.bind(task.id, { sessionId: 'session-conflict' }),
    other.rename(task.id, 'Still usable'),
    store.archive(task.id),
  ]);
  assert.equal(results[0].status, 'rejected');
  assert.equal(results[1].status, 'fulfilled');
  assert.equal(results[2].status, 'fulfilled');
  const final = await other.get(task.id);
  assert.equal(final.title, 'Still usable');
  assert.equal(final.archived, true);
  assert.equal(final.sessionId, 'session-original');
  assert.equal((await fs.readdir(task.path)).some(name => name.endsWith('.tmp')), false);
});
