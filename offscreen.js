// Offscreen documents are the only place an MV3 extension can synchronously
// drive document.execCommand("copy") to put arbitrary text on the clipboard
// (navigator.clipboard.writeText needs document focus, which a service
// worker doesn't have).

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.target !== "offscreen" || msg?.type !== "copy") {
    return false;
  }

  try {
    const ta = document.getElementById("staging");
    ta.value = String(msg.text ?? "");
    ta.focus();
    ta.select();
    const ok = document.execCommand("copy");
    sendResponse({ ok });
  } catch (err) {
    sendResponse({ ok: false, error: String(err) });
  }
  return true;
});
