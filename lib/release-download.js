import {setTimeout as delay} from 'node:timers/promises';

const redirects = new Set([301, 302, 303, 307, 308]);

function githubAsset(url) {
  if (url.protocol !== 'https:' || url.username || url.password || url.port ||
      !(url.hostname === 'github.com' || url.hostname.endsWith('.githubusercontent.com'))) {
    throw new Error('发行文件跳转到了不受支持的地址');
  }
  return url;
}

export function downloadProblem(error) {
  const code = error.cause?.code || error.cause?.errors?.find(item => item.code)?.code || error.code;
  const message = error.message || '网络请求失败';
  return typeof code === 'string' && !message.includes(code) ? message+'（'+code+'）' : message;
}

class RetryableDownloadError extends Error {}

async function readAsset(start, limit, request, signal) {
  let url = start;
  for (let hop = 0; hop <= 5; hop++) {
    let response;
    try {
      response = await request(url.href, {redirect:'manual', credentials:'omit', referrerPolicy:'no-referrer',
        headers:{'User-Agent':'dsh-mobile-replica'}, signal});
    } catch (error) {
      throw new RetryableDownloadError(downloadProblem(error), {cause:error});
    }
    if (redirects.has(response.status)) {
      await response.body?.cancel();
      const location = response.headers.get('location');
      if (!location) throw new Error('发行文件跳转缺少目标地址');
      url = githubAsset(new URL(location, url));
      continue;
    }
    if (!response.ok) {
      await response.body?.cancel();
      const message = 'GitHub 发行文件不可用（HTTP '+response.status+'）';
      if (response.status === 408 || response.status === 429 || response.status >= 500) throw new RetryableDownloadError(message);
      throw new Error(message);
    }
    const tooLarge = '下载超过发行文件的大小限制';
    if (Number(response.headers.get('content-length')) > limit) {
      await response.body?.cancel();
      throw new Error(tooLarge);
    }
    const chunks = [];
    let size = 0;
    const reader = response.body?.getReader();
    if (reader) {
      try {
        while (true) {
          let part;
          try { part = await reader.read(); }
          catch (error) { throw new RetryableDownloadError(downloadProblem(error), {cause:error}); }
          if (part.done) break;
          size += part.value.byteLength;
          if (size > limit) { await reader.cancel(); throw new Error(tooLarge); }
          chunks.push(part.value);
        }
      } finally { reader.releaseLock(); }
    }
    return Buffer.concat(chunks, size);
  }
  throw new Error('发行文件跳转次数过多');
}

export async function downloadFile(url, limit, request = fetch) {
  const start = githubAsset(new URL(url));
  const deadline = AbortSignal.timeout(120000);
  for (let attempt = 0; ; attempt++) {
    try { return await readAsset(start, limit, request, deadline); }
    catch (error) {
      if (!(error instanceof RetryableDownloadError) || attempt === 2 || deadline.aborted) throw error;
      await delay(attempt === 0 ? 250 : 750, undefined, {signal:deadline});
    }
  }
}
