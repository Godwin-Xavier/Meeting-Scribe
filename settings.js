/**
 * settings.js - Settings Page Logic for AI Meeting Transcriber
 *
 * Handles:
 *  - Loading saved settings from chrome.storage.local
 *  - Saving updated settings
 *  - Testing API keys via the background service worker (avoids CORS)
 *  - Toggling key visibility
 *  - LLM provider / model selection (OpenAI, Anthropic, Google, Custom)
 *
 * CRITICAL FIX: All API validation requests are routed through background.js
 * using chrome.runtime.sendMessage({ type: 'TEST_API_KEY', ... }).
 * The background service worker has host_permissions that bypass CORS,
 * whereas this options page runs in a chrome-extension:// origin
 * that gets blocked by external API CORS policies (the "Failed to fetch" error).
 */

document.addEventListener('DOMContentLoaded', () => {
  // ── DOM References ───────────────────────────────────────────────────────
  const providerRadios = document.querySelectorAll('input[name="provider"]');
  const keyDeepgram = document.getElementById('key-deepgram');
  const keyOpenai   = document.getElementById('key-openai');
  const statusDeepgram = document.getElementById('status-deepgram');
  const statusOpenai   = document.getElementById('status-openai');
  const btnSave     = document.getElementById('btn-save');
  const saveStatus  = document.getElementById('save-status');

  // ── Automation fields ─────────────────────────────────────────────────
  const toggleAutoStart = document.getElementById('toggle-autostart');
  const summaryEmailEl  = document.getElementById('summary-email');
  const slackWebhookEl  = document.getElementById('slack-webhook');
  const statusSlack     = document.getElementById('status-slack');

  // ── Identity field ────────────────────────────────────────────────────
  const userDisplayNameEl = document.getElementById('user-display-name');

  // ── LLM provider / model fields ───────────────────────────────────────
  const llmProviderEl  = document.getElementById('llm-provider');
  const llmModelEl     = document.getElementById('llm-model');
  const keyLlm         = document.getElementById('key-llm');
  const statusLlm      = document.getElementById('status-llm');
  const groupLlmKey    = document.getElementById('group-llm-key');
  const labelLlmKey    = document.getElementById('label-llm-key');
  const llmKeyHelpLinks = document.getElementById('llm-key-help-links');
  const llmKeyNote     = document.getElementById('llm-key-note');
  const groupLlmBaseUrl = document.getElementById('group-llm-base-url');
  const llmBaseUrlEl   = document.getElementById('llm-base-url');
  const btnTestLlm     = document.getElementById('btn-test-llm');

  // ── LLM provider defaults ──────────────────────────────────────────────
  const LLM_DEFAULTS = {
    openai: {
      label: 'OpenAI API Key',
      placeholder: 'sk-… (uses the OpenAI key above if left blank)',
      defaultModel: 'gpt-4o',
      helpLink: 'https://platform.openai.com/api-keys',
      helpText: 'Get an OpenAI API key →',
      note: 'If you already entered your OpenAI key above, it will be used automatically. Entering it here overrides it for analysis only.'
    },
    anthropic: {
      label: 'Anthropic API Key',
      placeholder: 'sk-ant-…',
      defaultModel: 'claude-3-5-sonnet-20241022',
      helpLink: 'https://console.anthropic.com/settings/keys',
      helpText: 'Get an Anthropic API key →',
      note: 'Required for Claude-based analysis. Your Deepgram / OpenAI Whisper keys are still used for transcription.'
    },
    google: {
      label: 'Google AI API Key',
      placeholder: 'AIza…',
      defaultModel: 'gemini-1.5-pro',
      helpLink: 'https://aistudio.google.com/app/apikey',
      helpText: 'Get a Google AI Studio key →',
      note: 'Use Google AI Studio (not Cloud Console). Gemini models are accessed via the generativelanguage.googleapis.com API.'
    },
    custom: {
      label: 'Custom LLM API Key (optional)',
      placeholder: 'Leave blank if your server needs no auth',
      defaultModel: 'your-model-name',
      helpLink: null,
      helpText: null,
      note: 'For OpenAI-compatible endpoints (Ollama, LMStudio, vLLM, Together AI, etc.). The Base URL must expose /chat/completions.'
    }
  };

  /** Update the LLM key section UI based on selected provider */
  function updateLlmUI(provider) {
    const meta = LLM_DEFAULTS[provider] || LLM_DEFAULTS.openai;

    // Label & placeholder
    if (labelLlmKey) labelLlmKey.textContent = meta.label;
    if (keyLlm) keyLlm.placeholder = meta.placeholder;

    // Help link
    if (llmKeyHelpLinks) {
      llmKeyHelpLinks.innerHTML = meta.helpLink
        ? `<a href="${meta.helpLink}" target="_blank" class="key-help">${meta.helpText}</a>`
        : '';
    }

    // Note text
    if (llmKeyNote) llmKeyNote.textContent = meta.note;

    // Default model placeholder
    if (llmModelEl) {
      llmModelEl.placeholder = `e.g. ${meta.defaultModel}`;
    }

    // Show/hide custom base URL field
    if (groupLlmBaseUrl) {
      groupLlmBaseUrl.style.display = provider === 'custom' ? '' : 'none';
    }

    // For OpenAI: key is optional (same key as above), show it greyed out
    if (groupLlmKey) {
      groupLlmKey.style.opacity = '1'; // always visible
    }
  }

  // Wire provider change
  if (llmProviderEl) {
    llmProviderEl.addEventListener('change', () => updateLlmUI(llmProviderEl.value));
  }

  // ── Load Saved Settings ──────────────────────────────────────────────────
  chrome.storage.local.get([
    'transcriptionProvider',
    'deepgramApiKey',
    'openaiApiKey',
    'autoStart',
    'summaryEmail',
    'slackWebhook',
    // LLM settings
    'llmProvider',
    'llmModel',
    'llmApiKey',
    'llmBaseUrl',
    'userDisplayName'
  ], (result) => {
    // Set transcription provider radio
    const provider = result.transcriptionProvider || 'deepgram';
    const radio = document.querySelector(`input[name="provider"][value="${provider}"]`);
    if (radio) radio.checked = true;

    // Set API keys
    if (result.deepgramApiKey) keyDeepgram.value = result.deepgramApiKey;
    if (result.openaiApiKey) keyOpenai.value = result.openaiApiKey;

    // Show status indicators for populated keys
    if (result.deepgramApiKey) setStatus(statusDeepgram, '✓ Key saved', 'success');
    if (result.openaiApiKey) setStatus(statusOpenai, '✓ Key saved', 'success');

    // Automation settings
    if (toggleAutoStart) toggleAutoStart.checked = !!result.autoStart;
    if (summaryEmailEl && result.summaryEmail) summaryEmailEl.value = result.summaryEmail;
    if (slackWebhookEl && result.slackWebhook) slackWebhookEl.value = result.slackWebhook;

    // LLM settings
    const llmProvider = result.llmProvider || 'openai';
    if (llmProviderEl) llmProviderEl.value = llmProvider;
    if (llmModelEl && result.llmModel) llmModelEl.value = result.llmModel;
    if (keyLlm && result.llmApiKey) {
      keyLlm.value = result.llmApiKey;
      setStatus(statusLlm, '✓ Key saved', 'success');
    }
    if (llmBaseUrlEl && result.llmBaseUrl) llmBaseUrlEl.value = result.llmBaseUrl;

    // Identity
    if (userDisplayNameEl && result.userDisplayName) userDisplayNameEl.value = result.userDisplayName;

    // Initialise UI based on loaded provider
    updateLlmUI(llmProvider);
  });

  // ── Save Settings ────────────────────────────────────────────────────────
  btnSave.addEventListener('click', () => {
    const selectedProvider = document.querySelector('input[name="provider"]:checked').value;

    const settings = {
      transcriptionProvider: selectedProvider,
      deepgramApiKey: keyDeepgram.value.trim(),
      openaiApiKey:   keyOpenai.value.trim(),
      autoStart:    toggleAutoStart ? toggleAutoStart.checked : false,
      summaryEmail: summaryEmailEl ? summaryEmailEl.value.trim() : '',
      slackWebhook: slackWebhookEl ? slackWebhookEl.value.trim() : '',
      // LLM settings
      llmProvider:  llmProviderEl ? llmProviderEl.value : 'openai',
      llmModel:     llmModelEl ? llmModelEl.value.trim() : '',
      llmApiKey:    keyLlm ? keyLlm.value.trim() : '',
      llmBaseUrl:   llmBaseUrlEl ? llmBaseUrlEl.value.trim() : '',
      // Identity
      userDisplayName: userDisplayNameEl ? userDisplayNameEl.value.trim() : ''
    };

    chrome.storage.local.set(settings, () => {
      if (chrome.runtime.lastError) {
        setSaveStatus('Failed to save settings.', 'error');
      } else {
        setSaveStatus('Settings saved successfully!', 'success');
        setTimeout(() => setSaveStatus('', ''), 3000);
      }
    });
  });

  // ── Toggle Key Visibility ────────────────────────────────────────────────
  document.querySelectorAll('.btn-toggle-vis').forEach(btn => {
    btn.addEventListener('click', () => {
      const input = document.getElementById(btn.dataset.target);
      if (input.type === 'password') {
        input.type = 'text';
        btn.textContent = '🙈';
      } else {
        input.type = 'password';
        btn.textContent = '👁️';
      }
    });
  });

  // ── Test API Keys ────────────────────────────────────────────────────────
  // All tests are routed through background.js to bypass CORS restrictions.
  document.querySelectorAll('.btn-test').forEach(btn => {
    btn.addEventListener('click', async () => {
      const provider = btn.dataset.provider;
      // Skip LLM test button — handled separately below
      if (provider === 'llm') return;

      btn.disabled = true;
      btn.textContent = 'Testing...';

      let apiKey, statusEl;
      switch (provider) {
        case 'deepgram':
          apiKey = keyDeepgram.value.trim();
          statusEl = statusDeepgram;
          break;
        case 'whisper':
          apiKey = keyOpenai.value.trim();
          statusEl = statusOpenai;
          break;
      }

      if (!apiKey) {
        setStatus(statusEl, 'Please enter an API key first.', 'error');
        btn.disabled = false;
        btn.textContent = 'Test';
        return;
      }

      setStatus(statusEl, 'Validating...', 'loading');

      try {
        const result = await chrome.runtime.sendMessage({
          type: 'TEST_API_KEY',
          provider: provider,
          apiKey: apiKey
        });

        if (result && result.success) {
          setStatus(statusEl, `✅ ${result.message || 'Key is valid!'}`, 'success');
        } else {
          setStatus(statusEl, `❌ ${result?.error || 'Validation failed.'}`, 'error');
        }
      } catch (error) {
        setStatus(statusEl, `❌ ${error.message || 'Could not validate key.'}`, 'error');
      } finally {
        btn.disabled = false;
        btn.textContent = 'Test';
      }
    });
  });

  // ── Test LLM Key ─────────────────────────────────────────────────────────
  if (btnTestLlm) {
    btnTestLlm.addEventListener('click', async () => {
      const llmProvider = llmProviderEl?.value || 'openai';
      // For OpenAI LLM, use the OpenAI key (or LLM-specific key if filled)
      const apiKey = keyLlm.value.trim() || (llmProvider === 'openai' ? keyOpenai.value.trim() : '');

      if (!apiKey) {
        setStatus(statusLlm, 'Please enter an API key first.', 'error');
        return;
      }

      btnTestLlm.disabled = true;
      btnTestLlm.textContent = 'Testing…';
      setStatus(statusLlm, 'Validating…', 'loading');

      try {
        const result = await chrome.runtime.sendMessage({
          type: 'TEST_LLM_KEY',
          llmProvider,
          apiKey,
          baseUrl: llmBaseUrlEl?.value?.trim() || ''
        });

        if (result && result.success) {
          setStatus(statusLlm, `✅ ${result.message || 'LLM key is valid!'}`, 'success');
        } else {
          setStatus(statusLlm, `❌ ${result?.error || 'Validation failed.'}`, 'error');
        }
      } catch (err) {
        setStatus(statusLlm, `❌ ${err.message || 'Could not validate key.'}`, 'error');
      } finally {
        btnTestLlm.disabled = false;
        btnTestLlm.textContent = 'Test';
      }
    });
  }

  // ── Slack Webhook Test ────────────────────────────────────────────────────
  const btnTestSlack = document.getElementById('btn-test-slack');
  if (btnTestSlack && slackWebhookEl) {
    btnTestSlack.addEventListener('click', async () => {
      const webhook = slackWebhookEl.value.trim();
      if (!webhook) {
        setStatus(statusSlack, 'Enter a Slack webhook URL first.', 'error');
        return;
      }
      btnTestSlack.disabled = true;
      btnTestSlack.textContent = 'Testing…';
      setStatus(statusSlack, 'Sending test message…', 'loading');
      try {
        const res = await fetch(webhook, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: '✅ Zappy AI Scribe is connected! Meeting summaries will be posted here.' })
        });
        if (res.ok) {
          setStatus(statusSlack, '✅ Test message sent to Slack!', 'success');
        } else {
          setStatus(statusSlack, `❌ Slack returned ${res.status} — check your webhook URL.`, 'error');
        }
      } catch (err) {
        setStatus(statusSlack, `❌ ${err.message}`, 'error');
      } finally {
        btnTestSlack.disabled = false;
        btnTestSlack.textContent = 'Test';
      }
    });
  }

  // ── Microphone Permission ─────────────────────────────────────────────────
  const micStatusEl = document.getElementById('mic-status');
  const btnMicGrant = document.getElementById('btn-mic-grant');

  async function checkMicPermission() {
    try {
      const result = await navigator.permissions.query({ name: 'microphone' });
      updateMicUI(result.state);
      result.onchange = () => updateMicUI(result.state);
    } catch (_) {
      micStatusEl.textContent = 'Click the button to grant access';
      micStatusEl.className = 'mic-status pending';
    }
  }

  function updateMicUI(state) {
    if (state === 'granted') {
      micStatusEl.textContent = '✅ Microphone access granted';
      micStatusEl.className = 'mic-status granted';
      btnMicGrant.textContent = '✓ Granted';
      btnMicGrant.disabled = true;
    } else if (state === 'denied') {
      micStatusEl.textContent = '❌ Microphone blocked — update in Chrome site settings';
      micStatusEl.className = 'mic-status denied';
      btnMicGrant.textContent = '🎤 Grant Microphone Access';
      btnMicGrant.disabled = false;
    } else {
      micStatusEl.textContent = '⏳ Microphone access not yet granted';
      micStatusEl.className = 'mic-status pending';
      btnMicGrant.textContent = '🎤 Grant Microphone Access';
      btnMicGrant.disabled = false;
    }
  }

  btnMicGrant.addEventListener('click', async () => {
    btnMicGrant.disabled = true;
    btnMicGrant.textContent = '⏳ Requesting…';
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      stream.getTracks().forEach(t => t.stop());
      micStatusEl.textContent = '✅ Microphone access granted — your voice will be captured in meetings!';
      micStatusEl.className = 'mic-status granted';
      btnMicGrant.textContent = '✓ Granted';
      btnMicGrant.disabled = true;
    } catch (err) {
      if (err.name === 'NotAllowedError') {
        micStatusEl.textContent = '❌ Permission denied. Click the lock icon in the address bar to allow microphone.';
        micStatusEl.className = 'mic-status denied';
      } else {
        micStatusEl.textContent = `❌ Error: ${err.message}`;
        micStatusEl.className = 'mic-status denied';
      }
      btnMicGrant.textContent = '🎤 Try Again';
      btnMicGrant.disabled = false;
    }
  });

  checkMicPermission();

  // ── UI Helpers ───────────────────────────────────────────────────────────
  function setStatus(element, text, type) {
    if (!element) return;
    element.textContent = text;
    element.className = `key-status ${type}`;
  }

  function setSaveStatus(text, type) {
    saveStatus.textContent = text;
    saveStatus.className = `save-status ${type}`;
  }
});
