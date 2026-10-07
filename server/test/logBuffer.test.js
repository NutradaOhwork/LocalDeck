import test from 'node:test';
import assert from 'node:assert/strict';
import { LogBuffer } from '../src/logBuffer.js';

test('LogBuffer preserves UTF-8 characters split across chunks', () => {
  const buffer = new LogBuffer();
  const bytes = Buffer.from(`😀 hello${String.fromCharCode(10)}`, 'utf8');

  buffer.pushChunk('stdout', bytes.subarray(0, 2));
  buffer.pushChunk('stdout', bytes.subarray(2));

  assert.equal(buffer.get()[0].line, '😀 hello');
});

test('LogBuffer flushes a final partial line', () => {
  const buffer = new LogBuffer();
  buffer.pushChunk('stderr', Buffer.from('last line', 'utf8'));

  assert.deepEqual(buffer.flush('stderr').map((entry) => entry.line), ['last line']);
});
