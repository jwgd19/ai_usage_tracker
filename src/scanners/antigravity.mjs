import fs from 'node:fs';
import path from 'node:path';
import { createStatements, runInTransaction } from '../db.mjs';
import {
  nonNegInt,
  normalizeRelPath,
  parseTimestampMs,
  readIncrementalJsonl,
  sha256Hex,
  shortHash,
} from './common.mjs';

const SOURCE = 'gemini_antigravity';
const PROVIDER = 'gemini';

function findTranscriptFiles(brainDir) {
  if (!fs.existsSync(brainDir)) return [];
  let entries;
  try {
    entries = fs.readdirSync(brainDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const out = [];
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const fullPath = path.join(brainDir, ent.name, '.system_generated', 'logs', 'transcript.jsonl');
    if (fs.existsSync(fullPath)) {
      out.push({
        fullPath,
        convId: ent.name,
        relPath: normalizeRelPath(path.relative(brainDir, fullPath)),
      });
    }
  }
  return out.sort((a, b) => a.relPath.localeCompare(b.relPath));
}

function defaultState(convId) {
  return {
    lineCount: 0,
    sessionHash: shortHash(`session:${SOURCE}:${convId}`, 24),
  };
}

function parseSavedState(rawState, convId) {
  if (!rawState) return defaultState(convId);
  try {
    const parsed = JSON.parse(rawState);
    return {
      lineCount: nonNegInt(parsed.lineCount),
      sessionHash:
        typeof parsed.sessionHash === 'string'
          ? parsed.sessionHash
          : shortHash(`session:${SOURCE}:${convId}`, 24),
    };
  } catch {
    return defaultState(convId);
  }
}

function processRecords(records, fileHash, state, stmts) {
  let turnsAdded = 0;
  let tokenRowsAdded = 0;

  for (const obj of records) {
    state.lineCount += 1;
    const lineIdx = state.lineCount;
    if (!obj || typeof obj !== 'object') continue;

    if (obj.type === 'USER_INPUT' && obj.source === 'USER_EXPLICIT') {
      const at = parseTimestampMs(obj.created_at);
      if (at === null) continue;
      const key = obj.step_index != null ? `step:${obj.step_index}` : `line:${lineIdx}`;
      const turnId = shortHash(`${SOURCE}:${fileHash}:turn:${key}`, 32);
      const info = stmts.insertTurn.run(turnId, at, PROVIDER, SOURCE, state.sessionHash, null);
      turnsAdded += Number(info.changes ?? 0);
      continue;
    }

    if (obj.type === 'PLANNER_RESPONSE') {
      const inputUncached = nonNegInt(obj.input_tokens);
      const inputCached = nonNegInt(obj.cache_read_tokens);
      const output = nonNegInt(obj.output_tokens);
      if (inputUncached === 0 && inputCached === 0 && output === 0) continue;

      const at = parseTimestampMs(obj.created_at);
      if (at === null) continue;

      const model = typeof obj.model === 'string' && obj.model ? obj.model : null;
      const key = obj.step_index != null ? `step:${obj.step_index}` : `line:${lineIdx}`;
      const rowId = shortHash(`${SOURCE}:${fileHash}:tok:${key}`, 32);
      const info = stmts.insertTokenUsage.run(
        rowId,
        at,
        PROVIDER,
        SOURCE,
        model,
        inputUncached,
        inputCached,
        output,
        null,
      );
      tokenRowsAdded += Number(info.changes ?? 0);
    }
  }

  return { turnsAdded, tokenRowsAdded };
}

export function scanAntigravityLogs(db, brainDir) {
  const result = {
    source: SOURCE,
    available: fs.existsSync(brainDir),
    filesFound: 0,
    filesScanned: 0,
    filesSkipped: 0,
    turnsAdded: 0,
    tokenRowsAdded: 0,
    errors: 0,
  };

  if (!result.available) {
    return result;
  }

  const files = findTranscriptFiles(brainDir);
  result.filesFound = files.length;

  const stmts = createStatements(db);

  for (const file of files) {
    const fileHash = sha256Hex(`file:${SOURCE}:${file.relPath}`);
    const cursor = stmts.getCursor.get(fileHash);

    let stat;
    try {
      stat = fs.statSync(file.fullPath);
    } catch {
      result.errors += 1;
      continue;
    }

    const mtime = Math.trunc(stat.mtimeMs);
    const fileSize = stat.size;

    if (cursor && cursor.offset === fileSize && cursor.mtime === mtime && cursor.file_size === fileSize) {
      result.filesSkipped += 1;
      continue;
    }

    let readResult;
    try {
      readResult = readIncrementalJsonl(file.fullPath, cursor ? cursor.offset : 0);
    } catch {
      result.errors += 1;
      continue;
    }

    if (!readResult.changed) {
      result.filesSkipped += 1;
      continue;
    }

    const state = readResult.reset
      ? defaultState(file.convId)
      : parseSavedState(cursor?.state, file.convId);

    const added = runInTransaction(db, () => {
      const counts = processRecords(readResult.records, fileHash, state, stmts);
      stmts.upsertCursor.run(
        fileHash,
        SOURCE,
        readResult.nextOffset,
        readResult.mtime,
        readResult.fileSize,
        JSON.stringify(state),
      );
      return counts;
    });

    result.filesScanned += 1;
    result.turnsAdded += added.turnsAdded;
    result.tokenRowsAdded += added.tokenRowsAdded;
  }

  return result;
}
