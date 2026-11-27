import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { dataRoot } from '../lib/paths.js';
import { selectedDesktopModel } from '../lib/desktop-model.js';

if (process.argv[2] !== 'use-desktop') throw new Error('用法：node scripts/model.js use-desktop');
const root = dataRoot();
mkdirSync(root, { recursive: true, mode: 0o700 });
const selected = selectedDesktopModel();
const pin = Object.fromEntries(['provider','model','credentialRef','api','baseURL'].map(k => [k, selected[k]]));
const temp = join(root, 'model-' + randomUUID() + '.tmp');
writeFileSync(temp, JSON.stringify(pin), { mode: 0o600 });
renameSync(temp, join(root, 'model-source.json'));
console.log('已选中桌面模型 ' + pin.provider + ' / ' + pin.model + '。重启本地网关后生效。');
