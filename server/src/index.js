import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, execFile } from 'node:child_process';
import express from 'express';
import { WebSocketServer } from 'ws';
import treeKill from 'tree-kill';
import { PortScanner } from './portScanner.js';
import { ServiceManager, httpError } from './serviceManager.js';
import { StatsCollector } from './statsCollector.js';
import { scanFolder } from './scanner/projectScanner.js';

const HOST = process.env.LOCALDECK_HOST || '127.0.0.1';
const PORT = process.env.LOCALDECK_PORT ? Number(process.env.LOCALDECK_PORT) : 4600;

if (!Number.isInteger(PORT) || PORT < 0 || PORT > 65535) {
  throw new Error(`invalid LOCALDECK_PORT: ${process.env.LOCALDECK_PORT}`);
}

const scanner = new PortScanner(3000);
const manager = new ServiceManager(scanner);
const stats = new StatsCollector(scanner, manager);

// ---- ตาราง ports พร้อมชื่อ process และ service ที่ผูกอยู่ ----

function enrichedPorts() {
  const treeCache = new Map();
  const owner = (pid, port) => {
    for (const service of manager.services) {
      const rt = manager.runtime.get(service.id);
      if (rt?.child) {
        if (!treeCache.has(service.id)) treeCache.set(service.id, new Set(scanner.treePids(rt.pid)));
        if (treeCache.get(service.id).has(pid)) return service.name;
      }
      if (service.port === port) return service.name;
    }
    return null;
  };
  return scanner.ports.map((p) => ({
    ...p,
    process: scanner.processes.get(p.pid)?.name ?? '',
    service: owner(p.pid, p.port),
  }));
}

// ---- process ที่ listen port อยู่และยังไม่ถูก import เป็น service (ไว้ให้ "Import Existing Process") ----

// เดา cwd จาก path ที่ฝังใน command line เช่น "C:\Projects\app\node_modules\.bin\..." → C:\Projects\app
function guessCwd(commandLine) {
  const matches = commandLine.match(/[A-Za-z]:\\[^"']+/g);
  if (!matches) return '';
  for (const raw of matches) {
    // ตัดที่ node_modules ถ้ามี (path ก่อนหน้ามักเป็น root โปรเจกต์)
    let candidate = raw.split(/\\node_modules/i)[0];
    // ถ้าเป็นไฟล์ให้เอา dir แม่
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) return candidate;
      const dir = path.dirname(candidate);
      if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) return dir;
    } catch {
      // path เพี้ยน — ลองตัวถัดไป
    }
  }
  return '';
}

function importableProcesses() {
  const imported = new Set(manager.services.map((s) => s.port).filter(Boolean));
  const seen = new Set();
  const out = [];
  for (const p of scanner.ports) {
    if (imported.has(p.port)) continue; // มี service ผูก port นี้แล้ว
    if (seen.has(p.pid)) continue; // process เดียว listen หลาย port — เอาแค่ครั้งเดียว
    const proc = scanner.processes.get(p.pid);
    const commandLine = proc?.commandLine ?? '';
    if (!commandLine) continue; // ไม่มี command line ก็ import ไม่ได้ (เช่น system process)
    seen.add(p.pid);
    out.push({
      pid: p.pid,
      port: p.port,
      process: proc?.name ?? '',
      commandLine,
      cwd: guessCwd(commandLine),
    });
  }
  return out;
}

// ---- เปิด native folder picker แล้วคืน absolute path ----

// รัน FolderBrowserDialog ผ่าน STA thread (Windows.Forms ต้องการ STA)
// พิมพ์ path ที่เลือกออก stdout; ถ้ากด Cancel ไม่พิมพ์อะไร → คืน null
const PICK_SCRIPT = (initial) => `
Add-Type -AssemblyName System.Windows.Forms
$dialog = New-Object System.Windows.Forms.FolderBrowserDialog
$dialog.Description = 'Select project folder'
${initial ? `if (Test-Path -LiteralPath '${initial.replace(/'/g, "''")}') { $dialog.SelectedPath = '${initial.replace(/'/g, "''")}' }` : ''}
$dialog.ShowNewFolderButton = $true
if ($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($dialog.SelectedPath) }
`;

function pickFolder(initial) {
  return new Promise((resolve, reject) => {
    execFile(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-STA', '-Command', PICK_SCRIPT(initial)],
      { windowsHide: true },
      (err, stdout) => {
        if (err) return reject(err);
        const cwd = stdout.trim();
        resolve({ cwd: cwd || null });
      },
    );
  });
}

function launchDetached(command, args, options) {
  const child = spawn(command, args, options);
  child.on('error', (err) => console.error(`[launcher] ${command}:`, err.message));
  child.unref();
}

// ---- REST API ----

const app = express();
app.use(express.json({ limit: '256kb' }));

const wrap = (fn) => async (req, res) => {
  try {
    const result = await fn(req);
    res.json(result ?? { ok: true });
  } catch (err) {
    res.status(err.status ?? 500).json({ error: err.message });
  }
};

app.get('/api/services', wrap(() => manager.list()));
app.post('/api/services', wrap((req) => manager.addService(req.body)));
app.put('/api/services/:id', wrap((req) => manager.updateService(req.params.id, req.body)));
app.delete('/api/services/:id', wrap((req) => manager.removeService(req.params.id)));

// bulk import (จาก folder scan หรือ existing process) — เพิ่มทีละตัว รวมผลลัพธ์
app.post('/api/services/import', wrap((req) => {
  const list = Array.isArray(req.body?.services) ? req.body.services : [];
  const added = [];
  const errors = [];
  for (const input of list) {
    try {
      added.push(manager.addService(input));
    } catch (err) {
      errors.push({ name: input?.name ?? '?', error: err.message });
    }
  }
  return { added, errors };
}));

// ค้นหาโปรเจกต์ในโฟลเดอร์ (สำหรับ onboarding / wizard scan)
app.post('/api/scan/folder', wrap((req) => {
  const root = req.body?.root;
  if (!root) throw httpError(400, 'root is required');
  return { projects: scanFolder(root, { maxDepth: req.body?.maxDepth ?? 2 }) };
}));

// process ที่รันอยู่และ listen port — ไว้ import เป็น service
app.get('/api/processes/importable', wrap(() => importableProcesses()));

app.post('/api/services/:id/start', wrap((req) => manager.startWithDeps(req.params.id)));
app.post('/api/services/:id/stop', wrap((req) => manager.stop(req.params.id)));
app.post('/api/services/:id/restart', wrap((req) => manager.restart(req.params.id)));

// start/stop หลายตัวพร้อมกัน (Start Group) — ไม่ให้ตัวที่ fail หยุดตัวอื่น
app.post('/api/services/bulk-action', wrap(async (req) => {
  const { ids, action } = req.body ?? {};
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > 100 || !['start', 'stop', 'restart'].includes(action)) {
    throw httpError(400, 'ids[] and valid action are required');
  }
  const uniqueIds = [...new Set(ids)];
  const results = await Promise.allSettled(uniqueIds.map((id) => action === 'start'
    ? manager.startWithDeps(id)
    : manager[action](id)));
  const errors = results
    .map((r, i) => (r.status === 'rejected' ? { id: uniqueIds[i], error: r.reason?.message ?? 'failed' } : null))
    .filter(Boolean);
  return { ok: true, errors };
}));

app.get('/api/services/:id/logs', wrap((req) => manager.logs.get(req.params.id)?.get() ?? []));
app.delete('/api/services/:id/logs', wrap((req) => manager.logs.get(req.params.id)?.clear()));

app.get('/api/ports', wrap(() => enrichedPorts()));
app.post('/api/ports/:pid/kill', wrap(async (req) => {
  const pid = Number(req.params.pid);
  if (!pid || pid === process.pid) throw httpError(400, 'invalid pid');
  const portInfo = scanner.ports.find((p) => p.pid === pid);
  if (!portInfo) throw httpError(409, 'process is no longer listening on a scanned port');
  await new Promise((resolve, reject) => treeKill(pid, 'SIGTERM', (err) => (err ? reject(err) : resolve())));
  await scanner.rescan();
}));

app.post('/api/services/:id/open-folder', wrap((req) => {
  const service = manager.getService(req.params.id);
  if (!service) throw httpError(404, 'service not found');
  if (req.query.app === 'code') {
    launchDetached('cmd', ['/c', 'code', '.'], { cwd: service.cwd, windowsHide: true, detached: true });
  } else if (req.query.app === 'terminal') {
    launchDetached('cmd', ['/c', 'start', '""', 'cmd', '/k', `cd /d "${service.cwd}"`], { windowsHide: true, detached: true });
  } else {
    // explorer คืน exit code 1 เสมอ ไม่ต้องเช็ค
    launchDetached('explorer', [service.cwd], { windowsHide: true, detached: true });
  }
}));

// เปิด Windows folder picker บนเครื่องที่ server รันอยู่ แล้วคืน absolute path ที่เลือก
// (dialog เด้งบนเครื่อง server — ใช้ได้เพราะ LocalDeck ออกแบบให้ server = เครื่องผู้ใช้)
app.post('/api/pick-folder', wrap((req) => pickFolder(req.body?.initial)));

app.get('/health', (_req, res) => {
  res.json({ ok: true, scannedAt: scanner.scannedAt || null });
});

// Production build is served by the same local server. During development the
// Vite dev server remains responsible for the client and proxies /api + /ws.
const clientDist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../client/dist');
const clientIndex = path.join(clientDist, 'index.html');
if (fs.existsSync(clientIndex)) {
  app.use(express.static(clientDist));
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api/') || req.path === '/health') return next();
    res.sendFile(clientIndex);
  });
}

// ---- WebSocket: push สถานะ/logs/stats/ports แบบ real-time ----

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });
server.on('error', (err) => {
  console.error('[server]', err.message);
  scanner.stop();
  process.exitCode = 1;
  if (err.code === 'EADDRINUSE') process.exit(1);
});
wss.on('error', (err) => console.error('[websocket]', err.message));

function broadcast(message) {
  const data = JSON.stringify(message);
  for (const client of wss.clients) {
    if (client.readyState === client.OPEN) client.send(data);
  }
}

wss.on('connection', (socket) => {
  socket.send(JSON.stringify({ type: 'init', services: manager.list(), ports: enrichedPorts() }));
});

manager.on('status', (payload) => broadcast({ type: 'status', ...payload }));
manager.on('services', () => broadcast({ type: 'services', services: manager.list() }));
manager.on('log', (payload) => broadcast({ type: 'log', ...payload }));
stats.on('stats', (payload) => broadcast({ type: 'stats', stats: payload }));
scanner.on('scan', () => broadcast({ type: 'ports', ports: enrichedPorts() }));
scanner.on('error', (err) => console.error('[scanner]', err.message));

scanner.start();
server.listen(PORT, HOST, () => {
  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : PORT;
  console.log(`LocalDeck server listening on http://${HOST}:${actualPort}`);
});

// ปิด server → หยุดทุก service ที่เราสั่งรันไว้ด้วย จะได้ไม่มี process ค้าง
let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('shutting down, stopping managed services...');
  await Promise.allSettled(
    [...manager.runtime.entries()]
      .filter(([, rt]) => rt.child)
      .map(([id]) => manager.stop(id)),
  );
  scanner.stop();
  for (const client of wss.clients) client.terminate();
  await new Promise((resolve) => wss.close(() => resolve()));
  await new Promise((resolve) => server.close(() => resolve()));
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
