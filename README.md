# TorBox Magnet Helper

Unofficial Chrome extension for [TorBox](https://torbox.app). Not affiliated with TorBox.

- **Click a magnet link** on any page → a card slides in, checks whether it's cached on TorBox, and asks before adding. Cached torrents get a one-click **Download** straight to your browser.
- **Paste a magnet** (or bare info hash, hex or base32) into the popup → automatic cache check → Add, or Download if cached.
- **Live downloads list** — progress, speed, seeders/leechers, updated every second while something is downloading.
- **Download finished torrents** — single file directly, multi-file as a .zip, or pick individual files (with copy-link).
- Right-click any magnet link or selected magnet text → *Add to TorBox*.

## Install

1. Download this repo (green **Code** button → *Download ZIP*) and unzip it, or `git clone` it.
2. Open `chrome://extensions` in Chrome.
3. Turn on **Developer mode** (top-right toggle).
4. Click **Load unpacked** and select the unzipped folder.
5. Click the extension icon, open **⚙ Settings**, and paste your TorBox API key
   (get it at [torbox.app/settings](https://torbox.app/settings)).

Works on Chrome, Edge, Brave, and other Chromium browsers.

## Privacy

Your API key is stored in Chrome's local extension storage on your machine and is
only ever sent to `api.torbox.app`. No analytics, no third-party requests.

## Notes

- TorBox rate limits: 300 requests/min per key; adding **uncached** torrents is
  capped at 60/hour by the API regardless of plan.
- Download links minted from the extension are valid for ~3 hours (TorBox policy).
