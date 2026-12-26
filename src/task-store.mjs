import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { TextDecoder } from 'node:util';

export const TASK_STORE_LIMITS = Object.freeze({
  titleCharacters: 200,
  requestIdCharacters: 128,
  bindingCharacters: 256,
  metadataBytes: 16_384,
  tasks: 10_000,
  entriesPerDirectory: 20_000,
});

const SUBDIRECTORIES = ['inputs', 'work', 'outputs'];
const TASK_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const DATE_DIRECTORY = /^\d{4}-\d{2}-\d{2}$/;
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const queues = new Map();
const decoder = new TextDecoder('utf-8', { fatal: true });

export class TaskStoreError extends Error {
  constructor(code, message, cause) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'TaskStoreError';
    this.code = code;
  }
}

function fail(code, message, cause) {
  throw new TaskStoreError(code, message, cause);
}

function titleOf(value) {
  if (typeof value !== 'string') fail('INVALID_TITLE', 'Task title must be a string');
  const title = value.trim();
  if (!title || [...title].length > TASK_STORE_LIMITS.titleCharacters || /[\u0000-\u001f\u007f]/u.test(title)) {
    fail('INVALID_TITLE', `Task title must contain 1–${TASK_STORE_LIMITS.titleCharacters} characters without control characters`);
  }
  return title;
}

function identifierOf(value, field, maximum) {
  if (typeof value !== 'string' || value.length > maximum || !IDENTIFIER.test(value)) {
    fail('INVALID_IDENTIFIER', `${field} must contain 1–${maximum} ASCII letters, digits, dots, underscores, colons, or hyphens`);
  }
  return value;
}

function taskIdOf(value) {
  if (typeof value !== 'string' || !TASK_ID.test(value)) fail('INVALID_TASK_ID', 'Invalid task id');
  return value;
}

function idForRequest(requestId) {
  // A custom UUID v8 makes the operation id recoverable even if publication
  // stops after mkdir but before task.json is written.
  const bytes = createHash('sha256').update(`dsh-temporary-task-v1\0${requestId}`).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 15) | 128;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function pathKey(value) {
  return process.platform === 'win32' ? value.toLowerCase() : value;
}

function inside(root, candidate) {
  const relative = path.relative(root, candidate);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    fail('UNSAFE_PATH', 'Task path escapes the configured root');
  }
}

async function statIfPresent(target) {
  try {
    return await fs.lstat(target);
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
}

async function boundedEntries(directory) {
  const result = [];
  for await (const entry of await fs.opendir(directory)) {
    if (result.length >= TASK_STORE_LIMITS.entriesPerDirectory) fail('STORE_LIMIT', 'Directory entry limit exceeded');
    result.push(entry);
  }
  return result;
}

function validDateDirectory(value) {
  if (!DATE_DIRECTORY.test(value)) return false;
  const instant = new Date(`${value}T12:00:00.000Z`);
  return Number.isFinite(instant.getTime()) && instant.toISOString().slice(0, 10) === value;
}

function isoDate(value) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
}

function validateMetadata(value, expectedId) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.version !== 1) {
    fail('INVALID_METADATA', 'Unsupported or invalid task metadata');
  }
  try {
    if (value.id !== expectedId || taskIdOf(value.id) !== idForRequest(identifierOf(value.requestId, 'requestId', TASK_STORE_LIMITS.requestIdCharacters))) {
      fail('INVALID_METADATA', 'Task metadata identity does not match its directory');
    }
    if (titleOf(value.title) !== value.title || typeof value.archived !== 'boolean' || !isoDate(value.createdAt) || !isoDate(value.updatedAt) || value.updatedAt < value.createdAt) {
      fail('INVALID_METADATA', 'Task metadata fields are invalid');
    }
    for (const field of ['sessionId', 'workspaceId']) {
      if (value[field] !== undefined) identifierOf(value[field], field, TASK_STORE_LIMITS.bindingCharacters);
    }
  } catch (error) {
    if (error.code === 'INVALID_METADATA') throw error;
    fail('INVALID_METADATA', 'Task metadata fields are invalid', error);
  }
  // Persist and return only the v1 fields; filesystem locations are derived.
  return {
    version: 1,
    id: value.id,
    title: value.title,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
    archived: value.archived,
    requestId: value.requestId,
    ...(value.workspaceId === undefined ? {} : { workspaceId: value.workspaceId }),
    ...(value.sessionId === undefined ? {} : { sessionId: value.sessionId }),
  };
}

/**
 * Filesystem-only task storage for a single DSH Host process.
 * All instances targeting the same canonical root share a serialization queue.
 * It does not support concurrent writers in separate Host processes.
 */
export class TaskStore {
  #configuredRoot;
  #canonicalRoot;
  #now;
  #maxTasks;

  constructor({ root, now = () => new Date(), maxTasks = TASK_STORE_LIMITS.tasks } = {}) {
    if (typeof root !== 'string' || !path.isAbsolute(root)) fail('INVALID_ROOT', 'Task root must be an absolute path');
    if (typeof now !== 'function') fail('INVALID_CLOCK', 'now must be a function');
    if (!Number.isInteger(maxTasks) || maxTasks < 1 || maxTasks > TASK_STORE_LIMITS.tasks) fail('INVALID_LIMIT', 'Invalid task limit');
    this.#configuredRoot = path.resolve(root);
    this.#now = now;
    this.#maxTasks = maxTasks;
  }

  async #root() {
    let info = await statIfPresent(this.#configuredRoot);
    if (info === undefined) {
      await fs.mkdir(this.#configuredRoot, { recursive: true });
      info = await fs.lstat(this.#configuredRoot);
    }
    if (info.isSymbolicLink() || !info.isDirectory()) fail('UNSAFE_PATH', 'Task root must be a real directory');
    const canonical = await fs.realpath(this.#configuredRoot);
    if (this.#canonicalRoot !== undefined && pathKey(canonical) !== pathKey(this.#canonicalRoot)) {
      fail('UNSAFE_PATH', 'The configured task root changed its filesystem target');
    }
    this.#canonicalRoot = canonical;
    return canonical;
  }

  async #run(operation) {
    const root = await this.#root();
    const key = pathKey(root);
    const previous = queues.get(key) ?? Promise.resolve();
    const result = previous.then(async () => {
      await this.#root();
      return operation(root);
    });
    const settled = result.then(() => undefined, () => undefined);
    queues.set(key, settled);
    try {
      return await result;
    } finally {
      if (queues.get(key) === settled) queues.delete(key);
    }
  }

  #clock(previous) {
    const now = this.#now();
    if (!(now instanceof Date) || !Number.isFinite(now.getTime()) || now.getFullYear() < 1 || now.getFullYear() > 9999) {
      fail('INVALID_CLOCK', 'Clock must return a valid Date');
    }
    return {
      instant: previous && previous > now.toISOString() ? previous : now.toISOString(),
      day: `${String(now.getFullYear()).padStart(4, '0')}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`,
    };
  }

  async #directory(root, directory, create = false) {
    inside(root, directory);
    let info = await statIfPresent(directory);
    if (info === undefined && create) {
      await fs.mkdir(directory);
      info = await fs.lstat(directory);
    }
    if (info === undefined) return false;
    if (info.isSymbolicLink() || !info.isDirectory()) fail('UNSAFE_PATH', 'Task directories must not be links or files');
    const canonical = await fs.realpath(directory);
    inside(root, canonical);
    if (pathKey(canonical) !== pathKey(directory)) fail('UNSAFE_PATH', 'Task directory resolves through a filesystem link');
    return true;
  }

  async #layout(root, directory, create) {
    await this.#directory(root, directory);
    for (const name of SUBDIRECTORIES) await this.#directory(root, path.join(directory, name), create);
  }

  async #scan(root) {
    const tasks = new Map();
    for (const day of await boundedEntries(root)) {
      if (!validDateDirectory(day.name)) continue;
      const dayDirectory = path.join(root, day.name);
      await this.#directory(root, dayDirectory);
      for (const entry of await boundedEntries(dayDirectory)) {
        if (!entry.name.startsWith('task-') || !TASK_ID.test(entry.name.slice(5))) continue;
        const id = entry.name.slice(5);
        if (tasks.has(id)) fail('DUPLICATE_TASK', 'Task id occurs in more than one date directory');
        const directory = path.join(dayDirectory, entry.name);
        await this.#directory(root, directory);
        tasks.set(id, directory);
        if (tasks.size > this.#maxTasks) fail('STORE_LIMIT', 'Task count limit exceeded');
      }
    }
    return tasks;
  }

  async #read(root, directory, id) {
    await this.#layout(root, directory, false);
    const filename = path.join(directory, 'task.json');
    const info = await statIfPresent(filename);
    if (info === undefined) return undefined;
    if (info.isSymbolicLink() || !info.isFile()) fail('UNSAFE_PATH', 'Task metadata must be a regular file');
    if (info.size > TASK_STORE_LIMITS.metadataBytes) fail('METADATA_TOO_LARGE', 'Task metadata exceeds its byte limit');
    const handle = await fs.open(filename, 'r');
    let contents;
    try {
      const bytes = Buffer.alloc(TASK_STORE_LIMITS.metadataBytes + 1);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      if (offset > TASK_STORE_LIMITS.metadataBytes) fail('METADATA_TOO_LARGE', 'Task metadata exceeds its byte limit');
      contents = bytes.subarray(0, offset);
    } finally {
      await handle.close();
    }
    try {
      return validateMetadata(JSON.parse(decoder.decode(contents)), id);
    } catch (error) {
      if (error instanceof TaskStoreError) throw error;
      fail('INVALID_METADATA', 'Task metadata is not valid UTF-8 JSON', error);
    }
  }

  async #write(root, directory, value) {
    await this.#layout(root, directory, true);
    validateMetadata(value, value.id);
    const text = `${JSON.stringify(value, null, 2)}\n`;
    if (Buffer.byteLength(text, 'utf8') > TASK_STORE_LIMITS.metadataBytes) fail('METADATA_TOO_LARGE', 'Task metadata exceeds its byte limit');
    const filename = path.join(directory, 'task.json');
    const temporary = path.join(directory, `.task.json.${randomUUID()}.tmp`);
    let handle;
    let temporaryCreated = false;
    try {
      handle = await fs.open(temporary, 'wx', 0o600);
      temporaryCreated = true;
      await handle.writeFile(text, 'utf8');
      await handle.sync();
      await handle.close();
      handle = undefined;
      await this.#directory(root, directory);
      const existing = await statIfPresent(filename);
      if (existing && (existing.isSymbolicLink() || !existing.isFile())) fail('UNSAFE_PATH', 'Task metadata must be a regular file');
      await fs.rename(temporary, filename);
    } finally {
      if (handle) await handle.close();
      // Only this operation's exclusively-created temporary file is removed.
      if (temporaryCreated) await fs.unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
    }
  }

  #result(metadata, directory) {
    return Object.freeze({ ...metadata, path: directory });
  }

  async #existing(root, taskId) {
    const directory = (await this.#scan(root)).get(taskId);
    if (directory === undefined) fail('TASK_NOT_FOUND', 'Task does not exist');
    const metadata = await this.#read(root, directory, taskId);
    if (metadata === undefined) fail('TASK_INCOMPLETE', 'Task creation is incomplete; retry its original requestId');
    return { directory, metadata };
  }

  /** The first successful create owns the title; retries return current metadata. */
  async create({ requestId, title } = {}) {
    requestId = identifierOf(requestId, 'requestId', TASK_STORE_LIMITS.requestIdCharacters);
    title = titleOf(title);
    const id = idForRequest(requestId);
    return this.#run(async root => {
      const tasks = await this.#scan(root);
      let directory = tasks.get(id);
      if (directory !== undefined) {
        const existing = await this.#read(root, directory, id);
        if (existing !== undefined) {
          if (existing.requestId !== requestId) fail('REQUEST_CONFLICT', 'Task id belongs to another request');
          await this.#layout(root, directory, true);
          return this.#result(existing, directory);
        }
      } else {
        if (tasks.size >= this.#maxTasks) fail('STORE_LIMIT', 'Task count limit reached');
        const day = path.join(root, this.#clock().day);
        await this.#directory(root, day, true);
        directory = path.join(day, `task-${id}`);
        await this.#directory(root, directory, true);
      }
      const timestamp = this.#clock().instant;
      const metadata = { version: 1, id, title, createdAt: timestamp, updatedAt: timestamp, archived: false, requestId };
      await this.#write(root, directory, metadata);
      return this.#result(metadata, directory);
    });
  }

  async get(taskId) {
    taskIdOf(taskId);
    return this.#run(async root => {
      const { directory, metadata } = await this.#existing(root, taskId);
      return this.#result(metadata, directory);
    });
  }

  async list({ archived = 'exclude' } = {}) {
    if (!['exclude', 'include', 'only'].includes(archived)) fail('INVALID_FILTER', 'Invalid archive filter');
    return this.#run(async root => {
      const rows = [];
      for (const [id, directory] of await this.#scan(root)) {
        const metadata = await this.#read(root, directory, id);
        if (metadata === undefined) continue;
        if (archived === 'exclude' && metadata.archived || archived === 'only' && !metadata.archived) continue;
        rows.push(this.#result(metadata, directory));
      }
      return rows.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
    });
  }

  async #update(taskId, mutate) {
    taskIdOf(taskId);
    return this.#run(async root => {
      const { directory, metadata } = await this.#existing(root, taskId);
      const next = mutate(metadata);
      if (next !== metadata) {
        next.updatedAt = this.#clock(metadata.updatedAt).instant;
        await this.#write(root, directory, next);
      }
      return this.#result(next, directory);
    });
  }

  async rename(taskId, title) {
    title = titleOf(title);
    return this.#update(taskId, metadata => title === metadata.title ? metadata : { ...metadata, title });
  }

  async archive(taskId, archived = true) {
    if (typeof archived !== 'boolean') fail('INVALID_FILTER', 'Archive state must be a boolean');
    return this.#update(taskId, metadata => archived === metadata.archived ? metadata : { ...metadata, archived });
  }

  async bind(taskId, bindings) {
    if (!bindings || typeof bindings !== 'object' || Array.isArray(bindings) || Object.keys(bindings).length === 0 || Object.keys(bindings).some(key => !['workspaceId', 'sessionId'].includes(key))) {
      fail('INVALID_BINDING', 'Supply workspaceId, sessionId, or both');
    }
    for (const [key, value] of Object.entries(bindings)) identifierOf(value, key, TASK_STORE_LIMITS.bindingCharacters);
    return this.#update(taskId, metadata => {
      for (const [key, value] of Object.entries(bindings)) {
        if (metadata[key] !== undefined && metadata[key] !== value) fail('BINDING_CONFLICT', `Task already has a different ${key}`);
      }
      return Object.entries(bindings).every(([key, value]) => metadata[key] === value) ? metadata : { ...metadata, ...bindings };
    });
  }
}

export const createTaskStore = options => new TaskStore(options);
