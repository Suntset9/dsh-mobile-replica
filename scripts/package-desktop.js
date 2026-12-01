// Create one portable zip on the release Mac. Only shipped files and their
// locked production dependencies enter the archive; .local never enters staging.
import { cpSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { codexMobileVersion } from '../lib/codex/version.js';
const repo = fileURLToPath(new URL('..', import.meta.url));
const codex = process.argv[2] === '--codex';
const name = codex ? 'codex-mobile' : 'dsh-mobile-replica';
const version = codex ? codexMobileVersion : JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8')).version;
execFileSync(process.execPath, [join(repo, 'scripts/build-client.js'), '--check'], {stdio: 'inherit'});
const work = mkdtempSync(join(tmpdir(), 'dsh-desktop-release-'));
const dir = join(work, name);
const dest = resolve(process.argv[codex ? 3 : 2] || join(repo, '.local', 'releases'));
mkdirSync(dest, { recursive: true });
try {
  mkdirSync(join(dir, 'scripts'), { recursive: true });
  const entries = codex ? [
    'scripts/codex-mobile.js',
    'scripts/codex-windows.ps1',
    'scripts/install-codex.js',
    'scripts/install-codex-windows.cmd',
    'scripts/install-codex-macos.command',
  ] : [
    'cordis.patch.yml',
    'README.md',
    'scripts/desktop-install.js',
    'scripts/lan.js',
    'scripts/prepare-lan.js',
    'scripts/launch-agent.js',
    'scripts/mobile-site.js',
    'scripts/install-windows.cmd',
    'scripts/install-macos.command',
  ];
  for (const source of ['lib', 'public', 'package.json', 'pnpm-lock.yaml', ...entries]) {
    cpSync(join(repo, source), join(dir, source), { recursive: true });
  }
  if (codex) cpSync(join(repo, 'docs', 'CODEX-MOBILE.md'), join(dir, 'README.md'));
  chmodSync(join(dir, 'scripts', codex ? 'install-codex-macos.command' : 'install-macos.command'), 0o755);
  execFileSync(
    'pnpm',
    ['install', '--prod', '--frozen-lockfile', '--ignore-scripts', '--config.node-linker=hoisted'],
    { cwd: dir, stdio: 'inherit' }
  );
  for (const file of ['.bin', '.pnpm', '.modules.yaml', '.pnpm-workspace-state-v1.json'])
    rmSync(join(dir, 'node_modules', file), { recursive: true, force: true });
  execFileSync(process.execPath, ['-e', "for (const p of ['ws','jsqr','qrcode','node-forge','multicast-dns']) require(p)"], { cwd: dir });
  const archive = join(dest, name + '-' + version + '.zip');
  rmSync(archive,{force:true});
  execFileSync('/usr/bin/zip', ['-q', '-r', archive, basename(dir)], { cwd: work });
  console.log(archive);
  if (!codex) {
    const bundle = join(work,'package');
    renameSync(dir,bundle);
    const manifestFile = join(bundle,'package.json'), manifest=JSON.parse(readFileSync(manifestFile));
    manifest.bundledDependencies=Object.keys(manifest.dependencies);
    writeFileSync(manifestFile,JSON.stringify(manifest,null,2)+'\n');
    const tgz=join(dest,name+'-'+version+'.tgz');
    execFileSync('tar',['-czf',tgz,'package'],{cwd:work,env:{...process.env,COPYFILE_DISABLE:'1'}});
    console.log(tgz);
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
