import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { TaskController } from '../src/task-controller.mjs';
import { TaskStore } from '../src/task-store.mjs';

const code = expected => error => error?.code === expected;

async function fixture(t, { workspaceLayout = 'path' } = {}) {
  const temporaryRoot = await fs.realpath(os.tmpdir());
  const owned = await fs.mkdtemp(path.join(temporaryRoot, 'dsh-task-controller-test-'));
  t.after(async () => {
    const resolved = path.resolve(owned);
    const relative = path.relative(temporaryRoot, resolved);
    assert.ok(relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
    assert.ok(path.basename(resolved).startsWith('dsh-task-controller-test-'));
    const info = await fs.lstat(resolved);
    assert.ok(info.isDirectory() && !info.isSymbolicLink());
    assert.equal(await fs.realpath(resolved), resolved);
    await fs.rm(resolved, { recursive: true, force: true });
  });
  const root = path.join(owned, 'tasks');
  const store = new TaskStore({ root });
  const calls = [];
  const workspaces = new Map();
  const environments = new Map();
  const sessions = new Map();
  const failures = {};
  const directoryOf = workspace => workspace.path ?? environments.get(workspace.defaultEnvironmentId)?.resources[0]?.path;
  const workspaceRegistry = {
    archivedSessionIds: [],
    environments: {
      mainDirectory(id) {
        const environment = environments.get(id);
        if (environment === undefined) throw new Error('environment unknown');
        return environment.resources[0].path;
      },
    },
    get: id => workspaces.get(id),
    async create(directory, title) {
      calls.push(['workspace.create', directory, title]);
      const existing = [...workspaces.values()].find(workspace => directoryOf(workspace) === directory);
      if (existing) return existing;
      const workspace = {
        id: `workspace-${workspaces.size + 1}`, title, sessionIds: [],
        async setTitle(value) {
          calls.push(['workspace.setTitle', value]);
          if (failures.workspaceRename) throw failures.workspaceRename;
          this.title = value;
        },
        async attachSession(id) {
          calls.push(['workspace.attachSession', id]);
          if (failures.attach) throw failures.attach;
          if (!this.sessionIds.includes(id)) this.sessionIds.push(id);
        },
      };
      if (workspaceLayout === 'environment') {
        const environmentId = `environment-${workspaces.size + 1}`;
        environments.set(environmentId, { resources: [{ kind: 'dir', path: directory }] });
        workspace.defaultEnvironmentId = environmentId;
      } else {
        workspace.path = directory;
      }
      workspaces.set(workspace.id, workspace);
      return workspace;
    },
  };
  const workspaceController = {
    async archiveSession(request) {
      calls.push(['session.archive', request]);
      if (failures.archive) throw failures.archive;
      sessions.get(request.sessionId).archived = true;
      if (Array.isArray(workspaceRegistry.archivedSessionIds) && !workspaceRegistry.archivedSessionIds.includes(request.sessionId)) {
        workspaceRegistry.archivedSessionIds.push(request.sessionId);
      }
    },
    async unarchiveSession(request) {
      calls.push(['session.unarchive', request]);
      if (failures.unarchive) throw failures.unarchive;
      sessions.get(request.sessionId).archived = false;
      if (Array.isArray(workspaceRegistry.archivedSessionIds)) {
        workspaceRegistry.archivedSessionIds = workspaceRegistry.archivedSessionIds.filter(id => id !== request.sessionId);
      }
    },
  };
  const sessionController = {
    async create(request) {
      calls.push(['session.create', request]);
      if (failures.createBefore) throw failures.createBefore;
      const workspace = workspaces.get(request.workspaceId);
      const sessionId = failures.returnDifferentId ? 'session-unexpected' : request.sessionId;
      sessions.set(sessionId, { id: sessionId, cwd: directoryOf(workspace), archived: false });
      await workspace.attachSession(sessionId);
      if (failures.createAfter) throw failures.createAfter;
      return { sessionId };
    },
    async rename(request) {
      calls.push(['session.rename', request]);
      if (failures.sessionRename) throw failures.sessionRename;
      sessions.get(request.sessionId).title = request.title;
    },
    async openWorkspacePath(request, signal) {
      calls.push(['folder.open', request, signal]);
      if (failures.openFolder) throw failures.openFolder;
    },
  };
  const sessionQuery = {
    async observeSession(id) {
      calls.push(['session.observe', id]);
      if (failures.observe) throw failures.observe;
      if (failures.emptyObservation) return undefined;
      const session = sessions.get(id);
      if (!session) throw Object.assign(new Error('missing session'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' });
      return {
        header: { id: session.id, cwd: session.cwd },
        [Symbol.dispose]() { calls.push(['session.disposeObservation', id]); },
      };
    },
  };
  const dependencies = { root, workspaceRegistry, workspaceController, sessionController, sessionQuery };
  return { owned, root, store, calls, workspaces, sessions, failures, dependencies, controller: new TaskController(dependencies) };
}

test('concurrent retries across controller instances create one workspace and blank session', async t => {
  const f = await fixture(t);
  const second = new TaskController(f.dependencies);
  const tasks = await Promise.all(Array.from({ length: 12 }, (_, index) =>
    (index % 2 ? f.controller : second).create({ requestId: 'same-create', title: '临时报告' })));
  const task = tasks[0];
  assert.equal(new Set(tasks.map(row => row.id)).size, 1);
  assert.equal(task.sessionId, `session-${task.id}`);
  assert.equal(f.calls.filter(call => call[0] === 'workspace.create').length, 1);
  assert.equal(f.calls.filter(call => call[0] === 'session.create').length, 1);
  assert.equal(f.calls.filter(call => call[0] === 'session.rename').length, 1);
  assert.equal((await f.store.list()).length, 1);
  const rules = await fs.readFile(path.join(task.path, 'AGENTS.md'), 'utf8');
  for (const text of ['inputs/', 'work/', 'outputs/', '用户当前任务']) assert.ok(rules.includes(text));
  assert.ok(!rules.includes('\uFFFD'));
  assert.equal(f.sessions.get(task.sessionId).title, task.title);
});

test('creates and reopens tasks with DSH 0.4 environment-based workspaces', async t => {
  const f = await fixture(t, { workspaceLayout: 'environment' });
  const task = await f.controller.create({ requestId: 'environment-workspace', title: '临时任务' });
  assert.equal(task.sessionId, `session-${task.id}`);
  assert.match(task.workspaceId, /^workspace-/);
  assert.equal('path' in f.workspaces.get(task.workspaceId), false);
  assert.equal(f.calls.filter(call => call[0] === 'session.create').length, 1);
  assert.equal(f.sessions.get(task.sessionId).cwd, task.path);
  assert.equal((await f.store.get(task.id)).workspaceId, task.workspaceId);
  const reopened = await f.controller.open({ id: task.id });
  assert.equal(reopened.workspaceId, task.workspaceId);
  assert.equal(reopened.sessionId, task.sessionId);
  assert.equal(f.calls.filter(call => call[0] === 'session.create').length, 1);
});

test('existing history is attached after disposing its lease without creating or renaming it', async t => {
  const f = await fixture(t);
  const task = await f.store.create({ requestId: 'history', title: 'Stored title' });
  const sessionId = `session-${task.id}`;
  f.sessions.set(sessionId, { id: sessionId, cwd: task.path, title: 'User session title' });
  const result = await f.controller.open({ id: task.id });
  assert.equal(result.sessionId, sessionId);
  assert.equal(f.calls.filter(call => call[0] === 'session.create').length, 0);
  assert.equal(f.calls.filter(call => call[0] === 'session.rename').length, 0);
  assert.equal(f.sessions.get(sessionId).title, 'User session title');
  assert.ok(f.calls.findIndex(call => call[0] === 'session.disposeObservation')
    < f.calls.findIndex(call => call[0] === 'workspace.attachSession'));
});

test('a failed first creation retains the planned binding and can be retried', async t => {
  const f = await fixture(t);
  f.failures.createBefore = new Error('temporary creation failure');
  await assert.rejects(f.controller.create({ requestId: 'retry-before', title: 'Retry' }), /temporary creation failure/);
  const [planned] = await f.store.list();
  assert.equal(planned.sessionId, `session-${planned.id}`);
  delete f.failures.createBefore;
  const recovered = await f.controller.create({ requestId: 'retry-before', title: 'Ignored retry title' });
  assert.equal(recovered.id, planned.id);
  assert.equal(recovered.title, 'Retry');
  assert.equal(f.calls.filter(call => call[0] === 'workspace.create').length, 1);
  assert.equal(f.sessions.size, 1);
});

test('retry after native durable creation but a lost response never creates another session', async t => {
  const f = await fixture(t);
  f.failures.createAfter = new Error('lost response');
  await assert.rejects(f.controller.create({ requestId: 'retry-after', title: 'Retry' }), /lost response/);
  delete f.failures.createAfter;
  const task = await f.controller.create({ requestId: 'retry-after', title: 'Retry' });
  assert.equal(f.calls.filter(call => call[0] === 'session.create').length, 1);
  assert.equal(f.sessions.size, 1);
  assert.ok(f.workspaces.get(task.workspaceId).sessionIds.includes(task.sessionId));
});

test('observation errors other than not-found stop creation', async t => {
  const f = await fixture(t);
  f.failures.observe = Object.assign(new Error('cannot read session'), { code: 'IO_ERROR' });
  await assert.rejects(f.controller.create({ requestId: 'query-failure', title: 'Safe' }), code('IO_ERROR'));
  assert.equal(f.calls.filter(call => call[0] === 'session.create').length, 0);
});

test('an invalid lookup response is not treated as proof that a session is absent', async t => {
  const f = await fixture(t);
  f.failures.emptyObservation = true;
  await assert.rejects(f.controller.create({ requestId: 'empty-observation', title: 'Safe' }), code('INVALID_OBSERVATION'));
  assert.equal(f.calls.filter(call => call[0] === 'session.create').length, 0);
});

test('an unexpected returned session id is rejected without changing the planned binding', async t => {
  const f = await fixture(t);
  f.failures.returnDifferentId = true;
  await assert.rejects(f.controller.create({ requestId: 'wrong-id', title: 'Safe' }), code('SESSION_ID_MISMATCH'));
  const [task] = await f.store.list();
  assert.equal(task.sessionId, `session-${task.id}`);
  assert.notEqual(task.sessionId, 'session-unexpected');
  assert.equal(f.calls.filter(call => call[0] === 'session.rename').length, 0);
});

test('missing bound workspaces fail without creating replacements', async t => {
  const f = await fixture(t);
  const task = await f.controller.create({ requestId: 'missing-workspace', title: 'Keep binding' });
  f.workspaces.delete(task.workspaceId);
  f.calls.length = 0;
  await assert.rejects(f.controller.open({ id: task.id }), code('WORKSPACE_MISSING'));
  assert.equal(f.calls.length, 0);
  assert.equal((await f.store.get(task.id)).workspaceId, task.workspaceId);
});

test('foreign session identity or cwd is rejected and its observation is disposed', async t => {
  const f = await fixture(t);
  const task = await f.store.create({ requestId: 'foreign-session', title: 'Safe' });
  const sessionId = `session-${task.id}`;
  f.sessions.set(sessionId, { id: sessionId, cwd: f.owned });
  await assert.rejects(f.controller.open({ id: task.id }), code('SESSION_MISMATCH'));
  assert.equal(f.calls.filter(call => call[0] === 'session.disposeObservation').length, 1);
  assert.equal(f.calls.filter(call => call[0] === 'workspace.attachSession').length, 0);
  assert.equal(f.calls.filter(call => call[0] === 'session.create').length, 0);
});

test('archive and restore only commit metadata after the corresponding native operation succeeds', async t => {
  const f = await fixture(t);
  const task = await f.controller.create({ requestId: 'archive', title: 'Archive' });
  f.failures.archive = Object.assign(new Error('session is running'), { code: 'workspace/session-active' });
  await assert.rejects(f.controller.archive({ id: task.id, archived: true }), code('workspace/session-active'));
  assert.equal((await f.store.get(task.id)).archived, false);
  delete f.failures.archive;
  assert.equal((await f.controller.archive({ id: task.id, archived: true })).archived, true);
  assert.deepEqual(f.calls.filter(call => call[0] === 'session.archive').at(-1)[1], { sessionId: task.sessionId });
  f.failures.unarchive = new Error('restore failure');
  await assert.rejects(f.controller.archive({ id: task.id, archived: false }), /restore failure/);
  assert.equal((await f.store.get(task.id)).archived, true);
  delete f.failures.unarchive;
  assert.equal((await f.controller.archive({ id: task.id, archived: false })).archived, false);
});

test('rename validates first and commits metadata after native session and workspace titles', async t => {
  const f = await fixture(t);
  const task = await f.controller.create({ requestId: 'rename', title: 'Before' });
  f.calls.length = 0;
  await assert.rejects(f.controller.rename({ id: task.id, title: '\n' }), code('INVALID_TITLE'));
  assert.equal(f.calls.length, 0);
  f.failures.workspaceRename = new Error('workspace rename failed');
  await assert.rejects(f.controller.rename({ id: task.id, title: 'After' }), /workspace rename failed/);
  assert.equal((await f.store.get(task.id)).title, 'Before');
  delete f.failures.workspaceRename;
  f.calls.length = 0;
  assert.equal((await f.controller.rename({ id: task.id, title: ' After ' })).title, 'After');
  assert.deepEqual(f.calls.filter(call => ['session.rename', 'workspace.setTitle'].includes(call[0])).map(call => call[0]),
    ['session.rename', 'workspace.setTitle']);
  assert.equal(f.sessions.get(task.sessionId).title, 'After');
  assert.equal(f.workspaces.get(task.workspaceId).title, 'After');
});

test('existing user instructions are preserved byte for byte', async t => {
  const f = await fixture(t);
  const task = await f.store.create({ requestId: 'instructions', title: 'Instructions' });
  const original = Buffer.from('\uFEFF# 用户规则\r\n保留已有内容。\r\n', 'utf8');
  await fs.writeFile(path.join(task.path, 'AGENTS.md'), original);
  await f.controller.open({ id: task.id });
  await f.controller.open({ id: task.id });
  assert.deepEqual(await fs.readFile(path.join(task.path, 'AGENTS.md')), original);
});

test('folder opening accepts only task partitions and calls the native opener with a deadline', async t => {
  const f = await fixture(t);
  const task = await f.store.create({ requestId: 'folders', title: 'Folders' });
  for (const section of ['root', 'inputs', 'work', 'outputs']) {
    assert.deepEqual(await f.controller.openFolder({ id: task.id, section }), { opened: true });
    const [, request, signal] = f.calls.at(-1);
    assert.deepEqual(request, { path: section === 'root' ? task.path : path.join(task.path, section) });
    assert.ok(signal instanceof AbortSignal);
    assert.equal(signal.aborted, false);
  }
  const count = f.calls.length;
  await assert.rejects(f.controller.openFolder({ id: task.id, section: '../outside' }), code('INVALID_SECTION'));
  await assert.rejects(f.controller.openFolder({ id: '../../outside', section: 'root' }), code('INVALID_TASK_ID'));
  assert.equal(f.calls.length, count);
  assert.equal(f.calls.filter(call => call[0] === 'session.create').length, 0);
});

test('a partition redirected through a filesystem link is never opened', async t => {
  const f = await fixture(t);
  const task = await f.store.create({ requestId: 'linked-folder', title: 'Folders' });
  const output = path.join(task.path, 'outputs');
  const target = path.join(f.owned, 'other');
  await fs.mkdir(target);
  await fs.rename(output, path.join(task.path, 'saved-outputs'));
  await fs.symlink(target, output, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(f.controller.openFolder({ id: task.id, section: 'outputs' }), code('UNSAFE_PATH'));
  assert.equal(f.calls.length, 0);
});

test('listing exposes the canonical root and honors archive filters without activating sessions', async t => {
  const f = await fixture(t);
  const first = await f.store.create({ requestId: 'list-first', title: 'First' });
  const second = await f.store.create({ requestId: 'list-second', title: 'Second' });
  await f.store.archive(second.id, true);
  const active = await f.controller.list({ archived: 'exclude' });
  assert.equal(active.root, await fs.realpath(f.root));
  assert.deepEqual(active.tasks.map(task => task.id), [first.id]);
  assert.deepEqual((await f.controller.list({ archived: 'only' })).tasks.map(task => task.id), [second.id]);
  assert.equal((await f.controller.list({ archived: 'include' })).tasks.length, 2);
  assert.equal(f.calls.length, 0);
});

test('native sidebar archive and restore drive list filters without writing task metadata', async t => {
  const f = await fixture(t);
  const task = await f.controller.create({ requestId: 'native-archive-list', title: 'Native state' });
  const filename = path.join(task.path, 'task.json');
  const before = await fs.readFile(filename);
  f.calls.length = 0;
  f.dependencies.workspaceRegistry.archivedSessionIds = [task.sessionId];
  assert.deepEqual((await f.controller.list({ archived: 'exclude' })).tasks, []);
  assert.equal((await f.controller.list({ archived: 'include' })).tasks[0].archived, true);
  assert.deepEqual((await f.controller.list({ archived: 'only' })).tasks.map(row => row.id), [task.id]);
  assert.deepEqual(await fs.readFile(filename), before);
  assert.equal((await f.store.get(task.id)).archived, false);

  await f.store.archive(task.id, true);
  const storedArchive = await fs.readFile(filename);
  f.dependencies.workspaceRegistry.archivedSessionIds = [];
  assert.equal((await f.controller.list()).tasks[0].archived, false);
  assert.deepEqual((await f.controller.list({ archived: 'only' })).tasks, []);
  assert.deepEqual(await fs.readFile(filename), storedArchive);
  assert.equal(f.calls.length, 0);
});

test('opening an archived native task is refused and retrying its create preserves archive state', async t => {
  const f = await fixture(t);
  const task = await f.controller.create({ requestId: 'native-archive-open', title: 'Original' });
  f.dependencies.workspaceRegistry.archivedSessionIds = [task.sessionId];
  f.calls.length = 0;
  await assert.rejects(f.controller.open({ id: task.id }), code('TASK_ARCHIVED'));
  const retried = await f.controller.create({ requestId: 'native-archive-open', title: 'Ignored' });
  assert.equal(retried.id, task.id);
  assert.equal(retried.title, 'Original');
  assert.equal(retried.archived, true);
  assert.equal(f.calls.length, 0);
  assert.equal(f.sessions.size, 1);
  assert.equal((await f.store.get(task.id)).archived, false);
});

test('archive display falls back to metadata when the native archive set or binding is unavailable', async t => {
  const f = await fixture(t);
  const bound = await f.controller.create({ requestId: 'archive-fallback', title: 'Fallback' });
  const unbound = await f.store.create({ requestId: 'archive-unbound', title: 'Unbound' });
  await f.store.archive(bound.id, true);
  await f.store.archive(unbound.id, true);
  f.dependencies.workspaceRegistry.archivedSessionIds = undefined;
  f.calls.length = 0;
  assert.deepEqual(new Set((await f.controller.list({ archived: 'only' })).tasks.map(row => row.id)),
    new Set([bound.id, unbound.id]));
  await assert.rejects(f.controller.open({ id: bound.id }), code('TASK_ARCHIVED'));
  f.dependencies.workspaceRegistry.archivedSessionIds = [];
  f.workspaces.delete(bound.workspaceId);
  assert.equal((await f.controller.list({ archived: 'only' })).tasks.length, 2);
  await assert.rejects(f.controller.list({ archived: true }), code('INVALID_FILTER'));
  assert.equal(f.calls.length, 0);
});
