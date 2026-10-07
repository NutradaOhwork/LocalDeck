// Ring buffer เก็บ log ล่าสุดของแต่ละ service ไว้ในหน่วยความจำ
import { StringDecoder } from 'node:string_decoder';

export class LogBuffer {
  constructor(maxLines = 1000) {
    this.maxLines = maxLines;
    this.lines = [];
    // เก็บเศษบรรทัดที่ chunk ตัดกลางไว้ก่อน จนกว่าจะเจอ \n
    this.partial = { stdout: '', stderr: '' };
    this.decoders = { stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8') };
  }

  // รับ chunk ดิบจาก stdout/stderr แล้วคืนรายการบรรทัดที่สมบูรณ์
  pushChunk(stream, chunk) {
    return this._pushText(stream, this.decoders[stream].write(chunk));
  }

  flush(stream) {
    const entries = this._pushText(stream, this.decoders[stream].end());
    this.decoders[stream] = new StringDecoder('utf8');
    const line = this.partial[stream];
    if (line) {
      const entry = { ts: Date.now(), stream, line };
      this.lines.push(entry);
      if (this.lines.length > this.maxLines) this.lines.shift();
      this.partial[stream] = '';
      entries.push(entry);
    }
    return entries;
  }

  _pushText(stream, chunkText) {
    // strip ANSI escape codes — บางเครื่องมือยังพ่นสีมาแม้ตั้ง NO_COLOR แล้ว
    const clean = chunkText.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
    const combined = this.partial[stream] + clean;
    const parts = combined.split(/\r?\n/);
    this.partial[stream] = parts.pop() ?? '';
    const entries = parts
      .filter((line) => line.length > 0)
      .map((line) => ({ ts: Date.now(), stream, line }));
    for (const entry of entries) {
      this.lines.push(entry);
      if (this.lines.length > this.maxLines) this.lines.shift();
    }
    return entries;
  }

  pushSystem(line) {
    const entry = { ts: Date.now(), stream: 'system', line };
    this.lines.push(entry);
    if (this.lines.length > this.maxLines) this.lines.shift();
    return entry;
  }

  get() {
    return this.lines;
  }

  clear() {
    this.lines = [];
    this.partial = { stdout: '', stderr: '' };
    this.decoders = { stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8') };
  }
}
