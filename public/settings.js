const $ = id => document.getElementById(id);
let timer = null;

function fmtTime(ms) {
  if (!ms) return '';
  const d = new Date(ms); const pad = n => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

async function load() {
  const response = await fetch('/m/panel/status', { cache: 'no-store' });
  if (!response.ok) { $('qr').textContent = '设置页只能在安装插件的电脑上打开（' + response.status + '）'; return; }
  const data = await response.json();
  $('version').textContent = 'v' + data.version;
  $('service').textContent = data.service;
  $('host').textContent = String(data.hostId || '').slice(0, 12) + '…';
  $('workspace').textContent = data.workspace || '—';
  $('protocol').textContent = data.protocol || '—';
  $('entry-row').hidden = !data.phoneEntry;
  $('entry').textContent = data.phoneEntry || '';
  $('lan-row').hidden = !data.lan?.length;
  $('lan').textContent = (data.lan || []).join('  ');
  $('dev-count').textContent = (data.devices || []).length;
  const box = $('devices');
  box.replaceChildren();
  if (!data.devices?.length) { const p = document.createElement('p'); p.className = 'hint'; p.textContent = '还没有设备配对过。'; box.append(p); }
  for (const device of data.devices || []) {
    const row = document.createElement('div'); row.className = 'dev';
    const name = document.createElement('span'); name.className = 'name';
    name.textContent = device.name + ' · ' + String(device.id).slice(0, 10) + '…';
    const when = document.createElement('span'); when.className = 'hint'; when.textContent = fmtTime(device.paired);
    const tier=document.createElement('select');tier.setAttribute('aria-label','设备权限');
    for(const [value,title] of Object.entries({readonly:'只读',approve:'只读与审批',standard:'日常会话',full:'完整管理'})){
      const o=document.createElement('option');o.value=value;o.textContent=title;tier.append(o);
    }
    tier.value=device.tier || 'standard';
    tier.onchange=async()=>{const r=await fetch('/m/panel/access',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({id:device.id,tier:tier.value})});
      if(!r.ok)alert('访问级别更新失败');await load();};
    row.append(name, when,tier);
    const revoke = document.createElement('button');
    revoke.textContent = '撤销';
    revoke.onclick = async () => {
      if (!confirm('撤销 ' + device.name + '？那台设备需要重新扫码。')) return;
      await fetch('/m/panel/revoke', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: device.id }) });
      await load();
    };
    row.append(revoke);
    box.append(row);
  }
}

async function makePair() {
  const button = $('gen'); button.disabled = true;
  try {
    const response = await fetch('/m/panel/pair', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    if (!response.ok) { $('qr').textContent = '生成失败（' + response.status + '）'; return; }
    const data = await response.json();
    $('code').textContent = data.code;
    $('qr').innerHTML = '';
    if (data.svg) {
      const holder = document.createElement('div'); holder.innerHTML = data.svg;
      $('qr').append(holder);
      const tip = document.createElement('span'); tip.textContent = '在手机主屏幕图标里点「扫码配对」';
      $('qr').append(tip);
    } else {
      $('qr').textContent = '把下面这串码粘贴到手机里';
    }
    clearInterval(timer);
    const until = data.expiresAt;
    const tick = () => {
      const left = Math.max(0, Math.round((until - Date.now()) / 1000));
      $('pair-state').textContent = left ? '有效 ' + Math.floor(left / 60) + ':' + String(left % 60).padStart(2, '0') : '这串码已经过期，重新生成';
      if (!left) clearInterval(timer);
    };
    tick(); timer = setInterval(tick, 1000);
  } finally { button.disabled = false; }
}

$('gen').onclick = makePair;
load().catch(error => { $('qr').textContent = '读取失败：' + error.message; });
