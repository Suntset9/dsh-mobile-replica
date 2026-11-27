// 会话标题的来源。
//
// 宿主 `session.list` 的摘要里，标题藏在 `projections.values.title`（上游 dsh-mobile-plugin
// 的 history-derive.js:61 listTitle 也是这么取的）。摘要缺这个投影时，桌面端侧边栏仍然有
// 标题 —— 它读的是投影缓存 `$DSH_HOME/storages/session_projcache/sessions/<id>.json` 里的
// `record.rows.title.val`。手机端要跟桌面看到一致，就用同一份缓存兜底。
//
// 只读、按 mtime 失效，不写任何东西。
import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export function projectionTitles() {
  // 目录在每次取值时才算：宿主可能晚一步设置 DSH_HOME（测试里就是这样），
  // 构造时算一次会把路径钉死在旧值上。
  const dirOf = () => join(process.env.DSH_HOME || join(homedir(), '.dsh'),
    'storages', 'session_projcache', 'sessions');
  const cache = new Map();
  return {
    titleOf(sessionId) {
      if (typeof sessionId !== 'string' || !sessionId) return '';
      const path = join(dirOf(), sessionId + '.json');
      let mtime;
      try { mtime = statSync(path).mtimeMs; } catch { return ''; }
      const hit = cache.get(sessionId);
      if (hit && hit.mtime === mtime) return hit.title;
      let title = '';
      try {
        const record = JSON.parse(readFileSync(path, 'utf8'));
        const value = record?.record?.rows?.title?.val;
        if (typeof value === 'string') title = value;
      } catch { title = ''; }
      cache.set(sessionId, { mtime, title });
      return title;
    },
  };
}
