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
