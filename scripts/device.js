import { createStore } from '../lib/store.js';
import { dataRoot, dshHome, stateRoot, workspaceRoot } from '../lib/paths.js';
import { relocate } from '../lib/relocate.js';

// 必须和 scripts/start.js 走同一个数据根：显式传 root 给 dshHome，否则这里的 DSH_HOME
// 环境变量会把 home 指到 ~/.dsh，于是发出来的配对码属于另一个「幽灵身份」，
// 手机扫码后必然报「网关与配对身份不匹配」。
const root = dataRoot();
relocate(root, dshHome(root));
const home = dshHome(root);
const store = await createStore(stateRoot(home), { workspace: workspaceRoot(home) });
const [action, arg] = process.argv.slice(2);
if (action === 'pair') {
  const url = new URL(arg || 'http://127.0.0.1:' + (process.env.REPLICA_PORT || 3081) + '/m/');
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname))) {
    throw new Error('手机地址需要受信任的 HTTPS');
  }
  const ticket = store.invite();
  url.hash = 'pair=' + ticket;
  const { default: qr } = await import('qrcode');
  console.log(await qr.toString(url.href, { type: 'terminal', small: true }));
  console.log('五分钟内在 PWA 粘贴此配对码，或打开配对链接。\n' + ticket + '\n' + url.href);
} else if (action === 'list') {
  for (const d of store.devices()) console.log(d.id, d.name, new Date(d.paired).toLocaleString());
} else if (action === 'revoke' && arg) {
  store.revoke(arg);
  console.log('设备已撤销');
} else {
  console.error('用法：node scripts/device.js pair [PWA 地址] | list | revoke <设备 ID>');
  process.exitCode = 2;
}
