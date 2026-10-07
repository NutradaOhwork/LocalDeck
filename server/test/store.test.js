import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('store removes runtime fields before persisting services', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localdeck-store-'));
  const previousDataDir = process.env.LOCALDECK_DATA_DIR;
  process.env.LOCALDECK_DATA_DIR = tempDir;

  try {
    const store = await import(`../src/store.js?test=${Date.now()}`);
    store.saveServices([{
      id: 'service-1',
      name: 'Example',
      cwd: process.cwd(),
      command: 'echo ok',
      status: 'running',
      pid: 123,
      stats: { cpu: 10 },
      env: { KEEP: 'yes', DROP: 123 },
      dependsOn: ['dep-1', 'dep-1'],
    }]);

    const raw = JSON.parse(fs.readFileSync(path.join(tempDir, 'services.json'), 'utf8'));
    assert.equal(raw.services[0].status, undefined);
    assert.equal(raw.services[0].pid, undefined);
    assert.equal(raw.services[0].stats, undefined);
    assert.deepEqual(raw.services[0].env, { KEEP: 'yes' });
    assert.deepEqual(raw.services[0].dependsOn, ['dep-1']);
  } finally {
    if (previousDataDir === undefined) delete process.env.LOCALDECK_DATA_DIR;
    else process.env.LOCALDECK_DATA_DIR = previousDataDir;
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
