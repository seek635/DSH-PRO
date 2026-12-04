'use strict';

const BASE_URL = 'http://127.0.0.1:8765';
const CONVERSATION_PATH = /^\/conversation\/[A-Za-z0-9_-]{8,100}$/;

function permittedRoute(method, url) {
  if (url.origin !== BASE_URL) return false;
  if (method === 'GET') return url.pathname === '/health' || CONVERSATION_PATH.test(url.pathname);
  if (method === 'POST') {
    return url.pathname === '/conversation' ||
      (url.pathname.endsWith('/cancel') && CONVERSATION_PATH.test(url.pathname.slice(0, -7)));
  }
  return false;
}

async function bridgeFetch({ method, path, body }) {
  try {
    const url = new URL(path, BASE_URL);
    if (!permittedRoute(method, url)) return { ok: false, status: 400 };
    const { token } = await chrome.storage.local.get('token');
    const response = await fetch(url, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: 'Bearer ' + token } : {}),
      },
      body: method === 'POST' ? JSON.stringify(body) : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    });
    return { ok: response.ok, status: response.status, json: await response.json() };
  } catch {
    return { ok: false, status: 0 };
  }
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL('panel.html') ||
      message?.type !== 'bridge') return false;
  bridgeFetch(message).then(respond);
  return true;
});
