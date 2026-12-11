// Drawww background service worker.
// Toggles the drawing toolbar in the active tab. If the content script is not
// there yet (tab was open before the extension was installed), inject it first.

async function toggle(tab) {
  if (!tab || tab.id == null) return;
  try {
    await chrome.tabs.sendMessage(tab.id, { type: 'drawww:toggle' });
  } catch (_) {
    try {
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] });
      await chrome.tabs.sendMessage(tab.id, { type: 'drawww:toggle' });
    } catch (err) {
      // Restricted pages (chrome://, the Web Store, the PDF viewer...) cannot be scripted.
      console.warn('Drawww cannot run on this page:', err && err.message);
    }
  }
}

chrome.action.onClicked.addListener(toggle);

chrome.commands.onCommand.addListener(async (command, tab) => {
  if (command !== 'toggle-drawww') return;
  if (!tab) [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  toggle(tab);
});
