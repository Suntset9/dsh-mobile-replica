// Quick Tunnels support WebSocket. Each binary message carries bytes of the
// existing authenticated event stream, preserving its frame order and heartbeat.
export function socketResponse(address, signal) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const url = new URL(address);
    url.protocol = 'wss:';
    const socket = new WebSocket(url);
    socket.binaryType = 'arraybuffer';
    let controller,
      finished = false;
    const close = () => {
      if (socket.readyState < 2) socket.close();
    };
    const finish = (error) => {
      if (finished) return;
      finished = true;
      signal?.removeEventListener('abort', abort);
      if (error) {
        reject(error);
        controller?.error(error);
      } else controller?.close();
      close();
    };
    const abort = () => finish(signal.reason || new DOMException('已取消', 'AbortError'));
    signal?.addEventListener('abort', abort, { once: true });
    socket.onopen = () => {
      if (finished) return;
      const stream = new ReadableStream(
        {
          start(c) {
            controller = c;
          },
          cancel() {
            finished = true;
            signal?.removeEventListener('abort', abort);
            close();
          },
        },
        new ByteLengthQueuingStrategy({ highWaterMark: 8 * 1024 * 1024 })
      );
      resolve(new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } }));
    };
    socket.onmessage = (event) => {
      if (finished || !controller) return;
      if (!(event.data instanceof ArrayBuffer) || controller.desiredSize < 0) {
        finish(new Error('事件流需要重新同步'));
        return;
      }
      controller.enqueue(new Uint8Array(event.data));
    };
    socket.onclose = (event) => finish(event.wasClean && controller ? null : new Error('公网实时连接已断开'));
    socket.onerror = () => finish(new Error('公网实时连接暂时不可用'));
  });
}
