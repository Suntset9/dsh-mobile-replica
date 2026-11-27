import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { selectedDesktopModel, modelPatches, modelRef } from '../lib/desktop-model.js';

test('桌面模型仅导入选定定义和引用；端点漂移阻止启动', async t => {
  const root = await mkdtemp(join(tmpdir(), 'replica-model-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'profiles', 'desktop');
  await mkdir(dir, { recursive: true });
  const source = { apiKeyEnv: 'EXAMPLE_KEY', api: 'openai-completions', baseURL: 'https://example.org/v1',
    models: [{ id: 'chosen', name: 'Chosen' }, { id: 'other' }] };
  const rows = [{ id: 'agent-default-model', config: { provider: 'sample', model: 'chosen' } },
    { id: 'llm-pi-ai', config: { providers: { sample: source } } }];
  const file = join(dir, 'cordis.patch.yml');
  await writeFile(file, JSON.stringify(rows));
  const pin = selectedDesktopModel(root);
  assert.equal(pin.model, 'chosen');
  await writeFile(join(root, 'model-source.json'), JSON.stringify(pin));
  const binding = modelPatches(root, root);
  const provider = binding.patches.find(p => p.id === 'llm-pi-ai').config.providers.sample;
  assert.deepEqual(provider.models.map(m => m.id), ['chosen']);
  assert.equal(provider.apiKeyEnv, modelRef);
  assert.equal(binding.env.REPLICA_CREDENTIAL_REF, 'EXAMPLE_KEY');
  source.baseURL = 'https://another.example/v1';
  await writeFile(file, JSON.stringify(rows));
  assert.throws(() => modelPatches(root, root), /路线已变化/);
});
