const pill = document.getElementById('pill');
const statusEl = document.getElementById('status');
const errBox = document.getElementById('errBox');
const profileInput = document.getElementById('profile');
const saveBtn = document.getElementById('saveProfile');
const profileHint = document.getElementById('profileHint');
const tabList = document.getElementById('tabList');
const noTabs = document.getElementById('noTabs');
const detachAllBtn = document.getElementById('detachAll');
const togglePauseBtn = document.getElementById('togglePause');
const reconnectBtn = document.getElementById('reconnect');

let currentState = null;

function send(msg) {
  return new Promise((resolve) => chrome.runtime.sendMessage(msg, resolve));
}

function render(s) {
  currentState = s;
  pill.className = 'pill ' + (s.paused ? '' : s.connected ? 'ok' : 'warn');
  statusEl.textContent = s.paused ? 'Paused' : s.connected ? 'Connected' : 'Waiting';

  if (!s.paused && !s.connected) {
    errBox.classList.remove('hidden');
    errBox.textContent = s.lastError
      ? `Native host not connected (${s.lastError}). Run: chrome-pane extension install`
      : 'Waiting for native host. Run: chrome-pane extension install';
    reconnectBtn.classList.remove('hidden');
  } else {
    errBox.classList.add('hidden');
    reconnectBtn.classList.add('hidden');
  }

  if (document.activeElement !== profileInput) {
    profileInput.value = s.profileName || '';
  }
  const label = s.profileName || s.profileId;
  profileHint.innerHTML = s.profileName
    ? `Target this profile with <code>--profile ${escapeHtml(s.profileName)}</code>`
    : `Optional label for multi-profile routing (id: <code>${escapeHtml(label)}</code>)`;

  tabList.innerHTML = '';
  const tabs = s.attachedTabs || [];
  if (tabs.length) {
    noTabs.classList.add('hidden');
    detachAllBtn.classList.remove('hidden');
    for (const t of tabs) {
      const li = document.createElement('li');
      li.textContent = t.title || t.url || `Tab ${t.tabId}`;
      li.title = t.url || '';
      tabList.appendChild(li);
    }
  } else {
    noTabs.classList.remove('hidden');
    detachAllBtn.classList.add('hidden');
  }

  togglePauseBtn.textContent = s.paused ? 'Resume' : 'Pause';
}

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

async function refresh() {
  const s = await send({ type: 'getState' });
  if (s) render(s);
}

async function saveProfile() {
  const name = profileInput.value.trim();
  await send({ type: 'setProfileName', name });
  saveBtn.textContent = 'Saved';
  setTimeout(() => { saveBtn.textContent = 'Save'; }, 900);
  await refresh();
}

saveBtn.addEventListener('click', saveProfile);
profileInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') saveProfile(); });
detachAllBtn.addEventListener('click', async () => { await send({ type: 'detachAll' }); await refresh(); });
togglePauseBtn.addEventListener('click', async () => {
  await send({ type: 'setPaused', paused: !currentState?.paused });
  await refresh();
});
reconnectBtn.addEventListener('click', async () => {
  await send({ type: 'reconnect' });
  await refresh();
});

refresh();
