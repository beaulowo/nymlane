const popup = document.documentElement.classList.contains('popup');

if (popup) {
  const disconnect = document.getElementById('disconnect');
  if (disconnect) disconnect.textContent = 'Disconnect';

  const expand = document.createElement('button');
  expand.id = 'expand';
  expand.type = 'button';
  expand.title = 'Open in a tab';
  expand.setAttribute('aria-label', 'Open wallet in a tab');
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  for (const [k, v] of Object.entries({ width: '20', height: '20', viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
    'stroke-width': '1.8', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' })) svg.setAttribute(k, v);
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', 'M14 4h6v6M20 4l-7 7M10 20H4v-6M4 20l7-7');
  svg.append(path);
  expand.append(svg);
  expand.onclick = async () => {
    await chrome.tabs.create({ url: chrome.runtime.getURL('wallet.html') });
    window.close();
  };
  document.getElementById('account')?.before(expand);
}
