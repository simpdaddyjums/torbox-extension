// background.js — service worker. Handles context menus, magnet-click
// messages from content scripts, and desktop notifications.

importScripts("torbox.js");

const NOTIFY_ICON = "icons/icon128.png";

// onInstalled also fires on update, and menu items persist across updates —
// creating them again would throw "duplicate id", so clear them out first.
chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: "torbox-add-link",
      title: "Add magnet to TorBox",
      contexts: ["link"],
      targetUrlPatterns: ["magnet:*"],
    });
    chrome.contextMenus.create({
      id: "torbox-add-selection",
      title: "Add magnet from selection to TorBox",
      contexts: ["selection"],
    });
  });
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  let magnet = null;
  if (info.menuItemId === "torbox-add-link") {
    magnet = info.linkUrl;
  } else if (info.menuItemId === "torbox-add-selection") {
    const sel = (info.selectionText || "").trim();
    if (sel.startsWith("magnet:")) magnet = sel;
  }
  if (!magnet) {
    notify("TorBox", "That selection isn't a magnet link.");
    return;
  }
  // Prefer the in-page confirm card so the context menu behaves like a click.
  // Falls back to adding directly if no content script is listening (e.g. the
  // tab was loaded before the extension was installed, or it's a chrome:// page).
  if (tab && tab.id != null) {
    try {
      const ack = await chrome.tabs.sendMessage(tab.id, {
        type: "PROMPT_MAGNET",
        magnet,
      });
      if (ack && ack.shown) return;
    } catch (_) {
      /* no receiver — fall through */
    }
  }
  await addAndNotify(magnet);
});

// Content scripts run under the page's origin, so their fetches to the TorBox
// API would be blocked by CORS. The cache check is proxied through here.
async function checkMagnet(magnet) {
  try {
    const hash = tbParseMagnetHash(magnet);
    if (!hash) return { ok: true, unknown: true };
    const data = await tbCheckCached([hash]);
    const hit = data[hash] || null;
    return {
      ok: true,
      cached: !!hit,
      name: (hit && hit.name) || "",
      size: (hit && hit.size) || 0,
    };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

async function addAndNotify(magnet) {
  try {
    const data = await tbAddMagnet(magnet);
    const name = (data && data.name) || "Torrent queued";
    notify("Added to TorBox ✓", name);
    return { ok: true, data };
  } catch (e) {
    notify("TorBox error", e.message);
    return { ok: false, error: e.message };
  }
}

// Chrome rejects absolute paths, "..", and reserved characters in filenames.
function safeFilename(name) {
  const base = String(name || "").split(/[\\/]/).pop() || "";
  const cleaned = base.replace(/[<>:"|?*\x00-\x1f]/g, "_").replace(/^\.+/, "").trim();
  return cleaned || null;
}

// Downloads run here rather than in the popup: minting the CDN link is a round
// trip, and the popup can close mid-flight and abort it.
async function downloadAndNotify({ torrentId, fileId, zip, filename }) {
  try {
    const url = await tbRequestDl({ torrentId, fileId, zip });
    const name = safeFilename(filename);
    await chrome.downloads.download(name ? { url, filename: name } : { url });
    return { ok: true };
  } catch (e) {
    notify("TorBox download failed", e.message);
    return { ok: false, error: e.message };
  }
}

// A cached torrent is ready the moment it's added, so one click can do the
// whole dance: add it, wait for TorBox to register the files, mint a link, and
// hand it to Chrome. Runs here so dismissing the card can't abort it.
const READY_TRIES = 12;
const READY_DELAY_MS = 600;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function grabMagnet(magnet) {
  try {
    const added = await tbAddMagnet(magnet);
    const id = added && (added.torrent_id != null ? added.torrent_id : added.id);
    if (id == null) throw new Error("TorBox didn't return a torrent id.");

    // Cached means near-instant, but "near" isn't "always" — poll for the file
    // list instead of racing it.
    let detail = null;
    let files = [];
    for (let i = 0; i < READY_TRIES; i++) {
      detail = await tbGetTorrent(id);
      files = tbFilesOf(detail);
      if (files.length && (detail.download_present || detail.download_finished)) break;
      await sleep(READY_DELAY_MS);
    }
    if (!files.length) {
      throw new Error("Added ✓ but TorBox is still preparing it — grab it from the popup.");
    }

    const single = files.length === 1;
    const name = (detail && detail.name) || (added && added.name) || "torbox";
    // downloadAndNotify reports its own failures; don't double-notify.
    const res = await downloadAndNotify({
      torrentId: id,
      fileId: single ? files[0].id : null,
      zip: !single,
      filename: single ? files[0].name : name + ".zip",
    });
    if (!res.ok) return res;
    return { ok: true, single, name, count: files.length };
  } catch (e) {
    notify("TorBox download failed", e.message);
    return { ok: false, error: e.message };
  }
}

function notify(title, message) {
  chrome.notifications.create({
    type: "basic",
    iconUrl: NOTIFY_ICON,
    title,
    message: message || "",
  });
}

// Messages from the content script (magnet-link clicks).
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg && msg.type === "ADD_MAGNET") {
    addAndNotify(msg.magnet).then(sendResponse);
    return true; // keep the channel open for the async response
  }
  if (msg && msg.type === "DOWNLOAD") {
    downloadAndNotify(msg).then(sendResponse);
    return true;
  }
  if (msg && msg.type === "GRAB_MAGNET") {
    grabMagnet(msg.magnet).then(sendResponse);
    return true;
  }
  if (msg && msg.type === "CHECK_MAGNET") {
    checkMagnet(msg.magnet).then(sendResponse);
    return true;
  }
});
