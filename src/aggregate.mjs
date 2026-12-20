export const RANGE_OPTIONS = ['7d', '30d', '90d', 'all'];
export const BUCKET_OPTIONS = ['1h', '6h', '1d', '1w'];

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

export function floorToLocalBucket(ms, bucketKey) {
  const d = new Date(ms);
  if (bucketKey === '1h') {
    return ms - d.getMinutes() * 60000 - d.getSeconds() * 1000 - d.getMilliseconds();
  }
  if (bucketKey === '6h') {
    const h = Math.floor(d.getHours() / 6) * 6;
    d.setHours(h, 0, 0, 0);
    return d.getTime();
  }
  if (bucketKey === '1d') {
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  }
  if (bucketKey === '1w') {
    d.setHours(0, 0, 0, 0);
    // Align to Monday 00:00 local time
    const day = d.getDay(); // 0 = Sun, 1 = Mon, ...
    const diff = day === 0 ? -6 : 1 - day;
    d.setDate(d.getDate() + diff);
    return d.getTime();
  }
  throw new Error(`Unsupported bucket key: ${bucketKey}`);
}

export function stepLocalBucket(bucketStartMs, bucketKey) {
  const d = new Date(bucketStartMs);
  if (bucketKey === '1h') {
    return bucketStartMs + HOUR_MS;
  }
  if (bucketKey === '6h') {
    d.setHours(d.getHours() + 6);
    return d.getTime();
  }
  if (bucketKey === '1d') {
    d.setDate(d.getDate() + 1);
    return d.getTime();
  }
  if (bucketKey === '1w') {
    d.setDate(d.getDate() + 7);
    return d.getTime();
  }
  throw new Error(`Unsupported bucket key: ${bucketKey}`);
}

export function getRangeBounds(rangeKey, nowMs, minDataMs, maxDataMs) {
  const endMs = nowMs;
  if (rangeKey === '7d') return { startMs: endMs - 7 * DAY_MS, endMs };
  if (rangeKey === '30d') return { startMs: endMs - 30 * DAY_MS, endMs };
  if (rangeKey === '90d') return { startMs: endMs - 90 * DAY_MS, endMs };
  if (rangeKey === 'all') {
    const startMs = minDataMs != null ? minDataMs : endMs - 30 * DAY_MS;
    return { startMs, endMs };
  }
  throw new Error(`Unsupported range key: ${rangeKey}`);
}

function emptyHourlyTuple(hourStartMs) {
  // [0:hourMs, 1:codexTurns, 2:gptWebTurns, 3:agyTurns, 4:gemWebTurns,
  //  5:codexUncached, 6:codexCached, 7:codexOutput, 8:codexReasoning,
  //  9:agyUncached, 10:agyCached, 11:agyOutput,
  //  12:gptWebHb, 13:gemWebHb]
  return [hourStartMs, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
}

export function extractHourlyDataset(db, { nowMs = Date.now() } = {}) {
  const hourlyMap = new Map();

  // Split just the three boundary hours so a rolling range can be exact
  // without embedding individual timestamps in the offline report.
  const cuts = [7, 30, 90].map(days => nowMs - days * DAY_MS);
  const getTuple = (ms) => {
    let hourMs = floorToLocalBucket(ms, '1h');
    for (const cut of cuts) if (ms >= cut && hourMs < cut) hourMs = cut;
    let t = hourlyMap.get(hourMs);
    if (!t) {
      t = emptyHourlyTuple(hourMs);
      hourlyMap.set(hourMs, t);
    }
    return t;
  };

  let minAt = null;
  let maxAt = null;
  const trackTime = (at) => {
    if (minAt === null || at < minAt) minAt = at;
    if (maxAt === null || at > maxAt) maxAt = at;
  };

  let webConnected = { gpt_web: false, gemini_web: false };
  const sourceCounts = {
    gpt_codex: { turns: 0, tokenRows: 0 },
    gpt_web: { turns: 0, heartbeats: 0 },
    gemini_antigravity: { turns: 0, tokenRows: 0 },
    gemini_web: { turns: 0, heartbeats: 0 },
  };

  const turnRows = db.prepare('SELECT at, source FROM turns ORDER BY at ASC').all();
  for (const row of turnRows) {
    const at = Number(row.at);
    if (at > nowMs) continue;
    trackTime(at);
    const t = getTuple(at);
    if (row.source === 'gpt_codex') {
      t[1] += 1;
      sourceCounts.gpt_codex.turns += 1;
    } else if (row.source === 'gpt_web') {
      t[2] += 1;
      sourceCounts.gpt_web.turns += 1;
      webConnected.gpt_web = true;
    } else if (row.source === 'gemini_antigravity') {
      t[3] += 1;
      sourceCounts.gemini_antigravity.turns += 1;
    } else if (row.source === 'gemini_web') {
      t[4] += 1;
      sourceCounts.gemini_web.turns += 1;
      webConnected.gemini_web = true;
    }
  }

  const tokenRows = db
    .prepare(
      'SELECT at, source, model, input_uncached, input_cached, output, reasoning FROM token_usage ORDER BY at ASC',
    )
    .all();

  const modelMap = new Map();

  for (const row of tokenRows) {
    const at = Number(row.at);
    if (at > nowMs) continue;
    trackTime(at);
    const t = getTuple(at);
    const uncached = Number(row.input_uncached ?? 0);
    const cached = Number(row.input_cached ?? 0);
    const output = Number(row.output ?? 0);
    const reasoning = Number(row.reasoning ?? 0);

    if (row.source === 'gpt_codex') {
      t[5] += uncached;
      t[6] += cached;
      t[7] += output;
      t[8] += reasoning;
      sourceCounts.gpt_codex.tokenRows += 1;
    } else if (row.source === 'gemini_antigravity') {
      t[9] += uncached;
      t[10] += cached;
      t[11] += output;
      sourceCounts.gemini_antigravity.tokenRows += 1;
    }

    const modelKey = `${row.source}|${row.model || 'unknown'}`;
    let m = modelMap.get(modelKey);
    if (!m) {
      m = {
        source: row.source,
        provider: row.source === 'gpt_codex' ? 'gpt' : 'gemini',
        model: row.model || 'unknown',
        totalTokens: 0,
        noCacheTokens: 0,
        responses: 0,
      };
      modelMap.set(modelKey, m);
    }
    m.totalTokens += uncached + cached + output;
    m.noCacheTokens += uncached + output;
    m.responses += 1;
  }

  const hbRows = db.prepare('SELECT at, site FROM web_heartbeats ORDER BY at ASC').all();
  for (const row of hbRows) {
    const at = Number(row.at);
    if (at > nowMs) continue;
    trackTime(at);
    const t = getTuple(at);
    if (row.site === 'gpt_web') {
      t[12] += 1;
      sourceCounts.gpt_web.heartbeats += 1;
      webConnected.gpt_web = true;
    } else if (row.site === 'gemini_web') {
      t[13] += 1;
      sourceCounts.gemini_web.heartbeats += 1;
      webConnected.gemini_web = true;
    }
  }

  const webSync = {
    gpt_web: { lastSyncAt: null, lastStatus: null, totalRuns: 0, lastAdded: 0, lastSkipped: 0 },
    gemini_web: { lastSyncAt: null, lastStatus: null, totalRuns: 0, lastAdded: 0, lastSkipped: 0 },
  };
  const hasSyncTable = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sync_runs'")
    .get();
  if (hasSyncTable) {
    const syncRows = db
      .prepare(
        'SELECT * FROM sync_runs ORDER BY finished_at ASC, rowid ASC',
      )
      .all();
    for (const row of syncRows) {
      const target = webSync[row.source];
      if (!target) continue;
      target.totalRuns += 1;
      target.lastStatus = row.status;
      target.lastError = row.error_code;
      target.lastAttemptAt = Number(row.finished_at);
      if (row.status === 'ok') {
        target.verified = Boolean(row.coverage_checked);
        target.lastSyncAt = Number(row.finished_at);
        target.lastAdded = Number(row.turns_added ?? 0);
        target.lastSkipped = Number(row.skipped_non_turns ?? 0);
        webConnected[row.source] = true;
      }
    }
  }

  const hourly = Array.from(hourlyMap.values()).sort((a, b) => a[0] - b[0]);
  const models = Array.from(modelMap.values()).sort((a, b) => b.totalTokens - a.totalTokens);

  return {
    generatedAt: nowMs,
    minAt,
    maxAt,
    webConnected,
    webSync,
    sourceCounts,
    models,
    hourly,
  };
}

export function aggregateBuckets(dataset, { rangeKey = '30d', bucketKey = '1d', nowMs = dataset.generatedAt } = {}) {
  const { startMs, endMs } = getRangeBounds(rangeKey, nowMs, dataset.minAt, dataset.maxAt);
  const firstBucketStart = floorToLocalBucket(startMs, bucketKey);
  const lastBucketStart = floorToLocalBucket(endMs, bucketKey);

  const buckets = [];
  const indexByStart = new Map();

  let cursor = firstBucketStart;
  while (cursor <= lastBucketStart) {
    const next = stepLocalBucket(cursor, bucketKey);
    const bucket = {
      startMs: cursor,
      endMs: next,
      turns: {
        gpt_codex: 0,
        gpt_web: 0,
        gemini_antigravity: 0,
        gemini_web: 0,
        gpt_total: 0,
        gemini_total: 0,
      },
      tokens: {
        gpt_codex: { total: 0, noCache: 0, uncached: 0, cached: 0, output: 0, reasoning: 0 },
        gemini_antigravity: { total: 0, noCache: 0, uncached: 0, cached: 0, output: 0 },
      },
      heartbeats: {
        gpt_web: 0,
        gemini_web: 0,
      },
      coverage: {
        gpt_web: 'unknown',
        gemini_web: 'unknown',
      },
    };
    indexByStart.set(cursor, buckets.length);
    buckets.push(bucket);
    cursor = next;

  }

  const summary = {
    rangeStartMs: startMs,
    rangeEndMs: endMs,
    turns: {
      gpt_codex: 0,
      gpt_web: 0,
      gemini_antigravity: 0,
      gemini_web: 0,
      gpt_total: 0,
      gemini_total: 0,
      all_total: 0,
    },
    tokens: {
      gpt_codex: { total: 0, noCache: 0, uncached: 0, cached: 0, output: 0, reasoning: 0 },
      gemini_antigravity: { total: 0, noCache: 0, uncached: 0, cached: 0, output: 0 },
      all_total: 0,
      all_no_cache: 0,
    },
  };

  for (const row of dataset.hourly) {
    const hourMs = row[0];
    if ((rangeKey !== 'all' && hourMs < startMs) || hourMs > endMs) continue;
    const bStart = floorToLocalBucket(hourMs, bucketKey);
    const idx = indexByStart.get(bStart);
    if (idx === undefined) continue;
    const b = buckets[idx];

    b.turns.gpt_codex += row[1];
    b.turns.gpt_web += row[2];
    b.turns.gemini_antigravity += row[3];
    b.turns.gemini_web += row[4];

    b.tokens.gpt_codex.uncached += row[5];
    b.tokens.gpt_codex.cached += row[6];
    b.tokens.gpt_codex.output += row[7];
    b.tokens.gpt_codex.reasoning += row[8];

    b.tokens.gemini_antigravity.uncached += row[9];
    b.tokens.gemini_antigravity.cached += row[10];
    b.tokens.gemini_antigravity.output += row[11];

    b.heartbeats.gpt_web += row[12];
    b.heartbeats.gemini_web += row[13];
  }

  for (const b of buckets) {
    b.turns.gpt_total = b.turns.gpt_codex + b.turns.gpt_web;
    b.turns.gemini_total = b.turns.gemini_antigravity + b.turns.gemini_web;

    b.tokens.gpt_codex.total =
      b.tokens.gpt_codex.uncached + b.tokens.gpt_codex.cached + b.tokens.gpt_codex.output;
    b.tokens.gpt_codex.noCache = b.tokens.gpt_codex.uncached + b.tokens.gpt_codex.output;

    b.tokens.gemini_antigravity.total =
      b.tokens.gemini_antigravity.uncached +
      b.tokens.gemini_antigravity.cached +
      b.tokens.gemini_antigravity.output;
    b.tokens.gemini_antigravity.noCache =
      b.tokens.gemini_antigravity.uncached + b.tokens.gemini_antigravity.output;

    b.coverage.gpt_web =
      b.heartbeats.gpt_web > 0 || b.turns.gpt_web > 0 ? 'covered' : 'unknown';
    b.coverage.gemini_web =
      b.heartbeats.gemini_web > 0 || b.turns.gemini_web > 0 ? 'covered' : 'unknown';

    summary.turns.gpt_codex += b.turns.gpt_codex;
    summary.turns.gpt_web += b.turns.gpt_web;
    summary.turns.gemini_antigravity += b.turns.gemini_antigravity;
    summary.turns.gemini_web += b.turns.gemini_web;

    summary.tokens.gpt_codex.uncached += b.tokens.gpt_codex.uncached;
    summary.tokens.gpt_codex.cached += b.tokens.gpt_codex.cached;
    summary.tokens.gpt_codex.output += b.tokens.gpt_codex.output;
    summary.tokens.gpt_codex.reasoning += b.tokens.gpt_codex.reasoning;

    summary.tokens.gemini_antigravity.uncached += b.tokens.gemini_antigravity.uncached;
    summary.tokens.gemini_antigravity.cached += b.tokens.gemini_antigravity.cached;
    summary.tokens.gemini_antigravity.output += b.tokens.gemini_antigravity.output;
  }

  summary.turns.gpt_total = summary.turns.gpt_codex + summary.turns.gpt_web;
  summary.turns.gemini_total = summary.turns.gemini_antigravity + summary.turns.gemini_web;
  summary.turns.all_total = summary.turns.gpt_total + summary.turns.gemini_total;

  summary.tokens.gpt_codex.total =
    summary.tokens.gpt_codex.uncached +
    summary.tokens.gpt_codex.cached +
    summary.tokens.gpt_codex.output;
  summary.tokens.gpt_codex.noCache =
    summary.tokens.gpt_codex.uncached + summary.tokens.gpt_codex.output;

  summary.tokens.gemini_antigravity.total =
    summary.tokens.gemini_antigravity.uncached +
    summary.tokens.gemini_antigravity.cached +
    summary.tokens.gemini_antigravity.output;
  summary.tokens.gemini_antigravity.noCache =
    summary.tokens.gemini_antigravity.uncached + summary.tokens.gemini_antigravity.output;

  summary.tokens.all_total =
    summary.tokens.gpt_codex.total + summary.tokens.gemini_antigravity.total;
  summary.tokens.all_no_cache =
    summary.tokens.gpt_codex.noCache + summary.tokens.gemini_antigravity.noCache;

  return { buckets, summary };
}

export function getDatabaseOverview(db) {
  const turns = db
    .prepare(
      `SELECT source, COUNT(*) AS count, MIN(at) AS min_at, MAX(at) AS max_at
       FROM turns GROUP BY source`,
    )
    .all();

  const tokens = db
    .prepare(
      `SELECT source,
              COUNT(*) AS rows,
              COALESCE(SUM(input_uncached), 0) AS input_uncached,
              COALESCE(SUM(input_cached), 0) AS input_cached,
              COALESCE(SUM(output), 0) AS output,
              COALESCE(SUM(reasoning), 0) AS reasoning
       FROM token_usage GROUP BY source`,
    )
    .all();

  const cursors = db
    .prepare('SELECT source, COUNT(*) AS files FROM cursors GROUP BY source')
    .all();

  const heartbeats = db
    .prepare('SELECT site, COUNT(*) AS count, MAX(at) AS last_at FROM web_heartbeats GROUP BY site')
    .all();

  const hasSyncTable = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sync_runs'")
    .get();
  const syncRuns = hasSyncTable
    ? db
        .prepare(
          `SELECT source,
                  COUNT(*) AS runs,
                  MAX(CASE WHEN status = 'ok' THEN finished_at END) AS last_ok_at,
                  SUM(turns_added) AS total_added
           FROM sync_runs GROUP BY source`,
        )
        .all()
    : [];

  return { turns, tokens, cursors, heartbeats, syncRuns };
}
