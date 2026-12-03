import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { computerKeys } from '../lib/computer-discovery.js';
import { dataRoot, dshHome, stateRoot } from '../lib/paths.js';
import { routeOrigins } from '../lib/routes.js';
import { digestToken, directoryOrigin, lanShellOrigins } from '../public/computer-routes.js';
import { chatOwner } from '../public/admin-chat-policy.js';

const root = dataRoot(),
  state = stateRoot(dshHome(root)),
  keys = computerKeys(state);
const repo = fileURLToPath(new URL('..', import.meta.url));
const stage = resolve(process.argv[2] || join(root, 'cloud-worker'));
const statics = join(stage, 'assets', 'm');
mkdirSync(statics, { recursive: true, mode: 0o700 });
for (const file of readdirSync(join(repo, 'public'))) {
  if (!file.startsWith('settings.')) copyFileSync(join(repo, 'public', file), join(statics, file));
}
copyFileSync(createRequire(import.meta.url).resolve('jsqr'), join(statics, 'qr-reader.js'));
copyFileSync(
  join(dirname(createRequire(import.meta.url).resolve('jsqr/package.json')), 'LICENSE'),
  join(statics, 'qr-reader-license.txt')
);
const manifest=JSON.parse(readFileSync(join(repo,'package.json'),'utf8'));
const version=manifest.mobileShellVersion || manifest.version;
const host = new URL(directoryOrigin).hostname;
const config = {
  name: 'dsh-mobile-directory',
  main: relative(stage, join(repo, 'cloud', 'worker.js')),
  compatibility_date: '2026-09-01',
  workers_dev: false,
  preview_urls: false,
  assets: { directory: './assets', binding: 'ASSETS', run_worker_first: true, html_handling: 'none' },
  routes: ['/m', '/m/*', '/directory/*', '/', '/admin', '/admin/*'].map((path) => ({
    pattern: host + path,
    zone_name: host.split('.').slice(1).join('.'),
  })),
  durable_objects: { bindings: [{ name: 'COMPUTERS', class_name: 'ComputerDirectory' }] },
  migrations: [{ tag: 'v1', new_sqlite_classes: ['ComputerDirectory'] }],
  vars: {
    SHELL_VERSION: version,
    OWNER_SLOT: await digestToken(keys.writer),
    ...(process.env.REPLICA_DEFAULT_WORKSPACE === '1' ? {DEFAULT_WORKSPACE_OWNER:chatOwner.id} : {}),
    LAN_SHELL_ORIGINS: lanShellOrigins(routeOrigins(root)).join(' '),
  },
};
writeFileSync(join(stage, 'wrangler.json'), JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
console.log(join(stage, 'wrangler.json'));
