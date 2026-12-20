import { scanCodexSessions } from './codex.mjs';
import { scanAntigravityLogs } from './antigravity.mjs';

export function scanAllLocalLogs(db, config) {
  const codex = scanCodexSessions(db, config.codexSessionsDir);
  const antigravity = scanAntigravityLogs(db, config.antigravityBrainDir);

  return {
    scannedAt: Date.now(),
    codex,
    antigravity,
    totalTurnsAdded: codex.turnsAdded + antigravity.turnsAdded,
    totalTokenRowsAdded: codex.tokenRowsAdded + antigravity.tokenRowsAdded,
  };
}
