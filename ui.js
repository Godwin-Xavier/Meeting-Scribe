/**
 * ui.js - Popup Script for Zappy AI Scribe
 *
 * Minimal popup that shows current status and quick links.
 * All recording controls live in the floating panel (content.js).
 */

document.addEventListener('DOMContentLoaded', async () => {
  const statusDot  = document.getElementById('status-dot');
  const statusLabel = document.getElementById('status-label');
  const statusSub  = document.getElementById('status-sub');
  const statusCard = document.getElementById('status-card');
  const providerName = document.getElementById('provider-name');
  const providerKey  = document.getElementById('provider-key');
  const autostartBadge = document.getElementById('autostart-badge');

  // ── Load everything ──────────────────────────────────────────────────────
  async function loadState() {
    const [state, settings, tabs] = await Promise.all([
      sendMsg({ type: 'GET_STATE' }),
      sendMsg({ type: 'GET_SETTINGS' }),
      chrome.tabs.query({ active: true, currentWindow: true })
    ]);

    const tab = tabs[0];
    updateStatus(state, tab);
    updateProvider(settings);
    if (settings.autoStart) autostartBadge.style.display = '';
  }

  // ── Status ───────────────────────────────────────────────────────────────
  function updateStatus(state, tab) {
    if (state.isRecording && !state.isPaused) {
      statusDot.className = 'status-dot recording';
      statusLabel.textContent = '● Recording';
      statusSub.textContent = `Started ${new Date(state.startTime).toLocaleTimeString()}`;
      statusCard.className = 'status-card recording';

    } else if (state.isRecording && state.isPaused) {
      statusDot.className = 'status-dot idle';
      statusLabel.textContent = '⏸ Paused';
      statusSub.textContent = 'Recording is paused — resume from the panel';
      statusCard.className = 'status-card recording';

    } else if (tab && isMeetingUrl(tab.url)) {
      statusDot.className = 'status-dot detected';
      statusLabel.textContent = '✓ Meeting Detected';
      statusSub.textContent = `On ${getPlatform(tab.url)} — open the floating panel to record`;
      statusCard.className = 'status-card meeting-detected';

    } else {
      statusDot.className = 'status-dot idle';
      statusLabel.textContent = 'Idle';
      statusSub.textContent = 'Navigate to Zoho Meeting, Zoom Web, or MS Teams';
      statusCard.className = 'status-card';
    }
  }

  // ── Provider ─────────────────────────────────────────────────────────────
  function updateProvider(settings) {
    const provider = settings.transcriptionProvider || 'deepgram';
    const labels = { deepgram: 'Deepgram Nova-2', whisper: 'OpenAI Whisper' };
    const keyMap  = { deepgram: 'deepgramApiKey', whisper: 'openaiApiKey' };
    providerName.textContent = labels[provider] || provider;
    if (settings[keyMap[provider]]) {
      providerKey.textContent = '✓ Key OK';
      providerKey.className = 'provider-key key-ok';
    } else {
      providerKey.textContent = '✗ Key needed';
      providerKey.className = 'provider-key key-bad';
    }
  }

  // ── Buttons ──────────────────────────────────────────────────────────────
  document.getElementById('btn-settings').addEventListener('click', () => {
    chrome.runtime.openOptionsPage();
  });

  document.getElementById('btn-show-panel').addEventListener('click', async () => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab) {
      chrome.tabs.sendMessage(tab.id, { type: 'SHOW_PANEL' }).catch(() => {
        // Content script not on this page
        document.getElementById('status-sub').textContent =
          'Panel only available on meeting pages (Zoho/Zoom/Teams).';
      });
    }
  });

  // ── Helpers ──────────────────────────────────────────────────────────────
  function isMeetingUrl(url) {
    if (!url) return false;
    return [
      /(meeting|meet)\.zoho\.(com|in|eu|com\.au|jp|biz)/,
      /\.zoom\.us/,
      /(.*\.)?teams\.microsoft\.com/,
      /teams\.live\.com/
    ].some(p => p.test(url));
  }

  function getPlatform(url) {
    if (!url) return 'Meeting';
    if (/zoho\./.test(url)) return 'Zoho Meeting';
    if (/zoom\.us/.test(url)) return 'Zoom';
    if (/teams\./.test(url)) return 'Microsoft Teams';
    return 'Meeting';
  }

  function sendMsg(msg) {
    return new Promise(resolve => {
      chrome.runtime.sendMessage(msg, res => {
        if (chrome.runtime.lastError) resolve({});
        else resolve(res || {});
      });
    });
  }

  // Live state updates
  chrome.runtime.onMessage.addListener(async (msg) => {
    if (msg.type === 'STATE_UPDATE') {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      updateStatus(msg.state, tab);
    }
  });

  loadState();
});
