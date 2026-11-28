import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { dirname } from 'node:path';

export function createLanLog(file, maxBytes = 1024 * 1024) {
  if (!file) return console.log;
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  return message => {
    const line = new Date().toISOString() + ' ' + String(message).slice(0, 2000) + '\n';
    try {
      const existing = statSync(file, { throwIfNoEntry: false });
      if (existing && existing.size + Buffer.byteLength(line) > maxBytes) renameSync(file, file + '.1');
      appendFileSync(file, line, { mode: 0o600 });
    } catch (error) {
      console.error('写入局域网日志失败', error.code, line.trimEnd());
    }
  };
}
