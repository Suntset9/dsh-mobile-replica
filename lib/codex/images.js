import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { HttpError } from '../store.js';
import { workspacePath } from '../workspace.js';
import { readNativeItem } from './mobile-actions.js';

const maxBytes = 8 * 1024 * 1024;
const clipboardName = /^codex-clipboard-[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\.(?:png|jpe?g|gif|webp)$/i;

function raster(bytes) {
  let mediaType;
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) mediaType = 'image/png';
  else if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) mediaType = 'image/jpeg';
  else if (['GIF87a', 'GIF89a'].includes(bytes.toString('ascii', 0, 6))) mediaType = 'image/gif';
  else if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') mediaType = 'image/webp';
  if (mediaType) return {mediaType, data:bytes.toString('base64')};
}

function inlineImage(url) {
  if (typeof url !== 'string' || !/^data:image\/(png|jpeg|gif|webp);base64,/i.test(url)) return;
  const start = url.indexOf(',') + 1;
  if (url.length - start > 4 * Math.ceil(maxBytes / 3)) throw new HttpError(413, '图片超过 8 MiB');
  const bytes = Buffer.from(url.slice(start), 'base64');
  if (bytes.length > maxBytes) throw new HttpError(413, '图片超过 8 MiB');
  return raster(bytes);
}

export async function localImage(cwd, path) {
  let allowed = await workspacePath(cwd, path).catch(() => undefined);
  const inWorkspace = !!allowed;
  if (!allowed && isAbsolute(path) && clipboardName.test(basename(path))) {
    // Codex pastes live directly in the OS temp directory, outside the project.
    const temp = await realpath(tmpdir()).catch(() => undefined);
    if (temp && await realpath(dirname(path)).catch(() => undefined) === temp) allowed = join(temp, basename(path));
  }
  if (!allowed) return;
  const before = await lstat(allowed).catch(() => undefined);
  if (!before?.isFile() || (!inWorkspace && before.nlink !== 1)) return;
  const file = await open(allowed, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0)).catch(() => undefined);
  if (!file) return;
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.dev !== before.dev || stat.ino !== before.ino || stat.size > maxBytes) return;
    if (await realpath(allowed).catch(() => undefined) !== allowed) return;
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const {bytesRead} = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) return;
      offset += bytesRead;
    }
    return raster(bytes);
  } finally { await file.close(); }
}

function imageFromMessage(message, item, index) {
  const nativeImages = item.content.filter(p => p.type === 'image' || p.type === 'localImage');
  const ordinal = nativeImages.indexOf(item.content[index]);
  const parts = message.content || [];
  const images = parts.filter(p => p.type === 'input_image');
  if (images.length !== nativeImages.length) return;
  const image = images[ordinal];
  const marker = parts[parts.indexOf(image) - 1]?.text || '';
  const path = nativeImages[ordinal].path;
  if (path && /^<image\b.*\bpath=/.test(marker) && !marker.endsWith(' path="' + path + '">')) return;
  return image?.image_url;
}

function payload(line) {
  // A live conversation may still be writing its last JSONL record.
  try { return JSON.parse(line).payload; } catch { return undefined; }
}

// Desktop history exposes localImage paths even after the clipboard file expires.
// Only the native user item completion can bind its model-input image to the phone request.
async function recordedImage(client, threadId, turnId, item, index) {
  const {thread} = await client.call('thread/read', {threadId, includeTurns:false});
  if (thread?.id !== threadId || !thread.path || !isAbsolute(thread.path)) return;
  const file = await open(thread.path, 'r').catch(() => undefined);
  if (!file) return;
  const stream = file.createReadStream({autoClose:false});
  const lines = createInterface({input:stream, crlfDelay:Infinity});
  let verified = false, currentTurn, candidate;
  try {
    for await (const line of lines) {
      const type = /"type"\s*:\s*"(\w+)"/.exec(line.slice(0, 192))?.[1];
      if (!verified) {
        if (!line.trim()) continue;
        if (type !== 'session_meta' || payload(line)?.id !== threadId) return;
        verified = true;
      } else if (type === 'turn_context') {
        currentTurn = payload(line)?.turn_id;
        candidate = undefined;
      } else if (type === 'response_item' && /"role"\s*:\s*"user"/.test(line.slice(0, 1024))) {
        candidate = undefined;
        if (currentTurn !== turnId && !line.includes(turnId)) continue;
        const msg = payload(line);
        if (msg?.type !== 'message' || msg.role !== 'user') continue;
        const sourceTurn = msg.internal_chat_message_metadata_passthrough?.turn_id || currentTurn;
        if (sourceTurn === turnId) candidate = imageFromMessage(msg, item, index);
      } else if (type === 'event_msg' && candidate && line.includes('"item_completed"') && line.includes('"UserMessage"')) {
        const event = payload(line);
        if (event?.type !== 'item_completed' || event.item?.type !== 'UserMessage') continue;
        if (event.turn_id === turnId && event.thread_id === threadId && event.item.id === item.id) return inlineImage(candidate);
        candidate = undefined;
      }
    }
  } finally {
    lines.close();
    stream.destroy();
    await file.close();
  }
}

function generatedBytes(value) {
  if(typeof value!=='string' || value.length>4*Math.ceil(maxBytes/3)+128) return;
  if(value.startsWith('data:')) return inlineImage(value);
  if(/^[A-Za-z0-9+/=]+$/.test(value)) return raster(Buffer.from(value,'base64'));
}

// Some native histories retain only a file ID in the timeline but still store the
// matching image-generation response in the local rollout. Never resolve an opaque
// file ID as a URL or use a path supplied by the phone.
async function recordedGeneration(client,threadId,turnId,item) {
  const result=await client.call('thread/read',{threadId,includeTurns:false});
  const thread=result?.thread;
  if(thread?.id!==threadId || !thread.path || !isAbsolute(thread.path)) return;
  const file=await open(thread.path,'r').catch(()=>null);
  if(!file) return;
  const stream=file.createReadStream({autoClose:false});
  const lines=createInterface({input:stream,crlfDelay:Infinity});
  let verified=false,turn;
  try {
    for await(const line of lines) {
      const type=/"type"\s*:\s*"(\w+)"/.exec(line.slice(0,192))?.[1];
      if(!verified) {
        if(!line.trim()) continue;
        if(type!=='session_meta' || payload(line)?.id!==threadId) return;
        verified=true;
      } else if(type==='turn_context') turn=payload(line)?.turn_id;
      else if(type==='response_item' && turn===turnId && line.slice(0,256).includes('image_generation_call')) {
        const native=payload(line);
        if(native?.type==='image_generation_call' && [item.id,item.generationId,item.fileId].some(id=>id && id===native.id))
          return generatedBytes(native.result);
      }
    }
  } finally {lines.close();stream.destroy();await file.close();}
}

export async function readCodexImage(client, threadId, {turnId, itemId, index, generated}, cwd, codexHome) {
  const item = await readNativeItem(client, threadId, turnId, itemId);
  if(generated===true) {
    if(item?.type!=='imageGeneration') throw new HttpError(404,'没有这个生成结果');
    let image=generatedBytes(item.result);
    if(!image && typeof item.savedPath==='string') {
      image=await localImage(cwd,item.savedPath);
      if(!image && codexHome) image=await localImage(join(codexHome,'generated_images'),item.savedPath);
    }
    if(!image) image=await recordedGeneration(client,threadId,turnId,item);
    if(!image) throw new HttpError(404,'Codex 没有为这张图片提供可读取的本机文件或内容');
    return image;
  }
  const part = item?.type === 'userMessage' && Number.isSafeInteger(index) && item.content[index];
  let image;
  if (part?.type === 'localImage' && typeof part.path === 'string') image = await localImage(cwd, part.path);
  else if (part?.type === 'image') image = inlineImage(part.url);
  else throw new HttpError(404, '此条目没有这张图片');
  image ??= await recordedImage(client, threadId, turnId, item, index);
  if (!image) throw new HttpError(404, '会话中的图片和原文件均不可用');
  return image;
}
