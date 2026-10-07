import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dataDir = process.env.LOCALDECK_DATA_DIR
  ? path.resolve(process.env.LOCALDECK_DATA_DIR)
  : path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data');
const filePath = path.join(dataDir, 'services.json');
const SERVICE_KEYS = ['id', 'name', 'type', 'group', 'cwd', 'command', 'port', 'env', 'openOnReady', 'pinned', 'dependsOn'];

function persistableService(service) {
  const result = {};
  for (const key of SERVICE_KEYS) {
    if (key in service) result[key] = service[key];
  }
  result.env = service.env && typeof service.env === 'object' && !Array.isArray(service.env)
    ? Object.fromEntries(Object.entries(service.env).filter(([, value]) => typeof value === 'string'))
    : {};
  result.dependsOn = Array.isArray(service.dependsOn) ? [...new Set(service.dependsOn.filter((id) => typeof id === 'string'))] : [];
  return result;
}

export function loadServices() {
  if (!fs.existsSync(filePath)) return [];
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!Array.isArray(raw.services)) throw new Error('services.json must contain a services array');
    return raw.services.filter((service) => service && typeof service === 'object').map(persistableService);
  } catch (err) {
    console.error(`[store] cannot load ${filePath}: ${err.message}`);
    throw err;
  }
}

export function saveServices(services) {
  fs.mkdirSync(dataDir, { recursive: true });
  const tempPath = `${filePath}.${process.pid}.tmp`;
  const backupPath = `${filePath}.bak`;
  const payload = JSON.stringify({ services: services.map(persistableService) }, null, 2) + '\n';
  fs.writeFileSync(tempPath, payload, 'utf8');
  if (fs.existsSync(filePath)) fs.copyFileSync(filePath, backupPath);
  try {
    fs.renameSync(tempPath, filePath);
  } catch {
    // Windows can reject rename-over-existing depending on file locks; retain a safe fallback.
    fs.copyFileSync(tempPath, filePath);
    fs.rmSync(tempPath, { force: true });
  }
}
