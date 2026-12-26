import { homedir } from 'node:os';
import { join, isAbsolute } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol';
import { TaskController } from './task-controller.mjs';
import { REMOTE, PACKAGE, schemas } from './remote.js';

const run = promisify(execFile);
const initializers = [];

async function defaultRoot(config) {
  if (config.rootDirectory) {
    if (typeof config.rootDirectory !== 'string' || !isAbsolute(config.rootDirectory)) throw new Error('Task root must be an absolute directory');
    return config.rootDirectory;
  }
  let documents = join(homedir(), 'Documents');
  if (process.platform === 'win32') {
    const { stdout } = await run('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); [Environment]::GetFolderPath([Environment+SpecialFolder]::MyDocuments, [Environment+SpecialFolderOption]::DoNotVerify)'], { windowsHide: true, timeout: 10000, encoding: 'utf8' });
    const found = stdout.trim();
    if (!isAbsolute(found)) throw new Error('The system Documents directory is unavailable');
    documents = found;
  }
  return join(documents, 'deepseek-harness', 'temporary-tasks');
}

class DailyWorkspace extends TypertRemoteService {
  static inject = ['workspaceRegistry', 'workspaceController', 'sessionController', 'sessionQuery'];
  constructor(ctx, config = {}) {
    super(ctx, 'dailyWorkspace');
    this.buildRevision = '20261226.1';
    for (const initialize of initializers) initialize.call(this);
    this.controller = defaultRoot(config).then(root => new TaskController({
      root, workspaceRegistry: ctx.workspaceRegistry, workspaceController: ctx.workspaceController,
      sessionController: ctx.sessionController, sessionQuery: ctx.sessionQuery,
    }));
    // Retain rejection for callers without creating an unhandled background rejection.
    this.controller.catch(error => ctx.logger.warn('Temporary task directory is unavailable: %s', error.message));
  }
  async invoke(method, request) {
    try {
      const input = schemas[method][0].parse(request);
      const result = await (await this.controller)[method](input);
      return schemas[method][1].parse(result);
    } catch (error) {
      if (error && typeof error.code === 'string' && error.code.startsWith('workspace/')) throw error;
      throw new RemoteError('daily-workspace/operation-failed', error?.message ?? String(error), {});
    }
  }
  list(request) { return this.invoke('list', request); }
  create(request) { return this.invoke('create', request); }
  open(request) { return this.invoke('open', request); }
  rename(request) { return this.invoke('rename', request); }
  archive(request) { return this.invoke('archive', request); }
  openFolder(request) { return this.invoke('openFolder', request); }
}

for (const name of Object.keys(schemas)) Remote(DailyWorkspace.prototype[name], {
  kind: 'method', name, static: false, private: false,
  addInitializer(initialize) { initializers.push(initialize); },
});

export const inject = ['typert'];
export function apply(ctx, config = {}) {
  ctx.typert.register({ package: PACKAGE, face: 'host', schemas: [], invocations: REMOTE.descriptors, model: { services: [] } });
  ctx.plugin(DailyWorkspace, config);
}
