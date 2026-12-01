import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { entry, panelUrl } from './lifecycle.js';

export function windows(action, env = {}, options = {}) {
  const script = readFileSync(new URL('../../scripts/codex-windows.ps1', import.meta.url), 'utf8');
  return spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    ...options,
    windowsHide: true,
    env: { ...process.env, ...env, DSH_CODEX_WINDOWS_ACTION: action },
  });
}
export function run(child) {
  let output = '';
  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (s) => {
    output += s;
  });
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) =>
      code === 0 ? resolve(output.trim()) : reject(new Error('运行失败，退出码 ' + code))
    );
  });
}

const macApps = ['Codex.app', 'ChatGPT.app'].flatMap((name) =>
  ['/Applications', join(homedir(), 'Applications')].map((base) => join(base, name))
);
export const defaultDesktop = () => (process.platform === 'darwin' ? macApps.find(existsSync) : undefined);

export async function findCodex() {
  if (process.platform === 'win32')
    return run(windows('FindCli', {}, { stdio: ['ignore', 'pipe', 'inherit'] }));
  const binaries = [];
  for (const app of macApps)
    for (const sub of ['codex-cli/CodexCLI.app/Contents/MacOS/codex', 'codex', 'bin/codex'])
      binaries.push(join(app, 'Contents', 'Resources', sub));
  for (const dir of (process.env.PATH || '').split(delimiter).filter(Boolean))
    binaries.push(join(dir, 'codex'));
  const binary = binaries.find((path) => statSync(path, { throwIfNoEntry: false })?.isFile());
  if (!binary) throw new Error('找不到 Codex CLI，请用 --codex 指定可执行文件');
  return binary;
}

export async function writeShortcut(config) {
  const { root, port } = config;
  if (process.platform === 'win32') {
    await run(
      windows('Shortcut', { DSH_CODEX_ROOT: root, DSH_CODEX_NODE: process.execPath, DSH_CODEX_ENTRY: entry })
    );
    writeFileSync(join(root, '手机配对.url'), '[InternetShortcut]\r\nURL=' + panelUrl(port) + '\r\n');
    return join(root, 'Codex Mobile.lnk');
  }
  if (process.platform !== 'darwin') return;
  const app = join(root, 'Codex Mobile.app', 'Contents');
  mkdirSync(join(app, 'MacOS'), { recursive: true });
  writeFileSync(
    join(app, 'Info.plist'),
    '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>xyz.sunsetfield.codex-mobile.launcher</string><key>CFBundleName</key><string>Codex Mobile</string><key>CFBundlePackageType</key><string>APPL</string><key>CFBundleExecutable</key><string>launch</string><key>LSUIElement</key><true/></dict></plist>'
  );
  const quote = (s) => "'" + s.replaceAll("'", "'\\''") + "'";
  writeFileSync(
    join(app, 'MacOS', 'launch'),
    '#!/bin/sh\nexec ' + [process.execPath, entry, 'launch', root].map(quote).join(' ') + '\n',
    { mode: 0o755 }
  );
  writeFileSync(
    join(root, '手机配对.webloc'),
    '<plist version="1.0"><dict><key>URL</key><string>' + panelUrl(port) + '</string></dict></plist>'
  );
  return join(root, 'Codex Mobile.app');
}
