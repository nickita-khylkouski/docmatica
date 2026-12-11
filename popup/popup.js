(function () {
  const statusEl = document.getElementById('status');
  const bpInput = document.getElementById('bpInput');

  function setStatus(msg, isErr) {
    statusEl.textContent = msg;
    statusEl.style.color = isErr ? '#f87171' : '#34d399';
  }

  async function sendToActiveDoc(payload) {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || !tab.url || !/docs\.google\.com\/document\/(?:u\/\d+\/)?d\//.test(tab.url)) {
      setStatus('Open a Google Doc tab first!', true);
      return null;
    }
    return new Promise((resolve) => {
      chrome.tabs.sendMessage(tab.id, payload, (res) => {
        if (chrome.runtime.lastError) {
          setStatus('Reload the Google Doc tab once after installing.', true);
          resolve(null);
        } else {
          resolve(res);
        }
      });
    });
  }

  document.getElementById('toggleBtn').addEventListener('click', async () => {
    const res = await sendToActiveDoc({ type: 'DOCMATICA_TOGGLE' });
    if (res) setStatus(res.visible ? 'Overlay visible ✓' : 'Overlay hidden');
  });

  document.getElementById('presetBtn').addEventListener('click', async () => {
    const res = await sendToActiveDoc({ type: 'DOCMATICA_LOAD_PRESET', presetId: 'sample-migratory-birds' });
    if (res) setStatus(`Loaded sample blueprint (${res.totalSteps} words to place) ✓`);
  });

  document.getElementById('applyBtn').addEventListener('click', async () => {
    const text = bpInput.value.trim();
    if (!text) {
      setStatus('Paste target text first.', true);
      return;
    }
    const res = await sendToActiveDoc({ type: 'DOCMATICA_SET_BLUEPRINT', text });
    if (res) setStatus(`Blueprint layered (${res.totalSteps} steps) ✓`);
  });
})();
