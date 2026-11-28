import { readInvitation } from './computer-routes.js';

// Both camera frames and photos are decoded locally. Only a validated invitation
// reaches the existing pairing form, which checks the computer's public key.
export function bindPairCamera(dialog, button, input) {
  const video = dialog.querySelector('video');
  const status = dialog.querySelector('#pair-scan-status');
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d', {willReadFrequently:true});
  let generation = 0, stream, timer, picking = false;

  function release() {
    generation++;
    clearTimeout(timer);
    for (const track of stream?.getTracks() || []) track.stop();
    stream = null;
    video.srcObject = null;
    video.hidden = true;
    return generation;
  }
  function close() {
    release();
    picking = false;
    if (dialog.open) dialog.close();
  }
  function decode(source, width, height, longestSide) {
    const scale = Math.min(1, longestSide / Math.max(width, height));
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    context.drawImage(source, 0, 0, canvas.width, canvas.height);
    const data = context.getImageData(0, 0, canvas.width, canvas.height);
    return globalThis.jsQR(data.data, data.width, data.height, {inversionAttempts:'attemptBoth'})?.data;
  }
  async function submit(value, current) {
    if (!value) return false;
    try { await readInvitation(value); } catch {
      if (current !== generation) return true;
      status.textContent = '这不是手机网关的配对二维码，请重新扫描。';
      return false;
    }
    if (current !== generation) return true;
    input.value = value;
    close();
    input.form.requestSubmit();
    return true;
  }
  async function startCamera() {
    const current = release();
    if (!navigator.mediaDevices?.getUserMedia) {
      status.textContent = '点「拍照识别」对准电脑上的二维码，或从相册选取二维码图片。';
      return;
    }
    status.textContent = '正在打开后置相机…';
    try {
      const camera = await navigator.mediaDevices.getUserMedia({
        audio:false, video:{facingMode:{ideal:'environment'}, width:{ideal:1440}, height:{ideal:1080}}
      });
      if (current !== generation) { for (const track of camera.getTracks()) track.stop(); return; }
      stream = camera;
      video.srcObject = stream;
      video.hidden = false;
      await video.play();
      await import('./qr-reader.js');
      if (current !== generation) return;
      status.textContent = '将电脑上的配对二维码完整放进画面。';
      async function read() {
        if (current !== generation) return;
        try {
          if (video.videoWidth && video.videoHeight && await submit(decode(video,video.videoWidth,video.videoHeight,1100), current)) return;
          if (current !== generation) return;
          timer = setTimeout(read,180);
        } catch {
          release();
          status.textContent = '相机画面无法读取，可以拍照或从相册识别。';
        }
      }
      read();
    } catch {
      if (current !== generation) return;
      release();
      status.textContent = '实时相机未开启。可以拍照或从相册识别二维码。';
    }
  }
  async function readFile(file) {
    const current = release();
    if (!file) { status.textContent = '请拍照或选取一张配对二维码图片。'; return; }
    const url = URL.createObjectURL(file);
    status.textContent = '正在识别二维码…';
    try {
      const img = new Image();
      img.src = url;
      await Promise.all([img.decode(), import('./qr-reader.js')]);
      if (current !== generation) return;
      let value = decode(img,img.naturalWidth,img.naturalHeight,1280);
      if (!value && Math.max(img.naturalWidth,img.naturalHeight) > 1280)
        value = decode(img,img.naturalWidth,img.naturalHeight,2048);
      if (!value) status.textContent = '没有找到二维码，请靠近一些再拍，或选一张清晰的二维码截图。';
      else await submit(value, current);
    } catch {
      if (current === generation) status.textContent = '这张图片无法读取，请重新拍照或选择二维码截图。';
    } finally { URL.revokeObjectURL(url); }
  }
  for (const picker of dialog.querySelectorAll('input[type=file]')) {
    picker.addEventListener('click', () => { picking = true; release(); });
    picker.addEventListener('change', () => {
      const file = picker.files?.[0];
      picker.value = '';
      picking = false;
      void readFile(file);
    });
    picker.addEventListener('cancel', () => {
      picking = false;
      status.textContent = '请拍照或选取一张配对二维码图片。';
    });
  }
  dialog.querySelector('#pair-scan-close').onclick = close;
  dialog.addEventListener('close', () => { if (!dialog.open) { release(); picking = false; } });
  document.addEventListener('visibilitychange', () => {
    // WebKit backgrounds the page when its system camera or photo picker opens.
    if (dialog.open && document.hidden && !picking && stream) {
      release();
      status.textContent = '可以拍照或从相册继续识别。';
    }
  });
  button.onclick = () => {
    if (!dialog.open) dialog.showModal();
    void startCamera();
  };
}
