// Stored ZIP entries are sufficient for already-compressed artifacts and need no native service.
export function zipFiles(files, preservePaths = false) {
  const encoder = new TextEncoder(),
    chunks = [],
    directory = [],
    names = new Set();
  const header = (n) => {
    const bytes = new Uint8Array(n);
    return [bytes, new DataView(bytes.buffer)];
  };
  const put = (v, offset, num) => v.setUint32(offset, num, true),
    short = (v, offset, num) => v.setUint16(offset, num, true);
  let offset = 0,
    size = 0;
  for (const file of files) {
    if(preservePaths && file.name.split(/[\\/]/).some(p=>!p || p==='.' || p==='..'))throw new Error('压缩包文件名无效');
    let name = preservePaths ? file.name : file.name.split(/[\\/]/).pop() || 'file';
    while (names.has(name)) name = 'copy-' + name;
    names.add(name);
    const label = encoder.encode(name),
      bytes = file.bytes;
    let crc = -1;
    for (const byte of bytes) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
    crc = (crc ^ -1) >>> 0;
    const [local, l] = header(30);
    put(l, 0, 0x04034b50);
    short(l, 4, 20);
    short(l, 6, 0x800);
    short(l, 12, 33);
    put(l, 14, crc);
    put(l, 18, bytes.length);
    put(l, 22, bytes.length);
    short(l, 26, label.length);
    const [central, c] = header(46);
    put(c, 0, 0x02014b50);
    short(c, 4, 20);
    short(c, 6, 20);
    short(c, 8, 0x800);
    short(c, 14, 33);
    put(c, 16, crc);
    put(c, 20, bytes.length);
    put(c, 24, bytes.length);
    short(c, 28, label.length);
    put(c, 42, offset);
    chunks.push(local, label, bytes);
    directory.push(central, label);
    offset += 30 + label.length + bytes.length;
    size += 46 + label.length;
  }
  const [end, e] = header(22);
  put(e, 0, 0x06054b50);
  short(e, 8, files.length);
  short(e, 10, files.length);
  put(e, 12, size);
  put(e, 16, offset);
  return new Blob([...chunks, ...directory, end], { type: 'application/zip' });
}
