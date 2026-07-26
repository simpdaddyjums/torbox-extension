// popup.js — drives the popup GUI. Uses the helpers from torbox.js.

const $ = (id) => document.getElementById(id);

// ---- Settings ----------------------------------------------------------
$("settingsBtn").addEventListener("click", () => {
  $("settings").classList.toggle("hidden");
});

async function loadSettings() {
  const { apiKey, interceptMagnets } = await chrome.storage.local.get([
    "apiKey",
    "interceptMagnets",
  ]);
  $("apiKey").value = apiKey || "";
  $("interceptToggle").checked = interceptMagnets !== false;
  // If there's no key yet, open settings so the user knows to set one.
  if (!apiKey) $("settings").classList.remove("hidden");
}

$("saveSettings").addEventListener("click", async () => {
  const key = $("apiKey").value.trim();
  const { apiKey: prevKey } = await chrome.storage.local.get("apiKey");
  await chrome.storage.local.set({
    apiKey: key,
    interceptMagnets: $("interceptToggle").checked,
  });
  // A different account shouldn't inherit the last one's torrents.
  if (key !== prevKey) await forgetListCache();
  setMsg("settingsMsg", "Saved.", "ok");
  refreshList();
  startPolling();
});

// ---- Add ---------------------------------------------------------------
$("addBtn").addEventListener("click", async () => {
  const magnet = $("magnetInput").value.trim();
  if (!magnet) return setMsg("addMsg", "Paste a magnet link first.", "error");
  setMsg("addMsg", "Adding…", "info");
  disable("addBtn", true);
  try {
    const data = await tbAddMagnet(magnet);
    setMsg("addMsg", "Added ✓ " + ((data && data.name) || ""), "ok");
    clearAddPanel(magnet);
    refreshList();
  } catch (e) {
    setMsg("addMsg", e.message, "error");
  } finally {
    disable("addBtn", false);
  }
});

// Add it, wait for it to be ready, then start the browser download. The whole
// chain runs in the service worker, so closing the popup can't abort it.
$("grabBtn").addEventListener("click", async () => {
  const magnet = $("magnetInput").value.trim();
  if (!magnet) return setMsg("addMsg", "Paste a magnet link first.", "error");
  setMsg("addMsg", "Adding and fetching the link…", "info");
  disable("addBtn", true);
  disable("grabBtn", true);
  try {
    const resp = await sendBg("GRAB_MAGNET", { magnet });
    if (!resp.ok) return setMsg("addMsg", resp.error, "error");
    setMsg(
      "addMsg",
      resp.single
        ? "Download started ✓"
        : "Downloading all " + resp.count + " files as a .zip ✓",
      "ok"
    );
    clearAddPanel(magnet);
    refreshList();
  } finally {
    disable("addBtn", false);
    disable("grabBtn", false);
  }
});

// Reset the add panel after a successful submit — but only if the input still
// holds the magnet that was submitted. If the user pasted something new while
// the request was in flight, that text (and its pending cache check) stays.
function clearAddPanel(submitted) {
  if ($("magnetInput").value.trim() !== submitted) return;
  $("magnetInput").value = "";
  lastCheckedHash = null;
  hideCacheTag();
}

// ---- Cache check -------------------------------------------------------
// Results are memoized per hash so the auto-check doesn't re-hit the API for
// text the user is still editing.
const cacheResults = new Map(); // hash -> hit object | null
let lastCheckedHash = null;
let checkSeq = 0; // guards against out-of-order async responses

function hashFromInput(raw) {
  const s = raw.trim();
  if (!s) return null;
  return tbParseMagnetHash(s) || tbNormalizeHash(s);
}

// The cache tag doubles as the panel's status: it appears the moment something
// is pasted, and the Add button is only revealed once we know what we've got.
function setCacheTag(label, kind, text) {
  $("cacheRow").classList.remove("hidden");
  const badge = $("cacheBadge");
  badge.textContent = label;
  badge.className = "badge " + kind;
  setText($("cacheText"), text || "");
}

function hideCacheTag() {
  $("cacheRow").classList.add("hidden");
  $("addBtn").classList.add("hidden");
  $("grabBtn").classList.add("hidden");
}

// Cached torrents are servable the moment they're added, so they get the
// one-click grab alongside a plain add. Anything else can only be added.
function showAdd({ cached = false } = {}) {
  const add = $("addBtn");
  add.classList.remove("hidden");
  setText(add, cached ? "Add only" : "Add to TorBox");
  add.classList.toggle("primary", !cached);
  $("grabBtn").classList.toggle("hidden", !cached);
}

function showCacheResult(hit) {
  if (hit) {
    setCacheTag("cached", "cached", "Instant — already on TorBox" +
      (hit.size ? " · " + fmtBytes(hit.size) : ""));
  } else {
    setCacheTag("not cached", "notcached", "TorBox will have to download it first.");
  }
  showAdd({ cached: !!hit });
}

async function runCacheCheck(hash, { force = false } = {}) {
  if (!force && cacheResults.has(hash)) {
    showCacheResult(cacheResults.get(hash));
    return;
  }
  const seq = ++checkSeq;
  setCacheTag("checking", "unknown", "Checking cache…");
  try {
    const data = await tbCheckCached([hash]);
    if (seq !== checkSeq) return; // a newer check superseded this one
    const hit = data[hash] || data[hash.toUpperCase()] || null;
    cacheResults.set(hash, hit);
    showCacheResult(hit);
  } catch (e) {
    if (seq !== checkSeq) return;
    // Check failed, but adding may still work — don't block them on it.
    setCacheTag("unknown", "unknown", e.message);
    showAdd();
  }
}

// Auto-check shortly after the user pastes or stops typing.
let checkDebounce = null;
$("magnetInput").addEventListener("input", () => {
  clearTimeout(checkDebounce);
  const raw = $("magnetInput").value;
  setMsg("addMsg", "", "");

  if (!raw.trim()) {
    lastCheckedHash = null;
    hideCacheTag();
    return;
  }

  // Immediate feedback, before the debounce settles.
  setCacheTag("checking", "unknown", "Checking cache…");
  $("addBtn").classList.add("hidden");
  $("grabBtn").classList.add("hidden");

  checkDebounce = setTimeout(async () => {
    const hash = hashFromInput(raw);
    if (!hash) {
      // A magnet we can't read a hash from is still addable; anything else
      // probably isn't a magnet at all.
      if (/^magnet:/i.test(raw.trim())) {
        setCacheTag("unknown", "unknown", "No readable info hash — cache status unknown.");
        showAdd();
      } else {
        setCacheTag("unknown", "unknown", "Doesn't look like a magnet link.");
      }
      lastCheckedHash = null;
      return;
    }
    // Always re-render the result, even for a hash we've seen: every input
    // event resets the tag to "checking", so returning early here would strand
    // it in that state (e.g. editing the &dn= of an already-checked magnet).
    // runCacheCheck serves memoized hits without touching the API.
    lastCheckedHash = hash;
    await runCacheCheck(hash);
  }, 450);
});

// ---- Downloads list ----------------------------------------------------
$("refreshBtn").addEventListener("click", () => refreshList({ manual: true }));

// Rows are created once and updated in place, keyed by torrent id. Rebuilding
// the list wholesale would destroy the node a click is landing on (a Delete
// press between mousedown and mouseup would silently do nothing) and would
// also clear any text the user has selected.
const rows = new Map(); // id -> { el, name, badge, meta, right, bar, fill, del, state }
let refreshing = false;
let renderedOnce = false;

// ---- last-known list ---------------------------------------------------
// The popup is a fresh page every time it opens, so without this the list is
// blank until the first request lands. We stash the last render and paint it
// immediately, dimmed, until live data replaces it.
const LIST_CACHE_KEY = "listCache";
const LIST_CACHE_MAX = 100; // cap so a huge library can't crowd the quota
const CACHE_WRITE_MS = 3000; // polling runs once a second; don't write that often

// Only the fields updateRow actually reads — no file lists, no download links.
function slimTorrent(t) {
  return {
    id: t.id,
    name: t.name,
    progress: t.progress,
    download_state: t.download_state,
    download_speed: t.download_speed,
    download_finished: t.download_finished,
    size: t.size,
    cached: t.cached,
    seeds: t.seeds,
    peers: t.peers,
  };
}

let lastCacheSig = "";
let lastCacheWrite = 0;
let cacheTimer = null;
let pendingCache = null;

// Trailing-edge throttle: an unchanged list writes nothing at all, and a rapid
// series of changes writes once at the end of the window rather than per poll.
function saveListCache(items) {
  const slim = items.slice(0, LIST_CACHE_MAX).map(slimTorrent);
  const sig = JSON.stringify(slim);
  if (sig === lastCacheSig) return;
  pendingCache = { slim, sig };
  if (cacheTimer) return; // a write is already queued
  cacheTimer = setTimeout(
    flushListCache,
    Math.max(0, CACHE_WRITE_MS - (Date.now() - lastCacheWrite))
  );
}

function flushListCache() {
  clearTimeout(cacheTimer);
  cacheTimer = null;
  if (!pendingCache) return;
  const { slim, sig } = pendingCache;
  pendingCache = null;
  lastCacheSig = sig;
  lastCacheWrite = Date.now();
  chrome.storage.local.set({
    [LIST_CACHE_KEY]: { at: lastCacheWrite, items: slim },
  });
}

// Best-effort: the popup can be torn down before an async set() lands, in which
// case the cache is simply one step older. It's a placeholder, not a source of truth.
window.addEventListener("pagehide", flushListCache);

// Bumped whenever the account context changes; a list response fetched under
// an older generation is thrown away instead of rendered (an in-flight poll
// from the previous API key must not repaint — or re-cache — that account's
// torrents after the wipe).
let listGen = 0;

async function forgetListCache() {
  listGen++;
  clearTimeout(cacheTimer);
  cacheTimer = null;
  pendingCache = null;
  lastCacheSig = "";
  for (const row of rows.values()) row.el.remove();
  rows.clear();
  renderedOnce = false;
  $("list").classList.remove("stale");
  await chrome.storage.local.remove(LIST_CACHE_KEY);
}

function agoText(ts) {
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 10) return "just now";
  if (s < 60) return s + "s ago";
  if (s < 3600) return Math.round(s / 60) + "m ago";
  if (s < 86400) return Math.round(s / 3600) + "h ago";
  return Math.round(s / 86400) + "d ago";
}

async function primeFromCache() {
  const gen = listGen;
  try {
    const stored = await chrome.storage.local.get(LIST_CACHE_KEY);
    const cache = stored[LIST_CACHE_KEY];
    if (!cache || !Array.isArray(cache.items) || !cache.items.length) return;
    if (renderedOnce) return; // the live request already won the race
    if (gen !== listGen) return; // cache was wiped while we were reading it
    lastCacheSig = JSON.stringify(cache.items); // don't rewrite what we just read
    renderList(cache.items);
    $("list").classList.add("stale");
    setStatus("cached · " + agoText(cache.at));
  } catch (_) {
    /* no cache is not an error */
  }
}

// TorBox's list endpoint serves a server-side cache on routine polls, so a
// just-deleted torrent can keep appearing in responses for a few seconds —
// which would resurrect its row (and re-enter the popup's own snapshot).
// Tombstone deleted ids briefly; if a delete somehow didn't take, the torrent
// reappears once the tombstone expires rather than being hidden forever.
const deletedIds = new Map(); // id -> suppress-until timestamp
const DELETE_TOMBSTONE_MS = 20000;

function notDeleted(t) {
  const until = deletedIds.get(t.id);
  if (until == null) return true;
  if (Date.now() > until) {
    deletedIds.delete(t.id);
    return true;
  }
  return false;
}

// While anything is actively downloading, poll with bypass_cache so progress
// updates arrive live instead of lagging behind TorBox's list cache. Once
// everything is idle, drop back to cheap cached reads. Still 1 req/s either
// way — well inside the 300/min budget.
let hasActive = false;

function isActive(t) {
  const raw = Number(t.progress) || 0;
  const pct = raw > 1 ? raw : raw * 100;
  return !(pct >= 100 || t.download_finished === true);
}

async function refreshList({ manual = false } = {}) {
  if (refreshing) return; // don't stack overlapping polls
  refreshing = true;
  const gen = listGen;
  try {
    const items = (await tbGetList({ bypassCache: manual || hasActive })).filter(notDeleted);
    if (gen !== listGen) return; // fetched under a key that's since been replaced
    hasActive = items.some(isActive);
    renderList(items);
    renderedOnce = true;
    $("list").classList.remove("stale");
    setStatus("");
    saveListCache(items);
  } catch (e) {
    // Keep whatever is on screen — a transient failure shouldn't blank the
    // list, and neither should it discard rows we primed from the cache.
    if (rows.size) {
      setStatus((renderedOnce ? "stale — " : "cached — ") + e.message);
    } else {
      $("list").innerHTML = '<p class="msg error">' + escapeHtml(e.message) + "</p>";
    }
  } finally {
    refreshing = false;
  }
}

function renderList(items) {
  const container = $("list");
  const empty = $("listEmpty");

  if (!items.length) {
    for (const row of rows.values()) row.el.remove();
    rows.clear();
    // The paragraph may already exist saying "Loading…" — update it either way.
    if (empty) {
      setText(empty, "No active torrents.");
    } else {
      container.innerHTML = '<p class="muted" id="listEmpty">No active torrents.</p>';
    }
    return;
  }
  if (empty) empty.remove();
  // Clear a first-run error paragraph, if one is showing.
  const err = container.querySelector(".msg.error");
  if (err) err.remove();

  // Newest first.
  items.sort((a, b) => (b.id || 0) - (a.id || 0));

  const seen = new Set();
  let prev = null;
  for (const t of items) {
    const id = t.id;
    if (id == null) continue;
    seen.add(id);
    let row = rows.get(id);
    if (!row) {
      row = createRow(t);
      rows.set(id, row);
    }
    updateRow(row, t);
    // Minimal-move reorder: only touch the DOM if this row isn't already in
    // the right slot, so we never disturb a node mid-click.
    const target = prev ? prev.el.nextSibling : container.firstChild;
    if (row.el !== target) container.insertBefore(row.el, target);
    prev = row;
  }

  // Drop rows the server no longer reports.
  for (const [id, row] of rows) {
    if (!seen.has(id)) {
      row.el.remove();
      rows.delete(id);
    }
  }
}

function createRow(t) {
  const el = document.createElement("div");
  el.className = "item";
  el.innerHTML =
    '<div class="name"><span class="nametext"></span> <span class="badge cached hidden">cached</span></div>' +
    '<div class="meta"><span class="left"></span><span class="right"></span></div>' +
    '<div class="bar"><i></i></div>' +
    '<div class="actions">' +
    '<span class="rowmsg"></span>' +
    '<button class="files hidden">Files</button>' +
    '<button class="dl hidden">Download</button>' +
    '<button class="del">Delete</button>' +
    "</div>" +
    '<div class="filepanel hidden"></div>';

  const row = {
    el,
    id: t.id,
    name: el.querySelector(".nametext"),
    badge: el.querySelector(".badge"),
    left: el.querySelector(".left"),
    right: el.querySelector(".right"),
    bar: el.querySelector(".bar"),
    fill: el.querySelector(".bar > i"),
    del: el.querySelector(".del"),
    dl: el.querySelector(".dl"),
    filesBtn: el.querySelector(".files"),
    filepanel: el.querySelector(".filepanel"),
    rowmsg: el.querySelector(".rowmsg"),
    state: "idle", // idle | confirming | deleting
    confirmTimer: null,
    filesLoaded: false,
    torrentName: t.name || "",
  };

  row.del.addEventListener("click", () => onDeleteClick(row, t.id));
  row.dl.addEventListener("click", () => onDownloadClick(row));
  row.filesBtn.addEventListener("click", () => onFilesClick(row));
  return row;
}

// ---- downloading -------------------------------------------------------
function rowMsg(row, text, kind) {
  setText(row.rowmsg, text);
  row.rowmsg.className = "rowmsg" + (kind ? " " + kind : "");
}

// Anything that outlives the popup goes through the service worker. Never
// rejects — a dead channel comes back as { ok: false } like any other failure.
function sendBg(type, payload) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ type, ...payload }, (resp) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: chrome.runtime.lastError.message });
      } else {
        resolve(resp || { ok: false, error: "no response" });
      }
    });
  });
}

const sendDownload = (payload) => sendBg("DOWNLOAD", payload);

// One file → grab it directly. Many files → grab the whole thing as a zip.
async function onDownloadClick(row) {
  row.dl.disabled = true;
  rowMsg(row, "Getting link…");
  try {
    const detail = await tbGetTorrent(row.id);
    const files = tbFilesOf(detail);
    const single = files.length === 1;
    const resp = await sendDownload({
      torrentId: row.id,
      fileId: single ? files[0].id : null,
      zip: !single,
      filename: single ? files[0].name : (row.torrentName || "torbox") + ".zip",
    });
    rowMsg(
      row,
      resp.ok ? (single ? "Downloading…" : "Downloading .zip…") : resp.error,
      resp.ok ? "" : "error"
    );
  } catch (e) {
    rowMsg(row, e.message, "error");
  } finally {
    row.dl.disabled = false;
    setTimeout(() => rowMsg(row, ""), 5000);
  }
}

async function onFilesClick(row) {
  // Collapse if already open.
  if (!row.filepanel.classList.contains("hidden")) {
    row.filepanel.classList.add("hidden");
    return;
  }
  row.filepanel.classList.remove("hidden");
  if (row.filesLoaded) return;

  row.filepanel.textContent = "Loading files…";
  row.filepanel.className = "filepanel loading";
  try {
    const detail = await tbGetTorrent(row.id);
    const files = tbFilesOf(detail);
    row.filepanel.className = "filepanel";
    row.filepanel.textContent = "";
    if (!files.length) {
      row.filepanel.textContent = "No file list available.";
      return;
    }
    for (const f of files) row.filepanel.appendChild(renderFile(row, f));
    row.filesLoaded = true;
  } catch (e) {
    row.filepanel.className = "filepanel";
    row.filepanel.textContent = e.message;
  }
}

function renderFile(row, f) {
  const el = document.createElement("div");
  el.className = "file";
  el.innerHTML =
    '<span class="fname"></span><span class="fsize"></span>' +
    '<button class="fdl" title="Download">↓</button>' +
    '<button class="fcopy" title="Copy link">⧉</button>';
  setText(el.querySelector(".fname"), f.name);
  setText(el.querySelector(".fsize"), f.size ? fmtBytes(f.size) : "");

  const dl = el.querySelector(".fdl");
  dl.addEventListener("click", async () => {
    dl.disabled = true;
    const resp = await sendDownload({
      torrentId: row.id,
      fileId: f.id,
      filename: f.name,
    });
    rowMsg(row, resp.ok ? "Downloading…" : resp.error, resp.ok ? "" : "error");
    dl.disabled = false;
    setTimeout(() => rowMsg(row, ""), 5000);
  });

  const copy = el.querySelector(".fcopy");
  copy.addEventListener("click", async () => {
    copy.disabled = true;
    try {
      const url = await tbRequestDl({ torrentId: row.id, fileId: f.id });
      await navigator.clipboard.writeText(url);
      rowMsg(row, "Link copied — valid ~3h");
    } catch (e) {
      rowMsg(row, e.message, "error");
    } finally {
      copy.disabled = false;
      setTimeout(() => rowMsg(row, ""), 5000);
    }
  });

  return el;
}

function updateRow(row, t) {
  // TorBox reports progress as 0–1; tolerate a 0–100 form defensively.
  const raw = Number(t.progress) || 0;
  const pct = Math.max(0, Math.min(100, Math.round(raw > 1 ? raw : raw * 100)));
  const done = pct >= 100 || t.download_finished === true;
  const state = done ? "completed" : t.download_state || "—";
  const speed = t.download_speed ? fmtBytes(t.download_speed) + "/s" : "";
  const size = t.size ? fmtBytes(t.size) : "";

  setText(row.name, t.name || "Untitled");
  row.badge.classList.toggle("hidden", t.cached !== true);
  // Swarm health only matters while TorBox is still pulling it down. A live
  // speed already says "downloading", so the state word is dropped then —
  // otherwise the line doesn't fit the popup's 380px.
  let leftText;
  if (!done && (t.seeds != null || t.peers != null)) {
    leftText =
      (speed || state) +
      " · " + (Number(t.seeds) || 0) + " seeders · " + (Number(t.peers) || 0) + " leechers";
  } else {
    leftText = state + (speed ? " · " + speed : "");
  }
  setText(row.left, leftText);
  setText(row.right, pct + "%" + (size ? " · " + size : ""));

  const width = pct + "%";
  if (row.fill.style.width !== width) row.fill.style.width = width;
  row.bar.classList.toggle("done", done);

  // Downloading is only possible once the torrent has finished on TorBox's end.
  row.torrentName = t.name || row.torrentName;
  row.dl.classList.toggle("hidden", !done);
  row.filesBtn.classList.toggle("hidden", !done);
  if (!done && !row.filepanel.classList.contains("hidden")) {
    row.filepanel.classList.add("hidden");
  }
}

// Two-step inline confirm. Avoids blocking alert()/confirm() dialogs, which can
// steal focus and dismiss the popup, and makes an accidental click harmless.
function onDeleteClick(row, id) {
  if (row.state === "deleting") return;

  if (row.state === "idle") {
    row.state = "confirming";
    row.del.textContent = "Confirm?";
    row.del.classList.add("confirm");
    row.confirmTimer = setTimeout(() => resetDelete(row), 3500);
    return;
  }

  // second click — actually delete
  clearTimeout(row.confirmTimer);
  row.state = "deleting";
  row.del.disabled = true;
  row.del.textContent = "Deleting…";
  row.del.classList.remove("confirm");

  tbControl(id, "delete")
    .then(() => {
      deletedIds.set(id, Date.now() + DELETE_TOMBSTONE_MS);
      row.el.remove();
      rows.delete(id);
      // If that was the last row, say so instead of leaving a bare panel.
      if (!rows.size) renderList([]);
    })
    .catch((e) => {
      row.state = "idle";
      row.del.disabled = false;
      row.del.textContent = "Delete";
      setText(row.rowmsg, "Delete failed: " + e.message);
      row.rowmsg.className = "rowmsg error";
      setTimeout(() => setText(row.rowmsg, ""), 5000);
    });
}

function resetDelete(row) {
  if (row.state !== "confirming") return;
  row.state = "idle";
  row.del.textContent = "Delete";
  row.del.classList.remove("confirm");
}

// ---- helpers -----------------------------------------------------------
function setText(el, text) {
  if (el.textContent !== text) el.textContent = text;
}
function setMsg(id, text, kind) {
  const el = $(id);
  el.textContent = text;
  el.className = "msg " + (kind || "");
}
function setStatus(text) {
  setText($("listStatus"), text);
}
function disable(id, v) {
  $(id).disabled = v;
}
function fmtBytes(n) {
  n = Number(n) || 0;
  const u = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) {
    n /= 1024;
    i++;
  }
  return (i === 0 ? n : n.toFixed(1)) + " " + u[i];
}
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])
  );
}

// ---- auto-poll ---------------------------------------------------------
const POLL_MS = 1000;
let pollTimer = null;
let pollStarting = false; // synchronous guard — see below

async function startPolling() {
  // `pollTimer` alone isn't enough: it's only assigned after the await below,
  // so two interleaved calls could both pass the check and each create an
  // interval, leaving an orphan that stopPolling() can never clear.
  if (pollTimer || pollStarting) return;
  pollStarting = true;
  try {
    const { apiKey } = await chrome.storage.local.get("apiKey");
    if (!apiKey) return; // nothing to poll without a key
    if (pollTimer) return; // stopped/started again while awaiting
    pollTimer = setInterval(refreshList, POLL_MS);
  } finally {
    pollStarting = false;
  }
}

function stopPolling() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

// Pause polling when the popup is hidden; resume when visible.
document.addEventListener("visibilitychange", () => {
  if (document.hidden) stopPolling();
  else startPolling();
});

// ---- init --------------------------------------------------------------
loadSettings();
primeFromCache(); // paints instantly; the live request below replaces it
refreshList({ manual: true });
startPolling();
