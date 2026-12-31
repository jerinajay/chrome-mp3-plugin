// Opens the side panel from the toolbar icon and creates the audio document.
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });

let creating = null;

async function ensureOffscreen() {
  const existing = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  if (existing.length) return;
  creating ??= chrome.offscreen
    .createDocument({
      url: 'offscreen.html',
      reasons: ['AUDIO_PLAYBACK'],
      justification: 'Keep music playing when the side panel is closed.',
    })
    .finally(() => (creating = null));
  await creating;
}

// Keyboard shortcuts from the manifest; each name matches a player command.
chrome.commands.onCommand.addListener(async (cmd) => {
  await ensureOffscreen();
  await chrome.runtime.sendMessage({ target: 'offscreen', cmd });
});

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg.type !== 'ensure-offscreen') return;
  ensureOffscreen().then(
    () => reply({ ok: true }),
    (err) => reply({ ok: false, error: err.message }),
  );
  return true;
});

// The YouTube tab. Its id lives in session storage because this worker sleeps between events.
const job = async () => (await chrome.storage.session.get('youtube')).youtube;
const tell = (tabId, message) => chrome.tabs.sendMessage(tabId, message).then(() => true, () => false);
const videoIn = (url) => (url?.startsWith('https://www.youtube.com/watch') ? new URL(url).searchParams.get('v') : null);

async function open({ videoId, position, volume }) {
  const old = await job();
  // The url is only visible while the tab is still on YouTube; a tab the user took elsewhere is left alone.
  const tab = old && (await chrome.tabs.get(old.tabId).catch(() => null));
  const url = `https://www.youtube.com/watch?v=${videoId}&t=${Math.floor(position)}s`;
  // A tab still loading has no visible url yet; it is ours, so do not open another.
  if (tab && (tab.url || tab.status === 'loading')) {
    await chrome.storage.session.set({ youtube: { tabId: tab.id, videoId, position, volume } });
    if (videoIn(tab.url) === videoId && (await tell(tab.id, { action: 'play', position, volume }))) return;
    await chrome.tabs.update(tab.id, { url });
    return;
  }
  // Shown once when created: Chrome holds back playback in a tab that has never been visible.
  const [previous] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  const { id } = await chrome.tabs.create({ url: 'about:blank', pinned: true, active: true });
  await chrome.storage.session.set({ youtube: { tabId: id, videoId, position, volume, returnTo: previous?.id } });
  await chrome.tabs.update(id, { url });
}

async function control({ action, ...data }) {
  if (action === 'open') return open(data).then(() => ({ ok: true }));
  const current = await job();
  if (action === 'status') return { open: Boolean(current && (await chrome.tabs.get(current.tabId).catch(() => null))) };
  if (current) {
    await chrome.storage.session.set({ youtube: { ...current, ...data } });
    await tell(current.tabId, { action, ...data });
  }
  return { ok: true };
}

async function report(data) {
  await ensureOffscreen();
  await chrome.runtime.sendMessage({ target: 'offscreen', cmd: 'youtube', ...data });
}

// Once the new tab is playing, return to the tab the user was on.
async function goBack({ returnTo, ...current }) {
  await chrome.storage.session.set({ youtube: current });
  const tab = await chrome.tabs.get(current.tabId).catch(() => null);
  if (tab?.active) await chrome.tabs.update(returnTo, { active: true }).catch(() => {});
}

let driving = Promise.resolve(); // one tab action at a time

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg.type === 'youtube') {
    const result = driving.then(() => control(Object.fromEntries(Object.entries(msg).filter(([key]) => key !== 'type'))));
    driving = result.catch(() => {});
    result.then(reply, (err) => reply({ ok: false, error: err.message }));
    return true;
  }
  if (msg.type === 'youtube-hello') {
    job().then((current) => reply(current?.tabId === sender.tab?.id ? current : null));
    return true;
  }
  if (msg.type === 'youtube-event') {
    job().then((current) => {
      if (!current || current.tabId !== sender.tab?.id) return;
      if (msg.data.event === 'play' && current.returnTo) goBack(current);
      report(msg.data);
    });
  }
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  if ((await job())?.tabId !== tabId) return;
  await chrome.storage.session.remove('youtube');
  await report({ event: 'closed' });
});
