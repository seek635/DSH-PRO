'use strict';

// Keep the composer, token and local replies in an extension-origin document.
// The host page only contains the frame and can keep its normal chat behavior.
(() => {
  const panelUrl = chrome.runtime.getURL('panel.html');
  const panelOrigin = panelUrl.slice(0, panelUrl.lastIndexOf('/'));
  const host = document.createElement('div');
  const shadow = host.attachShadow({ mode: 'closed' });
  const frame = document.createElement('iframe');
  frame.title = 'DSH PRO 本地任务';
  frame.src = panelUrl;
  Object.assign(frame.style, {
    position: 'fixed', right: '12px', bottom: '12px', zIndex: '2147483647',
    width: 'min(108px, calc(100vw - 24px))', height: '52px', border: '0',
    colorScheme: 'light dark',
  });
  shadow.append(frame);
  window.addEventListener('message', (event) => {
    if (event.origin !== panelOrigin || event.source !== frame.contentWindow ||
        event.data?.type !== 'dshpro-panel-size' || typeof event.data.expanded !== 'boolean') return;
    frame.style.width = event.data.expanded ? 'min(620px, calc(100vw - 24px))' : 'min(108px, calc(100vw - 24px))';
    frame.style.height = event.data.expanded ? 'min(760px, calc(100vh - 24px))' : '52px';
  });
  document.documentElement.append(host);
})();
