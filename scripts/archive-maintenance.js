import { dataRoot } from '../lib/paths.js';
import { sweepArchives } from '../lib/archive-maintenance.js';
const result = await sweepArchives(dataRoot());
console.log('已从宿主归档移入日志回收目录', result.moved, '个会话');
