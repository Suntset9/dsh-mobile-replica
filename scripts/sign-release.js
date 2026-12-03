import { createHash, createPublicKey, sign, verify } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { codexMobileVersion } from '../lib/codex/version.js';
const archive = process.argv[2];
const codex=process.argv.includes('--codex');
const {version,name} = codex ? {version:codexMobileVersion,name:'codex-mobile'} : JSON.parse(readFileSync(new URL('../package.json',import.meta.url)));
if (!archive || basename(archive)!==name+'-'+version+(codex?'.zip':'.tgz')) throw new Error('请选择本版本的更新包');
const bytes=readFileSync(archive);
const manifest = Buffer.from(JSON.stringify({name,version,sha256:createHash('sha256').update(bytes).digest('hex'),size:bytes.length}));
const key = process.env.REPLICA_RELEASE_SIGNING_KEY || join(homedir(),'.config','dsh-mobile-replica','release-ed25519.pem');
const signature=sign(null,manifest,readFileSync(key));
if (!verify(null,manifest,createPublicKey(readFileSync(new URL('../lib/release-public.pem',import.meta.url))),signature))
  throw new Error('签名密钥与发布公钥不匹配');
writeFileSync(join(dirname(archive),codex?'codex-release-signature.json':'release-signature.json'),JSON.stringify({manifest:manifest.toString('base64'),signature:signature.toString('base64')})+'\n');
