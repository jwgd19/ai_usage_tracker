import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const PROJECT_ROOT = path.resolve(__dirname, '..');

export function resolveConfig(overrides = {}) {
  const homeDir = overrides.homeDir ?? os.homedir();
  const rootDir = overrides.rootDir ?? PROJECT_ROOT;

  return {
    rootDir,
    dbPath:
      overrides.dbPath ??
      process.env.AI_USAGE_DB_PATH ??
      path.join(rootDir, 'usage.sqlite'),
    exportsDir:
      overrides.exportsDir ??
      process.env.AI_USAGE_EXPORTS_DIR ??
      path.join(rootDir, 'exports'),
    codexSessionsDir:
      overrides.codexSessionsDir ??
      process.env.AI_USAGE_CODEX_DIR ??
      path.join(homeDir, '.codex', 'sessions'),
    antigravityBrainDir:
      overrides.antigravityBrainDir ??
      process.env.AI_USAGE_ANTIGRAVITY_DIR ??
      path.join(homeDir, '.gemini', 'antigravity', 'brain'),
    bridgeHost: '127.0.0.1',
    bridgePort: Number(overrides.bridgePort ?? process.env.AI_USAGE_BRIDGE_PORT ?? 47831),
    tokenPath:
      overrides.tokenPath ??
      process.env.AI_USAGE_TOKEN_PATH ??
      path.join(rootDir, 'bridge.token'),
    pidPath:
      overrides.pidPath ??
      process.env.AI_USAGE_PID_PATH ??
      path.join(rootDir, 'bridge.pid'),
  };
}
