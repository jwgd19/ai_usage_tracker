# AI Usage Tracker（GPT vs Gemini 本地离线用量对比）

轻量、纯本地离线运行的 Windows 工具，零第三方依赖（基于 Node.js 24+ 内置 SQLite 与 `zlib`），用来长期统计并可视化对比 **GPT（青绿色系）** 与 **Gemini（蓝紫色系）** 两大生态的使用情况。

## 快速使用（V1）

1. 直接双击项目根目录的 **`Report.cmd`**。
2. 程序会自动只读增量扫描本机的：
   - **GPT Codex**（`~/.codex/sessions/*.jsonl` 与 `.jsonl.zst`）
   - **Gemini Antigravity**（`~/.gemini/antigravity/brain/*/.system_generated/logs/transcript.jsonl`）
3. 随后在 `exports/report-YYYYMMDD-HHMMSS/report.html` 生成纯离线交互报告，并用默认浏览器自动打开。

## 报告功能说明

- **时间范围**：`7 天 / 30 天 / 90 天 / 全部`
- **聚合粒度**：`每小时 / 每 6 小时 / 每天 / 每周`
- **统计指标**：
  - **交互次数（默认）**：按用户主动发起的对话轮次（User Turns）计数，排除编程 Agent 内部工具调用和子代理自动步骤。
  - **消耗 Token**：默认显示**总 Token（含缓存）**，可一键切换**不含缓存**；仅统计拥有本地精确日志的编程端，网页端绝不估算。
- **展示维度**：`总览 Total`（GPT vs Gemini）或 `分端 Granular`（4 条同色系深浅线）。
- **主题外观**：默认浅色清爽风，右上角支持一键切换深色模式。

## 常用命令

```powershell
# 仅增量扫描本地日志
npm run scan

# 扫描并生成离线报告（不自动弹窗可加 --no-open）
node src/cli.mjs report --no-open

# 查看数据库统计摘要
npm run status

# 运行离线单元测试（仅使用临时合成样本，不读取真实日志）
npm test
```

## 隐私说明

所有统计数据保存在本地 `usage.sqlite`（已加入 `.gitignore`），绝不采集或存储任何对话正文、提示词、AI 回复、思考文本、网页标题、URL、Cookie 或本机绝对路径。详见 [PRIVACY.md](./PRIVACY.md)。
