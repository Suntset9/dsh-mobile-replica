import { parseInvitation } from './computer-routes.js';

export function bindPairCamera(dialog, button, input, notify) {
  const video = dialog.querySelector('video'),
    canvas = document.createElement('canvas');
  let generation = 0,
    stream,
    timer;
  function stop() {
    generation++;
    clearTimeout(timer);
    for (const track of stream?.getTracks() || []) track.stop();
    stream = null;
    video.srcObject = null;
  }
  const close = () => {
    stop();
    if (dialog.open) dialog.close();
  };
  dialog.querySelector('button').onclick = close;
  dialog.addEventListener('close', stop);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) close();
  });
  if (!navigator.mediaDevices?.getUserMedia) {
    button.hidden = true;
    return;
  }
  button.onclick = async () => {
    close();
    const current = generation;
    dialog.showModal();
    try {
      const camera = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { facingMode: { ideal: 'environment' } },
      });
      if (current !== generation) {
        for (const track of camera.getTracks()) track.stop();
        return;
      }
      stream = camera;
      video.srcObject = stream;
      await video.play();
      await import('./qr-reader.js');
      const context = canvas.getContext('2d', { willReadFrequently: true });
      const read = () => {
        if (generation !== current) return;
        if (video.videoWidth && video.videoHeight) {
          const scale = Math.min(1, 720 / Math.max(video.videoWidth, video.videoHeight));
          canvas.width = Math.round(video.videoWidth * scale);
          canvas.height = Math.round(video.videoHeight * scale);
          context.drawImage(video, 0, 0, canvas.width, canvas.height);
          const data = context.getImageData(0, 0, canvas.width, canvas.height);
          const result = globalThis.jsQR(data.data, data.width, data.height, {
            inversionAttempts: 'dontInvert',
          });
          if (result) {
            try {
              parseInvitation(result.data);
              input.value = result.data;
              close();
              input.form.requestSubmit();
              return;
            } catch {}
          }
        }
        timer = setTimeout(read, 160);
      };
      read();
    } catch {
      if (current === generation) {
        close();
        notify('相机暂不可用，可以粘贴电脑上的配对码。');
      }
    }
  };
}
