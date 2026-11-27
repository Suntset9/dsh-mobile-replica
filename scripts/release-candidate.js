import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, rename, writeFile, copyFile, mkdtemp, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { dataRoot } from '../lib/paths.js';
import { ownRelease } from '../lib/mobile-admin.js';
const [op, file, version, featuresPath] = process.argv.slice(2),
  feed = join(dataRoot(), 'release-feed');
const hash = async (path) => {
  const h = createHash('sha256');
  for await (const chunk of createReadStream(path)) h.update(chunk);
  return h.digest('hex');
};
if (op === 'verify') {
  const { candidate } = await ownRelease(dataRoot());
  if (!candidate || (await hash(file || join(feed, candidate.sha256 + '.tgz'))) !== candidate.sha256)
    throw new Error('候选包与受信任签名不匹配');
  console.log('候选签名与压缩包摘要一致', candidate.version, candidate.sha256);
} else if (op === 'publish') {
  if (!/^[0-9]+\.[0-9]+\.[0-9]+(?:-[\w.-]+)?$/.test(version || '')) throw new Error('请指定候选版本');
  const features = JSON.parse(await readFile(featuresPath, 'utf8'));
  if (
    !Array.isArray(features) ||
    features.length > 100 ||
    !features.every((v) => typeof v === 'string' && v.length <= 256)
  )
    throw new Error('功能清单应为字符串数组');
  const key = createPrivateKey(await readFile(process.env.REPLICA_RELEASE_SIGNING_KEY)),
    pub = createPublicKey(await readFile(join(feed, 'trusted-ed25519.pem')));
  if (key.asymmetricKeyType !== 'ed25519' || pub.asymmetricKeyType !== 'ed25519')
    throw new Error('发布签名需要 Ed25519 密钥');
  const sha256 = await hash(file),
    data = Buffer.from(JSON.stringify({ version, sha256, features })),
    sig = sign(null, data, key);
  if (!verify(null, data, pub, sig)) throw new Error('签名私钥与发布源固定公钥不同');
  const tmp = await mkdtemp(join(feed, '.candidate-'));
  try {
    await copyFile(resolve(file), join(tmp, 'bundle'));
    if ((await hash(join(tmp, 'bundle'))) !== sha256) throw new Error('读取过程中压缩包发生变化');
    await rename(join(tmp, 'bundle'), join(feed, sha256 + '.tgz'));
    const record = { manifest: data.toString('base64'), signature: sig.toString('base64') };
    await writeFile(join(tmp, 'signed.json'), JSON.stringify(record), { mode: 0o600 });
    await rename(join(tmp, 'signed.json'), join(feed, 'signed.json'));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
  console.log('已发布候选', version, sha256);
} else throw new Error('用法：release-candidate.js publish <tgz> <版本> <功能清单.json> 或 verify [tgz]');
