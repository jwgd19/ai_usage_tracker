import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { resolveConfig } from './config.mjs';
import { openDatabase } from './db.mjs';
import { scanAllLocalLogs } from './scanners/index.mjs';
import { getDatabaseOverview } from './aggregate.mjs';
import { generateReportFile } from './report.mjs';

function openInDefaultBrowser(filePath) {
  if (process.platform === 'win32') {
    const child = spawn('cmd.exe', ['/c', 'start', '', filePath], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
    return;
  }
  const cmd = process.platform === 'darwin' ? 'open' : 'xdg-open';
  const child = spawn(cmd, [filePath], { detached: true, stdio: 'ignore' });
  child.unref();
}

function formatNum(n) {
  return Math.round(Number(n ?? 0)).toLocaleString('en-US');
}

function printScanSummary(scanResult) {
  const c = scanResult.codex;
  const a = scanResult.antigravity;
  console.log('[Scan] GPT Codex:', c.available
    ? `发现 ${c.filesFound} 个文件，扫描 ${c.filesScanned} 个，跳过 ${c.filesSkipped} 个，新增 ${c.turnsAdded} 次交互 / ${c.tokenRowsAdded} 条 Token`
    : '未检测到本地 Codex 日志目录');
  console.log('[Scan] Gemini Antigravity:', a.available
    ? `发现 ${a.filesFound} 个会话，扫描 ${a.filesScanned} 个，跳过 ${a.filesSkipped} 个，新增 ${a.turnsAdded} 次交互 / ${a.tokenRowsAdded} 条 Token`
    : '未检测到本地 Antigravity 日志目录');
}

function cmdScan(config) {
  const db = openDatabase(config.dbPath);
  try {
    const res = scanAllLocalLogs(db, config);
    printScanSummary(res);
  } finally {
    db.close();
  }
}

function cmdReport(config, { openBrowser = true } = {}) {
  // 1. Incremental scan (read-write)
  const writeDb = openDatabase(config.dbPath);
  try {
    const scanRes = scanAllLocalLogs(writeDb, config);
    printScanSummary(scanRes);
  } finally {
    writeDb.close();
  }

  // 2. Generate offline HTML report (read-only)
  const readDb = openDatabase(config.dbPath, { readonly: true });
  let reportPath;
  try {
    const generated = generateReportFile(readDb, config.exportsDir);
    reportPath = generated.reportPath;
    const sc = generated.dataset.sourceCounts;
    console.log(
      `[Report] 已汇总：GPT Codex ${formatNum(sc.gpt_codex.turns)} 轮 / Gemini Antigravity ${formatNum(sc.gemini_antigravity.turns)} 轮`,
    );
    console.log(`[Report] 离线报告已生成：${reportPath}`);
  } finally {
    readDb.close();
  }

  if (openBrowser) {
    openInDefaultBrowser(reportPath);
  }
}

function cmdStatus(config) {
  if (!fs.existsSync(config.dbPath)) {
    console.log('数据库尚未创建，请先运行 Report.cmd 或 npm run scan。');
    return;
  }
  const db = openDatabase(config.dbPath, { readonly: true });
  try {
    const overview = getDatabaseOverview(db);
    console.log('=== AI Usage Tracker 数据库概览 ===');
    console.log('交互轮次 (turns):');
    for (const row of overview.turns) {
      console.log(`  - ${row.source}: ${formatNum(row.count)} 次`);
    }
    console.log('精确 Token (token_usage):');
    for (const row of overview.tokens) {
      const total = Number(row.input_uncached) + Number(row.input_cached) + Number(row.output);
      const noCache = Number(row.input_uncached) + Number(row.output);
      console.log(
        `  - ${row.source}: 总计 ${formatNum(total)}（不含缓存 ${formatNum(noCache)}，缓存 ${formatNum(row.input_cached)}，输出 ${formatNum(row.output)}）`,
      );
    }
    console.log('已记录增量游标 (cursors):');
    for (const row of overview.cursors) {
      console.log(`  - ${row.source}: ${row.files} 个文件`);
    }
  } finally {
    db.close();
  }
}

const args = process.argv.slice(2);
const command = args[0] || 'report';
const noOpen = args.includes('--no-open');
const config = resolveConfig();

if (command === 'scan') {
  cmdScan(config);
} else if (command === 'report') {
  cmdReport(config, { openBrowser: !noOpen });
} else if (command === 'status') {
  cmdStatus(config);
} else {
  console.log('用法: node src/cli.mjs <report|scan|status> [--no-open]');
  process.exitCode = 1;
}
