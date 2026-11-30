// A PushSubscription is bound to its service-worker registration and one VAPID key.
const scopeFor = host => '/m/push-host/' + host + '/';
export async function computerPushRegistration(workers, host, publicKey, matches, create = false) {
  if (!workers || !/^[\w-]{43}$/.test(host) || !publicKey) return null;
  const main = await workers.getRegistration('/m/');
  if (!main?.pushManager) return null;
  const old = await main.pushManager.getSubscription();
  if (old && await matches(old,publicKey)) return main;
  const scope = scopeFor(host);
  let registration = await workers.getRegistration(scope);
  if (registration && new URL(registration.scope).pathname !== scope) registration = null;
  if (!registration && create) registration = await workers.register('/m/push-worker.js',{scope,updateViaCache:'none'});
  if (registration && !registration.active) {
    const installing = registration.installing || registration.waiting;
    if (!installing) throw new Error('通知服务正在准备，请稍后重试');
    await new Promise((resolve,reject)=>{
      const finish = error => {
        clearTimeout(timer); installing.removeEventListener('statechange',change);
        if (error) reject(error); else resolve();
      };
      const change=()=>{
        if (installing.state==='activated') finish();
        else if (installing.state==='redundant') finish(new Error('通知服务安装失败'));
      };
      const timer=setTimeout(()=>finish(new Error('通知服务启动超时')),12000);
      installing.addEventListener('statechange',change);change();
    });
  }
  return registration;
}

export async function removeComputerPush(workers, host) {
  if (!workers || !/^[\w-]{43}$/.test(host)) return;
  const scope=scopeFor(host), reg=await workers.getRegistration(scope);
  if (!reg || new URL(reg.scope).pathname !== scope) return;
  await (await reg.pushManager?.getSubscription())?.unsubscribe();
  await reg.unregister();
}
