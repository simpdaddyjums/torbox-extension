// torbox.js — shared TorBox API helper.
// Plain globals (no ES modules) so it works both via importScripts() in the
// service worker and via a <script> tag in the popup/options pages.

const TORBOX_BASE = "https://api.torbox.app/v1/api";

async function tbGetApiKey() {
  const { apiKey } = await chrome.storage.local.get("apiKey");
  return apiKey || "";
}

function tbAuthHeaders(key) {
  return { Authorization: "Bearer " + key };
}

// Decode a 32-char base32 (RFC 4648) BitTorrent info hash into 40-char hex.
// Returns null on any invalid character.
function tbBase32ToHex(b32) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const clean = String(b32).toUpperCase().replace(/=+$/, "");
  let bits = 0;
  let value = 0;
  let hex = "";
  for (const ch of clean) {
    const idx = alphabet.indexOf(ch);
    if (idx === -1) return null;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      hex += ((value >> bits) & 0xff).toString(16).padStart(2, "0");
    }
  }
  return hex;
}

// Normalize an info hash to lowercase 40-char hex. Accepts hex (40 chars) or
// base32 (32 chars) input. Returns null if it isn't a recognizable info hash.
function tbNormalizeHash(raw) {
  const s = String(raw || "").trim();
  if (/^[a-fA-F0-9]{40}$/.test(s)) return s.toLowerCase();
  if (/^[A-Za-z2-7]{32}$/.test(s)) {
    const hex = tbBase32ToHex(s);
    return hex && hex.length === 40 ? hex.toLowerCase() : null;
  }
  return null;
}

// Pull the info hash out of a magnet URI, normalized to lowercase 40-char hex.
// Handles both hex and base32 magnets. Returns null if none is present.
function tbParseMagnetHash(magnet) {
  if (!magnet) return null;
  const m = /xt=urn:btih:([^&]+)/i.exec(magnet.trim());
  if (!m) return null;
  let raw = m[1];
  try {
    raw = decodeURIComponent(raw);
  } catch (_) {
    // Malformed %-escape — decodeURIComponent throws. Fall back to the raw
    // text; tbNormalizeHash will reject it if it isn't a usable hash.
  }
  return tbNormalizeHash(raw);
}

async function tbRequest(path, { method = "GET", form = null, json = null } = {}) {
  const key = await tbGetApiKey();
  if (!key) throw new Error("No API key set — open the extension settings first.");

  const headers = tbAuthHeaders(key);
  let body;
  if (form) {
    body = form; // FormData — let the browser set the multipart boundary.
  } else if (json) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(json);
  }

  let res;
  try {
    res = await fetch(TORBOX_BASE + path, { method, headers, body });
  } catch (e) {
    throw new Error("Network error reaching TorBox: " + e.message);
  }

  let data = {};
  try {
    data = await res.json();
  } catch (_) {
    /* non-JSON response */
  }

  if (!res.ok || data.success === false) {
    throw new Error(data.detail || data.error || "TorBox HTTP " + res.status);
  }
  return data;
}

// Add a magnet. Returns the API's data object (may contain torrent_id, name, hash).
async function tbAddMagnet(magnet, opts = {}) {
  const form = new FormData();
  form.append("magnet", magnet.trim());
  if (opts.name) form.append("name", opts.name);
  if (opts.seed != null) form.append("seed", String(opts.seed));
  if (opts.allow_zip != null) form.append("allow_zip", String(opts.allow_zip));
  if (opts.as_queued != null) form.append("as_queued", String(opts.as_queued));
  const res = await tbRequest("/torrents/createtorrent", { method: "POST", form });
  return res.data;
}

// Get the current torrent list. Returns an array (possibly empty).
// bypassCache forces fresh data; leave it off for routine polling so we don't
// push TorBox harder than necessary once a second.
async function tbGetList({ bypassCache = false } = {}) {
  const res = await tbRequest(
    "/torrents/mylist" + (bypassCache ? "?bypass_cache=true" : "")
  );
  return Array.isArray(res.data) ? res.data : [];
}

// Check whether one or more info hashes are cached. Returns an object keyed by
// lowercase hash; a hash present in the object means it's cached. The API has
// returned both cases historically, so keys are normalized here.
async function tbCheckCached(hashes) {
  const list = Array.isArray(hashes) ? hashes : [hashes];
  const q = new URLSearchParams();
  q.set("hash", list.join(","));
  q.set("format", "object");
  q.set("list_files", "false");
  const res = await tbRequest("/torrents/checkcached?" + q.toString());
  const data = res.data;
  if (!data || typeof data !== "object" || Array.isArray(data)) return {};
  const out = {};
  for (const [k, v] of Object.entries(data)) out[String(k).toLowerCase()] = v;
  return out;
}

// Fetch one torrent's full detail, which includes its `files` array. The list
// endpoint doesn't reliably carry per-file data, so this is asked for on demand.
async function tbGetTorrent(id) {
  const res = await tbRequest(
    "/torrents/mylist?bypass_cache=true&id=" + encodeURIComponent(id)
  );
  const d = res.data;
  if (Array.isArray(d)) {
    return d.find((t) => String(t.id) === String(id)) || d[0] || null;
  }
  return d || null;
}

// Normalize whatever shape a torrent's file list arrives in.
function tbFilesOf(torrent) {
  const raw = (torrent && torrent.files) || [];
  if (!Array.isArray(raw)) return [];
  return raw.map((f, i) => ({
    id: f.id != null ? f.id : f.file_id != null ? f.file_id : i,
    name: f.short_name || f.name || "file " + i,
    size: Number(f.size) || 0,
  }));
}

// Mint a CDN download link. TorBox meters downloads, so links are generated per
// request and stay openable for ~3 hours. Pass zip:true for the whole torrent.
// Note this endpoint authenticates via a `token` query param, not the header.
async function tbRequestDl({ torrentId, fileId = null, zip = false }) {
  const key = await tbGetApiKey();
  if (!key) throw new Error("No API key set — open the extension settings first.");
  const q = new URLSearchParams();
  q.set("token", key);
  q.set("torrent_id", String(torrentId));
  if (zip) q.set("zip_link", "true");
  else if (fileId != null) q.set("file_id", String(fileId));

  const res = await tbRequest("/torrents/requestdl?" + q.toString());
  const d = res.data;
  const url = typeof d === "string" ? d : d && (d.url || d.link || d.download);
  if (!url) throw new Error("TorBox didn't return a download link.");
  return url;
}

// Control a torrent: operation is one of "delete", "pause", "resume", "reannounce".
async function tbControl(torrentId, operation) {
  const res = await tbRequest("/torrents/controltorrent", {
    method: "POST",
    json: { torrent_id: torrentId, operation },
  });
  return res.data;
}
