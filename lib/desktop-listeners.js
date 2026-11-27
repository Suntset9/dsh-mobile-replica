import { spawnSync } from 'node:child_process';

export function desktopCandidates() {
  const result = spawnSync('lsof', ['-nP', '-a', '-c', 'DeepSeek', '-c', 'node', '-iTCP', '-sTCP:LISTEN'], {
    encoding: 'utf8',
    timeout: 2000,
  });
  if (result.status !== 0) return [];
  const ports = new Set();
  for (const line of (result.stdout || '').split('\n')) {
    const match = /127\.0\.0\.1:(\d+)\s*\(LISTEN\)/.exec(line);
    if (match) ports.add(Number(match[1]));
  }
  return [...ports].map((p) => 'http://127.0.0.1:' + p);
}
