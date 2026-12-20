import fs from 'node:fs';
import path from 'node:path';
import { extractHourlyDataset } from './aggregate.mjs';

function formatDirTimestamp(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-` +
    `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
  );
}

function escapeJsonForScript(obj) {
  return JSON.stringify(obj)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

export function renderReportHtml(dataset) {
  const embeddedData = escapeJsonForScript(dataset);

  return `<!DOCTYPE html>
<html lang="zh-CN" data-theme="light">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:;" />
  <title>AI Usage Tracker — GPT vs Gemini</title>
  <style>
    :root {
      --bg: #f8fafc;
      --bg-subtle: #f1f5f9;
      --surface: #ffffff;
      --surface-hover: #f8fafc;
      --border: #e2e8f0;
      --border-strong: #cbd5e1;
      --text: #0f172a;
      --text-secondary: #475569;
      --text-muted: #64748b;
      --shadow-sm: 0 1px 2px rgba(15, 23, 42, 0.04);
      --shadow-md: 0 8px 24px -6px rgba(15, 23, 42, 0.08), 0 2px 6px rgba(15, 23, 42, 0.04);
      --grid-line: #e2e8f0;
      --tooltip-bg: rgba(255, 255, 255, 0.96);

      /* GPT Teal / Cyan-Green Family */
      --gpt-main: #0d9488;
      --gpt-codex: #0f766e;
      --gpt-web: #2dd4bf;
      --gpt-soft: rgba(13, 148, 136, 0.10);
      --gpt-border: rgba(13, 148, 136, 0.28);

      /* Gemini Blue-Violet / Indigo Family */
      --gem-main: #6366f1;
      --gem-agy: #4f46e5;
      --gem-web: #a78bfa;
      --gem-soft: rgba(99, 102, 241, 0.10);
      --gem-border: rgba(99, 102, 241, 0.28);

      --unknown: #94a3b8;
      --unknown-soft: rgba(148, 163, 184, 0.16);
      --radius: 14px;
      --radius-sm: 9px;
    }

    [data-theme="dark"] {
      --bg: #0b1120;
      --bg-subtle: #111827;
      --surface: #131c2e;
      --surface-hover: #1b263b;
      --border: #1e293b;
      --border-strong: #334155;
      --text: #f1f5f9;
      --text-secondary: #cbd5e1;
      --text-muted: #94a3b8;
      --shadow-sm: 0 1px 2px rgba(0, 0, 0, 0.28);
      --shadow-md: 0 12px 30px -6px rgba(0, 0, 0, 0.45);
      --grid-line: #1e293b;
      --tooltip-bg: rgba(19, 28, 46, 0.96);

      --gpt-main: #2dd4bf;
      --gpt-codex: #14b8a6;
      --gpt-web: #5eead4;
      --gpt-soft: rgba(45, 212, 191, 0.14);
      --gpt-border: rgba(45, 212, 191, 0.34);

      --gem-main: #818cf8;
      --gem-agy: #6366f1;
      --gem-web: #c4b5fd;
      --gem-soft: rgba(129, 140, 248, 0.14);
      --gem-border: rgba(129, 140, 248, 0.34);

      --unknown: #64748b;
      --unknown-soft: rgba(100, 116, 139, 0.22);
    }

    * { box-sizing: border-box; }

    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.5;
      -webkit-font-smoothing: antialiased;
    }

    .page {
      max-width: 1200px;
      margin: 0 auto;
      padding: 24px 20px 44px;
    }

    /* Header */
    .topbar {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      gap: 16px;
      flex-wrap: wrap;
      margin-bottom: 18px;
    }

    .brand {
      display: flex;
      align-items: center;
      gap: 12px;
    }

    .brand-mark {
      width: 40px;
      height: 40px;
      border-radius: 12px;
      background: linear-gradient(135deg, var(--gpt-main) 0%, var(--gpt-codex) 48%, var(--gem-agy) 52%, var(--gem-main) 100%);
      display: grid;
      place-items: center;
      color: #fff;
      font-weight: 800;
      font-size: 15px;
      letter-spacing: -0.03em;
      box-shadow: var(--shadow-sm);
      flex-shrink: 0;
    }

    .brand h1 {
      margin: 0;
      font-size: 21px;
      font-weight: 700;
      letter-spacing: -0.02em;
    }

    .brand-sub {
      font-size: 13px;
      color: var(--text-muted);
      margin-top: 2px;
    }

    .header-actions {
      display: flex;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
    }

    .meta-pill {
      font-size: 12px;
      color: var(--text-muted);
      background: var(--surface);
      border: 1px solid var(--border);
      padding: 6px 11px;
      border-radius: 999px;
      box-shadow: var(--shadow-sm);
    }

    .theme-btn {
      appearance: none;
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--text-secondary);
      border-radius: 999px;
      padding: 6px 13px;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      box-shadow: var(--shadow-sm);
      transition: background 0.15s, border-color 0.15s, color 0.15s;
    }

    .theme-btn:hover {
      background: var(--surface-hover);
      border-color: var(--border-strong);
      color: var(--text);
    }

    /* Controls Bar */
    .controls-card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 12px 16px;
      box-shadow: var(--shadow-sm);
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 14px 20px;
      margin-bottom: 18px;
    }

    .control-group {
      display: flex;
      align-items: center;
      gap: 8px;
    }

    .control-label {
      font-size: 12px;
      font-weight: 600;
      color: var(--text-muted);
      white-space: nowrap;
    }

    .segmented {
      display: inline-flex;
      background: var(--bg-subtle);
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      padding: 3px;
      gap: 2px;
    }

    .segmented button {
      appearance: none;
      border: none;
      background: transparent;
      color: var(--text-secondary);
      font-size: 12px;
      font-weight: 600;
      padding: 5px 10px;
      border-radius: 6px;
      cursor: pointer;
      transition: all 0.15s ease;
      white-space: nowrap;
    }

    .segmented button:hover {
      color: var(--text);
    }

    .segmented button.active {
      background: var(--surface);
      color: var(--text);
      box-shadow: 0 1px 3px rgba(15, 23, 42, 0.10);
    }

    .cache-toggle {
      display: none;
      align-items: center;
      gap: 6px;
    }

    .cache-toggle.visible {
      display: inline-flex;
    }

    /* Summary Cards */
    .kpi-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 16px;
      margin-bottom: 14px;
    }

    @media (max-width: 780px) {
      .kpi-grid { grid-template-columns: 1fr; }
    }

    .kpi-card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 18px 20px;
      box-shadow: var(--shadow-sm);
      position: relative;
      overflow: hidden;
    }

    .kpi-card::before {
      content: "";
      position: absolute;
      top: 0;
      left: 0;
      right: 0;
      height: 4px;
    }

    .kpi-card.gpt::before {
      background: linear-gradient(90deg, var(--gpt-codex), var(--gpt-web));
    }

    .kpi-card.gemini::before {
      background: linear-gradient(90deg, var(--gem-agy), var(--gem-web));
    }

    .kpi-head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 10px;
    }

    .kpi-title {
      display: flex;
      align-items: center;
      gap: 8px;
      font-size: 14px;
      font-weight: 700;
    }

    .dot {
      width: 10px;
      height: 10px;
      border-radius: 999px;
      display: inline-block;
      flex-shrink: 0;
    }

    .share-badge {
      font-size: 12px;
      font-weight: 700;
      padding: 3px 9px;
      border-radius: 999px;
    }

    .kpi-card.gpt .share-badge {
      background: var(--gpt-soft);
      color: var(--gpt-codex);
    }

    [data-theme="dark"] .kpi-card.gpt .share-badge {
      color: var(--gpt-main);
    }

    .kpi-card.gemini .share-badge {
      background: var(--gem-soft);
      color: var(--gem-agy);
    }

    [data-theme="dark"] .kpi-card.gemini .share-badge {
      color: var(--gem-main);
    }

    .kpi-primary-row {
      display: flex;
      align-items: baseline;
      gap: 10px;
      margin-bottom: 12px;
    }

    .kpi-value {
      font-size: 30px;
      font-weight: 800;
      letter-spacing: -0.03em;
      font-variant-numeric: tabular-nums;
    }

    .kpi-unit {
      font-size: 13px;
      color: var(--text-muted);
      font-weight: 500;
    }

    .kpi-subgrid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 8px 14px;
      padding-top: 10px;
      border-top: 1px solid var(--border);
      font-size: 12px;
    }

    .kpi-subitem {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
      color: var(--text-secondary);
    }

    .kpi-subitem .val {
      font-weight: 700;
      color: var(--text);
      font-variant-numeric: tabular-nums;
    }

    .kpi-subitem .muted-tag {
      font-size: 11px;
      color: var(--text-muted);
      font-weight: 500;
    }

    /* Split Ratio Bar */
    .ratio-card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 12px 18px;
      box-shadow: var(--shadow-sm);
      margin-bottom: 18px;
    }

    .ratio-labels {
      display: flex;
      justify-content: space-between;
      font-size: 12px;
      font-weight: 600;
      margin-bottom: 7px;
      color: var(--text-secondary);
    }

    .ratio-track {
      height: 10px;
      border-radius: 999px;
      background: var(--bg-subtle);
      overflow: hidden;
      display: flex;
    }

    .ratio-gpt {
      background: linear-gradient(90deg, var(--gpt-codex), var(--gpt-main));
      transition: width 0.25s ease;
    }

    .ratio-gem {
      background: linear-gradient(90deg, var(--gem-main), var(--gem-agy));
      transition: width 0.25s ease;
    }

    /* Notice banner */
    .notice-banner {
      display: none;
      align-items: center;
      gap: 10px;
      background: var(--bg-subtle);
      border: 1px solid var(--border);
      border-left: 3px solid var(--unknown);
      border-radius: var(--radius-sm);
      padding: 10px 14px;
      font-size: 12.5px;
      color: var(--text-secondary);
      margin-bottom: 16px;
    }

    .notice-banner.visible {
      display: flex;
    }

    /* Chart Card */
    .chart-card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 18px 20px 16px;
      box-shadow: var(--shadow-sm);
      margin-bottom: 18px;
    }

    .chart-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      flex-wrap: wrap;
      gap: 12px;
      margin-bottom: 14px;
    }

    .chart-title-wrap h2 {
      margin: 0;
      font-size: 16px;
      font-weight: 700;
    }

    .chart-title-wrap .sub {
      font-size: 12px;
      color: var(--text-muted);
      margin-top: 2px;
    }

    .legend {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      align-items: center;
    }

    .legend-item {
      appearance: none;
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--text);
      border-radius: 999px;
      padding: 4px 10px;
      font-size: 12px;
      font-weight: 600;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      cursor: pointer;
      transition: opacity 0.15s, background 0.15s, border-color 0.15s;
    }

    .legend-item:hover {
      background: var(--surface-hover);
      border-color: var(--border-strong);
    }

    .legend-item.off {
      opacity: 0.4;
      text-decoration: line-through;
    }

    .legend-item.placeholder {
      cursor: default;
      opacity: 0.72;
      border-style: dashed;
      color: var(--text-muted);
    }

    .chart-stage {
      position: relative;
      width: 100%;
      min-height: 360px;
    }

    .chart-stage svg {
      width: 100%;
      height: 360px;
      display: block;
      user-select: none;
    }

    .empty-state {
      height: 320px;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      color: var(--text-muted);
      text-align: center;
      gap: 6px;
      font-size: 14px;
    }

    .tooltip {
      position: absolute;
      pointer-events: none;
      opacity: 0;
      top: 12px;
      left: 0;
      min-width: 220px;
      max-width: 290px;
      background: var(--tooltip-bg);
      border: 1px solid var(--border-strong);
      border-radius: 11px;
      padding: 10px 12px;
      box-shadow: var(--shadow-md);
      font-size: 12px;
      transition: opacity 0.1s ease;
      z-index: 20;
      backdrop-filter: blur(6px);
    }

    .tooltip.visible {
      opacity: 1;
    }

    .tooltip-time {
      font-weight: 700;
      color: var(--text);
      margin-bottom: 6px;
      padding-bottom: 5px;
      border-bottom: 1px solid var(--border);
    }

    .tooltip-row {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 12px;
      margin: 4px 0;
    }

    .tooltip-name {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      color: var(--text-secondary);
    }

    .tooltip-val {
      font-weight: 700;
      color: var(--text);
      font-variant-numeric: tabular-nums;
    }

    .tooltip-note {
      margin-top: 6px;
      padding-top: 5px;
      border-top: 1px dashed var(--border);
      color: var(--text-muted);
      font-size: 11px;
    }

    /* Models & Coverage Footer */
    .bottom-grid {
      display: grid;
      grid-template-columns: 1.2fr 1fr;
      gap: 16px;
    }

    @media (max-width: 860px) {
      .bottom-grid { grid-template-columns: 1fr; }
    }

    .panel-card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 16px 18px;
      box-shadow: var(--shadow-sm);
    }

    .panel-card h3 {
      margin: 0 0 10px;
      font-size: 14px;
      font-weight: 700;
    }

    .model-list {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }

    .model-row {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 10px;
      font-size: 12.5px;
      padding: 6px 10px;
      border-radius: 8px;
      background: var(--bg-subtle);
    }

    .model-name {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      font-weight: 600;
      color: var(--text);
    }

    .model-stats {
      color: var(--text-secondary);
      font-variant-numeric: tabular-nums;
      font-size: 12px;
    }

    .notes-list {
      margin: 0;
      padding-left: 18px;
      color: var(--text-secondary);
      font-size: 12.5px;
      display: flex;
      flex-direction: column;
      gap: 6px;
    }

    .status-strip {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      margin-top: 12px;
      padding-top: 10px;
      border-top: 1px solid var(--border);
    }

    .status-chip {
      font-size: 11.5px;
      padding: 3px 9px;
      border-radius: 999px;
      background: var(--bg-subtle);
      color: var(--text-secondary);
      border: 1px solid var(--border);
      display: inline-flex;
      align-items: center;
      gap: 5px;
    }
  </style>
</head>
<body>
  <div class="page">
    <header class="topbar">
      <div class="brand">
        <div class="brand-mark">G|G</div>
        <div>
          <h1>AI Usage Tracker</h1>
          <div class="brand-sub">GPT（青绿系）vs Gemini（蓝紫系）本地离线用量对比</div>
        </div>
      </div>
      <div class="header-actions">
        <span class="meta-pill" id="generatedMeta">生成时间：--</span>
        <button class="theme-btn" id="themeToggle" type="button">深色模式</button>
      </div>
    </header>

    <section class="controls-card" aria-label="图表筛选控制">
      <div class="control-group">
        <span class="control-label">范围</span>
        <div class="segmented" data-control="range">
          <button type="button" data-val="7d">7 天</button>
          <button type="button" data-val="30d" class="active">30 天</button>
          <button type="button" data-val="90d">90 天</button>
          <button type="button" data-val="all">全部</button>
        </div>
      </div>

      <div class="control-group">
        <span class="control-label">粒度</span>
        <div class="segmented" data-control="bucket">
          <button type="button" data-val="1h">每小时</button>
          <button type="button" data-val="6h">每 6 小时</button>
          <button type="button" data-val="1d" class="active">每天</button>
          <button type="button" data-val="1w">每周</button>
        </div>
      </div>

      <div class="control-group">
        <span class="control-label">指标</span>
        <div class="segmented" data-control="metric">
          <button type="button" data-val="turns" class="active">交互次数</button>
          <button type="button" data-val="tokens">消耗 Token</button>
        </div>
      </div>

      <div class="control-group cache-toggle" id="cacheToggleWrap">
        <span class="control-label">口径</span>
        <div class="segmented" data-control="tokenScope">
          <button type="button" data-val="total" class="active">总 Token（含缓存）</button>
          <button type="button" data-val="nocache">不含缓存</button>
        </div>
      </div>

      <div class="control-group">
        <span class="control-label">维度</span>
        <div class="segmented" data-control="mode">
          <button type="button" data-val="total" class="active">总览 Total</button>
          <button type="button" data-val="granular">分端 Granular</button>
        </div>
      </div>

      <div class="control-group">
        <span class="control-label">样式</span>
        <div class="segmented" data-control="chartType">
          <button type="button" data-val="line" class="active">折线图</button>
          <button type="button" data-val="bar">柱状图</button>
        </div>
      </div>
    </section>

    <section class="kpi-grid">
      <div class="kpi-card gpt">
        <div class="kpi-head">
          <div class="kpi-title"><span class="dot" style="background: var(--gpt-main)"></span>GPT 生态</div>
          <span class="share-badge" id="gptShare">--%</span>
        </div>
        <div class="kpi-primary-row">
          <div class="kpi-value" id="gptPrimaryVal">0</div>
          <div class="kpi-unit" id="gptPrimaryUnit">次交互</div>
        </div>
        <div class="kpi-subgrid" id="gptSubgrid"></div>
      </div>

      <div class="kpi-card gemini">
        <div class="kpi-head">
          <div class="kpi-title"><span class="dot" style="background: var(--gem-main)"></span>Gemini 生态</div>
          <span class="share-badge" id="gemShare">--%</span>
        </div>
        <div class="kpi-primary-row">
          <div class="kpi-value" id="gemPrimaryVal">0</div>
          <div class="kpi-unit" id="gemPrimaryUnit">次交互</div>
        </div>
        <div class="kpi-subgrid" id="gemSubgrid"></div>
      </div>
    </section>

    <section class="ratio-card">
      <div class="ratio-labels">
        <span id="ratioGptLabel">GPT：0 (0%)</span>
        <span id="ratioTotalLabel">当前时段总计：0</span>
        <span id="ratioGemLabel">Gemini：0 (0%)</span>
      </div>
      <div class="ratio-track">
        <div class="ratio-gpt" id="ratioGptBar" style="width: 50%"></div>
        <div class="ratio-gem" id="ratioGemBar" style="width: 50%"></div>
      </div>
    </section>

    <div class="notice-banner" id="noticeBanner"></div>

    <section class="chart-card">
      <div class="chart-header">
        <div class="chart-title-wrap">
          <h2 id="chartTitle">趋势对比</h2>
          <div class="sub" id="chartSubtitle">--</div>
        </div>
        <div class="legend" id="chartLegend"></div>
      </div>
      <div class="chart-stage" id="chartStage">
        <svg id="chartSvg" viewBox="0 0 1120 360" preserveAspectRatio="none"></svg>
        <div class="tooltip" id="chartTooltip"></div>
      </div>
    </section>

    <section class="bottom-grid">
      <div class="panel-card">
        <h3>编程端精确日志 · 模型分布（全量历史）</h3>
        <div class="model-list" id="modelList"></div>
      </div>

      <div class="panel-card">
        <h3>统计口径与透明说明</h3>
        <ul class="notes-list">
          <li><strong>仅覆盖本机电脑</strong>：手机 App、其他电脑或无痕窗口的使用不在本统计范围内。</li>
          <li><strong>交互次数口径</strong>：统一按用户主动发起的对话轮次（User Turns）计数，不将 Agent 内部工具调用或子代理步骤混算为用户交互。</li>
          <li><strong>Token 口径诚实原则</strong>：仅展示有本地精确日志的编程端（GPT Codex vs Gemini Antigravity）；网页端无精确 Token，绝不估算。</li>
          <li><strong>覆盖缺口与多标签</strong>：网页扩展未接入或离线期间记为覆盖缺口（不伪造为 0）；同一网页对话多标签同开时按监测到的生成轮次统计。</li>
        </ul>
        <div class="status-strip" id="statusStrip"></div>
      </div>
    </section>
  </div>

  <script id="usage-data" type="application/json">${embeddedData}</script>
  <script>
    (function () {
      const DATA = JSON.parse(document.getElementById('usage-data').textContent);
      const DAY_MS = 86400000;

      const state = {
        range: '30d',
        bucket: '1d',
        metric: 'turns',       // 'turns' | 'tokens'
        tokenScope: 'total',   // 'total' | 'nocache'
        mode: 'total',         // 'total' | 'granular'
        chartType: 'line',     // 'line' | 'bar'
        hiddenSeries: new Set(),
      };

      // If default 30d has no data at all while historical data exists, start on 'all'
      if (DATA.hourly.length > 0) {
        const cutoff = DATA.generatedAt - 30 * DAY_MS;
        const hasRecent = DATA.hourly.some((r) => r[0] >= cutoff);
        if (!hasRecent) {
          state.range = 'all';
        }
      }

      const pad2 = (n) => String(n).padStart(2, '0');

      function escapeHtml(str) {
        return String(str)
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;');
      }

      function formatDateTime(ms) {
        const d = new Date(ms);
        return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
      }

      function formatBucketLabel(ms, bucketKey, compact) {
        const d = new Date(ms);
        const mmdd = pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
        if (bucketKey === '1h' || bucketKey === '6h') {
          const hh = pad2(d.getHours()) + ':00';
          return compact ? (d.getHours() === 0 ? mmdd : hh) : mmdd + ' ' + hh;
        }
        if (bucketKey === '1w') {
          return (compact ? '' : '周 ') + mmdd;
        }
        return mmdd;
      }

      function formatNumber(n) {
        return Math.round(n).toLocaleString('en-US');
      }

      function formatCompact(n) {
        const abs = Math.abs(n);
        if (abs >= 1e9) return (n / 1e9).toFixed(2).replace(/\\.00$/, '') + 'B';
        if (abs >= 1e6) return (n / 1e6).toFixed(2).replace(/\\.00$/, '') + 'M';
        if (abs >= 1e3) return (n / 1e3).toFixed(1).replace(/\\.0$/, '') + 'K';
        return String(Math.round(n));
      }

      function formatPct(part, total) {
        if (!total) return '0%';
        return ((part / total) * 100).toFixed(1) + '%';
      }

      function floorToLocalBucket(ms, bucketKey) {
        const d = new Date(ms);
        if (bucketKey === '1h') { d.setMinutes(0, 0, 0); return d.getTime(); }
        if (bucketKey === '6h') { d.setHours(Math.floor(d.getHours() / 6) * 6, 0, 0, 0); return d.getTime(); }
        if (bucketKey === '1d') { d.setHours(0, 0, 0, 0); return d.getTime(); }
        d.setHours(0, 0, 0, 0);
        const day = d.getDay();
        d.setDate(d.getDate() + (day === 0 ? -6 : 1 - day));
        return d.getTime();
      }

      function stepLocalBucket(ms, bucketKey) {
        const d = new Date(ms);
        if (bucketKey === '1h') { d.setHours(d.getHours() + 1); return d.getTime(); }
        if (bucketKey === '6h') { d.setHours(d.getHours() + 6); return d.getTime(); }
        if (bucketKey === '1d') { d.setDate(d.getDate() + 1); return d.getTime(); }
        d.setDate(d.getDate() + 7);
        return d.getTime();
      }

      function aggregate() {
        const endMs = Math.max(DATA.generatedAt, DATA.maxAt || DATA.generatedAt);
        let startMs;
        if (state.range === '7d') startMs = endMs - 7 * DAY_MS;
        else if (state.range === '30d') startMs = endMs - 30 * DAY_MS;
        else if (state.range === '90d') startMs = endMs - 90 * DAY_MS;
        else startMs = DATA.minAt != null ? DATA.minAt : endMs - 30 * DAY_MS;

        const firstStart = floorToLocalBucket(startMs, state.bucket);
        const lastStart = floorToLocalBucket(endMs, state.bucket);

        const buckets = [];
        const indexMap = new Map();
        let cur = firstStart;
        let guard = 0;
        while (cur <= lastStart && guard < 25000) {
          const next = stepLocalBucket(cur, state.bucket);
          indexMap.set(cur, buckets.length);
          buckets.push({
            startMs: cur,
            endMs: next,
            gpt_codex_turns: 0,
            gpt_web_turns: 0,
            gem_agy_turns: 0,
            gem_web_turns: 0,
            gpt_uncached: 0,
            gpt_cached: 0,
            gpt_output: 0,
            gpt_reasoning: 0,
            gem_uncached: 0,
            gem_cached: 0,
            gem_output: 0,
            gpt_web_hb: 0,
            gem_web_hb: 0,
          });
          cur = next;
          guard++;
        }

        const rangeEnd = buckets.length ? buckets[buckets.length - 1].endMs : endMs;
        for (const r of DATA.hourly) {
          if (r[0] < firstStart || r[0] >= rangeEnd) continue;
          const bStart = floorToLocalBucket(r[0], state.bucket);
          const idx = indexMap.get(bStart);
          if (idx === undefined) continue;
          const b = buckets[idx];
          b.gpt_codex_turns += r[1];
          b.gpt_web_turns += r[2];
          b.gem_agy_turns += r[3];
          b.gem_web_turns += r[4];
          b.gpt_uncached += r[5];
          b.gpt_cached += r[6];
          b.gpt_output += r[7];
          b.gpt_reasoning += r[8];
          b.gem_uncached += r[9];
          b.gem_cached += r[10];
          b.gem_output += r[11];
          b.gpt_web_hb += r[12];
          b.gem_web_hb += r[13];
        }

        const totals = {
          gpt_codex_turns: 0, gpt_web_turns: 0, gem_agy_turns: 0, gem_web_turns: 0,
          gpt_uncached: 0, gpt_cached: 0, gpt_output: 0, gpt_reasoning: 0,
          gem_uncached: 0, gem_cached: 0, gem_output: 0,
        };
        for (const b of buckets) {
          b.gpt_total_turns = b.gpt_codex_turns + b.gpt_web_turns;
          b.gem_total_turns = b.gem_agy_turns + b.gem_web_turns;
          b.gpt_tokens_total = b.gpt_uncached + b.gpt_cached + b.gpt_output;
          b.gpt_tokens_nocache = b.gpt_uncached + b.gpt_output;
          b.gem_tokens_total = b.gem_uncached + b.gem_cached + b.gem_output;
          b.gem_tokens_nocache = b.gem_uncached + b.gem_output;
          for (const k of Object.keys(totals)) totals[k] += b[k];
        }
        totals.gpt_total_turns = totals.gpt_codex_turns + totals.gpt_web_turns;
        totals.gem_total_turns = totals.gem_agy_turns + totals.gem_web_turns;
        totals.gpt_tokens_total = totals.gpt_uncached + totals.gpt_cached + totals.gpt_output;
        totals.gpt_tokens_nocache = totals.gpt_uncached + totals.gpt_output;
        totals.gem_tokens_total = totals.gem_uncached + totals.gem_cached + totals.gem_output;
        totals.gem_tokens_nocache = totals.gem_uncached + totals.gem_output;

        return { buckets, totals };
      }

      function getSeriesConfig() {
        const cs = getComputedStyle(document.documentElement);
        const C = {
          gptMain: cs.getPropertyValue('--gpt-main').trim(),
          gptCodex: cs.getPropertyValue('--gpt-codex').trim(),
          gptWeb: cs.getPropertyValue('--gpt-web').trim(),
          gemMain: cs.getPropertyValue('--gem-main').trim(),
          gemAgy: cs.getPropertyValue('--gem-agy').trim(),
          gemWeb: cs.getPropertyValue('--gem-web').trim(),
        };

        if (state.metric === 'turns') {
          if (state.mode === 'total') {
            return [
              { key: 'gpt_total', label: 'GPT 总计', color: C.gptMain, getter: (b) => b.gpt_total_turns, placeholder: false },
              { key: 'gem_total', label: 'Gemini 总计', color: C.gemMain, getter: (b) => b.gem_total_turns, placeholder: false },
            ];
          }
          return [
            { key: 'gpt_codex', label: 'GPT Codex', color: C.gptCodex, getter: (b) => b.gpt_codex_turns, placeholder: false },
            {
              key: 'gpt_web',
              label: DATA.webConnected.gpt_web ? 'GPT Web Chat' : 'GPT Web（未接入）',
              color: C.gptWeb,
              getter: (b) => b.gpt_web_turns,
              placeholder: !DATA.webConnected.gpt_web,
            },
            { key: 'gem_agy', label: 'Gemini Antigravity', color: C.gemAgy, getter: (b) => b.gem_agy_turns, placeholder: false },
            {
              key: 'gem_web',
              label: DATA.webConnected.gemini_web ? 'Gemini Web Chat' : 'Gemini Web（未接入）',
              color: C.gemWeb,
              getter: (b) => b.gem_web_turns,
              placeholder: !DATA.webConnected.gemini_web,
            },
          ];
        }

        // Token metric: only coding agents have exact token logs
        const useTotal = state.tokenScope === 'total';
        const gptGetter = (b) => (useTotal ? b.gpt_tokens_total : b.gpt_tokens_nocache);
        const gemGetter = (b) => (useTotal ? b.gem_tokens_total : b.gem_tokens_nocache);

        if (state.mode === 'total') {
          return [
            { key: 'gpt_tok_total', label: 'GPT（Codex 精确日志）', color: C.gptMain, getter: gptGetter, placeholder: false },
            { key: 'gem_tok_total', label: 'Gemini（Antigravity 精确日志）', color: C.gemMain, getter: gemGetter, placeholder: false },
          ];
        }
        return [
          { key: 'gpt_codex_tok', label: 'GPT Codex', color: C.gptCodex, getter: gptGetter, placeholder: false },
          { key: 'gpt_web_tok', label: 'GPT Web（无精确 Token）', color: C.gptWeb, getter: () => 0, placeholder: true },
          { key: 'gem_agy_tok', label: 'Gemini Antigravity', color: C.gemAgy, getter: gemGetter, placeholder: false },
          { key: 'gem_web_tok', label: 'Gemini Web（无精确 Token）', color: C.gemWeb, getter: () => 0, placeholder: true },
        ];
      }

      function renderKpis(totals) {
        const isTurns = state.metric === 'turns';
        const useTotalTok = state.tokenScope === 'total';
        const gptPrimary = isTurns ? totals.gpt_total_turns : (useTotalTok ? totals.gpt_tokens_total : totals.gpt_tokens_nocache);
        const gemPrimary = isTurns ? totals.gem_total_turns : (useTotalTok ? totals.gem_tokens_total : totals.gem_tokens_nocache);
        const sum = gptPrimary + gemPrimary;

        document.getElementById('gptShare').textContent = formatPct(gptPrimary, sum);
        document.getElementById('gemShare').textContent = formatPct(gemPrimary, sum);
        document.getElementById('gptPrimaryVal').textContent = isTurns ? formatNumber(gptPrimary) : formatCompact(gptPrimary);
        document.getElementById('gemPrimaryVal').textContent = isTurns ? formatNumber(gemPrimary) : formatCompact(gemPrimary);

        const unitText = isTurns ? '次用户交互' : (useTotalTok ? '总 Token（含缓存）' : 'Token（不含缓存）');
        document.getElementById('gptPrimaryUnit').textContent = unitText;
        document.getElementById('gemPrimaryUnit').textContent = unitText;

        const gptWebVal = DATA.webConnected.gpt_web
          ? '<span class="val">' + formatNumber(totals.gpt_web_turns) + ' 次</span>'
          : '<span class="muted-tag">尚未接入插件</span>';
        const gemWebVal = DATA.webConnected.gemini_web
          ? '<span class="val">' + formatNumber(totals.gem_web_turns) + ' 次</span>'
          : '<span class="muted-tag">尚未接入插件</span>';

        document.getElementById('gptSubgrid').innerHTML =
          '<div class="kpi-subitem"><span>Codex 交互</span><span class="val">' + formatNumber(totals.gpt_codex_turns) + ' 次</span></div>' +
          '<div class="kpi-subitem"><span>Web 交互</span>' + gptWebVal + '</div>' +
          '<div class="kpi-subitem"><span>总 Token</span><span class="val">' + formatCompact(totals.gpt_tokens_total) + '</span></div>' +
          '<div class="kpi-subitem"><span>不含缓存</span><span class="val">' + formatCompact(totals.gpt_tokens_nocache) + '</span></div>' +
          '<div class="kpi-subitem"><span>缓存读取</span><span class="val">' + formatCompact(totals.gpt_cached) + '</span></div>' +
          '<div class="kpi-subitem"><span>输出 / 推理</span><span class="val">' + formatCompact(totals.gpt_output) + ' / ' + formatCompact(totals.gpt_reasoning) + '</span></div>';

        document.getElementById('gemSubgrid').innerHTML =
          '<div class="kpi-subitem"><span>Antigravity 交互</span><span class="val">' + formatNumber(totals.gem_agy_turns) + ' 次</span></div>' +
          '<div class="kpi-subitem"><span>Web 交互</span>' + gemWebVal + '</div>' +
          '<div class="kpi-subitem"><span>总 Token</span><span class="val">' + formatCompact(totals.gem_tokens_total) + '</span></div>' +
          '<div class="kpi-subitem"><span>不含缓存</span><span class="val">' + formatCompact(totals.gem_tokens_nocache) + '</span></div>' +
          '<div class="kpi-subitem"><span>缓存读取</span><span class="val">' + formatCompact(totals.gem_cached) + '</span></div>' +
          '<div class="kpi-subitem"><span>输出 Token</span><span class="val">' + formatCompact(totals.gem_output) + '</span></div>';

        const gptPctNum = sum > 0 ? (gptPrimary / sum) * 100 : 50;
        const gemPctNum = sum > 0 ? 100 - gptPctNum : 50;
        document.getElementById('ratioGptBar').style.width = gptPctNum + '%';
        document.getElementById('ratioGemBar').style.width = gemPctNum + '%';
        document.getElementById('ratioGptLabel').textContent = 'GPT：' + (isTurns ? formatNumber(gptPrimary) : formatCompact(gptPrimary)) + ' (' + formatPct(gptPrimary, sum) + ')';
        document.getElementById('ratioGemLabel').textContent = 'Gemini：' + (isTurns ? formatNumber(gemPrimary) : formatCompact(gemPrimary)) + ' (' + formatPct(gemPrimary, sum) + ')';
        document.getElementById('ratioTotalLabel').textContent = '当前时段总计：' + (isTurns ? formatNumber(sum) + ' 次' : formatCompact(sum) + ' Tokens');
      }

      function renderNotice() {
        const el = document.getElementById('noticeBanner');
        const parts = [];
        if (state.metric === 'tokens') {
          parts.push('网页端（GPT Web / Gemini Web）无精确 Token 日志，本报告不做字数或额度估算；Token 曲线仅统计编程端精确日志（Codex vs Antigravity）。');
        } else if (!DATA.webConnected.gpt_web && !DATA.webConnected.gemini_web) {
          parts.push('当前为 V1 纯本地日志模式：已精确统计 GPT Codex 与 Gemini Antigravity；两条网页端（GPT Web / Gemini Web）将在 V2 接入浏览器扩展后自动点亮。');
        }
        if (parts.length > 0) {
          el.textContent = parts.join(' ');
          el.classList.add('visible');
        } else {
          el.classList.remove('visible');
        }
      }

      function renderChart(buckets, seriesList) {
        const svg = document.getElementById('chartSvg');
        const tooltip = document.getElementById('chartTooltip');
        const legend = document.getElementById('chartLegend');
        const isTurns = state.metric === 'turns';

        const rangeNames = { '7d': '最近 7 天', '30d': '最近 30 天', '90d': '最近 90 天', all: '全部历史' };
        const bucketNames = { '1h': '每小时', '6h': '每 6 小时', '1d': '每天', '1w': '每周' };
        const metricName = isTurns
          ? '用户交互次数'
          : (state.tokenScope === 'total' ? '消耗总 Token（含缓存）' : '消耗 Token（不含缓存）');

        document.getElementById('chartTitle').textContent = metricName + ' · ' + (state.mode === 'total' ? '总览对比' : '分端明细');
        document.getElementById('chartSubtitle').textContent = rangeNames[state.range] + ' · 按' + bucketNames[state.bucket] + '聚合（共 ' + buckets.length + ' 个时段）';

        // Legend
        legend.innerHTML = '';
        for (const s of seriesList) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'legend-item' + (s.placeholder ? ' placeholder' : '') + (state.hiddenSeries.has(s.key) ? ' off' : '');
          btn.innerHTML = '<span class="dot" style="background:' + s.color + '"></span><span>' + s.label + '</span>';
          if (!s.placeholder) {
            btn.addEventListener('click', () => {
              if (state.hiddenSeries.has(s.key)) state.hiddenSeries.delete(s.key);
              else state.hiddenSeries.add(s.key);
              renderAll();
            });
          }
          legend.appendChild(btn);
        }

        const activeSeries = seriesList.filter((s) => !s.placeholder && !state.hiddenSeries.has(s.key));
        const W = 1120;
        const H = 360;
        const pad = { top: 20, right: 20, bottom: 38, left: 64 };
        const plotW = W - pad.left - pad.right;
        const plotH = H - pad.top - pad.bottom;

        let maxVal = 0;
        for (const b of buckets) {
          for (const s of activeSeries) {
            const v = s.getter(b);
            if (v > maxVal) maxVal = v;
          }
        }

        const cs = getComputedStyle(document.documentElement);
        const gridColor = cs.getPropertyValue('--grid-line').trim();
        const mutedColor = cs.getPropertyValue('--text-muted').trim();
        const unknownSoft = cs.getPropertyValue('--unknown-soft').trim();

        if (buckets.length === 0 || maxVal === 0) {
          svg.innerHTML =
            '<text x="' + (W / 2) + '" y="' + (H / 2 - 6) + '" text-anchor="middle" fill="' + mutedColor + '" font-size="14" font-weight="600">当前筛选范围内暂无数据</text>' +
            '<text x="' + (W / 2) + '" y="' + (H / 2 + 18) + '" text-anchor="middle" fill="' + mutedColor + '" font-size="12">可以尝试切换为「全部」时间范围或点击上方图例</text>';
          tooltip.classList.remove('visible');
          return;
        }

        // Nice Y ceiling
        const rawStep = maxVal / 4;
        const mag = Math.pow(10, Math.floor(Math.log10(rawStep || 1)));
        const norm = rawStep / mag;
        let niceMult = 1;
        if (norm > 5) niceMult = 10;
        else if (norm > 2) niceMult = 5;
        else if (norm > 1) niceMult = 2;
        const yStep = niceMult * mag;
        const yMax = Math.max(yStep * 4, Math.ceil(maxVal / yStep) * yStep);

        const n = buckets.length;
        const xForIndex = (i) => {
          if (n === 1) return pad.left + plotW / 2;
          return pad.left + (i / (n - 1)) * plotW;
        };
        const yForVal = (v) => pad.top + plotH - (v / yMax) * plotH;

        let defs = '<defs>';
        activeSeries.forEach((s, idx) => {
          defs +=
            '<linearGradient id="grad_' + idx + '" x1="0" y1="0" x2="0" y2="1">' +
            '<stop offset="0%" stop-color="' + s.color + '" stop-opacity="0.22"/>' +
            '<stop offset="100%" stop-color="' + s.color + '" stop-opacity="0.01"/>' +
            '</linearGradient>';
        });
        defs +=
          '<pattern id="gapStripe" width="8" height="8" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">' +
          '<rect width="4" height="8" fill="' + unknownSoft + '"/>' +
          '</pattern>';
        defs += '</defs>';

        let html = defs;

        // If web extension IS connected, mark buckets without any web heartbeat as subtle gap band
        if (state.metric === 'turns' && (DATA.webConnected.gpt_web || DATA.webConnected.gemini_web)) {
          const bw = plotW / Math.max(1, n);
          for (let i = 0; i < n; i++) {
            const b = buckets[i];
            const missingGpt = DATA.webConnected.gpt_web && b.gpt_web_hb === 0 && b.gpt_web_turns === 0;
            const missingGem = DATA.webConnected.gemini_web && b.gem_web_hb === 0 && b.gem_web_turns === 0;
            if (missingGpt || missingGem) {
              const rx = state.chartType === 'bar' ? pad.left + i * bw : Math.max(pad.left, xForIndex(i) - bw / 2);
              html += '<rect x="' + rx.toFixed(1) + '" y="' + pad.top + '" width="' + Math.max(2, bw).toFixed(1) + '" height="' + plotH + '" fill="url(#gapStripe)" opacity="0.6"/>';
            }
          }
        }

        // Y gridlines & labels
        for (let t = 0; t <= 4; t++) {
          const val = (yMax / 4) * t;
          const y = yForVal(val);
          html += '<line x1="' + pad.left + '" y1="' + y.toFixed(1) + '" x2="' + (W - pad.right) + '" y2="' + y.toFixed(1) + '" stroke="' + gridColor + '" stroke-dasharray="' + (t === 0 ? '' : '3 4') + '"/>';
          html += '<text x="' + (pad.left - 10) + '" y="' + (y + 4).toFixed(1) + '" text-anchor="end" fill="' + mutedColor + '" font-size="11">' + formatCompact(val) + '</text>';
        }

        // X axis ticks (max ~8 labels)
        const maxTicks = 8;
        const tickStep = Math.max(1, Math.ceil(n / maxTicks));
        for (let i = 0; i < n; i += tickStep) {
          const x = state.chartType === 'bar' ? pad.left + ((i + 0.5) / n) * plotW : xForIndex(i);
          html += '<text x="' + x.toFixed(1) + '" y="' + (H - 12) + '" text-anchor="middle" fill="' + mutedColor + '" font-size="11">' + formatBucketLabel(buckets[i].startMs, state.bucket, true) + '</text>';
        }

        // Series rendering
        if (state.chartType === 'bar') {
          const slotW = plotW / n;
          const groupPad = Math.min(8, slotW * 0.16);
          const groupW = Math.max(2, slotW - groupPad * 2);
          const barW = Math.max(1.5, groupW / Math.max(1, activeSeries.length));
          activeSeries.forEach((s, sIdx) => {
            for (let i = 0; i < n; i++) {
              const v = s.getter(buckets[i]);
              if (v <= 0) continue;
              const bx = pad.left + i * slotW + groupPad + sIdx * barW;
              const by = yForVal(v);
              const bh = Math.max(1.5, pad.top + plotH - by);
              const r = Math.min(3, barW / 2);
              html += '<rect x="' + bx.toFixed(1) + '" y="' + by.toFixed(1) + '" width="' + Math.max(1.2, barW - 1).toFixed(1) + '" height="' + bh.toFixed(1) + '" rx="' + r.toFixed(1) + '" fill="' + s.color + '" opacity="0.9"/>';
            }
          });
        } else {
          // Area fills (only when <= 2 series for visual cleanliness)
          if (activeSeries.length <= 2) {
            activeSeries.forEach((s, idx) => {
              let pts = '';
              for (let i = 0; i < n; i++) {
                pts += (i === 0 ? 'M' : 'L') + xForIndex(i).toFixed(1) + ' ' + yForVal(s.getter(buckets[i])).toFixed(1) + ' ';
              }
              const baseY = (pad.top + plotH).toFixed(1);
              const areaPath = pts + 'L' + xForIndex(n - 1).toFixed(1) + ' ' + baseY + ' L' + xForIndex(0).toFixed(1) + ' ' + baseY + ' Z';
              html += '<path d="' + areaPath + '" fill="url(#grad_' + idx + ')"/>';
            });
          }
          // Lines & dots
          activeSeries.forEach((s) => {
            let d = '';
            for (let i = 0; i < n; i++) {
              d += (i === 0 ? 'M' : 'L') + xForIndex(i).toFixed(1) + ' ' + yForVal(s.getter(buckets[i])).toFixed(1) + ' ';
            }
            html += '<path d="' + d + '" fill="none" stroke="' + s.color + '" stroke-width="2.5" stroke-linejoin="round" stroke-linecap="round"/>';
            if (n <= 45) {
              for (let i = 0; i < n; i++) {
                const v = s.getter(buckets[i]);
                if (v === 0 && n > 14) continue;
                html += '<circle cx="' + xForIndex(i).toFixed(1) + '" cy="' + yForVal(v).toFixed(1) + '" r="3.2" fill="' + s.color + '" stroke="var(--surface)" stroke-width="1.5"/>';
              }
            }
          });
        }

        // Crosshair group + interactive overlay
        html += '<g id="hoverGroup" style="display:none"><line id="hoverLine" y1="' + pad.top + '" y2="' + (pad.top + plotH) + '" stroke="' + mutedColor + '" stroke-width="1" stroke-dasharray="3 3"/></g>';
        html += '<rect id="hitArea" x="' + pad.left + '" y="' + pad.top + '" width="' + plotW + '" height="' + plotH + '" fill="transparent" style="cursor:crosshair"/>';

        svg.innerHTML = html;

        const hitArea = svg.getElementById('hitArea');
        const hoverGroup = svg.getElementById('hoverGroup');
        const hoverLine = svg.getElementById('hoverLine');

        function handleMove(evt) {
          const rect = svg.getBoundingClientRect();
          const relX = ((evt.clientX - rect.left) / rect.width) * W;
          let idx;
          if (state.chartType === 'bar') {
            idx = Math.floor(((relX - pad.left) / plotW) * n);
          } else if (n === 1) {
            idx = 0;
          } else {
            idx = Math.round(((relX - pad.left) / plotW) * (n - 1));
          }
          idx = Math.max(0, Math.min(n - 1, idx));

          const b = buckets[idx];
          const cx = state.chartType === 'bar' ? pad.left + ((idx + 0.5) / n) * plotW : xForIndex(idx);

          hoverGroup.style.display = '';
          hoverLine.setAttribute('x1', cx.toFixed(1));
          hoverLine.setAttribute('x2', cx.toFixed(1));

          // Remove old hover dots
          Array.from(hoverGroup.querySelectorAll('circle')).forEach((c) => c.remove());
          activeSeries.forEach((s) => {
            const c = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
            c.setAttribute('cx', cx.toFixed(1));
            c.setAttribute('cy', yForVal(s.getter(b)).toFixed(1));
            c.setAttribute('r', '4.5');
            c.setAttribute('fill', s.color);
            c.setAttribute('stroke', 'var(--surface)');
            c.setAttribute('stroke-width', '2');
            hoverGroup.appendChild(c);
          });

          const endLabel = formatBucketLabel(b.endMs - 1, state.bucket, false);
          const startLabel = formatBucketLabel(b.startMs, state.bucket, false);
          let rowsHtml = '';
          for (const s of seriesList) {
            if (state.hiddenSeries.has(s.key)) continue;
            const valText = s.placeholder
              ? '<span style="color:var(--text-muted);font-weight:500">--</span>'
              : (isTurns ? formatNumber(s.getter(b)) + ' 次' : formatNumber(s.getter(b)));
            rowsHtml +=
              '<div class="tooltip-row">' +
              '<span class="tooltip-name"><span class="dot" style="background:' + s.color + '"></span>' + s.label + '</span>' +
              '<span class="tooltip-val">' + valText + '</span>' +
              '</div>';
          }

          let noteHtml = '';
          if (state.metric === 'tokens') {
            noteHtml = '<div class="tooltip-note">Codex 缓存 ' + formatCompact(b.gpt_cached) + ' · Antigravity 缓存 ' + formatCompact(b.gem_cached) + '</div>';
          } else if (DATA.webConnected.gpt_web || DATA.webConnected.gemini_web) {
            const gaps = [];
            if (DATA.webConnected.gpt_web && b.gpt_web_hb === 0 && b.gpt_web_turns === 0) gaps.push('GPT Web');
            if (DATA.webConnected.gemini_web && b.gem_web_hb === 0 && b.gem_web_turns === 0) gaps.push('Gemini Web');
            if (gaps.length) noteHtml = '<div class="tooltip-note">网页覆盖缺口：' + gaps.join(' / ') + '</div>';
          }

          tooltip.innerHTML =
            '<div class="tooltip-time">' + startLabel + (state.bucket === '1d' ? '' : ' ~ ' + endLabel) + '</div>' +
            rowsHtml +
            noteHtml;

          tooltip.classList.add('visible');
          const stageRect = document.getElementById('chartStage').getBoundingClientRect();
          const px = (cx / W) * stageRect.width;
          const tipW = tooltip.offsetWidth || 240;
          const placeLeft = px + tipW + 24 > stageRect.width;
          tooltip.style.left = Math.max(8, placeLeft ? px - tipW - 14 : px + 14) + 'px';
        }

        hitArea.addEventListener('mousemove', handleMove);
        hitArea.addEventListener('mouseleave', () => {
          hoverGroup.style.display = 'none';
          tooltip.classList.remove('visible');
        });
      }

      function renderStaticPanels() {
        document.getElementById('generatedMeta').textContent = '生成时间：' + formatDateTime(DATA.generatedAt);

        const modelList = document.getElementById('modelList');
        if (!DATA.models || DATA.models.length === 0) {
          modelList.innerHTML = '<div style="color:var(--text-muted);font-size:12.5px">暂无编程端 Token 记录</div>';
        } else {
          modelList.innerHTML = DATA.models
            .slice(0, 8)
            .map((m) => {
              const color = m.provider === 'gpt' ? 'var(--gpt-codex)' : 'var(--gem-agy)';
              return (
                '<div class="model-row">' +
                '<span class="model-name"><span class="dot" style="background:' + color + '"></span>' + escapeHtml(m.model) + '</span>' +
                '<span class="model-stats">总 ' + formatCompact(m.totalTokens) + ' · 无缓存 ' + formatCompact(m.noCacheTokens) + ' · ' + formatNumber(m.responses) + ' 次响应</span>' +
                '</div>'
              );
            })
            .join('');
        }

        const sc = DATA.sourceCounts;
        const chips = [
          { name: 'GPT Codex', color: 'var(--gpt-codex)', text: formatNumber(sc.gpt_codex.turns) + ' 轮 / ' + formatNumber(sc.gpt_codex.tokenRows) + ' 条 Token' },
          { name: 'Gemini Antigravity', color: 'var(--gem-agy)', text: formatNumber(sc.gemini_antigravity.turns) + ' 轮 / ' + formatNumber(sc.gemini_antigravity.tokenRows) + ' 条 Token' },
          { name: 'GPT Web', color: 'var(--gpt-web)', text: DATA.webConnected.gpt_web ? formatNumber(sc.gpt_web.turns) + ' 轮' : 'V2 待接入' },
          { name: 'Gemini Web', color: 'var(--gem-web)', text: DATA.webConnected.gemini_web ? formatNumber(sc.gemini_web.turns) + ' 轮' : 'V2 待接入' },
        ];
        document.getElementById('statusStrip').innerHTML = chips
          .map((c) => '<span class="status-chip"><span class="dot" style="background:' + c.color + '"></span>' + c.name + '：' + c.text + '</span>')
          .join('');
      }

      function syncControlButtons() {
        document.querySelectorAll('.segmented').forEach((group) => {
          const key = group.dataset.control;
          group.querySelectorAll('button').forEach((btn) => {
            btn.classList.toggle('active', btn.dataset.val === state[key]);
          });
        });
        document.getElementById('cacheToggleWrap').classList.toggle('visible', state.metric === 'tokens');
      }

      function renderAll() {
        syncControlButtons();
        const { buckets, totals } = aggregate();
        const seriesList = getSeriesConfig();
        renderKpis(totals);
        renderNotice();
        renderChart(buckets, seriesList);
      }

      // Bind segmented controls
      document.querySelectorAll('.segmented').forEach((group) => {
        const key = group.dataset.control;
        group.addEventListener('click', (e) => {
          const btn = e.target.closest('button[data-val]');
          if (!btn) return;
          state[key] = btn.dataset.val;
          renderAll();
        });
      });

      // Theme toggle (light default)
      const themeBtn = document.getElementById('themeToggle');
      themeBtn.addEventListener('click', () => {
        const root = document.documentElement;
        const next = root.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
        root.setAttribute('data-theme', next);
        themeBtn.textContent = next === 'dark' ? '浅色模式' : '深色模式';
        renderAll();
      });

      renderStaticPanels();
      renderAll();
    })();
  </script>
</body>
</html>`;
}

export function generateReportFile(db, exportsDir, { nowMs = Date.now() } = {}) {
  const dataset = extractHourlyDataset(db, { nowMs });
  const html = renderReportHtml(dataset);

  const folderName = `report-${formatDirTimestamp(nowMs)}`;
  const reportDir = path.join(exportsDir, folderName);
  fs.mkdirSync(reportDir, { recursive: true });

  const reportPath = path.join(reportDir, 'report.html');
  fs.writeFileSync(reportPath, html, 'utf8');

  return {
    reportPath,
    dataset,
  };
}
