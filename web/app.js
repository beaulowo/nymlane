// Nymlane dashboard. Works in two modes:
//  - live: served by src/server.ts, /api/status and /api/run are available
//  - recorded: static hosting only, the page shows the published routing report

const $ = (id) => document.getElementById(id);
const nf = new Intl.NumberFormat('en-US');
const FLOW_ORDER = ['balance-sync', 'agent-quote', 'testnet-transfer'];
const KIND_LABEL = {
  'user-flow': ['User flows', 'Mixnet only, no fallback'],
  'nym-control': ['Nym control plane', 'Needed before a packet can enter the mixnet'],
  benchmark: ['Report harness', 'Benchmark runs only, never handed to a flow'],
  website: ['This website', 'Browser to dashboard'],
};

let report = null;
let live = false;
let lastStatus = null;

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else node.setAttribute(key, value === true ? '' : value);
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

function ms(value) {
  return value === null || value === undefined ? '—' : `${nf.format(Math.round(value))} ms`;
}

function seconds(value) {
  return value === null || value === undefined ? '—' : `${(value / 1000).toFixed(1)} s`;
}

// Trims long decimal strings without float rounding (balances can exceed 2^53 wei).
function decimal(value, maxDecimals = 6) {
  const [whole = '0', fraction = ''] = String(value).split('.');
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const cut = fraction.slice(0, maxDecimals).replace(/0+$/, '');
  return cut ? `${grouped}.${cut}` : grouped;
}

function shortHex(hex, head = 10, tail = 8) {
  return hex && hex.length > head + tail + 1 ? `${hex.slice(0, head)}…${hex.slice(-tail)}` : hex;
}

function formatDate(iso) {
  return new Date(iso).toLocaleString('en-US', {
    year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', timeZoneName: 'short',
  });
}

function dl(rows, className) {
  return el('dl', { class: className },
    rows.flatMap(([term, value, mono]) => [
      el('dt', { text: term }),
      el('dd', { class: mono ? 'mono' : undefined }, value),
    ]));
}

function txLink(result) {
  return el('a', { href: result.explorerUrl, target: '_blank', rel: 'noopener' }, shortHex(result.transactionHash));
}

/* ---------- Flow result rendering (shared by live runs and recorded outputs) ---------- */

function resultRows(result) {
  if (result.flowId === 'balance-sync') {
    return [
      ['Address', shortHex(result.address, 8, 6), true],
      ['Block', nf.format(Number(result.blockNumber))],
      ['BNB', decimal(result.native.formatted, 4)],
      ...result.tokens.map((t) => [t.symbol, decimal(t.formatted, 4)]),
      ['Nonce', nf.format(result.nonce)],
    ];
  }
  if (result.flowId === 'agent-quote') {
    return [
      ['Block', nf.format(Number(result.blockNumber))],
      ['Gas price', `${decimal(result.gasPriceGwei, 4)} gwei`],
      ...result.quotes.map((q) => [
        `${decimal(q.amountInFormatted)} BNB`,
        `${decimal(q.amountOutFormatted, 4)} ${q.tokenOut.symbol}`,
      ]),
      ['Router', 'PancakeSwap V2'],
    ];
  }
  if (result.flowId === 'testnet-transfer') {
    return [
      ['Status', result.status === 'success' ? 'Confirmed' : result.status],
      ['Tx', txLink(result), true],
      ['Block', nf.format(Number(result.blockNumber))],
      ['Value', `${result.value.formatted} ${result.value.symbol}`],
      ['Fee', `${result.fee.formatted} ${result.fee.symbol}`],
      ['Nonce', String(result.nonce)],
    ];
  }
  return [['Result', JSON.stringify(result)]];
}

/* ---------- Report ---------- */

async function loadReport() {
  try {
    const res = await fetch('./routing-report.json', { cache: 'no-cache' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    report = await res.json();
  } catch (error) {
    const box = $('load-error');
    box.hidden = false;
    box.textContent = `The routing report could not be loaded (${error.message}). The Markdown report link below still works.`;
    $('latency-meta').textContent = 'Report unavailable';
    return;
  }
  renderReportMeta();
  renderLatency();
  renderIp();
  renderBypass();
  renderOutputs();
  renderFlowMap();
  if (!live) renderRecordedStatus();
}

function renderReportMeta() {
  const passed = report.status === 'PASS';
  const meta = $('report-meta');
  meta.replaceChildren(
    el('strong', { text: passed ? 'All checks passed' : `Status ${report.status}` }),
    `. Collected ${formatDate(report.collectedAt.startedAt)} on Node ${report.environment.node}, ${report.environment.runsPerFlow} runs per flow on each path.`,
  );
  $('report-source').textContent =
    `Generated from ${report.evidenceFile}. Raw evidence stays private because it contains the real echo IPs; the published report masks them.`;
}

function renderLatency() {
  const flows = FLOW_ORDER.map((id) => report.flows.find((f) => f.id === id)).filter(Boolean);
  const max = Math.max(...flows.map((f) => f.mixnet.median ?? 0), ...flows.map((f) => f.direct.median ?? 0));
  $('latency-meta').textContent =
    `Median of ${report.environment.runsPerFlow} runs per path. Tunnel setup took ${seconds(report.tunnel.setupMs)} once, before the first flow, and is not included.`;

  const chart = $('latency-chart');
  chart.replaceChildren(
    el('div', { class: 'lat-legend' },
      el('span', {}, el('span', { class: 'swatch swatch-direct' }), 'Direct clearnet baseline'),
      el('span', {}, el('span', { class: 'swatch swatch-mixnet' }), 'Nym mixnet')),
    ...flows.map((f) =>
      el('div', { class: 'lat-row' },
        el('div', { class: 'lat-name', text: f.id }),
        el('div', { class: 'lat-bars' },
          ['direct', 'mixnet'].map((path) => {
            const value = f[path].median;
            const bar = el('div', { class: 'lat-bar' },
              el('div', { class: 'lat-track' }, el('div', { class: `lat-fill ${path}` })),
              el('span', { class: 'lat-val', text: ms(value) }));
            bar.querySelector('.lat-fill').style.width = `${((value ?? 0) / max) * 100}%`;
            return bar;
          })))),
  );

  const table = $('latency-table');
  table.tHead.replaceChildren(el('tr', {},
    ['Flow', 'Direct', 'Mixnet', 'Added', 'Mixnet range'].map((h) => el('th', { scope: 'col', text: h }))));
  table.tBodies[0].replaceChildren(...flows.map((f) => el('tr', {},
    el('th', { scope: 'row', style: 'text-align:left;font-weight:500' }, el('code', { text: f.id })),
    el('td', { text: ms(f.direct.median) }),
    el('td', { text: ms(f.mixnet.median) }),
    el('td', { text: `+${nf.format(f.overhead.addedMs)} ms` }),
    el('td', { text: `${nf.format(f.mixnet.min)}–${nf.format(f.mixnet.max)} ms` }),
  )));
}

const CHECK_ICON = '<svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true"><circle cx="9" cy="9" r="9" fill="currentColor"/><path d="M5 9.2l2.6 2.6L13 6.4" stroke="#fff" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const CROSS_ICON = '<svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true"><circle cx="9" cy="9" r="9" fill="currentColor"/><path d="M6 6l6 6M12 6l-6 6" stroke="#fff" stroke-width="2" stroke-linecap="round"/></svg>';

function verdict(pass, text) {
  const node = el('p', { class: `verdict ${pass ? 'pass' : 'fail'}` });
  node.innerHTML = pass ? CHECK_ICON : CROSS_ICON;
  node.append(text);
  return node;
}

function renderIp() {
  const { echo } = report;
  const row = (path, label, data) => el('div', { class: `ip-row ${path}` },
    el('span', { class: 'ip-path', text: label }),
    el('span', { class: 'ip-addr', text: data.ok ? data.masked : 'no response' }),
    el('span', { class: 'ip-ms', text: ms(data.durationMs) }));
  $('ip-compare').replaceChildren(
    row('direct', 'Direct', echo.direct),
    row('mixnet', 'Mixnet', echo.mixnet),
    verdict(echo.different, echo.different ? 'The echo service saw a different address through the mixnet' : 'Addresses matched'),
  );
  $('ip-note').textContent =
    `Asked ${new URL(echo.service).host}. Real addresses are replaced with reserved documentation ranges before publishing, one per path, so the comparison holds without exposing the host.`;
}

function renderBypass() {
  const { bypass } = report;
  $('bypass-figures').replaceChildren(
    ...[
      ['Direct attempts blocked', `${bypass.blockedCount}/${bypass.attempts.length}`],
      ['Native TCP in app phase', String(bypass.appConnections)],
      ['Violations', String(bypass.violations)],
    ].map(([t, v]) => el('div', {}, el('dt', { text: t }), el('dd', { text: v }))),
  );
  $('bypass-meta').textContent = bypass.passed
    ? 'Every direct egress attempt from the app phase was refused'
    : 'At least one direct attempt was not blocked';
  $('attempts-summary').textContent = `Blocked direct attempts (${bypass.attempts.length})`;
  $('attempts-list').replaceChildren(...bypass.attempts.map((a) => el('li', {},
    el('code', { text: a.api }), ' to ', el('code', { text: a.destination }), ' ',
    el('span', { class: a.blocked ? 'blocked' : '', text: a.blocked ? 'blocked' : 'not blocked' }))));
}

function renderOutputs() {
  $('recorded-outputs').replaceChildren(...FLOW_ORDER.map((id) => {
    const flow = report.flows.find((f) => f.id === id);
    if (!flow?.latestResult) return el('div', { class: 'output' }, el('h4', { text: id }), el('p', { class: 'fine', text: 'Not measured.' }));
    return el('div', { class: 'output' }, el('h4', { text: id }), dl(resultRows(flow.latestResult)));
  }));
}

function renderFlowMap() {
  const kinds = ['user-flow', 'nym-control', 'benchmark', 'website'];
  $('flow-map').replaceChildren(...kinds.map((kind) => {
    const items = report.registry.filter((r) => r.kind === kind);
    if (!items.length) return null;
    const [title, sub] = KIND_LABEL[kind];
    return el('div', { class: 'flow-group' },
      el('div', { class: 'flow-group-head' }, el('h3', { text: title }), el('span', { text: sub })),
      el('ul', { class: 'flow-list' }, items.map((r) => el('li', { class: 'flow-item' },
        el('span', { class: `route-badge ${r.route}`, text: r.route === 'mixnet' ? 'Mixnet' : 'Clearnet' }),
        el('div', { class: 'flow-item-body' },
          el('div', { class: 'flow-item-top' },
            el('code', { text: r.id }),
            el('span', { class: 'flow-dest', text: r.destination })),
          el('p', { class: 'flow-summary', text: r.summary }),
          r.reason ? el('p', { class: 'flow-reason' }, el('b', { text: 'Why clearnet: ' }), r.reason) : null)))));
  }));
}

/* ---------- Status ---------- */

function setStat(id, value, tone, note) {
  const node = $(id);
  node.textContent = value;
  if (tone) node.dataset.tone = tone; else delete node.dataset.tone;
  if (note !== undefined) $(`${id}-note`).textContent = note;
}

function setHeader(state, text) {
  $('header-status').dataset.state = state;
  $('header-status-text').textContent = text;
}

function renderRecordedStatus() {
  if (!report) return;
  setHeader('recorded', 'Recorded evidence');
  $('status-source').textContent = `From the published benchmark, ${formatDate(report.collectedAt.startedAt)}`;
  const b = report.bypass;
  setStat('stat-guard', b.passed ? 'Fail-closed' : 'Check failed', b.passed ? 'ok' : 'bad', `${b.blockedCount} of ${b.attempts.length} direct attempts blocked`);
  setStat('stat-tunnel', seconds(report.tunnel.setupMs), 'mix', `Setup time, ${report.tunnel.hosts.length} tunnel hosts`);
  setStat('stat-tcp', String(b.appConnections), b.appConnections === 0 ? 'ok' : 'bad');
  setStat('stat-violations', String(b.violations), b.violations === 0 ? 'ok' : 'bad');
}

function renderLiveStatus(s) {
  const uptime = s.startedAt ? `live since ${new Date(s.startedAt).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' })}` : '';
  $('status-source').textContent = s.state === 'ready'
    ? `Live from this server, ${uptime}, ${s.runsServed} run${s.runsServed === 1 ? '' : 's'} served`
    : 'Live from this server';
  if (s.state === 'ready') {
    setHeader('ready', 'Mixnet tunnel ready');
    setStat('stat-guard', 'Fail-closed', 'ok', `${s.blockedAttempts} direct attempt${s.blockedAttempts === 1 ? '' : 's'} blocked since start`);
    setStat('stat-tunnel', 'Ready', 'mix', `Set up in ${seconds(s.tunnel?.setupMs)}, ${s.tunnelHostCount} tunnel hosts`);
    setStat('stat-tcp', String(s.appConnections), undefined, 'Tunnel reconnects only; anything else counts as a violation');
    setStat('stat-violations', String(s.appConnectionsOutsideTunnel), s.appConnectionsOutsideTunnel === 0 ? 'ok' : 'bad');
  } else if (s.state === 'starting') {
    setHeader('starting', 'Tunnel starting');
    setStat('stat-guard', 'Waiting', undefined, 'Installed once the tunnel is ready');
    setStat('stat-tunnel', 'Starting', undefined, 'Usually 10 to 30 seconds');
    setStat('stat-tcp', '—');
    setStat('stat-violations', '—');
  } else {
    setHeader('failed', 'Tunnel unavailable');
    setStat('stat-guard', 'Closed', 'ok', 'No flow can run without the tunnel');
    setStat('stat-tunnel', 'Retrying', 'bad', s.error ?? 'The Nym tunnel could not start');
    setStat('stat-tcp', '—');
    setStat('stat-violations', '—');
  }
  updateRunAvailability();
}

async function pollStatus() {
  try {
    const res = await fetch('./api/status', { cache: 'no-store' });
    if (!res.ok || !res.headers.get('content-type')?.includes('json')) throw new Error('no api');
    lastStatus = await res.json();
    live = true;
    renderLiveStatus(lastStatus);
    setTimeout(pollStatus, lastStatus.state === 'ready' ? 20_000 : 4_000);
  } catch {
    if (live) {
      // The server was reachable before; keep trying quietly.
      setHeader('failed', 'Server unreachable');
      setTimeout(pollStatus, 10_000);
      return;
    }
    live = false;
    renderRecordedStatus();
    setRunnerOffline();
  }
}

/* ---------- Runner ---------- */

const form = $('run-form');
const runButton = $('run-button');
const board = $('board');
const boardLog = $('board-log');
let running = false;
let runStart = 0;

function selectedFlow() {
  return form.querySelector('input[name="flow"]:checked').value;
}

function syncFields() {
  const flow = selectedFlow();
  for (const field of form.querySelectorAll('.field[data-flow]')) field.hidden = field.dataset.flow !== flow;
  showError(null);
  updateRunAvailability();
}

function setRunnerOffline() {
  runButton.disabled = true;
  runButton.textContent = 'Live runs need the Nymlane server';
  $('run-note').textContent = 'This copy of the page is static. Run `npm run serve` locally to send flows over the mixnet, or read the recorded evidence below.';
}

function updateRunAvailability() {
  if (!live || running) return;
  const s = lastStatus;
  const flow = selectedFlow();
  let reason = null;
  if (s?.state !== 'ready') reason = 'Waiting for the tunnel';
  else if (flow === 'testnet-transfer' && !s.transfer.configured) reason = 'Testnet transfers are off here';
  else if (flow === 'testnet-transfer' && s.transfer.availableAt && new Date(s.transfer.availableAt) > new Date()) {
    const mins = Math.ceil((new Date(s.transfer.availableAt) - Date.now()) / 60_000);
    reason = `Next transfer opens in ${mins} min`;
  }
  runButton.disabled = Boolean(reason);
  runButton.textContent = reason ?? 'Run over mixnet';
}

function showError(message, fieldId) {
  const box = $('run-error');
  for (const input of form.querySelectorAll('input[aria-invalid]')) input.removeAttribute('aria-invalid');
  if (!message) { box.hidden = true; box.textContent = ''; return; }
  box.hidden = false;
  box.textContent = message;
  if (fieldId) {
    const input = $(fieldId);
    input.setAttribute('aria-invalid', 'true');
    input.setAttribute('aria-describedby', 'run-error');
    input.focus();
  }
}

function clock() {
  return `+${((performance.now() - runStart) / 1000).toFixed(1)}s`;
}

function logLine(kind, label, text, duration) {
  $('board-empty')?.remove();
  const atBottom = boardLog.scrollHeight - boardLog.scrollTop - boardLog.clientHeight < 24;
  boardLog.append(el('div', { class: 'log-line' },
    el('span', { class: 'log-time', text: clock() }),
    el('span', { class: 'log-kind', 'data-kind': kind, text: label }),
    el('span', { class: 'log-text', text }),
    el('span', { class: 'log-ms', text: duration === undefined ? '' : ms(duration) })));
  if (atBottom) boardLog.scrollTop = boardLog.scrollHeight;
}

function setBoard(state, text) {
  board.dataset.state = state;
  $('board-state').textContent = text;
}

function handleEvent(event) {
  if (event.type === 'accepted') {
    logLine('step', 'start', `${event.flow} accepted by the shielded runtime`);
  } else if (event.type === 'progress') {
    const p = event.event;
    if (p.status === 'started') return; // the matching egress/done line carries the information
    const kind = p.status === 'failed' ? 'error' : p.status === 'done' ? 'done' : 'step';
    logLine(kind, kind === 'step' ? 'info' : kind, `${p.step}: ${p.message ?? p.status}`, p.durationMs);
  } else if (event.type === 'egress') {
    const e = event.event;
    const methods = e.rpcMethods?.length ? ` (${e.rpcMethods.length} RPC call${e.rpcMethods.length === 1 ? '' : 's'})` : '';
    logLine(e.ok ? 'mixnet' : 'error', 'mixnet', `${e.method} ${e.host} ${e.status ?? 'ERR'}${methods}`, e.durationMs);
  } else if (event.type === 'result') {
    const s = event.summary;
    const r = event.result;
    setBoard('done', 'Done');
    const result = $('board-result');
    result.hidden = false;
    result.replaceChildren(
      el('p', { class: 'result-title', text: r.flowId === 'testnet-transfer' ? 'Transfer confirmed on BSC testnet' : `Answer from ${r.chain}` }),
      dl(resultRows(r), 'result-grid'));
    const foot = $('board-foot');
    foot.hidden = false;
    foot.textContent = `${s.requests} mixnet request${s.requests === 1 ? '' : 's'}, ${ms(s.totalMs)} end to end. No connection opened outside the tunnel.`;
  } else if (event.type === 'error') {
    setBoard('failed', 'Failed');
    logLine('error', 'error', event.message);
    const foot = $('board-foot');
    foot.hidden = false;
    foot.textContent = 'The run stopped without a clearnet retry. Nothing left the host outside the mixnet.';
  }
}

async function run(event) {
  event.preventDefault();
  if (running || runButton.disabled) return;
  const flow = selectedFlow();
  const body = { flow };
  if (flow === 'balance-sync') {
    const address = $('run-address').value.trim();
    if (!/^0x[0-9a-fA-F]{40}$/.test(address)) return showError('Enter a 0x address with 40 hex characters.', 'run-address');
    body.address = address;
  } else if (flow === 'agent-quote') {
    const amount = $('run-amount').value.trim();
    const n = Number(amount);
    if (!/^\d+(\.\d{1,18})?$/.test(amount) || !(n > 0) || n > 100_000) return showError('Enter an amount above 0 and up to 100,000 BNB.', 'run-amount');
    body.amount = amount;
  }
  showError(null);

  running = true;
  runStart = performance.now();
  runButton.disabled = true;
  runButton.textContent = 'Crossing the mixnet';
  boardLog.replaceChildren();
  $('board-result').hidden = true;
  $('board-foot').hidden = true;
  setBoard('running', 'Running');

  try {
    const res = await fetch('./api/run', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error ?? `The server answered HTTP ${res.status}.`);
    }
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value;
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (line) handleEvent(JSON.parse(line));
      }
    }
    if (board.dataset.state === 'running') handleEvent({ type: 'error', message: 'The connection closed before the run finished.' });
  } catch (error) {
    if (board.dataset.state === 'running' && boardLog.childElementCount === 0) setBoard('idle', 'Idle');
    showError(error.message);
    if (board.dataset.state === 'running') setBoard('failed', 'Failed');
  } finally {
    running = false;
    // Refresh counters and the transfer cooldown right after a run.
    pollStatusOnce();
  }
}

async function pollStatusOnce() {
  try {
    const res = await fetch('./api/status', { cache: 'no-store' });
    lastStatus = await res.json();
    renderLiveStatus(lastStatus);
  } catch {
    updateRunAvailability();
  }
}

form.addEventListener('change', (e) => { if (e.target.name === 'flow') syncFields(); });
form.addEventListener('input', (e) => { if (e.target.matches('[aria-invalid]')) showError(null); });
form.addEventListener('submit', run);
syncFields();

await pollStatus();
await loadReport();
