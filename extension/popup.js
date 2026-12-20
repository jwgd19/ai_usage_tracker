const el = (id) => document.getElementById(id);

function fmtTime(ms) {
  if (!ms) return '尚未同步';
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function updateUrlPreview() {
  const idx = Math.max(0, Math.trunc(Number(el('googleIdxInput').value) || 0));
  el('geminiUrlPreview').textContent = `目标页：myactivity.google.com/u/${idx}/product/gemini`;
}

function renderState(state) {
  const { settings, lastSync, pendingCount, syncInFlight, bridgeHealth } = state;

  el('portInput').value = settings.port ?? 47831;
  el('googleIdxInput').value = settings.googleAccountIndex ?? 0;
  el('tokenInput').value = settings.token ?? '';
  el('autoSyncCheck').checked = settings.autoSyncEnabled !== false;
  updateUrlPreview();

  const badge = el('bridgeBadge');
  if (!settings.token) {
    badge.textContent = '待填密钥';
    badge.className = 'badge warn';
  } else if (bridgeHealth?.reachable) {
    badge.textContent = '本机已连接';
    badge.className = 'badge ok';
  } else {
    badge.textContent = bridgeHealth?.error === 'http_401' ? '密钥不匹配' : '接收器未启动';
    badge.className = 'badge warn';
  }

  const g = lastSync?.gpt_web || {};
  el('gptStatus').textContent = g.error
    ? `状态：${g.error.startsWith('partial_') ? '部分同步' : g.status}（${g.error}）`
    : `上次同步：${fmtTime(g.at)}`;
  el('gptCount').textContent = g.at ? `+${g.added ?? 0} / ${g.seen ?? 0}` : '--';

  const m = lastSync?.gemini_web || {};
  const skipNote = m.skipped ? ` · 跳过 ${m.skipped} 条非提问` : '';
  el('gemStatus').textContent = m.error
    ? `状态：${m.error.startsWith('partial_') ? '部分同步' : m.status}（${m.error}）`
    : `上次同步：${fmtTime(m.at)}${skipNote}`;
  el('gemCount').textContent = m.at || m.seen ? `+${m.added ?? 0} / ${m.seen ?? 0}` : '--';

  const d = state.geminiDiagnostic;
  const stages = { open: '打开页面', load: '等待加载', tab: '检查标签页', inject: '读取活动',
    parse: '解析时间', hash: '生成指纹', checkpoint: '保存进度', scroll: '滚动加载', done: '已完成' };
  el('gemDiag').textContent = d ? [
    'Gemini · ' + (stages[d.stage] || d.stage), '第 ' + d.page + ' 次读取',
    '分页请求 ' + (d.loads || 0), '卡片 ' + d.cards, '识别 ' + d.seen, '时间异常 ' + d.invalid,
    d.oldest && '最早活动 ' + fmtTime(d.oldest),
    d.details && '详情入口 ' + d.details,
    ({ enabled: '有分页按钮', disabled: '分页按钮不可用', hidden: '分页按钮隐藏', absent: '未见分页按钮' })[d.buttonState],
    d.httpError ? '活动页请求 HTTP ' + d.httpError : '',
    d.busy && '仍在加载', d.historyEnd ? '已同步至历史起点' : d.endLabel && '已到末页', d.retryButton && '页面提示重试',
    d.error === 'partial_history_unverified' ? '未能验证更早历史' : d.error,
    d.finishedAt && Math.round((d.finishedAt - d.startedAt)/1000) + ' 秒',
    !d.finishedAt && !syncInFlight && '上次采集中断',
  ].filter(Boolean).join(' · ') : '';
  el('gem90Btn').disabled = Boolean(syncInFlight);
  const queueEl = el('queueInfo');
  if (pendingCount > 0) {
    queueEl.style.display = 'block';
    queueEl.textContent = `待补传队列：${pendingCount} 批（接收器启动后自动补传）`;
  } else {
    queueEl.style.display = 'none';
  }

  el('syncBtn').disabled = Boolean(syncInFlight);
  el('sync90Btn').disabled = Boolean(syncInFlight);
  el('syncBtn').textContent = syncInFlight ? '同步中，请稍候...' : '立即同步并更新报告';
}

async function refreshState() {
  const state = await chrome.runtime.sendMessage({ type: 'GET_STATE' });
  renderState(state);
}

el('googleIdxInput').addEventListener('input', updateUrlPreview);

el('saveBtn').addEventListener('click', async () => {
  el('feedbackMsg').textContent = '保存中...';
  const res = await chrome.runtime.sendMessage({
    type: 'SAVE_SETTINGS',
    settings: {
      port: Number(el('portInput').value),
      googleAccountIndex: Number(el('googleIdxInput').value),
      token: el('tokenInput').value,
      autoSyncEnabled: el('autoSyncCheck').checked,
      autoSyncIntervalDays: 7,
    },
  });
  await refreshState();
  el('feedbackMsg').textContent = res?.ok
    ? res.clearedQueue
      ? '配置已保存（已自动清空旧待传队列）。'
      : '配置已保存。'
    : `保存失败：${res?.error || 'unknown'}`;
});

async function triggerSync(lookbackDays, source) {
  el('gem90Btn').disabled = true;
  el('syncBtn').disabled = true;
  el('sync90Btn').disabled = true;
  el('syncBtn').textContent = '同步中，请稍候...';
  el('feedbackMsg').textContent = source ? '正在单独回溯 Gemini…' : '正在浏览器内识别活动并提取时间戳，正文不会发送到接收器…';
  try {
    const res = await chrome.runtime.sendMessage({ type: 'SYNC_NOW', lookbackDays, source });
    await refreshState();
    if (res?.ok) {
      el('feedbackMsg').textContent = '同步完成！最新离线报告已刷新到 exports/latest/report.html。';
    } else {
      el('feedbackMsg').textContent = `同步结束（部分需留意）：${res?.error || '请查看上方两站状态'}`;
    }
  } catch (err) {
    el('feedbackMsg').textContent = `同步出错：${err.message}`;
    await refreshState();
  }
}

el('syncBtn').addEventListener('click', () => triggerSync(null));
el('gem90Btn').addEventListener('click', () => triggerSync(90, 'gemini_web'));
el('sync90Btn').addEventListener('click', () => triggerSync(90));

refreshState();

chrome.storage.onChanged.addListener(changes => {
  if (changes.lastSync || changes.geminiDiagnostic) refreshState();
  if (changes.lastSync) setTimeout(refreshState, 1500);
});
