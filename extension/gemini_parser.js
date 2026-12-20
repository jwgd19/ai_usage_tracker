const MONTH_MAP = {
  jan: 0, january: 0,
  feb: 1, february: 1,
  mar: 2, march: 2,
  apr: 3, april: 3,
  may: 4,
  jun: 5, june: 5,
  jul: 6, july: 6,
  aug: 7, august: 7,
  sep: 8, sept: 8, september: 8,
  oct: 9, october: 9,
  nov: 10, november: 10,
  dec: 11, december: 11,
};

const PROMPT_ALLOW_PATTERNS = [
  /^prompted\b/i,
  /^talked with gemini\b/i,
  /^spoke (?:to|with) gemini\b/i,
  /^asked gemini\b/i,
  /^used gemini live\b/i,
  /^提示了/,
  /^向\s*gemini\s*提问/i,
];

const NON_TURN_DENY_PATTERNS = [
  /^cleared previous feedback\b/i,
  /^gave (?:positive |negative )?feedback\b/i,
  /^(?:liked|disliked|reported|deleted|removed|exported|shared|pinned|unpinned|renamed|archived)\b/i,
  /^(?:created|updated|edited|deleted) (?:a )?gem\b/i,
  /^feedback\b/i,
  /^已清除先前的反馈/,
  /^提供了反馈/,
];

export function classifyGeminiActivityText(rawText) {
  const text = String(rawText || '').replace(/\s+/g, ' ').trim();
  if (!text) return 'skip';

  for (const re of NON_TURN_DENY_PATTERNS) {
    if (re.test(text)) return 'skip';
  }
  for (const re of PROMPT_ALLOW_PATTERNS) {
    if (re.test(text)) return 'turn';
  }
  return 'skip';
}

function parseDateParts(headerText, nowDate = new Date()) {
  const s = String(headerText || '').replace(/\s+/g, ' ').trim();
  if (!s) return null;

  const lower = s.toLowerCase();
  if (lower === 'today' || s === '今天') {
    return {
      year: nowDate.getFullYear(),
      month: nowDate.getMonth(),
      day: nowDate.getDate(),
    };
  }
  if (lower === 'yesterday' || s === '昨天') {
    const d = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate() - 1);
    return { year: d.getFullYear(), month: d.getMonth(), day: d.getDate() };
  }

  // ISO format: 2026-12-18
  const isoMatch = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
  if (isoMatch) {
    return {
      year: Number(isoMatch[1]),
      month: Number(isoMatch[2]) - 1,
      day: Number(isoMatch[3]),
    };
  }

  // English month day[, year]: "Dec 18, 2026" or "December 18" or "Fri, Dec 18"
  const mdy = s.match(/^(?:[A-Za-z]+,\s*)?([A-Za-z]+)\s+(\d{1,2})(?:,\s*(\d{4}))?$/);
  if (mdy) {
    const month = MONTH_MAP[mdy[1].toLowerCase()];
    if (month !== undefined) {
      const day = Number(mdy[2]);
      let year = mdy[3] ? Number(mdy[3]) : nowDate.getFullYear();
      // Handle year rollover (e.g., reading "Dec 28" during early January)
      if (!mdy[3]) {
        const candidate = new Date(year, month, day);
        if (candidate.getTime() - nowDate.getTime() > 2 * 86_400_000) {
          year -= 1;
        }
      }
      return { year, month, day };
    }
  }

  // Day Month [Year]: "18 Dec 2026"
  const dmy = s.match(/^(\d{1,2})\s+([A-Za-z]+)(?:\s+(\d{4}))?$/);
  if (dmy) {
    const month = MONTH_MAP[dmy[2].toLowerCase()];
    if (month !== undefined) {
      const day = Number(dmy[1]);
      let year = dmy[3] ? Number(dmy[3]) : nowDate.getFullYear();
      if (!dmy[3]) {
        const candidate = new Date(year, month, day);
        if (candidate.getTime() - nowDate.getTime() > 2 * 86_400_000) {
          year -= 1;
        }
      }
      return { year, month, day };
    }
  }

  return null;
}

export function parseActivityDateHeader(header, now = new Date()) {
  const parts = parseDateParts(header, now);
  if (!parts) return null;
  const { year, month, day } = parts;
  const dt = new Date(year, month, day);
  return dt.getFullYear() === year && dt.getMonth() === month && dt.getDate() === day ? parts : null;
}

export function parseActivityTime(timeText) {
  const s = String(timeText || '').replace(/\s+/g, ' ').trim();
  if (!s) return null;

  // 12-hour format: "9:42 PM", "11:05:12 AM"
  const m12 = s.match(/\b(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)\b/i);
  if (m12) {
    let hours = Number(m12[1]);
    const minutes = Number(m12[2]);
    const seconds = m12[3] ? Number(m12[3]) : 0;
    if (hours < 1 || hours > 12 || minutes > 59 || seconds > 59) return null;
    const mer = m12[4].toUpperCase();
    if (hours === 12) hours = mer === 'AM' ? 0 : 12;
    else if (mer === 'PM') hours += 12;
    return { hours, minutes, seconds };
  }

  // 24-hour format: "21:42" or "09:05:10"
  const m24 = s.match(/\b([01]?\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?\b/);
  if (m24) {
    return {
      hours: Number(m24[1]),
      minutes: Number(m24[2]),
      seconds: m24[3] ? Number(m24[3]) : 0,
    };
  }

  return null;
}

export function resolveCardTimestampMs(dateHeader, timeText, nowMs = Date.now()) {
  const nowDate = new Date(nowMs);
  let dateParts = parseActivityDateHeader(dateHeader, nowDate);

  // Sometimes My Activity puts "Today • 9:42 PM" or "Yesterday • 9:42 PM" or "Dec 18 • 9:42 PM" inside timeText
  if (!dateParts && timeText) {
    const beforeBullet = String(timeText).split(/[•·]/)[0]?.trim();
    if (beforeBullet) {
      dateParts = parseActivityDateHeader(beforeBullet, nowDate);
    }
  }
  if (!dateParts) return null;

  const timeParts = parseActivityTime(timeText);
  if (!timeParts) return null;
  const dt = new Date(
    dateParts.year,
    dateParts.month,
    dateParts.day,
    timeParts.hours,
    timeParts.minutes,
    timeParts.seconds,
    0,
  );
  const ms = dt.getTime();
  return Number.isFinite(ms) ? ms : null;
}

export function parseGeminiActivityCards(cards, { cutoffMs = 0, nowMs = Date.now() } = {}) {
  const turns = [];
  let skippedNonTurns = 0;
  let oldestMsSeen = null;
  let invalid = 0;
  const occurrences = new Map();

  for (const card of cards) {
    const kind = classifyGeminiActivityText(card.cardText);
    const tsMs = resolveCardTimestampMs(card.dateHeader, card.timeText, nowMs);

    if (tsMs !== null && tsMs <= nowMs && (oldestMsSeen === null || tsMs < oldestMsSeen)) {
      oldestMsSeen = tsMs;
    }

    if (kind !== 'turn') {
      skippedNonTurns += 1;
      continue;
    }
    if (tsMs === null || tsMs > nowMs) { invalid++; continue; }
    if (cutoffMs && tsMs < cutoffMs) continue;

    // Build an in-memory fingerprint for SHA-256 hashing (caller hashes & discards immediately)
    const minuteBucket = Math.floor(tsMs / 60_000);
    const normalizedSnippet = String(card.cardText || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 96);

    // Keep the original ID for the first match so V2 imports stay idempotent.
    const base = `gemini_web:${minuteBucket}:${normalizedSnippet}`;
    const occurrence = occurrences.get(base) ?? 0;
    occurrences.set(base, occurrence + 1);
    turns.push({ at: tsMs, fingerprint: occurrence ? base + '#' + occurrence : base });
  }

  return { turns, skippedNonTurns, oldestMsSeen, invalid };
}
