import {b64} from './protocol.js';

export const maxPhotos = 10;
// 手机拍照动辄 4-12MP，直传既慢又容易撞体积上限。这里按「长边 + 质量」逐档试，
// 直到 base64 落进 1.4MB 这个目标（网关允许 24MB，但小一点发得快、桌面也好看）。
const PHOTO_STEPS = [[1600, 0.82], [1400, 0.72], [1200, 0.66], [1000, 0.6], [800, 0.55]];
const PHOTO_TARGET = 1_400_000;
async function loadBitmap(file) {
  if (typeof createImageBitmap === 'function') {
    try { return await createImageBitmap(file); } catch { /* 某些 HEIC/大图会失败，走下面的回退 */ }
  }
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    return img;
  } finally { setTimeout(() => URL.revokeObjectURL(url), 4000); }
}
async function compressPhoto(file, target = PHOTO_TARGET) {
  const source = await loadBitmap(file);
  const sourceW = source.width || source.naturalWidth;
  const sourceH = source.height || source.naturalHeight;
  let best = null;
  for (const [edge, quality] of PHOTO_STEPS) {
    const scale = Math.min(1, edge / Math.max(sourceW, sourceH));
    const width = Math.max(1, Math.round(sourceW * scale));
    const height = Math.max(1, Math.round(sourceH * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width; canvas.height = height;
    canvas.getContext('2d').drawImage(source, 0, 0, width, height);
    const url = canvas.toDataURL('image/jpeg', quality);
    const data = url.slice(url.indexOf(',') + 1);
    best = { data, width, height };
    if (data.length <= target) break;
  }
  source.close?.();
  return best;
}
export async function preparePhoto(file,index) {
  const photo = await compressPhoto(file,index >= 4 ? 900_000 : PHOTO_TARGET);
  const bytes = Uint8Array.from(atob(photo.data),ch=>ch.charCodeAt(0));
  const hash = b64(await crypto.subtle.digest('SHA-256',bytes));
  return {...photo,hash,mediaType:'image/jpeg',name:file.name,url:URL.createObjectURL(new Blob([bytes],{type:'image/jpeg'}))};
}

export function photoTray(tray, photos, removeAt) {
  tray.replaceChildren();
  if (!photos.length) { tray.hidden = true; return; }
  tray.hidden = false;
  photos.forEach((photo, index) => {
    const cell = document.createElement('div');
    cell.className = 'thumb';
    const img = document.createElement('img');
    img.src = photo.url; img.alt = photo.name || '待发送图片';
    const remove = document.createElement('button');
    remove.type = 'button'; remove.textContent = '×'; remove.setAttribute('aria-label', '移除这张图片');
    remove.onclick = () => removeAt(index);
    cell.append(img, remove);
    tray.append(cell);
  });
  const note = document.createElement('span');
  note.className = 'note';
  note.textContent = photos.length + ' 张待发送';
  tray.append(note);
}
