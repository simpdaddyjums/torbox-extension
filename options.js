const $ = (id) => document.getElementById(id);

async function load() {
  const { apiKey, interceptMagnets } = await chrome.storage.local.get([
    "apiKey",
    "interceptMagnets",
  ]);
  $("apiKey").value = apiKey || "";
  $("interceptToggle").checked = interceptMagnets !== false;
}

$("save").addEventListener("click", async () => {
  const key = $("apiKey").value.trim();
  const { apiKey: prevKey } = await chrome.storage.local.get("apiKey");
  await chrome.storage.local.set({
    apiKey: key,
    interceptMagnets: $("interceptToggle").checked,
  });
  // The popup snapshots the torrent list; a different account must not see it.
  if (key !== prevKey) await chrome.storage.local.remove("listCache");
  const m = $("msg");
  m.textContent = "Saved.";
  m.className = "msg ok";
});

load();
