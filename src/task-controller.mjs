import * as fs from 'node:fs/promises';
import path from 'node:path';
import { TaskStore, TaskStoreError, TASK_STORE_LIMITS } from './task-store.mjs';

const taskQueues = new Map();
const folderSections = new Set(['root', 'inputs', 'work', 'outputs']);
const taskInstructions = `# 临时任务工作目录

以用户当前任务和更具体的要求为先，并遵循 DSH 全局规则及宿主权限。

- inputs/：保存输入材料，保留原始文件；需要加工时先复制到 work/。
- work/：保存草稿、脚本、转换文件和其他中间产物。
- outputs/：优先保存交付给用户的最终结果；完成时说明结果文件和必要的验证情况。
- 根目录的 task.json 由任务管理器维护，任务过程中的文件按上述分区存放。

## 红线兜底

- 不覆盖或清理用户已有材料；需要替换时先说明并取得相应授权，优先生成独立的新文件。
`;

function failure(code, message) {
  throw new TaskStoreError(code, message);
}

function pathKey(value) {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function validatedTitle(value) {
  if (typeof value !== 'string') failure('INVALID_TITLE', 'Task title must be a string');
  const title = value.trim();
  if (!title || [...title].length > TASK_STORE_LIMITS.titleCharacters || /[\u0000-\u001f\u007f]/u.test(title)) {
    failure('INVALID_TITLE', 'Task title is blank, too long, or contains control characters');
  }
  return title;
}

/** Coordinates one task's durable metadata with the native DSH services.
 * All controller instances in this process serialize work for the same task.
 * Separate Host processes must not write the same task root concurrently.
 */
export class TaskController {
  #root;
  #store;
  #workspaceRegistry;
  #workspaceController;
  #sessionController;
  #sessionQuery;

  constructor({ root, workspaceRegistry, workspaceController, sessionController, sessionQuery } = {}) {
    this.#store = new TaskStore({ root });
    this.#root = path.resolve(root);
    this.#workspaceRegistry = workspaceRegistry;
    this.#workspaceController = workspaceController;
    this.#sessionController = sessionController;
    this.#sessionQuery = sessionQuery;
  }

  async #withTask(id, operation) {
    const task = await this.#store.get(id);
    const key = pathKey(task.path);
    const previous = taskQueues.get(key) ?? Promise.resolve();
    const result = previous.then(async () => operation(await this.#store.get(id)));
    const settled = result.then(() => undefined, () => undefined);
    taskQueues.set(key, settled);
    try {
      return await result;
    } finally {
      if (taskQueues.get(key) === settled) taskQueues.delete(key);
    }
  }

  async #writeInstructions(task) {
    const filename = path.join(task.path, 'AGENTS.md');
    try {
      await fs.writeFile(filename, taskInstructions, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const existing = await fs.lstat(filename);
      if (existing.isSymbolicLink() || !existing.isFile()) {
        failure('UNSAFE_PATH', 'Existing task instructions must be a regular file');
      }
    }
  }

  #workspaceDirectory(workspace) {
    if (typeof workspace?.path === 'string') return workspace.path;
    const environmentId = workspace?.defaultEnvironmentId;
    if (environmentId === undefined) return undefined;
    const environments = this.#workspaceRegistry?.environments;
    if (typeof environments?.mainDirectory !== 'function') return undefined;
    try {
      return environments.mainDirectory(environmentId);
    } catch {
      return undefined;
    }
  }

  async #ensureNative(task) {
    const sessionId = `session-${task.id}`;
    if (task.sessionId !== undefined && task.sessionId !== sessionId) {
      failure('BINDING_CONFLICT', 'Task is already bound to a different native session');
    }
    let workspace;
    if (task.workspaceId !== undefined) {
      workspace = this.#workspaceRegistry.get(task.workspaceId);
      if (workspace === undefined) failure('WORKSPACE_MISSING', 'The task workspace was removed; its saved binding has been retained');
    } else {
      workspace = await this.#workspaceRegistry.create(task.path, task.title);
    }
    const workspaceDirectory = this.#workspaceDirectory(workspace);
    if (typeof workspaceDirectory !== 'string' || pathKey(workspaceDirectory) !== pathKey(task.path)) {
      failure('WORKSPACE_MISMATCH', 'The native workspace does not belong to this task directory');
    }
    task = await this.#store.bind(task.id, { workspaceId: workspace.id, sessionId });
    // Publish instructions before creating an Agent, so its first instruction
    // discovery can see them. Existing user instructions are preserved.
    await this.#writeInstructions(task);

    let observation;
    let missing = false;
    try {
      observation = await this.#sessionQuery.observeSession(sessionId);
    } catch (error) {
      if (error.code !== 'SESSION_QUERY_SESSION_NOT_FOUND') throw error;
      missing = true;
    }
    if (!missing) {
      if (observation == null || typeof observation[Symbol.dispose] !== 'function') {
        failure('INVALID_OBSERVATION', 'Native session lookup returned no disposable observation');
      }
      try {
        if (observation.header?.id !== sessionId || typeof observation.header?.cwd !== 'string'
          || pathKey(observation.header.cwd) !== pathKey(task.path)) {
          failure('SESSION_MISMATCH', 'The native session identity or directory does not match this task');
        }
      } finally {
        observation[Symbol.dispose]();
      }
      await workspace.attachSession(sessionId);
    } else {
      const created = await this.#sessionController.create({ workspaceId: workspace.id, sessionId });
      if (created?.sessionId !== sessionId) {
        failure('SESSION_ID_MISMATCH', 'Native session creation returned a different id; the planned binding has been retained');
      }
      await this.#sessionController.rename({ sessionId, title: task.title });
    }
    return { task, workspace };
  }

  #withNativeArchive(task, archivedIds = this.#workspaceRegistry.archivedSessionIds) {
    if (task.sessionId === undefined || task.workspaceId === undefined || !Array.isArray(archivedIds)
      || this.#workspaceRegistry.get(task.workspaceId) === undefined) return task;
    const archived = archivedIds.includes(task.sessionId);
    return archived === task.archived ? task : Object.freeze({ ...task, archived });
  }

  async list({ archived = 'exclude' } = {}) {
    if (!['exclude', 'include', 'only'].includes(archived)) failure('INVALID_FILTER', 'Invalid archive filter');
    const stored = await this.#store.list({ archived: 'include' });
    const archivedIds = this.#workspaceRegistry.archivedSessionIds;
    const tasks = stored.map(task => this.#withNativeArchive(task, archivedIds))
      .filter(task => archived === 'include' || (archived === 'only') === task.archived);
    return { root: await fs.realpath(this.#root), tasks };
  }

  async create({ requestId, title } = {}) {
    const task = await this.#store.create({ requestId, title });
    return this.#withTask(task.id, async current => {
      current = this.#withNativeArchive(current);
      if (current.archived) return current;
      return this.#withNativeArchive((await this.#ensureNative(current)).task);
    });
  }

  async open({ id } = {}) {
    return this.#withTask(id, async task => {
      task = this.#withNativeArchive(task);
      if (task.archived) failure('TASK_ARCHIVED', 'This task is archived; restore it before opening');
      return this.#withNativeArchive((await this.#ensureNative(task)).task);
    });
  }

  async rename({ id, title } = {}) {
    title = validatedTitle(title);
    return this.#withTask(id, async current => {
      const { task, workspace } = await this.#ensureNative(current);
      await this.#sessionController.rename({ sessionId: task.sessionId, title });
      await workspace.setTitle(title);
      return this.#store.rename(id, title);
    });
  }

  async archive({ id, archived = true } = {}) {
    if (typeof archived !== 'boolean') failure('INVALID_FILTER', 'Archive state must be a boolean');
    return this.#withTask(id, async current => {
      const { task } = await this.#ensureNative(current);
      const request = { sessionId: task.sessionId };
      if (archived) await this.#workspaceController.archiveSession(request);
      else await this.#workspaceController.unarchiveSession(request);
      return this.#store.archive(id, archived);
    });
  }

  async openFolder({ id, section = 'root' } = {}) {
    if (!folderSections.has(section)) failure('INVALID_SECTION', 'Choose root, inputs, work, or outputs');
    return this.#withTask(id, async task => {
      const directory = section === 'root' ? task.path : path.join(task.path, section);
      const info = await fs.lstat(directory);
      if (info.isSymbolicLink() || !info.isDirectory() || pathKey(await fs.realpath(directory)) !== pathKey(directory)) {
        failure('UNSAFE_PATH', 'Task folders must be real directories within this task');
      }
      await this.#sessionController.openWorkspacePath({ path: directory }, AbortSignal.timeout(10_000));
      return { opened: true };
    });
  }
}
