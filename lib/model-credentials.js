import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { desktopHome, modelRef, runtimeRequire } from './desktop-model.js';

const entry = runtimeRequire().resolve('@deepseek-ai/dsh-credentials-local');
const { LocalCredentialProvider, parseCredentialsDocument } = await import(pathToFileURL(entry).href);

// All other refs, connection records, and writes belong to the isolated DSH home.
export default class ReplicaCredentials extends LocalCredentialProvider {
  async resolve(ref) {
    if (ref !== modelRef) return super.resolve(ref);
    const file = join(desktopHome(), '.credentials.yaml');
    try {
      const text = await readFile(file, 'utf8');
      const key = parseCredentialsDocument(text, file).refs.get(process.env.REPLICA_CREDENTIAL_REF);
      if (key) return { value: key, source: 'file' };
    } catch (error) { if (error.code !== 'ENOENT') throw new Error('无法读取已选择的桌面模型凭据引用'); }
    return undefined;
  }
  async describe(ref) {
    if (ref !== modelRef) return super.describe(ref);
    return { configured: Boolean(await this.resolve(ref)), source: 'file', writable: false };
  }
  async set(ref, value) {
    if (ref === modelRef) throw new Error('此引用只读');
    return super.set(ref, value);
  }
  async unset(ref) {
    if (ref === modelRef) throw new Error('此引用只读');
    return super.unset(ref);
  }
}
