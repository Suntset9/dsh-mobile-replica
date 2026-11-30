const repo = 'Suntset9/dsh-mobile-replica';
const releases = 'https://github.com/'+repo+'/releases';
const stable = /^(0|[1-9]\d{0,6})\.(0|[1-9]\d{0,6})\.(0|[1-9]\d{0,6})$/;

// Public release metadata only. Several desktop pages can share this anonymous lookup.
export function releaseChecker(installedVersion, read = fetch, now = Date.now) {
  let task, cached, nextCheck = 0;
  async function check({force = false} = {}) {
    if (task) return task;
    if (!force && cached && now() < nextCheck) return cached;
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
        cached = {...check.snapshot(), unavailable:true};
        nextCheck = now() + 60000;
      }
      return cached;
    })().finally(() => { task=undefined; });
    return task;
  }
  check.snapshot = () => cached || {installed:installedVersion(), url:releases+'/latest'};
  return check;
}

// The desktop host owns the timer, including while the renderer is showing a conversation.
export function scheduleReleaseChecks(check) {
  let closed = false, timer;
  function schedule(ms) {
    timer = setTimeout(async () => {
      let retry = true;
      try { retry = (await check()).unavailable; }
      catch { /* Retry after a failed lookup. */ }
      if (!closed) schedule(retry ? 5 * 60000 : 60 * 60000);
    }, ms);
    timer.unref();
  }
  schedule(15000);
  return () => { closed = true; clearTimeout(timer); };
}
