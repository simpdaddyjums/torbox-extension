// content.js — intercepts magnet-link clicks, checks TorBox's cache, and asks
// for confirmation before adding anything.

let intercept = true; // default on
let hasKey = false; // never swallow a magnet click before the key is configured

chrome.storage.local.get(["interceptMagnets", "apiKey"], (r) => {
  intercept = r.interceptMagnets !== false;
  hasKey = !!r.apiKey;
});
chrome.storage.onChanged.addListener((changes) => {
  if (changes.interceptMagnets) {
    intercept = changes.interceptMagnets.newValue !== false;
  }
  if (changes.apiKey) {
    hasKey = !!changes.apiKey.newValue;
  }
});

document.addEventListener(
  "click",
  (e) => {
    // Without a key the request would fail anyway, and preventDefault() would
    // stop the link from reaching the user's own torrent client. Let it pass.
    if (!intercept || !hasKey) return;
    const a = e.target.closest && e.target.closest('a[href^="magnet:"]');
    if (!a) return;
    e.preventDefault();
    e.stopPropagation();
    openPrompt(a.href);
  },
  true // capture phase so we beat the site's own handlers
);

// Pull the display name out of a magnet's &dn= parameter, if present.
function magnetName(magnet) {
  const m = /[?&]dn=([^&]+)/i.exec(magnet);
  if (!m) return "";
  try {
    return decodeURIComponent(m[1].replace(/\+/g, " "));
  } catch (_) {
    return m[1];
  }
}

function fmtBytes(n) {
  n = Number(n) || 0;
  if (!n) return "";
  const u = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) {
    n /= 1024;
    i++;
  }
  return (i === 0 ? n : n.toFixed(1)) + " " + u[i];
}

// ---- the confirmation card --------------------------------------------
// Rendered inside a shadow root so the host page's CSS can't reach it.
let host = null;
let shadow = null;
let dismissTimer = null; // short post-success dismiss
let idleTimer = null; // 30s "nobody touched it" dismiss

function ensureCard() {
  // A card mid-exit-animation doesn't count as usable — build a fresh one.
  if (host && host.isConnected && !host.__closing) return;
  host = document.createElement("div");
  host.style.cssText =
    "all:initial;position:fixed;z-index:2147483647;bottom:20px;right:20px;";
  shadow = host.attachShadow({ mode: "open" });
  shadow.innerHTML =
    "<style>" +
    ":host{all:initial}" +
    "*{box-sizing:border-box;margin:0;padding:0}" +
    ".card{width:330px;background:#1b1e25;border:1px solid rgba(255,255,255,.13);" +
    "border-left:3px solid #04bf8a;border-radius:10px;padding:13px 15px;" +
    "box-shadow:0 8px 28px rgba(0,0,0,.45);" +
    "font:13px/1.45 Inter,-apple-system,'Segoe UI',Roboto,sans-serif;color:#fff;" +
    "transform:translateX(calc(100% + 24px));opacity:.4;" +
    "transition:transform .28s cubic-bezier(.2,.8,.25,1),opacity .28s ease}" +
    ".card.in{transform:none;opacity:1}" +
    "@media (prefers-reduced-motion:reduce){.card{transition:none}}" +
    ".hd{display:flex;align-items:center;gap:8px;margin-bottom:9px}" +
    ".hd .tt{font:700 10px/1 ui-monospace,Consolas,monospace;letter-spacing:.16em;" +
    "text-transform:uppercase;color:#6b7280}" +
    ".badge{margin-left:auto;padding:2px 8px;border-radius:999px;" +
    "font:700 9px/1.5 ui-monospace,Consolas,monospace;letter-spacing:.1em;text-transform:uppercase}" +
    ".badge.y{background:rgba(4,191,138,.14);color:#04bf8a;border:1px solid rgba(4,191,138,.3)}" +
    ".badge.n{background:rgba(248,113,113,.14);color:#f87171;border:1px solid rgba(248,113,113,.3)}" +
    ".badge.u{background:rgba(255,255,255,.07);color:#6b7280}" +
    ".nm{font-size:12px;font-weight:600;color:#fff;word-break:break-word;" +
    "max-height:34px;overflow:hidden;margin-bottom:5px}" +
    ".sub{font:10.5px/1.4 ui-monospace,Consolas,monospace;color:#6b7280;margin-bottom:11px}" +
    ".sub.ok{color:#04bf8a}.sub.no{color:#f87171}" +
    ".row{display:flex;align-items:center;gap:8px}" +
    "button{font:inherit;font-size:12px;padding:6px 13px;border-radius:999px;cursor:pointer;" +
    "border:1px solid rgba(255,255,255,.13);background:#262626;color:#d4d4d4;transition:.15s}" +
    "button:hover{background:#2e323b;color:#fff}" +
    "button:disabled{opacity:.45;cursor:default}" +
    "button.go{background:linear-gradient(180deg,#0ad197,#04bf8a);border-color:transparent;" +
    "color:#04231a;font-weight:600}" +
    "button.go:hover{filter:brightness(1.08);color:#04231a}" +
    "button.push{margin-left:auto}" +
    "</style>" +
    '<div class="card">' +
    '<div class="hd"><span class="tt">TorBox</span><span class="badge u" id="b">checking</span></div>' +
    '<div class="nm" id="n"></div>' +
    '<div class="sub" id="s">Checking cache…</div>' +
    '<div class="row" id="r"></div>' +
    "</div>";
  document.documentElement.appendChild(host);
}

function closeCard() {
  clearTimeout(dismissTimer);
  clearTimeout(idleTimer);
  if (!host) return;
  // Slide out, then remove. Detach the module-level refs immediately so a new
  // prompt opened during the exit animation gets its own fresh card.
  const h = host;
  host = null;
  shadow = null;
  h.__closing = true;
  const card = h.shadowRoot && h.shadowRoot.querySelector(".card");
  if (card) {
    card.classList.remove("in");
    setTimeout(() => h.remove(), 320);
  } else {
    h.remove();
  }
}

function setBadge(text, kind) {
  const b = shadow.getElementById("b");
  b.textContent = text;
  b.className = "badge " + kind;
}

function setSub(text, kind) {
  const s = shadow.getElementById("s");
  s.textContent = text;
  s.className = "sub" + (kind ? " " + kind : "");
}

function setButtons(defs) {
  const r = shadow.getElementById("r");
  r.textContent = "";
  defs.forEach((d, i) => {
    const b = document.createElement("button");
    b.textContent = d.label;
    // Cancel sits on the left; everything after it hugs the right edge.
    b.className = (d.primary ? "go" : "") + (i === 1 ? " push" : "");
    b.addEventListener("click", () => {
      clearTimeout(idleTimer); // they clicked something — no idle dismiss
      d.onClick(b);
    });
    r.appendChild(b);
  });
}

// Disable the whole row while a request is in flight — otherwise "Add only"
// and "Download" can both be fired, adding the same magnet twice.
function lockButtons(btn, label) {
  const r = shadow.getElementById("r");
  for (const b of r.querySelectorAll("button")) b.disabled = true;
  if (btn) btn.textContent = label;
}

function autoDismiss(ms) {
  clearTimeout(dismissTimer);
  dismissTimer = setTimeout(closeCard, ms);
}

document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && host) closeCard();
});

// The context menu asks this tab to show the same confirm card, so both entry
// points behave identically. Acknowledging lets the worker know it landed.
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg && msg.type === "PROMPT_MAGNET") {
    openPrompt(msg.magnet);
    sendResponse({ shown: true });
  }
});

// ---- flow --------------------------------------------------------------
// Every response handler checks this against the value it captured, so a slow
// response for one magnet can never repaint a card that has since been reopened
// for a different one (which would wire the buttons to the wrong magnet).
let promptSeq = 0;

const IDLE_DISMISS_MS = 30000;

function openPrompt(magnet) {
  const seq = ++promptSeq;
  ensureCard();
  // Slide in (no-op if the card is already in place from a previous prompt).
  const card = shadow.querySelector(".card");
  card.getBoundingClientRect(); // commit the off-screen position first
  card.classList.add("in");
  // Untouched for 30s → slide back out. Any button click cancels this.
  clearTimeout(idleTimer);
  idleTimer = setTimeout(closeCard, IDLE_DISMISS_MS);
  clearTimeout(dismissTimer);
  shadow.getElementById("n").textContent =
    magnetName(magnet) || (magnet.length > 90 ? magnet.slice(0, 90) + "…" : magnet);
  setBadge("checking", "u");
  setSub("Checking cache…");
  setButtons([{ label: "Cancel", onClick: closeCard }]);

  chrome.runtime.sendMessage({ type: "CHECK_MAGNET", magnet }, (resp) => {
    if (!host || seq !== promptSeq) return; // dismissed, or a newer prompt owns the card
    if (chrome.runtime.lastError || !resp || !resp.ok) {
      const err = chrome.runtime.lastError
        ? chrome.runtime.lastError.message
        : (resp && resp.error) || "unknown error";
      setBadge("error", "n");
      setSub(err, "no");
      // Cache check failed, but adding might still work — let them decide.
      setButtons([
        { label: "Cancel", onClick: closeCard },
        { label: "Add anyway", primary: true, onClick: (b) => doAdd(magnet, b) },
      ]);
      return;
    }

    if (resp.unknown) {
      setBadge("unknown", "u");
      setSub("Couldn't read an info hash — cache status unknown.");
    } else if (resp.cached) {
      setBadge("cached", "y");
      const size = resp.size ? " · " + fmtBytes(resp.size) : "";
      setSub("Instant — already on TorBox" + size + ".", "ok");
      if (resp.name) shadow.getElementById("n").textContent = resp.name;
      // It's ready to serve right now, so offer the one-click grab. "Add only"
      // stays for anyone who just wants it parked in their library.
      setButtons([
        { label: "Cancel", onClick: closeCard },
        { label: "Add only", onClick: (b) => doAdd(magnet, b) },
        { label: "Download", primary: true, onClick: (b) => doGrab(magnet, b) },
      ]);
      return;
    } else {
      setBadge("not cached", "n");
      setSub("TorBox will have to download it first.", "no");
    }
    setButtons([
      { label: "Cancel", onClick: closeCard },
      { label: "Add to TorBox", primary: true, onClick: (b) => doAdd(magnet, b) },
    ]);
  });
}

// Add it, wait for it to be ready, then start the browser download — all in the
// service worker, so closing the card (or the tab) doesn't cancel it.
function doGrab(magnet, btn) {
  const seq = promptSeq;
  lockButtons(btn, "Starting…");
  setSub("Adding and fetching the link…");
  chrome.runtime.sendMessage({ type: "GRAB_MAGNET", magnet }, (resp) => {
    // Dismissed or superseded — the download still completes in the worker.
    if (!host || seq !== promptSeq) return;
    if (chrome.runtime.lastError || !resp || !resp.ok) {
      const err = chrome.runtime.lastError
        ? chrome.runtime.lastError.message
        : (resp && resp.error) || "unknown error";
      setBadge("failed", "n");
      setSub(err, "no");
      setButtons([{ label: "Close", onClick: closeCard }]);
      return;
    }
    setBadge("downloading", "y");
    setSub(
      resp.single
        ? "Download started ✓"
        : "Downloading all " + resp.count + " files as a .zip ✓",
      "ok"
    );
    setButtons([{ label: "Close", onClick: closeCard }]);
    autoDismiss(4000);
  });
}

function doAdd(magnet, btn) {
  const seq = promptSeq;
  lockButtons(btn, "Adding…");
  chrome.runtime.sendMessage({ type: "ADD_MAGNET", magnet }, (resp) => {
    if (!host || seq !== promptSeq) return; // dismissed or superseded
    if (chrome.runtime.lastError || !resp || !resp.ok) {
      const err = chrome.runtime.lastError
        ? chrome.runtime.lastError.message
        : (resp && resp.error) || "unknown error";
      setBadge("failed", "n");
      setSub(err, "no");
      setButtons([{ label: "Close", onClick: closeCard }]);
      return;
    }
    setBadge("added", "y");
    setSub("Queued on TorBox ✓", "ok");
    setButtons([{ label: "Close", onClick: closeCard }]);
    autoDismiss(4000);
  });
}
