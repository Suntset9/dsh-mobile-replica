import { networkInterfaces } from 'node:os';
import { privateIPv4 } from './lan-address.js';

// Bonjour may resolve to both Ethernet and Wi-Fi. Bind assigned private interface addresses individually.
export function macLanAddresses(interfaces = networkInterfaces()) {
  return [...new Set(Object.entries(interfaces).filter(([name]) => /^en\d+$/.test(name))
    .flatMap(([, rows]) => (rows || []).filter(row => !row.internal && row.family === 'IPv4' && privateIPv4(row.address)).map(row => row.address)))].sort();
}

export function followLanAddresses({addresses = macLanAddresses, listen, report, log, interval = 5000}) {
  const servers = new Map();
  let job, closed = false, lastReport = '', lastAt = 0;
  function stop(server) {
    server.close();
    server.closeAllConnections();
  }
  async function reconcile() {
    const desired = new Set(addresses());
    for (const [ip, server] of servers) {
      if (!desired.has(ip) || !server.listening) { stop(server); servers.delete(ip); }
    }
    for (const ip of desired) {
      if (servers.has(ip) || closed) continue;
      try {
        const server = await listen(ip);
        if (closed) stop(server); else servers.set(ip,server);
      } catch (error) { log('局域网监听 '+ip+' 暂不可用：'+error.message); }
    }
    if (closed) return;
    const active = [...servers.keys()].sort(), key = JSON.stringify(active);
    if (key !== lastReport || Date.now()-lastAt >= 25000) {
      report(active); lastReport = key; lastAt = Date.now();
    }
  }
  function refresh() {
    if (!closed && !job) job = reconcile().catch(error => log('更新局域网线路失败：'+error.message)).finally(() => { job=undefined; });
    return job;
  }
  const timer = setInterval(refresh,interval);
  void refresh();
  return { refresh, async close() {
    closed = true; clearInterval(timer); await job;
    for (const server of servers.values()) stop(server);
    servers.clear(); report([]);
  } };
}
