const byId = id => document.getElementById(id);
const platforms = { qq: 'QQ OneBot', 'qq-official': 'QQ 官方', bili: 'B站', wechat: '微信公众号', 'wechat-personal': '个人微信' };
const quotaLabels = {
  modelRequestsPerDay: ['模型请求', 'requests'], estimatedTokensPerDay: ['估计 token', 'tokens'],
  sendsPerDay: ['发送次数', 'sends'], taskRunsPerDay: ['主动任务', null]
};
let csrf;
let busy = false;

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function notice(message) {
  byId('notice').textContent = message;
  byId('notice').hidden = !message;
}

function pairs(target, entries) {
  byId(target).replaceChildren(...entries.flatMap(([key, value]) => [element('dt', key), element('dd', value)]));
}

const gib = value => (value / (1024 ** 3)).toFixed(1) + ' GiB';

async function change(action) {
  if (busy || !csrf) return;
  busy = true;
  notice('正在提交');
  try {
    const response = await fetch('/api/control', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-DS-CSRF': csrf },
      body: JSON.stringify(action)
    });
    const result = await response.json();
    notice(response.ok ? '操作已完成' : '操作未确认 · ' + result.code);
  } catch { notice('连接中断。请刷新状态确认结果。'); }
  finally { busy = false; await refresh(); }
}

function render(data) {
  csrf = data.csrf;
  byId('connection').textContent = data.online
    ? (data.quiet ? '服务在线 · 静默时段' : '服务在线') : '服务健康检查未通过';
  const restart = byId('restart');
  restart.hidden = !data.restartEnabled;
  restart.disabled = data.restarting;
  byId('platforms').replaceChildren(...Object.entries(platforms).map(([platform, name]) => {
    const tile = element('article', undefined, 'tile');
    const status = !data.enabled[platform] ? '未启用' : data.pauses[platform] ? '已暂停' : '已启用';
    tile.append(element('strong', name), element('p', status));
    if (data.enabled[platform]) {
      const action = element('button', data.pauses[platform] ? '恢复' : '暂停');
      action.onclick = () => change({ kind: 'pause', platform, paused: !data.pauses[platform] });
      tile.append(action);
    }
    return tile;
  }));
  if (!byId('quotas').contains(document.activeElement)) {
    byId('quotas').replaceChildren(...Object.entries(quotaLabels).map(([key, [label, use]]) => {
      const row = element('label');
      const value = element('input');
      value.type = 'number';
      value.min = '1';
      value.step = '1';
      value.value = data.quotas[key];
      const save = element('button', '应用');
      const reset = element('button', '恢复默认');
      save.onclick = () => change({ kind: 'quota', key, value: value.valueAsNumber });
      reset.onclick = () => change({ kind: 'quota', key, value: null });
      row.append(element('span', label + (use ? ' · ' + data.usage[use] : '')), value, save, reset);
      return row;
    }));
  }
  const host = data.host;
  pairs('host', [['在线时长', (host.uptime / 3600).toFixed(1) + ' 小时'], ['负载 / 核心', host.load.toFixed(2) + ' / ' + host.cores],
    ['可用内存', gib(host.freeMemory) + ' / ' + gib(host.totalMemory)], ['磁盘余量', gib(host.freeDisk) + ' / ' + gib(host.diskBytes)]]);
  pairs('inbox', Object.entries(data.inbox));
  byId('issues').replaceChildren(...data.issues.map(item => element('li', '#' + item.episodeId + ' · ' + item.stage)));
  byId('reviews').replaceChildren(...data.reviews.map(item => element('li', '#' + item.episodeId + ' · 待审核 · ' + item.platform)));
  pairs('tasks', Object.entries(data.tasks.counts ?? {}));
  byId('task-issues').replaceChildren(...data.tasks.issues.map(item =>
    element('li', '任务 #' + item.runId + ' · ' + item.type + ' · ' + item.stage)));
  pairs('media', Object.entries(data.media ?? {}).filter(([, value]) => typeof value === 'number'));
}

async function refresh() {
  if (busy || document.hidden) return;
  try {
    const status = await fetch('/api/status');
    if (!status.ok) throw new Error();
    render(await status.json());
    const response = await fetch('/api/logs');
    const log = await response.json();
    byId('logs').textContent = log.logs === null ? '当前服务用户没有可读的日志。'
      : (log.logs ?? []).map(item => [item.time, item.event, item.code].filter(Boolean).join('  ')).join('\n');
  } catch { byId('connection').textContent = '控制台未连接'; }
}

byId('restart').onclick = () => {
  if (confirm('重启 DS-system？正在发送的消息可能需要手动核对。')) change({ kind: 'restart' });
};
await refresh();
setInterval(refresh, 5000);
