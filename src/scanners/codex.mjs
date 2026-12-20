import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { createStatements, runInTransaction } from '../db.mjs';
import {
  nonNegInt,
  normalizeRelPath,
  parseTimestampMs,
  readIncrementalJsonl,
  sha256Hex,
  shortHash,
} from './common.mjs';

const SOURCE = 'gpt_codex';
const PROVIDER = 'gpt';

function walkCodexFiles(rootDir, currentDir = rootDir, out = []) {
  if (!fs.existsSync(currentDir)) return out;
  let entries;
  try {
    entries = fs.readdirSync(currentDir, { withFileTypes: true });
  } catch {
    return out;
  }

  for (const ent of entries) {
    const fullPath = path.join(currentDir, ent.name);
    if (ent.isDirectory()) {
      walkCodexFiles(rootDir, fullPath, out);
    } else if (ent.isFile() && (ent.name.endsWith('.jsonl') || ent.name.endsWith('.jsonl.zst'))) {
      out.push({
        fullPath,
        relPath: normalizeRelPath(path.relative(rootDir, fullPath)),
        isZst: ent.name.endsWith('.jsonl.zst'),
      });
    }
  }
  return out;
}

function defaultState(fileHash) {
  return {
    lineCount: 0,
    isSubagent: false,
    model: null,
    sessionHash: fileHash.slice(0, 24),
    prevTotal: null,
  };
}

function parseSavedState(rawState, fileHash) {
  if (!rawState) return defaultState(fileHash);
  try {
    const parsed = JSON.parse(rawState);
    return {
      lineCount: nonNegInt(parsed.lineCount),
      isSubagent: Boolean(parsed.isSubagent),
      model: typeof parsed.model === 'string' ? parsed.model : null,
      sessionHash: typeof parsed.sessionHash === 'string' ? parsed.sessionHash : fileHash.slice(0, 24),
      prevTotal: parsed.prevTotal && typeof parsed.prevTotal === 'object' ? parsed.prevTotal : null,
    };
  } catch {
    return defaultState(fileHash);
  }
}

function extractTokenDelta(info, state) {
  const total = info?.total_token_usage;
  const last = info?.last_token_usage;

  if (total && typeof total === 'object') {
    const cur = {
      input_tokens: nonNegInt(total.input_tokens),
      cached_input_tokens: nonNegInt(total.cached_input_tokens),
      output_tokens: nonNegInt(total.output_tokens),
      reasoning_output_tokens: nonNegInt(total.reasoning_output_tokens),
    };

    let delta;
    if (
      state.prevTotal &&
      cur.input_tokens >= state.prevTotal.input_tokens &&
      cur.output_tokens >= state.prevTotal.output_tokens
    ) {
      delta = {
        input_tokens: cur.input_tokens - state.prevTotal.input_tokens,
        cached_input_tokens: Math.max(0, cur.cached_input_tokens - nonNegInt(state.prevTotal.cached_input_tokens)),
        output_tokens: cur.output_tokens - state.prevTotal.output_tokens,
        reasoning_output_tokens: Math.max(
          0,
          cur.reasoning_output_tokens - nonNegInt(state.prevTotal.reasoning_output_tokens),
        ),
      };
    } else if (last && typeof last === 'object') {
      // First event in file or counter reset after compaction: trust last_token_usage
      delta = {
        input_tokens: nonNegInt(last.input_tokens),
        cached_input_tokens: nonNegInt(last.cached_input_tokens),
        output_tokens: nonNegInt(last.output_tokens),
        reasoning_output_tokens: nonNegInt(last.reasoning_output_tokens),
      };
    } else {
      delta = cur;
    }

    state.prevTotal = cur;
    return delta;
  }

  if (last && typeof last === 'object') {
    return {
      input_tokens: nonNegInt(last.input_tokens),
      cached_input_tokens: nonNegInt(last.cached_input_tokens),
      output_tokens: nonNegInt(last.output_tokens),
      reasoning_output_tokens: nonNegInt(last.reasoning_output_tokens),
    };
  }

  return null;
}

function processRecords(records, fileHash, state, stmts) {
  let turnsAdded = 0;
  let tokenRowsAdded = 0;

  for (const obj of records) {
    state.lineCount += 1;
    const lineIdx = state.lineCount;
    if (!obj || typeof obj !== 'object') continue;

    const payload = obj.payload;

    if (obj.type === 'session_meta' && payload && typeof payload === 'object') {
      const rawSessionId = payload.session_id || payload.id;
      if (typeof rawSessionId === 'string' && rawSessionId) {
        state.sessionHash = shortHash(`session:${SOURCE}:${rawSessionId}`, 24);
      }
      const isSubagent =
        (typeof payload.thread_source === 'string' && payload.thread_source !== 'user') ||
        Boolean(payload.source && typeof payload.source === 'object' && payload.source.subagent);
      if (isSubagent) {
        state.isSubagent = true;
      }
      continue;
    }

    if (obj.type === 'turn_context' && typeof payload?.model === 'string' && payload.model) {
      state.model = payload.model;
      continue;
    }

    if (obj.type === 'world_state' && typeof payload?.state?.model === 'string' && payload.state.model) {
      state.model = payload.state.model;
      continue;
    }

    if (obj.type !== 'event_msg' || !payload || typeof payload !== 'object') {
      continue;
    }

    if (payload.type === 'thread_settings_applied') {
      const m = payload.thread_settings?.model;
      if (typeof m === 'string' && m) {
        state.model = m;
      }
      continue;
    }

    // User-initiated turns (exclude subagent threads)
    if (!state.isSubagent) {
      if (payload.type === 'item_completed' && payload.item?.type === 'UserMessage') {
        const at =
          parseTimestampMs(payload.started_at_ms) ??
          parseTimestampMs(payload.completed_at_ms) ??
          parseTimestampMs(obj.timestamp);
        if (at !== null) {
          const itemKey = typeof payload.item.id === 'string' && payload.item.id
            ? `item:${payload.item.id}`
            : `line:${lineIdx}`;
          const turnId = shortHash(`${SOURCE}:${fileHash}:turn:${itemKey}`, 32);
          const info = stmts.insertTurn.run(turnId, at, PROVIDER, SOURCE, state.sessionHash, state.model);
          turnsAdded += Number(info.changes ?? 0);
        }
        continue;
      }

      // Legacy Codex CLI format support
      if (payload.type === 'user_message') {
        const at = parseTimestampMs(obj.timestamp);
        if (at !== null) {
          const turnId = shortHash(`${SOURCE}:${fileHash}:turn:legacy:${lineIdx}`, 32);
          const info = stmts.insertTurn.run(turnId, at, PROVIDER, SOURCE, state.sessionHash, state.model);
          turnsAdded += Number(info.changes ?? 0);
        }
        continue;
      }
    }

    // Token usage (counted for both user threads and subagent threads)
    if (payload.type === 'token_count' && payload.info) {
      const delta = extractTokenDelta(payload.info, state);
      if (!delta) continue;
      if (delta.input_tokens === 0 && delta.output_tokens === 0) continue;

      const at = parseTimestampMs(obj.timestamp);
      if (at === null) continue;

      const inputCached = Math.min(delta.input_tokens, delta.cached_input_tokens);
      const inputUncached = Math.max(0, delta.input_tokens - inputCached);
      const output = delta.output_tokens;
      const reasoning = Math.min(output, delta.reasoning_output_tokens);

      const tokKey = obj.ordinal != null ? `ord:${obj.ordinal}` : `line:${lineIdx}`;
      const rowId = shortHash(`${SOURCE}:${fileHash}:tok:${tokKey}`, 32);
      const info = stmts.insertTokenUsage.run(
        rowId,
        at,
        PROVIDER,
        SOURCE,
        state.model,
        inputUncached,
        inputCached,
        output,
        reasoning,
      );
      tokenRowsAdded += Number(info.changes ?? 0);
    }
  }

  return { turnsAdded, tokenRowsAdded };
}

export function scanCodexSessions(db, sessionsDir) {
  const result = {
    source: SOURCE,
    available: fs.existsSync(sessionsDir),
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

  const files = walkCodexFiles(sessionsDir).sort((a, b) => a.relPath.localeCompare(b.relPath));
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

    if (file.isZst) {
      if (cursor && cursor.mtime === mtime && cursor.file_size === fileSize) {
        result.filesSkipped += 1;
        continue;
      }

      let records = [];
      try {
        const compressed = fs.readFileSync(file.fullPath);
        const text = zlib.zstdDecompressSync(compressed).toString('utf8');
        for (const line of text.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            records.push(JSON.parse(trimmed));
          } catch {}
        }
      } catch {
        result.errors += 1;
        continue;
      }

      const state = defaultState(fileHash);
      const added = runInTransaction(db, () => {
        const counts = processRecords(records, fileHash, state, stmts);
        stmts.upsertCursor.run(fileHash, SOURCE, fileSize, mtime, fileSize, JSON.stringify(state));
        return counts;
      });

      result.filesScanned += 1;
      result.turnsAdded += added.turnsAdded;
      result.tokenRowsAdded += added.tokenRowsAdded;
      continue;
    }

    // Plain .jsonl file: incremental read from saved offset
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
      ? defaultState(fileHash)
      : parseSavedState(cursor?.state, fileHash);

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
