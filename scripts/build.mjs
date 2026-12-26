import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs/promises';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const sdkNodeModules = process.env.DSH_SDK_NODE_MODULES || resolve(root, '.sdk/node_modules');
function sdkFile(name, file) {
  return resolve(sdkNodeModules, ...name.split('/'), file);
}
function locate(name, candidates) {
  try { return require.resolve(name); } catch {}
  for (const base of candidates) {
    try { return createRequire(base).resolve(name); } catch {}
  }
  throw new Error(`Missing build dependency: ${name}`);
}
const localManifest = resolve(root, 'package.json');
const esbuildPath = locate('esbuild', [localManifest]);
const esbuild = require(esbuildPath);
const zodPath = locate('zod', [localManifest]);

// Host bundles must match the running DSH release. 0.3.0 ships Cordis 4.2.1,
// whose Service/Typert helpers read ctx[Context.root] instead of the removed
// ctx.root; bundling the previous 0.2.2 copies makes the Host constructor throw
// while the Remote descriptors stay registered, which surfaces as
// `active Service "dailyWorkspace" is unavailable`. Keep the helpers bundled so
// linked plugins can run outside the profile's node_modules tree.
const hostAlias = {
  '@deepseek-ai/dsh-typert-protocol': sdkFile('@deepseek-ai/dsh-typert-protocol', 'lib/index.js'),
  '@deepseek-ai/dsh-typert-protocol/remote-info': sdkFile('@deepseek-ai/dsh-typert-protocol', 'lib/types/remote-info.js'),
  zod: zodPath,
};
const clientAlias = {
  '@deepseek-ai/dsh-typert-protocol/remote-info': hostAlias['@deepseek-ai/dsh-typert-protocol/remote-info'],
  zod: zodPath,
};

async function buildHost() {
  await fs.mkdir(resolve(root, 'dist'), { recursive: true });
  await esbuild.build({
    entryPoints: [resolve(root, 'src/index.js')],
    outfile: resolve(root, 'dist/index.js'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    alias: hostAlias,
  });
}

async function buildClient() {
  await fs.mkdir(resolve(root, 'dist'), { recursive: true });
  const client = await esbuild.build({
    entryPoints: [resolve(root, 'src/client.js')],
    bundle: true,
    platform: 'browser',
    format: 'cjs',
    target: 'chrome134',
    external: ['react'],
    alias: clientAlias,
    write: false,
  });
  const wrapped = `window.__ModuleLoader__.load({ id: '@local/dsh-daily-workspace', factory(require) { const module = { exports: {} }; const exports = module.exports;\n${client.outputFiles[0].text}\nreturn module.exports; } });\n`;
  await fs.writeFile(resolve(root, 'dist/client.js'), wrapped, 'utf8');
}

const targets = process.argv.slice(2);
const selected = targets.length ? targets : ['host', 'client'];
if (selected.includes('host')) await buildHost();
if (selected.includes('client')) await buildClient();
console.log(`Built ${selected.join(' and ')} artifacts`);
