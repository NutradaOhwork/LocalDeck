import { EventEmitter } from 'node:events';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import treeKill from 'tree-kill';
import { LogBuffer } from './logBuffer.js';
import { loadServices, saveServices } from './store.js';

const START_TIMEOUT_MS = Number(process.env.LOCALDECK_START_TIMEOUT_MS) || 30000;
const DEPENDENCY_TIMEOUT_MS = Number(process.env.LOCALDECK_DEPENDENCY_TIMEOUT_MS) || 30000;

function normalizeEnv(env) {
  if (!env || typeof env !== 'object' || Array.isArray(env)) return {};
  return Object.fromEntries(Object.entries(env).filter(([key, value]) => key && typeof value === 'string'));
}

// สถานะที่หน้าเว็บเห็น:
//   stopped  – ไม่รัน
//   starting – สั่ง start แล้ว รอ port ขึ้น listen
//   running  – process ที่เราสั่งรันทำงานอยู่
//   external – port ของ service listen อยู่ แต่ไม่ใช่ process ที่เราสั่งรัน (เช่น Redis ที่รันเองอยู่แล้ว)
//   crashed  – process ตายเองโดยไม่ได้สั่ง stop

export class ServiceManager extends EventEmitter {
  constructor(scanner) {
    super();
    this.scanner = scanner;
    this.services = loadServices();
    this.runtime = new Map(); // id → { child, pid, status, exitCode, stopping }
    this.logs = new Map(); // id → LogBuffer
    this.lastStatus = new Map(); // id → สถานะล่าสุดที่ broadcast ไปแล้ว
    this.actionLocks = new Map(); // id → Promise — serialize actions per service
    scanner.on('scan', () => this._onScan());
  }

  _logBuffer(id) {
    if (!this.logs.has(id)) this.logs.set(id, new LogBuffer());
    return this.logs.get(id);
  }

  getService(id) {
    return this.services.find((s) => s.id === id);
  }

  _withActionLock(id, action) {
    const previous = this.actionLocks.get(id) ?? Promise.resolve();
    const running = previous.catch(() => {}).then(action);
    const finished = running.finally(() => {
      if (this.actionLocks.get(id) === finished) this.actionLocks.delete(id);
    });
    this.actionLocks.set(id, finished);
    return finished;
  }

  statusOf(id) {
    const service = this.getService(id);
    const rt = this.runtime.get(id);
    if (rt?.child) return { status: rt.status, pid: rt.pid, phase: rt.status === 'starting' ? rt.phase : undefined };
    // external: รันอยู่แต่ไม่ได้ start ผ่านแอป — เช็ค port ก่อน (แม่นสุด) ไม่เจอค่อยเช็ค command+cwd
    if (service?.port && this.scanner.isPortListening(service.port)) {
      return { status: 'external', pid: this.scanner.pidForPort(service.port) };
    }
    const cwdPid = this.scanner.pidForCwd(service?.cwd);
    if (cwdPid) {
      // ย้อนหา port ที่ process tree นี้ listen อยู่ (ถ้ามี) เพื่อให้การ์ดโชว์ port ได้
      const port = this.scanner.portForPid(cwdPid);
      return { status: 'external', pid: cwdPid, ...(port ? { port } : {}) };
    }
    if (rt?.status === 'crashed') return { status: 'crashed', exitCode: rt.exitCode };
    return { status: 'stopped' };
  }

  list() {
    return this.services.map((s) => ({ ...s, ...this.statusOf(s.id) }));
  }

  // ---- ทะเบียน service ----

  addService({ name, type, group, cwd, command, port, env, openOnReady, pinned, dependsOn } = {}) {
    this._validate({ name, cwd, command, port });
    const id = randomUUID();
    this._validateUniquePort(id, port);
    const normalizedDependsOn = Array.isArray(dependsOn) ? dependsOn : [];
    this._validateDependencies(id, normalizedDependsOn);
    const service = {
      id,
      name: name.trim(),
      type: typeof type === 'string' ? type.trim() : '',
      group: typeof group === 'string' ? group.trim() : '',
      cwd,
      command: command.trim(),
      port: port ? Number(port) : null,
      env: normalizeEnv(env),
      openOnReady: !!openOnReady,
      pinned: !!pinned,
      dependsOn: normalizedDependsOn,
    };
    this.services.push(service);
    saveServices(this.services);
    this.emit('services');
    return service;
  }

  updateService(id, patch = {}) {
    const service = this.getService(id);
    if (!service) throw httpError(404, 'service not found');
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw httpError(400, 'service payload must be an object');
    const next = {
      id,
      name: patch.name ?? service.name,
      type: patch.type ?? service.type,
      group: patch.group ?? service.group,
      cwd: patch.cwd ?? service.cwd,
      command: patch.command ?? service.command,
      port: patch.port ?? service.port,
      env: patch.env ?? service.env,
      openOnReady: patch.openOnReady ?? service.openOnReady,
      pinned: patch.pinned ?? service.pinned,
      dependsOn: patch.dependsOn ?? service.dependsOn,
    };
    this._validate(next);
    next.dependsOn = Array.isArray(next.dependsOn) ? next.dependsOn : [];
    this._validateDependencies(id, next.dependsOn);
    next.port = next.port ? Number(next.port) : null;
    this._validateUniquePort(id, next.port);
    next.type = typeof next.type === 'string' ? next.type.trim() : '';
    next.group = typeof next.group === 'string' ? next.group.trim() : '';
    next.env = normalizeEnv(next.env);
    next.openOnReady = !!next.openOnReady;
    next.pinned = !!next.pinned;
    this.services = this.services.map((s) => (s.id === id ? next : s));
    saveServices(this.services);
    this.emit('services');
    return next;
  }

  removeService(id) {
    const service = this.getService(id);
    if (!service) throw httpError(404, 'service not found');
    const rt = this.runtime.get(id);
    if (rt?.child) throw httpError(409, 'stop the service before deleting it');
    const dependents = this.services.filter((candidate) => candidate.dependsOn?.includes(id));
    if (dependents.length > 0) {
      throw httpError(409, `remove dependency from: ${dependents.map((candidate) => candidate.name).join(', ')}`);
    }
    this.services = this.services.filter((s) => s.id !== id);
    this.runtime.delete(id);
    this.logs.delete(id);
    this.lastStatus.delete(id);
    saveServices(this.services);
    this.emit('services');
  }

  _validate({ name, cwd, command, port }) {
    if (typeof name !== 'string' || !name.trim()) throw httpError(400, 'name is required');
    if (typeof command !== 'string' || !command.trim()) throw httpError(400, 'command is required');
    let validFolder = false;
    try {
      validFolder = typeof cwd === 'string' && fs.existsSync(cwd) && fs.statSync(cwd).isDirectory();
    } catch {
      validFolder = false;
    }
    if (!validFolder) {
      throw httpError(400, `folder not found: ${cwd}`);
    }
    if (port != null && port !== '' && !(Number(port) > 0 && Number(port) < 65536)) {
      throw httpError(400, 'port must be 1-65535');
    }
  }

  _validateDependencies(id, dependsOn) {
    if (new Set(dependsOn).size !== dependsOn.length) {
      throw httpError(400, 'dependsOn contains duplicate services');
    }
    if (dependsOn.includes(id)) throw httpError(400, 'a service cannot depend on itself');
    for (const depId of dependsOn) {
      if (!this.getService(depId)) throw httpError(400, `dependency not found: ${depId}`);
    }

    const visit = (currentId, path) => {
      if (currentId === id) throw httpError(400, 'circular dependency detected');
      if (path.has(currentId)) return;
      const current = this.getService(currentId);
      if (!current) return;
      const nextPath = new Set(path).add(currentId);
      for (const nextId of current.dependsOn ?? []) visit(nextId, nextPath);
    };
    for (const depId of dependsOn) visit(depId, new Set([id]));
  }

  _validateUniquePort(id, port) {
    if (port == null || port === '') return;
    const numericPort = Number(port);
    const duplicate = this.services.find((service) => service.id !== id && service.port === numericPort);
    if (duplicate) throw httpError(409, `port ${numericPort} is already assigned to ${duplicate.name}`);
  }

  // ---- ควบคุม process ----

  // start service พร้อม dependency: start ตัวที่มัน dependsOn ก่อน (recursive) รอ ready แล้วค่อย start ตัวเอง
  // (Redis → Backend → Frontend). กัน cycle ด้วย visited set
  async startWithDeps(id, visited = new Set()) {
    return this._withActionLock(id, () => this._startWithDepsLocked(id, visited));
  }

  async _startWithDepsLocked(id, visited) {
    if (visited.has(id)) throw httpError(409, 'circular dependency detected');
    const nextVisited = new Set(visited).add(id);
    const service = this.getService(id);
    if (!service) throw httpError(404, 'service not found');

    // start dependencies ก่อน แล้วรอแต่ละตัว ready (ข้ามตัวที่รันอยู่แล้ว)
    for (const depId of service.dependsOn ?? []) {
      if (!this.getService(depId)) throw httpError(409, `dependency not found: ${depId}`);
      const depStatus = this.statusOf(depId).status;
      if (depStatus === 'stopped' || depStatus === 'crashed') {
        await this._withActionLock(depId, () => this._startWithDepsLocked(depId, nextVisited));
      }
      const ready = await this._waitReady(depId, DEPENDENCY_TIMEOUT_MS);
      if (!ready) throw httpError(504, `dependency timeout: ${this.getService(depId)?.name ?? depId}`);
      if (!['running', 'external'].includes(this.statusOf(depId).status)) {
        throw httpError(409, `dependency is not ready: ${this.getService(depId)?.name ?? depId}`);
      }
    }

    const { status } = this.statusOf(id);
    if (status === 'stopped' || status === 'crashed') await this._startLocked(id);
  }

  // รอจนกว่า service จะ running/external (หรือ timeout) — ใช้ระหว่าง start dependency chain
  async _waitReady(id, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const { status } = this.statusOf(id);
      if (status === 'running' || status === 'external') return true;
      if (status === 'stopped' || status === 'crashed') return false; // ไม่รอ ตัวที่ตายแล้ว
      await delay(500);
    }
    return false;
  }

  async start(id) {
    return this._withActionLock(id, () => this._startLocked(id));
  }

  async _startLocked(id) {
    const service = this.getService(id);
    if (!service) throw httpError(404, 'service not found');
    let { status } = this.statusOf(id);
    if (status === 'running' || status === 'starting') throw httpError(409, 'already running');
    if (status === 'external') {
      // ผล scan อาจเก่าไม่เกิน 3 วิ (เช่นเพิ่ง stop ไป port ยังโชว์ค้าง) — scan สดก่อนค่อยปฏิเสธ
      await this.scanner.rescan();
      status = this.statusOf(id).status;
      if (status === 'external') {
        throw httpError(409, `port ${service.port} is already in use by another process`);
      }
    }

    const child = spawn(service.command, {
      cwd: service.cwd,
      shell: true, // จำเป็นบน Windows เพื่อให้คำสั่งอย่าง npm (.cmd) รันได้
      // NO_COLOR: อย่าใช้ FORCE_COLOR=0 — picocolors ถือว่าแค่ "มี" FORCE_COLOR = บังคับเปิดสี
      env: { ...process.env, ...service.env, NO_COLOR: '1' },
      windowsHide: true,
    });

    // เข้าโหมด starting เสมอ — ให้ _onScan หา port (ถ้ายังไม่รู้) แล้ว promote เป็น running
    // phase: sub-detail ของ starting ไว้โชว์ timeline (starting → waiting-port → ready)
    const rt = {
      child,
      pid: child.pid,
      status: 'starting',
      phase: 'starting',
      startedAt: Date.now(),
      exitCode: null,
      stopping: false,
      startTimedOut: false,
      timeoutRequested: false,
      conflictPid: null,
    };
    this.runtime.set(id, rt);

    const buffer = this._logBuffer(id);
    this._emitLog(id, buffer.pushSystem(`▶ start: ${service.command} (pid ${child.pid})`));
    for (const stream of ['stdout', 'stderr']) {
      child[stream].on('data', (chunk) => {
        for (const entry of buffer.pushChunk(stream, chunk)) this._emitLog(id, entry);
      });
    }

    child.on('error', (err) => {
      this._emitLog(id, buffer.pushSystem(`spawn error: ${err.message}`));
    });

    child.on('exit', (code) => {
      rt.child = null;
      for (const stream of ['stdout', 'stderr']) {
        for (const entry of buffer.flush(stream)) this._emitLog(id, entry);
      }
      if (rt.startTimedOut) {
        rt.status = 'crashed';
        rt.exitCode = code;
        this._emitLog(id, buffer.pushSystem(`💥 startup timeout (exit code ${code ?? 'killed'})`));
      } else if (rt.stopping || code === 0) {
        rt.status = 'stopped';
        this._emitLog(id, buffer.pushSystem(`■ stopped (exit code ${code ?? 'killed'})`));
      } else {
        rt.status = 'crashed';
        rt.exitCode = code;
        this._emitLog(id, buffer.pushSystem(`💥 crashed (exit code ${code})`));
      }
      this._emitStatus(id);
      // scan ใหม่ทันที ไม่งั้นสถานะจะค้างเป็น external จาก port ที่เพิ่งถูกปล่อย จนกว่าจะถึงรอบ scan หน้า
      this.scanner.rescan().catch(() => {});
    });

    this._emitStatus(id);
  }

  async stop(id) {
    return this._withActionLock(id, () => this._stopLocked(id));
  }

  async _stopLocked(id) {
    const service = this.getService(id);
    if (!service) throw httpError(404, 'service not found');
    const rt = this.runtime.get(id);

    if (rt?.child) {
      rt.stopping = true;
      const child = rt.child;
      const pid = rt.pid;
      const exited = waitForExit(child, 5000);
      try {
        await killTree(pid);
      } catch (err) {
        this._emitLog(id, this._logBuffer(id).pushSystem(`stop warning: ${err.message}`));
      }
      if (!(await exited)) {
        await forceKillTree(pid).catch((err) => {
          this._emitLog(id, this._logBuffer(id).pushSystem(`force stop warning: ${err.message}`));
        });
        await waitForExit(child, 2000);
      }
      await this.scanner.rescan().catch(() => {});
      if (this.runtime.get(id)?.child) throw httpError(500, 'service did not stop');
      return;
    }

    await this.scanner.rescan();
    const { status, pid } = this.statusOf(id);
    if (status === 'external' && pid) {
      this._emitLog(id, this._logBuffer(id).pushSystem(`■ killing external process pid ${pid}`));
      await killTree(pid);
      await this.scanner.rescan();
      if (this.statusOf(id).status === 'external') throw httpError(500, 'external process did not stop');
      return;
    }
    throw httpError(409, 'not running');
  }

  async restart(id) {
    return this._withActionLock(id, () => this._restartLocked(id));
  }

  async _restartLocked(id) {
    const { status } = this.statusOf(id);
    if (status !== 'stopped' && status !== 'crashed') await this._stopLocked(id);
    await this._startLocked(id);
  }

  // ---- health check จากผล port scan ----

  _onScan() {
    for (const service of this.services) {
      const rt = this.runtime.get(service.id);
      if (rt?.child && rt.status === 'starting') {
        this._promoteStarting(service, rt);
      }
      // broadcast เมื่อสถานะ effective เปลี่ยน (ครอบคลุม external ที่โผล่มา/หายไปเอง)
      this._emitStatus(service.id, true);
    }
  }

  // ระหว่าง starting: หา port ที่ process tree เรา listen อยู่ → auto-detect + promote เป็น running
  _promoteStarting(service, rt) {
    // ถ้ารู้ port อยู่แล้ว (user กรอกเอง) — รอ port นั้นขึ้น listen
    if (service.port) {
      const ownerPid = this.scanner.pidForPort(service.port);
      const treePids = new Set(this.scanner.treePids(rt.pid));
      if (ownerPid && treePids.has(ownerPid)) {
        rt.status = 'running';
        rt.phase = 'ready';
      } else if (ownerPid) {
        rt.phase = 'waiting-port';
        if (rt.conflictPid !== ownerPid) {
          rt.conflictPid = ownerPid;
          this._emitLog(service.id, this._logBuffer(service.id).pushSystem(`⚠ port ${service.port} is occupied by pid ${ownerPid}`));
        }
      } else {
        rt.phase = 'waiting-port';
      }
      this._checkStartTimeout(service, rt);
      return;
    }

    // ยังไม่รู้ port — หา listening port ที่ owner อยู่ใน process tree ของเรา
    const treePids = new Set(this.scanner.treePids(rt.pid));
    const owned = this.scanner.ports.find((p) => treePids.has(p.pid));
    if (owned) {
      // เจอแล้ว! จำ port ไว้ (persist) แล้ว promote
      service.port = owned.port;
      saveServices(this.services);
      this.emit('services');
      rt.status = 'running';
      rt.phase = 'ready';
      this._emitLog(service.id, this._logBuffer(service.id).pushSystem(`🔌 detected port ${owned.port}`));
    } else {
      rt.phase = 'waiting-port';
      // service ที่ไม่มี web port (เช่น worker/bot) จะไม่มีวันเจอ — หลัง 8 วิ ถือว่า running เลย
      if (Date.now() - rt.startedAt > 8000) {
        rt.status = 'running';
        rt.phase = 'ready';
      }
    }
  }

  _checkStartTimeout(service, rt) {
    if (rt.status !== 'starting' || rt.timeoutRequested) return;
    if (Date.now() - rt.startedAt <= START_TIMEOUT_MS) return;
    rt.timeoutRequested = true;
    rt.startTimedOut = true;
    rt.stopping = true;
    this._emitLog(service.id, this._logBuffer(service.id).pushSystem(`💥 startup timeout after ${Math.round(START_TIMEOUT_MS / 1000)}s`));
    killTree(rt.pid)
      .catch(() => forceKillTree(rt.pid).catch(() => {}))
      .then(() => this._emitStatus(service.id));
  }

  _emitStatus(id, onlyIfChanged = false) {
    const state = this.statusOf(id);
    // dedup ด้วย status + phase + port (external ที่ port เพิ่งขึ้นต้อง broadcast แม้ status เดิม)
    const key = `${state.status}:${state.phase ?? ''}:${state.port ?? ''}`;
    if (onlyIfChanged && this.lastStatus.get(id) === key) return;
    this.lastStatus.set(id, key);
    this.emit('status', { id, ...state });
  }

  _emitLog(id, entry) {
    this.emit('log', { id, ...entry });
  }
}

function killTree(pid) {
  return new Promise((resolve, reject) => treeKill(pid, 'SIGTERM', (err) => (err ? reject(err) : resolve())));
}

function forceKillTree(pid) {
  return new Promise((resolve, reject) => {
    execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, (err) => (err ? reject(err) : resolve()));
  });
}

function waitForExit(child, timeoutMs) {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve(true);
      return;
    }
    let settled = false;
    const onExit = () => finish(true);
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off('exit', onExit);
      resolve(value);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    child.once('exit', onExit);
  });
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}
