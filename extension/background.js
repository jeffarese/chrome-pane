// chrome-pane MV3 service worker: bridges local Native Messaging to Chrome's tabs and debugger API.
//
// Each Chrome profile where this extension is installed runs its own service worker and connects
// to the local Native Messaging host with a persistent per-profile ID and optional user-set label
// (e.g. "Work", "Personal"). Multiple concurrent DevTools sessions on the same tab (a live viewer
// plus short-lived agent commands) are multiplexed onto one ref-counted chrome.debugger attachment.
const HOST = 'com.chromepane.bridge';
const CHUNK_SIZE = 512 * 1024;
const ALARM_NAME = 'chrome-pane-keepalive';

let port = null;
let lastDisconnectError = '';
let reconnectTimer = null;
let reconnectDelay = 1000;
let discover = false;
let nextSid = 0;
let nextChunk = 0;

let profileId = '';
let profileName = '';
let paused = false;
let initialized = null;

// Session multiplexing state:
//   sessionToTab:       virtual sessionId -> tabId
//   tabSessions:        tabId -> Set<sessionId>
//   tabLocks:           tabId -> Promise chain serializing debugger attach/detach
//   screencastWatchers: tabId -> Map<sessionId, startParams>
const sessionToTab = new Map();
const tabSessions = new Map();
const tabLocks = new Map();
const screencastWatchers = new Map();
const inboundChunks = new Map();

function randomProfileId() {
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  return 'p' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function productString() {
  const m = /Chrome\/[\d.]+/.exec(navigator.userAgent);
  return m ? m[0] : 'Chrome';
}

function updateBadge() {
  try {
    if (paused) {
      chrome.action.setBadgeText({ text: 'OFF' });
      chrome.action.setBadgeBackgroundColor({ color: '#6b7280' });
    } else if (port) {
      const n = tabSessions.size;
      chrome.action.setBadgeText({ text: n > 0 ? String(n) : 'ON' });
      chrome.action.setBadgeBackgroundColor({ color: n > 0 ? '#2563eb' : '#16a34a' });
    } else {
      chrome.action.setBadgeText({ text: '' });
    }
  } catch {}
}

function postRaw(obj) {
  if (!port) return;
  const text = JSON.stringify(obj);
  if (text.length <= CHUNK_SIZE) {
    port.postMessage(obj);
    return;
  }
  const id = `e${++nextChunk}`;
  const n = Math.ceil(text.length / CHUNK_SIZE);
  for (let i = 0; i < n; i++) {
    port.postMessage({ __cp_chunk: id, i, n, data: text.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE) });
  }
}

function sendHello() {
  postRaw({
    __cp_hello: {
      profileId,
      profileName,
      product: productString(),
      userAgent: navigator.userAgent,
    },
  });
}

function parseTabId(targetId) {
  if (typeof targetId === 'number' && Number.isInteger(targetId)) return targetId;
  const m = /^tab-(\d+)$/.exec(String(targetId ?? ''));
  if (!m) throw new Error(`unknown targetId: ${targetId}`);
  return Number(m[1]);
}

function toTargetInfo(t, focusedWindowId = null) {
  const url = t.url || t.pendingUrl || '';
  return {
    targetId: `tab-${t.id}`,
    type: 'page',
    title: t.title || '',
    url,
    attached: (tabSessions.get(t.id)?.size ?? 0) > 0,
    canAccessOpener: false,
    ...(t.openerTabId ? { openerId: `tab-${t.openerTabId}` } : {}),
    windowId: t.windowId,
    active: Boolean(t.active),
    ...(focusedWindowId !== null ? { focusedWindow: t.windowId === focusedWindowId } : {}),
  };
}

function withTabLock(tabId, fn) {
  const prev = tabLocks.get(tabId) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  const tail = next.finally(() => { if (tabLocks.get(tabId) === tail) tabLocks.delete(tabId); });
  tabLocks.set(tabId, tail);
  return next;
}

async function attachTab(tabId) {
  return withTabLock(tabId, async () => {
    let set = tabSessions.get(tabId);
    if (!set || set.size === 0) {
      await chrome.debugger.attach({ tabId }, '1.3');
      set = new Set();
      tabSessions.set(tabId, set);
    }
    const sessionId = `ext-${++nextSid}`;
    set.add(sessionId);
    sessionToTab.set(sessionId, tabId);
    updateBadge();
    return sessionId;
  });
}

async function detachSession(sessionId) {
  const tabId = sessionToTab.get(sessionId);
  if (tabId === undefined) return;
  return withTabLock(tabId, async () => {
    sessionToTab.delete(sessionId);
    const set = tabSessions.get(tabId);
    if (!set) return;
    set.delete(sessionId);
    const watchers = screencastWatchers.get(tabId);
    const hadCast = watchers?.delete(sessionId) ?? false;
    if (watchers?.size === 0) screencastWatchers.delete(tabId);
    if (set.size === 0) {
      tabSessions.delete(tabId);
      screencastWatchers.delete(tabId);
      try { await chrome.debugger.detach({ tabId }); } catch {}
    } else if (hadCast && (!watchers || watchers.size === 0)) {
      try { await chrome.debugger.sendCommand({ tabId }, 'Page.stopScreencast', {}); } catch {}
    }
    updateBadge();
  });
}

async function detachAll() {
  const tabs = [...tabSessions.keys()];
  const oldSessions = [];
  for (const [tabId, set] of tabSessions.entries()) {
    for (const sessionId of set) oldSessions.push({ sessionId, targetId: `tab-${tabId}` });
  }
  sessionToTab.clear();
  tabSessions.clear();
  screencastWatchers.clear();
  discover = false;
  updateBadge();
  await Promise.all(tabs.map((tabId) => chrome.debugger.detach({ tabId }).catch(() => {})));
  for (const s of oldSessions) {
    postRaw({ method: 'Target.detachedFromTarget', params: s });
  }
}

async function handleCommand(msg) {
  const { method, params = {}, sessionId } = msg;

  if (method === 'Browser.getVersion') {
    return {
      protocolVersion: '1.3',
      product: productString(),
      userAgent: navigator.userAgent,
      jsVersion: '',
    };
  }

  if (method === 'Target.setDiscoverTargets') {
    discover = Boolean(params.discover);
    return {};
  }

  if (method === 'Target.getTargets') {
    const [tabs, win] = await Promise.all([
      chrome.tabs.query({}),
      chrome.windows.getLastFocused().catch(() => null),
    ]);
    const focusedId = win?.id ?? null;
    return { targetInfos: tabs.map((t) => toTargetInfo(t, focusedId)) };
  }

  if (method === 'Target.getTargetInfo') {
    const tabId = parseTabId(params.targetId);
    const t = await chrome.tabs.get(tabId);
    return { targetInfo: toTargetInfo(t) };
  }

  if (method === 'Target.createTarget') {
    const url = params.url || 'about:blank';
    if (params.newWindow) {
      const win = await chrome.windows.create({ url, focused: false, type: 'normal' });
      const tab = win?.tabs?.[0];
      if (!tab) throw new Error('Chrome opened no tab in the new window');
      return { targetId: `tab-${tab.id}` };
    }
    const tab = await chrome.tabs.create({ url, active: !params.background });
    return { targetId: `tab-${tab.id}` };
  }

  if (method === 'Target.closeTarget') {
    const tabId = parseTabId(params.targetId);
    await chrome.tabs.remove(tabId);
    return { success: true };
  }

  if (method === 'Target.attachToTarget') {
    const tabId = parseTabId(params.targetId);
    const sid = await attachTab(tabId);
    return { sessionId: sid };
  }

  if (method === 'Target.detachFromTarget') {
    await detachSession(params.sessionId);
    return {};
  }

  if (method === 'ChromePane.focusTab') {
    const tabId = params.targetId ? parseTabId(params.targetId) : sessionToTab.get(params.sessionId ?? sessionId);
    if (tabId === undefined) throw new Error('unknown tab');
    const t = await chrome.tabs.update(tabId, { active: true });
    if (t?.windowId !== undefined) await chrome.windows.update(t.windowId, { focused: true }).catch(() => {});
    return { ok: true };
  }

  // Tab-scoped CDP command forwarded through chrome.debugger.
  const tabId = sessionToTab.get(sessionId);
  if (tabId === undefined) throw new Error(`Session ${sessionId} is not attached`);

  if (method === 'Page.startScreencast') {
    let w = screencastWatchers.get(tabId);
    if (!w) { w = new Map(); screencastWatchers.set(tabId, w); }
    w.set(sessionId, params);
    if (w.size > 1) await chrome.debugger.sendCommand({ tabId }, 'Page.stopScreencast', {}).catch(() => {});
  } else if (method === 'Page.stopScreencast') {
    const w = screencastWatchers.get(tabId);
    if (w) {
      w.delete(sessionId);
      if (w.size > 0) {
        const [, prevParams] = [...w.entries()][0];
        await chrome.debugger.sendCommand({ tabId }, 'Page.stopScreencast', {}).catch(() => {});
        await chrome.debugger.sendCommand({ tabId }, 'Page.startScreencast', prevParams || {}).catch(() => {});
        return {};
      }
      screencastWatchers.delete(tabId);
    }
  } else if (method === 'Page.bringToFront') {
    await chrome.tabs.update(tabId, { active: true }).catch(() => {});
  }

  const res = await chrome.debugger.sendCommand({ tabId }, method, params);
  return res ?? {};
}

function onHostMessage(raw) {
  let msg = raw;
  if (msg && typeof msg === 'object' && msg.__cp_chunk) {
    let entry = inboundChunks.get(msg.__cp_chunk);
    if (!entry) { entry = { parts: new Array(msg.n), got: 0 }; inboundChunks.set(msg.__cp_chunk, entry); }
    if (entry.parts[msg.i] === undefined) { entry.parts[msg.i] = msg.data; entry.got++; }
    if (entry.got < msg.n) return;
    inboundChunks.delete(msg.__cp_chunk);
    try { msg = JSON.parse(entry.parts.join('')); } catch { return; }
  }
  if (!msg || typeof msg !== 'object') return;
  if (msg.__cp_ping) { postRaw({ __cp_pong: 1 }); return; }
  if (msg.__cp_reset) { detachAll().catch(() => {}); return; }
  if (typeof msg.method !== 'string') return;

  handleCommand(msg).then(
    (result) => { if (msg.id !== undefined) postRaw({ id: msg.id, result }); },
    (err) => { if (msg.id !== undefined) postRaw({ id: msg.id, error: { code: -32000, message: err?.message || String(err) } }); },
  );
}

// Forward CDP events from chrome.debugger to subscribed virtual sessions.
chrome.debugger.onEvent.addListener((source, method, params) => {
  const tabId = source.tabId;
  if (tabId === undefined) return;
  if (method === 'Page.screencastFrame') {
    const watchers = screencastWatchers.get(tabId);
    if (watchers) {
      for (const sid of watchers.keys()) {
        if (sessionToTab.get(sid) === tabId) postRaw({ method, params: params ?? {}, sessionId: sid });
      }
    }
    return;
  }
  const sessions = tabSessions.get(tabId);
  if (!sessions || sessions.size === 0) return;
  for (const sessionId of sessions) postRaw({ method, params: params ?? {}, sessionId });
});

chrome.debugger.onDetach.addListener((source, _reason) => {
  const tabId = source.tabId;
  if (tabId === undefined) return;
  const sessions = tabSessions.get(tabId);
  if (!sessions) return;
  tabSessions.delete(tabId);
  screencastWatchers.delete(tabId);
  for (const sessionId of sessions) {
    sessionToTab.delete(sessionId);
    postRaw({ method: 'Target.detachedFromTarget', params: { sessionId, targetId: `tab-${tabId}` } });
  }
  updateBadge();
});

// Forward tab lifecycle events as Target.* events.
chrome.tabs.onCreated.addListener((tab) => {
  if (!discover || !port) return;
  postRaw({ method: 'Target.targetCreated', params: { targetInfo: toTargetInfo(tab) } });
});

chrome.tabs.onUpdated.addListener((_tabId, changeInfo, tab) => {
  if (!discover || !port) return;
  if (changeInfo.title !== undefined || changeInfo.url !== undefined || changeInfo.status === 'complete') {
    postRaw({ method: 'Target.targetInfoChanged', params: { targetInfo: toTargetInfo(tab) } });
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  if (discover && port) postRaw({ method: 'Target.targetDestroyed', params: { targetId: `tab-${tabId}` } });
  const sessions = tabSessions.get(tabId);
  if (sessions) {
    tabSessions.delete(tabId);
    screencastWatchers.delete(tabId);
    for (const sessionId of sessions) sessionToTab.delete(sessionId);
    updateBadge();
  }
});

function scheduleReconnect() {
  if (reconnectTimer || paused) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    ensureConnected();
  }, reconnectDelay);
  reconnectDelay = Math.min(reconnectDelay * 2, 15000);
}

function disconnectPort() {
  clearTimeout(reconnectTimer);
  reconnectTimer = null;
  const p = port;
  port = null;
  inboundChunks.clear();
  try { p?.disconnect(); } catch {}
  updateBadge();
}

async function initSettings() {
  if (!initialized) {
    initialized = (async () => {
      const saved = await chrome.storage.local.get(['profileId', 'profileName', 'paused']).catch(() => ({}));
      profileId = typeof saved.profileId === 'string' && /^[a-z0-9_-]{3,24}$/i.test(saved.profileId)
        ? saved.profileId : randomProfileId();
      profileName = typeof saved.profileName === 'string' ? saved.profileName.trim() : '';
      paused = Boolean(saved.paused);
      if (!saved.profileId) await chrome.storage.local.set({ profileId }).catch(() => {});
    })();
  }
  return initialized;
}

async function ensureConnected() {
  await initSettings();
  if (paused || port) { updateBadge(); return; }
  try {
    const p = chrome.runtime.connectNative(HOST);
    port = p;
    lastDisconnectError = '';
    reconnectDelay = 1000;
    updateBadge();
    sendHello();
    p.onMessage.addListener(onHostMessage);
    p.onDisconnect.addListener(() => {
      const err = chrome.runtime.lastError?.message || '';
      if (err) lastDisconnectError = err;
      if (port === p) port = null;
      inboundChunks.clear();
      updateBadge();
      detachAll().catch(() => {});
      if (!paused) scheduleReconnect();
    });
  } catch (err) {
    lastDisconnectError = err?.message || String(err);
    port = null;
    updateBadge();
    scheduleReconnect();
  }
}

// Popup IPC
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    await initSettings();
    if (msg?.type === 'getState') {
      const attachedTabs = [];
      for (const [tabId, sessions] of tabSessions.entries()) {
        try {
          const t = await chrome.tabs.get(tabId);
          attachedTabs.push({ tabId, title: t.title || '(untitled)', url: t.url || '', sessions: sessions.size });
        } catch {
          attachedTabs.push({ tabId, title: `Tab ${tabId}`, url: '', sessions: sessions.size });
        }
      }
      return {
        connected: Boolean(port),
        paused,
        profileId,
        profileName,
        lastError: lastDisconnectError,
        attachedTabs,
      };
    }
    if (msg?.type === 'setProfileName') {
      profileName = String(msg.name ?? '').trim().slice(0, 40);
      await chrome.storage.local.set({ profileName }).catch(() => {});
      if (port) sendHello();
      return { ok: true, profileName };
    }
    if (msg?.type === 'setPaused') {
      paused = Boolean(msg.paused);
      await chrome.storage.local.set({ paused }).catch(() => {});
      if (paused) {
        await detachAll();
        disconnectPort();
      } else {
        reconnectDelay = 1000;
        await ensureConnected();
      }
      return { ok: true, paused, connected: Boolean(port) };
    }
    if (msg?.type === 'detachAll') {
      await detachAll();
      return { ok: true };
    }
    if (msg?.type === 'reconnect') {
      paused = false;
      await chrome.storage.local.set({ paused: false }).catch(() => {});
      reconnectDelay = 1000;
      await ensureConnected();
      return { ok: true, connected: Boolean(port) };
    }
    return { ok: false };
  })().then(sendResponse, (err) => sendResponse({ ok: false, error: err?.message || String(err) }));
  return true;
});

chrome.alarms.create(ALARM_NAME, { periodInMinutes: 1 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_NAME) ensureConnected();
});
chrome.runtime.onStartup.addListener(() => ensureConnected());
chrome.runtime.onInstalled.addListener(() => ensureConnected());

ensureConnected();
