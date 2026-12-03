import { releaseChecker } from './github-release.js';
import { mobileVersion } from './assets.js';
import { networkInterfaces } from 'node:os';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import QRCode from 'qrcode';
import { HttpError, readStoredJson, saveStoredJson } from './store.js';
import { invitation, lanShellOrigins, phoneEntry } from '../public/computer-routes.js';
import { liveLan, routeList } from './routes.js';

/** 局域网候选地址：手机和 Mac 在同一 Wi-Fi 时，扫码/点击能直接进 PWA。 */
export function lanUrls(port = Number(process.env.REPLICA_LAN_PORT) || 3443) {
  const urls = [];
  for (const addrs of Object.values(networkInterfaces())) {
    for (const addr of addrs || []) {
      if (addr.family !== 'IPv4' || addr.internal) continue;
      urls.push(`https://${addr.address}:${port}/m/`);
    }
  }
  return urls;
}

/**
 * 桌面端的设置页与配对接口。
 * 只服务回环：页面上有 hostId、已配对设备和一次性配对码，走局域网等于把这些发到 Wi-Fi 上。
 */
export function createPanel({ store, service = 'dsh-mobile-replica', version = '0.0.0', network = null, root, check = releaseChecker(mobileVersion), updater, localUrls, companion }) {
  const PAIR_TTL = 5 * 60_000;
  const noticeFile = root && join(root, 'dismissed-release.json');
  let dismissed;
  if (noticeFile) {
    try { dismissed = readStoredJson(noticeFile)?.version; }
    catch { /* A damaged notice preference must not prevent the gateway from starting. */ }
  }
  const localEntries = () => network || (root && liveLan(root))
    ? lanShellOrigins(routeList(root).map(route => route.origin)).map(origin => origin + '/m/')
    : localUrls || lanUrls();
  return {
    release: check,
    controlCompanion(action) {
      const controller=companion?.();
      if (!controller) throw new HttpError(409,'请在这台电脑的 DeepSeek 手机网关管理 Codex 服务');
      return controller.control(action);
    },
    releaseNotice() {
      const info = check.snapshot();
      const update = info.available && updater ? updater.status() : null;
      return {...info, canUpdate:!!updater, dismissed:!!info.latest && info.latest === dismissed,
        update: update && update.target === info.latest ? {phase:update.phase, message:update.message || update.log?.at(-1)} : undefined};
    },
    dismissRelease(version) {
      const info = check.snapshot();
      if (!info.available || info.latest !== version) throw new HttpError(409, '版本已变化，请重新检查更新');
      if (noticeFile) saveStoredJson(noticeFile, {version});
      dismissed = version;
      return {dismissed:true};
    },
    updater,
    certificate() {
      if (!root || (process.platform!=='win32' && service!=='codex-mobile')) return null;
      const name='dsh-'+Buffer.from(store.hostId,'base64url').toString('hex').slice(0,16)+'.local';
      const file=join(root,'tls',name,'DSH-Mobile-LAN.cer');
      return existsSync(file) ? readFileSync(file) : null;
    },
    async status() {
      const listener = root && liveLan(root);
      return {
        service,
        companion: await companion?.()?.status(),
        version,
        hostId: store.hostId,
        workspace: store.workspace,
        devices: store.devices()
          .map(({ id, name, paired, tier = 'standard' }) => ({ id, name, paired, tier }))
          .sort((a, b) => (b.paired || 0) - (a.paired || 0)),
        phoneEntry: network ? phoneEntry : undefined,
        lan: localEntries(),
        lanAddresses: listener?.addresses.map(ip => ip + ':' + listener.port),
        protocol: 'dsh-replica/2',
        network: network?.status(),
        adminChat: network?.adminChat?.status(),
        canUpdate:!!updater, update:updater?.status(),
      };
    },
    /** 撤销一台设备：手机下次请求会 401，需要重新扫码。 */
    revoke(id) {
      if (typeof id !== 'string' || !/^[0-9a-f]{64}$/.test(id)) throw new Error('设备编号不合法');
      store.revoke(id);
      return { revoked: true };
    },
    /** 生成一次性配对码 + 二维码：扫了就是打开 PWA 并自动带上码。 */
    async pair() {
      if (network && !network.address()) throw new HttpError(503,network.status().status+'，公网就绪后再生成配对码');
      const code = invitation(store.invite(PAIR_TTL), network?.address());
      const expiresAt = Date.now() + PAIR_TTL;
      const lan = localEntries();
      const base = network ? phoneEntry : lan[0] || '';
      const target = base ? `${base}#pair=${encodeURIComponent(code)}` : code;
      let svg = '';
      try {
        svg = await QRCode.toString(target, { type: 'svg', margin: 1, width: 260, errorCorrectionLevel: 'M' });
      } catch { /* 二维码只是锦上添花，出不来就只显示码 */ }
      return { code, expiresAt, target, svg, lan };
    },
  };
}
