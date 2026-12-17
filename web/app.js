const $ = (id) => document.getElementById(id);
const nf = new Intl.NumberFormat('en-US');
const FLOW_ORDER = ['balance-sync', 'opbnb-sync', 'agent-quote', 'testnet-transfer', 'testnet-wbnb-wrap'];
const KIND_LABEL = {
  'user-flow': ['User flows', 'Mixnet only, no fallback'],
  'nym-control': ['Nym connections', 'Network discovery and tunnel access'],
  benchmark: ['Benchmark', 'Used only to measure routing and latency'],
  website: ['Dashboard', 'Page delivery and tunnel checks'],
};

let report = null;
let statusTimer;
let statusRequest;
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
  if (result.flowId === 'opbnb-sync') {
    return [
      ['Chain', 'opBNB Mainnet (204)'],
      ['Address', shortHex(result.address, 8, 6), true],
      ['Block', nf.format(Number(result.blockNumber))],
      ['BNB', decimal(result.native.formatted)],
      ['WBNB', decimal(result.wbnb.formatted)],
      ['Gas price', `${decimal(result.gasPriceGwei, 9)} gwei`],
      ['Multicall3', result.multicall3Verified ? 'Verified' : 'Unverified'],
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
      ...(result.spotPriceUsd ? [['DeFiLlama BNB/USD', `$${decimal(result.spotPriceUsd.priceUsd, 2)}`]] : []),
    ];
  }
  if (result.flowId === 'testnet-wbnb-wrap') {
    return [
      ['Status', result.status === 'success' ? 'Confirmed' : result.status],
      ['BscScan', txLink(result), true],
      ['Block', nf.format(Number(result.blockNumber))],
      ['Wrapped', `${result.value.formatted} ${result.value.symbol}`],
      ['WBNB delta', `+${decimal(result.wbnbDelta.formatted, 6)} WBNB`],
      ['Deposit event', result.depositEventVerified ? 'Verified' : 'Missing'],
      ['Fee', `${result.fee.formatted} ${result.fee.symbol}`],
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
        return el('div', { class: 'lat-bar' },
          el('span', { text: path === 'direct' ? 'Direct' : 'Mixnet' }),
          el('progress', { class: `lat-track ${path}`, max, value: value ?? 0, 'aria-hidden': 'true' }),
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

function exitNodeInfo(match) {
  if (!match?.matched) return null;
  return el('p', { class: 'exit-node' },
    el('strong', { text: `Verified Nym Node #${match.nodeId}` }),
    match.location, el('span', { text: `Ed25519 ${shortHex(match.ed25519Key, 8, 6)}` }));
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
  const node = exitNodeInfo(echo.exitNodeMatch);
  if (node) $('ip-compare').append(node);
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
  const nc = bypass.negativeControl;
  const control = $('negative-control');
  control.hidden = !nc;
  if (nc) {
    control.replaceChildren('Negative control ', verdict(nc.passed,
      nc.passed ? `PASS — caught raw TCP to ${nc.target}` : nc.status ?? 'FAIL'));
  }
  $('attempts-summary').closest('details').hidden = false;
  $('attempts-summary').textContent = `Inspect ${bypass.attempts.length} bypass tests`;
  $('attempts-list').replaceChildren(...bypass.attempts.map((a) => el('li', {},
    el('code', { text: a.api }), el('code', { text: a.destination }),
    el('span', { class: a.blocked ? 'blocked' : '', text: a.blocked ? 'blocked' : 'not blocked' }))));
}

function renderOutputs() {
  const flows = FLOW_ORDER.map((id) => report.flows.find((f) => f.id === id)).filter(Boolean);
  $('recorded-outputs').replaceChildren(...flows.map((flow) => {
    const { id } = flow;
    if (!flow.latestResult) return el('div', { class: 'output' }, el('h4', { text: id }), el('p', { class: 'fine', text: 'Not measured.' }));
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
    setHeader('ready', 'Server ready');
    source.textContent = `Since startup: ${count(s.runsServed, 'successful run')}, ${count(s.blockedAttempts, 'blocked attempt')}, ${count(s.appConnections, 'new TCP connection')}, ${s.appConnectionsOutsideTunnel} outside the tunnel.`;
    source.classList.toggle('failed', s.appConnectionsOutsideTunnel > 0);
  } else if (s.state === 'starting') {
    setHeader('starting', 'Server starting');
    source.textContent = 'Waiting for the first response through Nym…';
  } else {
    setHeader('failed', 'Server unavailable');
    source.textContent = 'Server runs will resume when the tunnel reconnects.';
  }
  updateRunAvailability();
}

// Only server runs need status checks.
function stopPolling() {
  clearTimeout(statusTimer);
  statusRequest?.abort();
}

async function pollStatus() {
  stopPolling();
  statusRequest = new AbortController();
  const { signal } = statusRequest;
  try {
    const res = await fetch('./api/status', { cache: 'no-store', signal });
    if (!res.ok || !res.headers.get('content-type')?.includes('json')) throw new Error('no api');
    const status = await res.json();
    if (signal.aborted) return;
    const transferChanged = lastStatus?.transfer.configured !== status.transfer.configured;
    lastStatus = status;
    renderLiveStatus(status);
    if (transferChanged && board.dataset.state === 'idle' && selectedFlow() === 'testnet-transfer') renderPreview();
    statusTimer = setTimeout(pollStatus, status.state === 'ready' ? 20_000 : 4_000);
  } catch {
    if (signal.aborted) return;
    lastStatus = null;
    setHeader('failed', 'Server unreachable');
    $('status-source').textContent = 'Can’t reach the server. Retrying in 10 seconds…';
    updateRunAvailability();
    statusTimer = setTimeout(pollStatus, 10_000);
  }
}

/* ---------- Runner ---------- */

const form = $('run-form');
const runButton = $('run-button');
const board = $('board');
const boardLog = $('board-log');
const probeButton = $('probe-button');
const compareButton = $('compare-button');
let preferredMode = 'browser';
let browserClient;
let browserReady = false;
let running = false;
let runStart = 0;

function inBrowser() {
  return form.elements.mode.value === 'browser';
}

function selectedFlow() {
  return form.querySelector('input[name="flow"]:checked').value;
}

function renderPreview() {
  const flow = report?.registry.find((r) => r.id === selectedFlow());
  setBoard('idle', 'Idle');
  $('board-result').hidden = true;
  if (!flow) {
    $('board-title').textContent = 'Mixnet log';
    boardLog.replaceChildren();
    $('board-foot').hidden = true;
    return;
  }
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
    foot.hidden = true;
  }
}

function syncFields() {
  const flow = selectedFlow();
  const transfer = flow === 'testnet-transfer';
  form.elements.mode.value = transfer ? 'server' : preferredMode;
  form.querySelector('[value="browser"]').disabled = transfer;
  $('browser-hint').textContent = transfer ? 'Unavailable' : 'Recommended';
  $('server-hint').textContent = transfer ? 'Required' : 'Faster startup';
  $('probe').hidden = !inBrowser();
  if (!inBrowser()) $('ip-results').replaceChildren();
  $('status-source').hidden = inBrowser();
  $('run-scope').textContent = inBrowser()
    ? 'Nym hides your IP from BNB RPC, which sees a Nym exit IP. The entry gateway sees your IP but can’t see the destination. Nymlane sees your IP when you load the page or compare IPs.'
    : 'Nymlane sees your IP and inputs. BNB RPC sees a Nym exit IP. The entry gateway sees the server’s IP.';
  if (inBrowser()) {
    stopPolling();
    lastStatus = null;
    setHeader(browserReady ? 'ready' : 'recorded', browserReady ? 'Browser connected' : 'Browser mode');
  } else if (!lastStatus) {
    setHeader('loading', 'Checking server…');
    $('status-source').textContent = 'Checking the server tunnel…';
    pollStatus();
  }
  for (const field of form.querySelectorAll('.field[data-flow]')) field.hidden = !field.dataset.flow.split(' ').includes(flow);
  showError(null);
  updateRunAvailability();
  renderPreview();
}

function updateRunAvailability() {
  if (running) return;
  $('run-note').textContent = inBrowser() && !browserReady
    ? 'The first download is about 4 MB. Connecting to Nym usually takes about 15 seconds.'
    : 'If the tunnel fails, the request stops. No direct retry.';
  const s = lastStatus;
  const flow = selectedFlow();
  let reason = null;
  if (!inBrowser() && s?.state !== 'ready') reason = 'Waiting for the server tunnel…';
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
  for (const input of form.querySelectorAll('input[aria-invalid]')) {
    input.removeAttribute('aria-invalid');
    input.removeAttribute('aria-describedby');
  }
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

function offerReload(container, message) {
  if (!inBrowser() || !message.includes('Reload the page')) return;
  browserReady = false;
  setHeader('failed', 'Reload needed');
  const button = el('button', { type: 'button', class: 'btn reload-button', text: 'Reload page' });
  button.addEventListener('click', () => location.reload());
  container.append(button);
}

function handleEvent(event) {
  if (event.type === 'accepted') {
    logLine('step', 'start', `${event.flow ?? selectedFlow()} accepted`);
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
    if (event.type === 'error') offerReload(foot, event.message);
  }
}

async function runServerFlow(body) {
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
  if (buffer.trim()) handleEvent(JSON.parse(buffer));
}

function setBusy(busy) {
  running = busy;
  for (const fieldset of form.querySelectorAll('fieldset')) fieldset.disabled = busy;
  $('run-address').readOnly = busy;
  $('run-amount').readOnly = busy;
  probeButton.disabled = busy;
  compareButton.disabled = busy;
  runButton.disabled = busy;
  if (!busy) updateRunAvailability();
}

// A route whose exit never answers stays broken for the life of the page (the Nym client
// can start once per page), so a reload is the only way to get a new one. The run is
// carried across the reload and retried at most twice, still only through the mixnet.
const REROUTE_KEY = 'nymlane-reroute';
const MAX_REROUTES = 2;
const GIVE_UP_HINT = ' Several Nym routes didn’t answer. Try again later or select the Nymlane server.';
let resumedAttempt = 0;

function unresponsiveRoute(message) {
  return /not responding|timed out/i.test(message ?? '');
}

function reroute(flow, input) {
  let attempt = 1;
  try { attempt = (JSON.parse(sessionStorage.getItem(REROUTE_KEY))?.attempt ?? 0) + 1; } catch {}
  if (attempt > MAX_REROUTES) {
    sessionStorage.removeItem(REROUTE_KEY);
    return false;
  }
  sessionStorage.setItem(REROUTE_KEY, JSON.stringify({ flow, input, attempt }));
  logLine('step', 'setup', `This route isn’t answering. Reconnecting through another Nym route (${attempt} of ${MAX_REROUTES})…`);
  setBoard('running', 'Rerouting…');
  setTimeout(() => location.reload(), 1500);
  return true;
}

function resumeReroute() {
  let pending = null;
  try { pending = JSON.parse(sessionStorage.getItem(REROUTE_KEY)); } catch {}
  if (!pending) return;
  resumedAttempt = pending.attempt;
  const flowInput = form.querySelector(`input[name="flow"][value="${pending.flow}"]`);
  if (!flowInput) return sessionStorage.removeItem(REROUTE_KEY);
  form.querySelector('input[name="mode"][value="browser"]').checked = true;
  preferredMode = 'browser';
  flowInput.checked = true;
  if (pending.input.address) $('run-address').value = pending.input.address;
  if (pending.input.amount) $('run-amount').value = pending.input.amount;
  syncFields();
  const startedAt = Date.now();
  const tick = () => {
    if (!runButton.disabled) return form.requestSubmit();
    if (Date.now() - startedAt < 20_000) setTimeout(tick, 250);
    else sessionStorage.removeItem(REROUTE_KEY);
  };
  tick();
}

async function getBrowserClient(progress) {
  if (!browserClient) {
    progress('Downloading the mixnet client (about 4 MB)…');
    try {
      browserClient = await import('./browser/nymlane-browser.js');
    } catch {
      throw new Error('Couldn’t load the browser mixnet client. Reload the page to retry or select the Nymlane server.');
    }
  }
  if (!browserReady) {
    setHeader('starting', 'Connecting…');
    progress('Connecting to a Nym gateway (about 15 seconds)…');
    try {
      const { setupMs } = await browserClient.startBrowserRuntime();
      browserReady = true;
      setHeader('ready', 'Browser connected');
      progress(`Connected to Nym in ${seconds(setupMs)}.`);
    } catch (error) {
      console.error('[nymlane] mixnet setup failed', error);
      if (/not responding/i.test(error.message ?? '')) throw error;
      throw new Error('Couldn’t connect to a Nym gateway. Some networks block the gateway ports (usually 9000 or 9001). Reload the page to retry or select the Nymlane server.');
    }
  }
  return browserClient;
}

function showDirectHosts() {
  const foot = $('board-foot');
  try {
    const { directHosts, pinnedGatewayCount } = browserClient.getBrowserEvidence();
    foot.append(el('p', { class: 'direct-hosts' }, 'Direct connections from this page',
      el('span', { text: directHosts.join(', ') || 'None recorded' })));
    if (pinnedGatewayCount > 0) foot.append(el('p', { text: `${pinnedGatewayCount} registered Nym gateway hosts pinned` }));
  } catch {
    foot.append(el('p', { text: 'Direct connection evidence unavailable.' }));
  }
}

function probeTable(probes) {
  const layers = probes.every((p) => typeof p.guard === 'boolean' && typeof p.csp === 'boolean');
  const headings = layers ? ['API', 'App guard', 'Browser policy'] : ['API', 'Result'];
  const cell = (blocked) => el('td', {}, verdict(blocked, blocked ? 'Blocked' : 'Allowed'));
  return el('table', { class: 'probe-list', 'aria-label': 'Direct access to BNB RPC' },
    el('thead', {}, el('tr', {}, headings.map((text) => el('th', { scope: 'col', text })))),
    el('tbody', {}, probes.map((p) => el('tr', {},
      el('th', { scope: 'row', text: p.api }),
      layers ? [cell(p.guard), cell(p.csp)] : cell(p.blocked)))));
}

function ipComparison({ siteSees, mixnetExit, exitNode }) {
  const different = siteSees !== mixnetExit;
  const status = siteSees && mixnetExit
    ? verdict(different, different ? 'IPs differ' : 'IPs match')
    : verdict(false, 'Comparison unavailable. Try again.');
  return el('div', { class: 'ip-check' },
    dl([
      ['This site sees', siteSees ? 'Redacted' : 'Unavailable', true],
      ['BNB RPC would see', mixnetExit && !different ? 'Redacted' : mixnetExit ?? 'Unavailable', true],
    ], 'result-grid'),
    status, exitNodeInfo(exitNode));
}

async function runCheck(event) {
  if (running || !inBrowser()) return;
  const compare = event.currentTarget === compareButton;
  const results = $(compare ? 'ip-results' : 'probe-results');
  setBusy(true);
  try {
    const client = await getBrowserClient((message) => { results.textContent = message; });
    if (compare) {
      results.textContent = 'Checking the exit IP through Nym…';
      results.replaceChildren(ipComparison(await client.checkExitIp()));
    } else {
      results.textContent = 'Testing direct requests…';
      const probes = await client.runBypassProbes();
      if (!probes.length) throw new Error('No results received.');
      results.replaceChildren(probeTable(probes));
    }
  } catch (error) {
    const message = error.message ?? String(error);
    const title = compare ? 'IP comparison failed.' : 'Bypass test failed.';
    results.replaceChildren(verdict(false, `${title} ${message}`));
    offerReload(results, message);
  } finally {
    setBusy(false);
  }
}

async function run(event) {
  event.preventDefault();
  if (running || runButton.disabled) return;
  const flow = selectedFlow();
  const input = {};
  if (flow === 'balance-sync' || flow === 'opbnb-sync') {
    const address = $('run-address').value.trim();
    if (!/^0x[0-9a-fA-F]{40}$/.test(address)) return showError('Enter a 0x address with 40 hex characters.', 'run-address');
    input.address = address;
  } else if (flow === 'agent-quote') {
    const amount = $('run-amount').value.trim();
    const n = Number(amount);
    if (!/^\d+(\.\d{1,18})?$/.test(amount) || !(n > 0) || n > 100_000) return showError('Enter an amount above 0 and up to 100,000 BNB.', 'run-amount');
    input.amount = amount;
  }
  showError(null);

  let rerouting = false;
  setBusy(true);
  runStart = performance.now();
  runButton.textContent = 'Crossing the mixnet…';
  $('board-title').textContent = 'Mixnet log';
  boardLog.replaceChildren();
  $('board-result').hidden = true;
  $('board-foot').hidden = true;
  setBoard('running', 'Running…');
  if (resumedAttempt) {
    logLine('step', 'setup', `New page, new Nym route (retry ${resumedAttempt} of ${MAX_REROUTES}).`);
    resumedAttempt = 0;
  }
  if (matchMedia('(max-width: 62rem)').matches) board.scrollIntoView({ block: 'start' });

  try {
    if (inBrowser()) {
      const client = await getBrowserClient((message) => {
        runButton.textContent = message;
        logLine('step', 'setup', message);
      });
      runButton.textContent = 'Crossing the mixnet…';
      await client.runBrowserFlow(flow, input, (event) => {
        if (rerouting) return;
        if (event.type === 'error' && unresponsiveRoute(event.message)) {
          if (reroute(flow, input)) {
            rerouting = true;
            return;
          }
          event = { ...event, message: event.message + GIVE_UP_HINT };
        }
        if (event.type === 'result' || event.type === 'error') sessionStorage.removeItem(REROUTE_KEY);
        handleEvent(event);
      });
    } else {
      await runServerFlow({ flow, ...input });
    }
    if (board.dataset.state === 'running') handleEvent({ type: 'error', message: 'The run ended without a result.' });
  } catch (error) {
    const message = error.message ?? String(error);
    if (inBrowser() && !rerouting && unresponsiveRoute(message)) {
      if (reroute(flow, input)) rerouting = true;
      else handleEvent({ type: 'error', message: message + GIVE_UP_HINT });
    } else if (board.dataset.state === 'running') {
      sessionStorage.removeItem(REROUTE_KEY);
      handleEvent({ type: 'error', message });
    }
  } finally {
    if (rerouting) return;
    if (inBrowser()) {
      if (browserReady) showDirectHosts();
    } else {
      // Refresh counters and the transfer cooldown before allowing another run.
      lastStatus = null;
      pollStatus();
    }
    setBusy(false);
  }
}

form.addEventListener('change', (e) => {
  if (e.target.name === 'mode') preferredMode = e.target.value;
  if (e.target.name === 'mode' || e.target.name === 'flow') syncFields();
});
form.addEventListener('input', (e) => { if (e.target.matches('[aria-invalid]')) showError(null); });
form.addEventListener('submit', run);
probeButton.addEventListener('click', runCheck);
compareButton.addEventListener('click', runCheck);
if (new URLSearchParams(location.search).get('flow') === 'testnet-transfer') form.elements.flow.value = 'testnet-transfer';
syncFields();
loadReport();
resumeReroute();
