// Nymlane dashboard. Works in two modes:
//  - live: served by src/server.ts, /api/status and /api/run are available
//  - recorded: static hosting only, the page shows the published routing report

const $ = (id) => document.getElementById(id);
const nf = new Intl.NumberFormat('en-US');
const FLOW_ORDER = ['balance-sync', 'agent-quote', 'testnet-transfer'];
const KIND_LABEL = {
  'user-flow': ['User flows', 'Mixnet only, no fallback'],
  'nym-control': ['Nym connections', 'Network discovery and tunnel access'],
  benchmark: ['Benchmark', 'Used only to measure routing and latency'],
  website: ['Dashboard', 'Page delivery and tunnel checks'],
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

function count(value, label) {
  return `${nf.format(value)} ${label}${value === 1 ? '' : 's'}`;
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
  return el('a', { href: result.explorerUrl, target: '_blank', rel: 'noopener',
    'aria-label': `View transaction ${result.transactionHash} on BscScan` }, shortHex(result.transactionHash));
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
      ['BscScan', txLink(result), true],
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
  } catch {
    const box = $('load-error');
    box.hidden = false;
    $('report-meta').textContent = 'Recorded evidence unavailable';
    box.textContent = 'Unable to load the data. Try the full report or reload the page.';
    $('flows').hidden = true;
    document.querySelector('a[href="#flows"]').hidden = true;
    return;
  }
  renderReportMeta();
  renderLatency();
  renderIp();
  renderBypass();
  renderOutputs();
  renderFlowMap();
  if (board.dataset.state === 'idle') renderPreview();
  $('evidence').hidden = false;
}

function renderReportMeta() {
  const passed = report.status === 'PASS';
  $('report-status').replaceChildren(verdict(passed, passed ? 'Passed' : report.status));
  $('report-meta').textContent = `Recorded ${formatDate(report.collectedAt.startedAt)}`;
}

function renderLatency() {
  const flows = report.flows;
  const max = Math.max(1, ...flows.flatMap((f) => [f.mixnet.median, f.direct.median]));
  $('latency-meta').textContent =
    `${report.environment.runsPerFlow} runs per route, excluding ${seconds(report.tunnel.setupMs)} of tunnel setup.`;

  $('latency-chart').replaceChildren(...flows.map((f) => {
    const { addedMs } = f.overhead;
    const range = f.mixnet.min == null ? '—' : `${nf.format(f.mixnet.min)}–${ms(f.mixnet.max)}`;
    return el('div', { class: 'lat-row' },
      el('div', { class: 'lat-heading' },
        el('span', { class: 'lat-name', text: f.id }),
        el('span', { text: addedMs == null ? '—' : `${addedMs > 0 ? '+' : ''}${ms(addedMs)}` })),
      ['direct', 'mixnet'].map((path) => {
        const value = f[path].median;
        const fill = el('div', { class: `lat-fill ${path}` });
        fill.style.width = `${(value / max) * 100}%`;
        return el('div', { class: 'lat-bar' },
          el('span', { text: path === 'direct' ? 'Direct' : 'Mixnet' }),
          el('div', { class: 'lat-track' }, fill),
          el('span', { class: 'lat-val', text: ms(value) }));
      }),
      el('span', { class: 'lat-range', text: `Mixnet range ${range}` }));
  }));
}

const CHECK_ICON = '<svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true"><circle cx="9" cy="9" r="9" fill="currentColor"/><path d="M5 9.2l2.6 2.6L13 6.4" stroke="#fff" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const CROSS_ICON = '<svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true"><circle cx="9" cy="9" r="9" fill="currentColor"/><path d="M6 6l6 6M12 6l-6 6" stroke="#fff" stroke-width="2" stroke-linecap="round"/></svg>';

function verdict(pass, text) {
  const node = el('span', { class: `verdict ${pass ? 'pass' : 'fail'}` });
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
  $('ip-meta').textContent = `Masked results from ${new URL(echo.service).host}.`;
  const compared = echo.direct.ok && echo.mixnet.ok;
  $('ip-compare').replaceChildren(
    row('direct', 'Direct', echo.direct),
    row('mixnet', 'Mixnet', echo.mixnet),
    compared ? verdict(echo.different, echo.different ? 'Source IPs differed' : 'Source IPs matched')
      : verdict(false, 'Comparison unavailable'),
  );
  $('ip-note').textContent = 'The benchmark compares real IPs before replacing them with example ranges for publication. Times measure the echo requests.';
}

function renderBypass() {
  const { bypass, egress, checks } = report;
  $('bypass-figures').replaceChildren(
    ...[
      ['Bypass attempts blocked', `${bypass.blockedCount}/${bypass.attempts.length}`, bypass.passed],
      ['App TCP attempts', bypass.appConnections, checks.noAppPhaseNativeConnections],
      ['Out-of-tunnel violations', bypass.violations, checks.noViolations],
      [checks.allAppEgressMixnet ? 'App requests via Nym' : 'Total app requests', egress.appRequests, checks.allAppEgressMixnet],
    ].map(([label, value, ok]) => el('div', {},
      el('dt', { text: label }), el('dd', { class: ok ? '' : 'failed', text: value }))),
  );
  $('attempts-summary').closest('details').hidden = false;
  $('attempts-summary').textContent = `Inspect ${bypass.attempts.length} bypass tests`;
  $('attempts-list').replaceChildren(...bypass.attempts.map((a) => el('li', {},
    el('code', { text: a.api }), el('code', { text: a.destination }),
    el('span', { class: a.blocked ? 'blocked' : '', text: a.blocked ? 'blocked' : 'not blocked' }))));
}

function renderOutputs() {
  $('recorded-outputs').replaceChildren(...FLOW_ORDER.map((id) => {
    const flow = report.flows.find((f) => f.id === id);
    if (!flow?.latestResult) return el('div', { class: 'output' }, el('h4', { text: id }), el('p', { class: 'fine', text: 'Not measured.' }));
    return el('div', { class: 'output' }, el('h4', { text: id }),
      el('p', { class: 'output-chain', text: flow.chain }), dl(resultRows(flow.latestResult)));
  }));
}

function rpcMethods(flow) {
  return el('ol', {}, flow.rpcMethods.map((method) => el('li', { text: method })));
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
          r.kind === 'user-flow' ? el('details', { class: 'rpc-list' },
            el('summary', { text: 'RPC methods' }), rpcMethods(r)) : null,
          r.reason ? el('p', { class: 'flow-reason' }, el('b', { text: 'Why clearnet: ' }), r.reason) : null)))));
  }));
}

/* ---------- Status ---------- */

function setHeader(state, text) {
  $('header-status').dataset.state = state;
  $('header-status-text').textContent = text;
}

function renderLiveStatus(s) {
  const source = $('status-source');
  if (s.state === 'ready') {
    setHeader('ready', 'Mixnet ready');
    source.textContent = `Since startup: ${count(s.runsServed, 'successful run')}, ${count(s.blockedAttempts, 'blocked attempt')}, ${count(s.appConnections, 'new TCP connection')}, ${s.appConnectionsOutsideTunnel} outside the tunnel.`;
    source.classList.toggle('failed', s.appConnectionsOutsideTunnel > 0);
  } else if (s.state === 'starting') {
    setHeader('starting', 'Tunnel starting');
    source.textContent = 'Waiting for the first response through Nym…';
  } else {
    setHeader('failed', 'Tunnel unavailable');
    source.textContent = 'Live runs will resume when the tunnel reconnects.';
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
      lastStatus = null;
      $('status-source').textContent = 'Checking the connection to the server…';
      updateRunAvailability();
      setHeader('failed', 'Server unreachable');
      setTimeout(pollStatus, 10_000);
      return;
    }
    setHeader('recorded', 'Recorded only');
    $('header-status').href = '#report';
    $('dispatch').hidden = true;
    for (const link of document.querySelectorAll('a[href="#dispatch"]')) link.hidden = true;
    document.querySelector('.hero-actions a[href="#report"]').className = 'btn btn-primary';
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

function renderPreview() {
  if (!report || running) return;
  const flow = report.registry.find((r) => r.id === selectedFlow());
  if (!flow) return;
  setBoard('idle', 'Idle');
  $('board-result').hidden = true;
  $('board-title').textContent = 'RPC preview';
  boardLog.replaceChildren(
    el('p', { class: 'preview-target', text: flow.chain }),
    el('p', { text: flow.destination }),
    rpcMethods(flow));
  const foot = $('board-foot');
  foot.hidden = false;
  if (flow.id === 'testnet-transfer' && lastStatus?.transfer.configured === false &&
      report.flows.some((f) => f.id === flow.id && f.latestResult)) {
    foot.replaceChildren('Live transfers are off. ', el('a', { href: '#outputs-title', text: 'View the recorded receipt' }));
  } else {
    foot.textContent = 'Run this flow to see live requests and the routing check.';
  }
}

function syncFields() {
  const flow = selectedFlow();
  for (const field of form.querySelectorAll('.field[data-flow]')) field.hidden = field.dataset.flow !== flow;
  showError(null);
  updateRunAvailability();
  renderPreview();
}

function updateRunAvailability() {
  if (!live || running) return;
  const s = lastStatus;
  const flow = selectedFlow();
  let reason = null;
  if (s?.state !== 'ready') reason = 'Waiting for the tunnel…';
  else if (flow === 'testnet-transfer' && !s.transfer.configured) reason = 'Live transfers unavailable';
  else if (flow === 'testnet-transfer' && s.transfer.availableAt && new Date(s.transfer.availableAt) > new Date()) {
    const mins = Math.ceil((new Date(s.transfer.availableAt) - Date.now()) / 60_000);
    reason = `Next transfer opens in ${mins} min`;
  }
  runButton.disabled = Boolean(reason);
  runButton.textContent = reason ?? (flow === 'testnet-transfer' ? 'Send 0.00005 tBNB over Nym' : 'Run over mixnet');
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
    logLine('step', 'start', `${event.flow} accepted`);
  } else if (event.type === 'progress') {
    const p = event.event;
    if (p.status === 'started') return; // the matching egress/done line carries the information
    const kind = p.status === 'failed' ? 'error' : p.status === 'done' ? 'done' : 'step';
    logLine(kind, kind === 'step' ? 'info' : kind, `${p.step}: ${p.message ?? p.status}`, p.durationMs);
  } else if (event.type === 'egress') {
    const e = event.event;
    const methods = e.rpcMethods?.length ? ` (${count(e.rpcMethods.length, 'RPC call')})` : '';
    logLine(e.ok ? 'mixnet' : 'error', 'mixnet', `${e.method} ${e.host} ${e.status ?? 'ERR'}${methods}`, e.durationMs);
  } else if (event.type === 'result') {
    const r = event.result;
    setBoard('done', 'Done');
    const result = $('board-result');
    result.hidden = false;
    result.replaceChildren(
      el('p', { class: 'result-title', text: r.flowId === 'testnet-transfer' ? 'Transfer confirmed on BSC testnet' : `Answer from ${r.chain}` }),
      dl(resultRows(r), 'result-grid'));
  } else if (event.type === 'error') {
    setBoard('failed', 'Failed');
    logLine('error', 'error', event.message);
  }
  if (event.type === 'result' || event.type === 'error') {
    const foot = $('board-foot');
    const s = event.summary;
    foot.hidden = false;
    foot.textContent = s
      ? `${count(s.requests, 'mixnet request')} in ${ms(s.totalMs)}. ${count(s.newBlockedAttempts, 'blocked attempt')}, ${count(s.newViolations, 'out-of-tunnel violation')}.`
      : 'No final routing check received.';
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
  runButton.textContent = 'Crossing the mixnet…';
  $('board-title').textContent = 'Mixnet log';
  boardLog.replaceChildren();
  $('board-result').hidden = true;
  $('board-foot').hidden = true;
  setBoard('running', 'Running…');
  if (matchMedia('(max-width: 62rem)').matches) board.scrollIntoView({ block: 'start' });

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
    if (board.dataset.state === 'running') handleEvent({ type: 'error', message: error.message });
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

pollStatus();
loadReport();
