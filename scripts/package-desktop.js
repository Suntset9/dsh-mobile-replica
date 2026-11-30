// Create one portable zip on the release Mac. Only shipped files and their
// locked production dependencies enter the archive; .local never enters staging.
import { cpSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const repo = fileURLToPath(new URL('..', import.meta.url));
const version = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8')).version;
execFileSync(process.execPath, [join(repo, 'scripts/build-client.js'), '--check'], {stdio: 'inherit'});
const work = mkdtempSync(join(tmpdir(), 'dsh-desktop-release-'));
const dir = join(work, 'dsh-mobile-replica');
const dest = resolve(process.argv[2] || join(repo, '.local', 'releases'));
mkdirSync(dest, { recursive: true });
try {
  mkdirSync(join(dir, 'scripts'), { recursive: true });
  for (const source of [
    'lib',
    'public',
    'package.json',
    'pnpm-lock.yaml',
    'cordis.patch.yml',
    'README.md',
    'scripts/desktop-install.js',
    'scripts/lan.js',
    'scripts/prepare-lan.js',
    'scripts/launch-agent.js',
    'scripts/mobile-site.js',
    'scripts/install-windows.cmd',
    'scripts/install-macos.command',
  ]) {
    cpSync(join(repo, source), join(dir, source), { recursive: true });
  }
  chmodSync(join(dir, 'scripts', 'install-macos.command'), 0o755);
  execFileSync(
    'pnpm',
    ['install', '--prod', '--frozen-lockfile', '--ignore-scripts', '--config.node-linker=hoisted'],
    { cwd: dir, stdio: 'inherit' }
  );
  for (const file of ['.bin', '.pnpm', '.modules.yaml', '.pnpm-workspace-state-v1.json'])
    rmSync(join(dir, 'node_modules', file), { recursive: true, force: true });
  execFileSync(process.execPath, ['-e', "for (const p of ['ws','jsqr','qrcode','node-forge','multicast-dns']) require(p)"], { cwd: dir });
  const archive = join(dest, 'dsh-mobile-replica-' + version + '.zip');
  rmSync(archive,{force:true});
  execFileSync('/usr/bin/zip', ['-q', '-r', archive, basename(dir)], { cwd: work });
  const bundle = join(work,'package');
  renameSync(dir,bundle);
  const manifestFile = join(bundle,'package.json'), manifest=JSON.parse(readFileSync(manifestFile));
  manifest.bundledDependencies=Object.keys(manifest.dependencies);
  writeFileSync(manifestFile,JSON.stringify(manifest,null,2)+'\n');
  const tgz=join(dest,'dsh-mobile-replica-'+version+'.tgz');
  execFileSync('tar',['-czf',tgz,'package'],{cwd:work,env:{...process.env,COPYFILE_DISABLE:'1'}});
  console.log(archive,tgz);
} finally {
  rmSync(work, { recursive: true, force: true });
}
