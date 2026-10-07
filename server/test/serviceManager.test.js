import test from 'node:test';
import assert from 'node:assert/strict';
import { ServiceManager } from '../src/serviceManager.js';

function managerWith(services) {
  const manager = Object.create(ServiceManager.prototype);
  manager.services = services;
  return manager;
}

test('ServiceManager rejects circular dependencies', () => {
  const manager = managerWith([
    { id: 'a', name: 'A', dependsOn: [] },
    { id: 'b', name: 'B', dependsOn: ['a'] },
  ]);

  assert.throws(() => manager._validateDependencies('a', ['b']), /circular dependency/);
});

test('ServiceManager rejects missing dependencies', () => {
  const manager = managerWith([{ id: 'a', name: 'A', dependsOn: [] }]);

  assert.throws(() => manager._validateDependencies('a', ['missing']), /dependency not found/);
});
