const repo = 'Suntset9/dsh-mobile-replica';
const releases = 'https://github.com/'+repo+'/releases';
const stable = /^(0|[1-9]\d{0,6})\.(0|[1-9]\d{0,6})\.(0|[1-9]\d{0,6})$/;

// Public release metadata only. Several desktop pages can share this anonymous lookup.
export function releaseChecker(installedVersion, read = fetch, now = Date.now) {
  let task, cached, nextCheck = 0;
  return async function check() {
    if (cached && now() < nextCheck) return cached;
    if (task) return task;
    task = (async () => {
      try {
        const response = await read('https://api.github.com/repos/'+repo+'/releases/latest', {
          headers:{Accept:'application/vnd.github+json','User-Agent':'dsh-mobile-replica'},
          redirect:'error', signal:AbortSignal.timeout(4500),
        });
        if (!response.ok) { await response.body?.cancel(); throw new Error('GitHub '+response.status); }
        const data = await response.json();
        const version = String(data.tag_name || '').replace(/^v/,'');
        const installed = installedVersion();
        if (!stable.test(version) || !stable.test(installed) || data.tag_name !== 'v'+version || data.draft || data.prerelease) throw new Error('无法读取稳定版本');
        const a = version.split('.').map(Number), b = installed.split('.').map(Number);
        const different = a.findIndex((part,index) => part !== b[index]);
        cached = {installed, latest:version, available:different >= 0 && a[different] > b[different], url:releases+'/tag/v'+version};
        nextCheck = now() + 15*60000;
      } catch {
        cached = {unavailable:true, url:releases+'/latest'};
        nextCheck = now() + 60000;
      }
      return cached;
    })().finally(() => { task=undefined; });
    return task;
  };
}
