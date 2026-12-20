import crypto from 'node:crypto';
import fs from 'node:fs';

export function sha256Hex(input) {
  return crypto.createHash('sha256').update(String(input)).digest('hex');
}

export function shortHash(input, length = 24) {
  return sha256Hex(input).slice(0, length);
}

export function normalizeRelPath(relPath) {
  return relPath.replace(/\\/g, '/').toLowerCase();
}

export function parseTimestampMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    // Handle seconds vs milliseconds
    return value > 1e11 ? Math.trunc(value) : Math.trunc(value * 1000);
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return null;
}

export function nonNegInt(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.trunc(n);
}

/**
 * Incrementally reads newly appended bytes from a JSONL file starting at `offset`.
 * Handles incomplete trailing lines safely: only advances past a trailing line
 * without `\n` if it parses as valid JSON; otherwise leaves it for the next scan.
 */
export function readIncrementalJsonl(filePath, startOffset) {
  const stat = fs.statSync(filePath);
  const fileSize = stat.size;
  const mtime = Math.trunc(stat.mtimeMs);

  let effectiveOffset = startOffset;
  let reset = false;
  if (fileSize < effectiveOffset) {
    effectiveOffset = 0;
    reset = true;
  }

  if (fileSize === effectiveOffset) {
    return {
      records: [],
      nextOffset: effectiveOffset,
      fileSize,
      mtime,
      reset,
      changed: false,
    };
  }

  const length = fileSize - effectiveOffset;
  const buffer = Buffer.allocUnsafe(length);
  const fd = fs.openSync(filePath, 'r');
  let bytesRead = 0;
  try {
    bytesRead = fs.readSync(fd, buffer, 0, length, effectiveOffset);
  } finally {
    fs.closeSync(fd);
  }

  const slice = bytesRead < length ? buffer.subarray(0, bytesRead) : buffer;
  const lastNewline = slice.lastIndexOf(0x0a); // '\n'

  let completePart;
  let trailingPart;
  let nextOffset;

  if (lastNewline === -1) {
    completePart = Buffer.alloc(0);
    trailingPart = slice;
    nextOffset = effectiveOffset;
  } else {
    completePart = slice.subarray(0, lastNewline + 1);
    trailingPart = slice.subarray(lastNewline + 1);
    nextOffset = effectiveOffset + lastNewline + 1;
  }

  const records = [];
  if (completePart.length > 0) {
    const text = completePart.toString('utf8');
    const lines = text.split(/\r?\n/);
    // Drop the trailing empty element produced by ending '\n'
    if (lines.length > 0 && lines[lines.length - 1] === '') {
      lines.pop();
    }
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        records.push(JSON.parse(trimmed));
      } catch {
        // Ignore malformed complete lines rather than failing the whole file
      }
    }
  }

  if (trailingPart.length > 0) {
    const trimmed = trailingPart.toString('utf8').trim();
    if (trimmed) {
      try {
        records.push(JSON.parse(trimmed));
        nextOffset = effectiveOffset + slice.length;
      } catch {
        // Likely an incomplete line being written right now; keep nextOffset before it
      }
    } else {
      nextOffset = effectiveOffset + slice.length;
    }
  }

  return {
    records,
    nextOffset,
    fileSize,
    mtime,
    reset,
    changed: true,
  };
}
