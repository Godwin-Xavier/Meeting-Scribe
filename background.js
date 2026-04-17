/**
 * background.js - Service Worker for AI Meeting Transcriber
 *
 * Handles:
 * - Tab audio capture initiation via chrome.tabCapture
 * - Message routing between content scripts, offscreen document, and popup
 * - Meeting URL detection and automatic activation
 * - State management for recording sessions
 */

// ── Constants ──────────────────────────────────────────────────────────────────
// Covers ALL Zoho regional domains (.com, .in, .eu, .com.au, .jp, .biz),
// all Zoom subdomains, and both Teams variants (microsoft.com + live.com).
const MEETING_PATTERNS = [
  // Zoho Meeting — all regional TLDs
  /^https:\/\/(meeting|meet)\.zoho\.(com|in|eu|com\.au|jp|biz)\/.*/,

  // Zoom — any subdomain (e.g. us05web.zoom.us) and root domain
  /^https:\/\/.*\.zoom\.us\/.*/,
  /^https:\/\/zoom\.us\/.*/,

  // Microsoft Teams — main domain, subdomains, and Teams Live
  /^https:\/\/(.*\.)?teams\.microsoft\.com\/.*/,
  /^https:\/\/teams\.live\.com\/.*/,

  // Google Meet
  /^https:\/\/meet\.google\.com\/.*/
];

// ── State ──────────────────────────────────────────────────────────────────────
// NOTE: MV3 service workers restart at any time and lose JS globals.
// We mirror the essential `tabId` into chrome.storage.session so that
// messages from the offscreen document can still be relayed to the correct
// content-script tab even after a service-worker restart.
let recordingState = {
  isRecording: false,
  isPaused:    false,
  tabId:       null,
  startTime:   null,
  streamId:    null
};

// Restore tabId from the last session (handles SW restart mid-recording)
chrome.storage.session.get('recordingTabId').then(({ recordingTabId }) => {
  if (recordingTabId) recordingState.tabId = recordingTabId;
}).catch(() => {});

/** Persist the active meeting tab ID so it survives a SW restart. */
function saveRecordingTabId(tabId) {
  return chrome.storage.session.set({ recordingTabId: tabId }).catch(() => {});
}

/** Clear the persisted tab ID when recording stops. */
function clearRecordingTabId() {
  return chrome.storage.session.remove('recordingTabId').catch(() => {});
}

/**
 * Get the active recording tab ID.
 * Falls back to chrome.storage.session in case the SW restarted and the
 * in-memory `recordingState.tabId` has been reset.
 */
async function getRecordingTabId() {
  if (recordingState.tabId) return recordingState.tabId;
  const { recordingTabId } = await chrome.storage.session.get('recordingTabId').catch(() => ({}));
  if (recordingTabId) recordingState.tabId = recordingTabId; // re-hydrate
  return recordingTabId || null;
}

// ── Tab Detection ──────────────────────────────────────────────────────────────
/**
 * Check if a URL matches a supported meeting platform.
 */
function isMeetingUrl(url) {
  return MEETING_PATTERNS.some(pattern => pattern.test(url));
}

/**
 * When a tab is updated, notify the content script if it's a meeting page.
 */
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === 'complete' && tab.url && isMeetingUrl(tab.url)) {
    chrome.tabs.sendMessage(tabId, {
      type: 'MEETING_DETECTED',
      platform: detectPlatform(tab.url)
    }).catch(() => {
      // Content script may not be injected yet — safe to ignore
    });

    // Set badge to indicate meeting detected
    chrome.action.setBadgeText({ text: 'REC', tabId }).catch(() => {});
    chrome.action.setBadgeBackgroundColor({ color: '#4CAF50', tabId }).catch(() => {});
  }
});

/**
 * Detect which meeting platform is being used.
 * Works across all Zoho regional domains (.in, .eu, .com.au, etc.)
 */
function detectPlatform(url) {
  if (/zoho\.(com|in|eu|com\.au|jp|biz)/.test(url)) return 'zoho';
  if (url.includes('zoom.us')) return 'zoom';
  if (url.includes('teams.microsoft.com') || url.includes('teams.live.com')) return 'teams';
  if (url.includes('meet.google.com')) return 'google-meet';
  return 'unknown';
}

// ── Extension Icon Click Handler ──────────────────────────────────────────────
// With no default_popup, chrome.action.onClicked fires when the user clicks
// the extension icon.  This is the ONLY way to grant the activeTab permission
// needed by chrome.tabCapture.getMediaStreamId() in MV3.
chrome.action.onClicked.addListener(async (tab) => {
  if (!tab?.id) return;

  // Toggle: if currently recording on this tab, stop; otherwise start.
  const currentTabId = recordingState.tabId || await getRecordingTabId();
  if (recordingState.isRecording && currentTabId === tab.id) {
    // ── Stop recording ──────────────────────────────────────────────────────
    await handleStopCapture();
    return;
  }

  // ── Start recording ───────────────────────────────────────────────────────
  // First, ensure the content script is injected (it may not be on non-matching pages)
  const url = tab.url || '';
  if (!isMeetingUrl(url)) {
    // Not a meeting page — just show the panel or open settings
    chrome.tabs.sendMessage(tab.id, { type: 'SHOW_PANEL' }).catch(() => {
      // Content script not injected — open settings instead
      chrome.runtime.openOptionsPage();
    });
    return;
  }

  try {
    const result = await handleStartCapture({ tabId: tab.id }, { tab });
    // Notify content script that recording started
    chrome.tabs.sendMessage(tab.id, {
      type: 'RECORDING_STARTED',
      provider: result.provider,
      startTime: result.startTime
    }).catch(() => {});
  } catch (err) {
    // Notify content script of the error
    chrome.tabs.sendMessage(tab.id, {
      type: 'RECORDING_ERROR',
      error: err.message
    }).catch(() => {});
  }
});

// ── Message Handler ────────────────────────────────────────────────────────────
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  switch (message.type) {
    case 'START_CAPTURE':
      handleStartCapture(message, sender).then(sendResponse).catch(err => {
        sendResponse({ success: false, error: err.message });
      });
      return true; // async response

    case 'STOP_CAPTURE':
      handleStopCapture().then(sendResponse).catch(err => {
        sendResponse({ success: false, error: err.message });
      });
      return true;

    case 'PAUSE_CAPTURE':
      recordingState.isPaused = true;
      // Forward to offscreen so it pauses the audio processor
      chrome.runtime.sendMessage({
        target: 'offscreen', type: 'PAUSE_AUDIO_CAPTURE'
      }).catch(() => {});
      broadcastState();
      sendResponse({ success: true });
      break;

    case 'RESUME_CAPTURE':
      recordingState.isPaused = false;
      // Forward to offscreen so it resumes the audio processor
      chrome.runtime.sendMessage({
        target: 'offscreen', type: 'RESUME_AUDIO_CAPTURE'
      }).catch(() => {});
      broadcastState();
      sendResponse({ success: true });
      break;

    case 'GET_STATE':
      sendResponse({ ...recordingState });
      break;

    case 'GET_SETTINGS':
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
        'llmBaseUrl'
      ], (result) => {
        sendResponse(result);
      });
      return true;

    case 'OPEN_SETTINGS':
      chrome.runtime.openOptionsPage();
      sendResponse({ success: true });
      break;

    case 'TEST_API_KEY':
      // Route API key test through the background service worker (no CORS here)
      handleTestApiKey(message.provider, message.apiKey)
        .then(result => sendResponse(result))
        .catch(err => sendResponse({ success: false, error: err.message }));
      return true; // async response

    case 'TEST_LLM_KEY':
      // Route LLM key test through background SW (no CORS here)
      handleTestLlmKey(message.llmProvider, message.apiKey, message.baseUrl)
        .then(result => sendResponse(result))
        .catch(err => sendResponse({ success: false, error: err.message }));
      return true; // async response

    case 'CALL_LLM':
      handleCallLlm(message)
        .then(result => sendResponse(result))
        .catch(err => sendResponse({ success: false, error: err.message }));
      return true; // async response

    // ── Messages from offscreen document ───────────────────────────────────────
    case 'TRANSCRIPT_UPDATE':
      // The SW may have restarted → use getRecordingTabId() which checks
      // both in-memory state and chrome.storage.session as a fallback.
      getRecordingTabId().then(tabId => {
        if (!tabId) return;
        chrome.tabs.sendMessage(tabId, {
          type: 'TRANSCRIPT_UPDATE',
          data: message.data
        }).catch(() => {});
      });
      break;

    case 'TRANSCRIPTION_ERROR':
      getRecordingTabId().then(tabId => {
        if (!tabId) return;
        chrome.tabs.sendMessage(tabId, {
          type: 'TRANSCRIPTION_ERROR',
          error: message.error
        }).catch(() => {});
      });
      break;

    case 'CAPTURE_STATUS':
      getRecordingTabId().then(tabId => {
        if (!tabId) return;
        chrome.tabs.sendMessage(tabId, {
          type: 'CAPTURE_STATUS',
          status: message.status,
          detail: message.detail
        }).catch(() => {});
      });
      break;

    case 'IDENTIFY_SPEAKERS':
      // Route OpenAI speaker identification through background SW (avoids CSP issues)
      handleIdentifySpeakers(message).then(sendResponse).catch(err => {
        sendResponse({ success: false, error: err.message });
      });
      return true; // async

    default:
      break;
  }
});

// ── LLM Speaker Identification (routed through background for CSP safety) ──
async function handleIdentifySpeakers(message) {
  const { transcriptText, allSpeakers, unresolvedSpeakers, participantNames, speakerProfiles } = message;

  // Get LLM config from settings
  const settings = await getSettings();
  const llmProvider = settings.llmProvider || 'openai';
  const llmModel    = settings.llmModel || '';
  const llmBaseUrl  = settings.llmBaseUrl || '';
  // Resolve the effective API key:
  //   openai  → llmApiKey || openaiApiKey
  //   others  → llmApiKey
  let apiKey = settings.llmApiKey || '';
  if (llmProvider === 'openai' && !apiKey) apiKey = settings.openaiApiKey || '';
  if (!apiKey) return { success: false, error: `No API key configured for LLM provider "${llmProvider}"` };

  // Build participant hint
  let participantHint = '';
  if (participantNames && participantNames.length > 0) {
    participantHint = `\n\nIMPORTANT — The meeting platform UI shows these participant names: ${participantNames.join(', ')}
These are the ACTUAL people in the meeting. Use these names to identify the speakers.
Match each "Speaker N" to one of these real names based on what they say and how others address them.`;
  }

  const promptText = `You are a speaker identification assistant for meeting transcripts. Map generic labels ("Speaker 1", "Speaker 2") to real participant names.

ABSOLUTE RULES — VIOLATION WILL CORRUPT THE TRANSCRIPT:
1. ONLY return REAL HUMAN NAMES (first name, or first name + last name). Examples of valid names: "Godwin", "Sarah Chen", "Priya", "Tamilknnan".
2. NEVER return common English words or phrases as names. These are FORBIDDEN outputs: "Not Only", "Let Me", "Thank You", "Welcome", "Good Morning", "Just Give", "Can You", "Hold On", "Looking Forward", "Right Now", "Go Ahead".
3. A name must come from ONE of these sources ONLY:
   a) The participant list provided below (HIGHEST PRIORITY — use these names exactly as spelled)
   b) An explicit self-introduction in the transcript ("Hi, I'm John", "My name is Sarah")
   c) Someone directly addressing a speaker by name ("What do you think, Priya?", "Thanks Ram")
4. If a participant list is provided, you MUST restrict your output to ONLY names from that list. Do NOT invent names that are not in the participant list.
5. If you cannot find definitive evidence for a speaker's real name, DO NOT include that speaker in the output. Return fewer mappings rather than wrong ones.
6. When in doubt, return an EMPTY object {}. An empty result is infinitely better than a wrong name.
${participantHint}

Current labels: ${allSpeakers.join(', ')}
Need identification: ${unresolvedSpeakers.join(', ')}
${speakerProfiles || ''}

TRANSCRIPT:
${transcriptText}

Respond with ONLY a JSON object. Map labels to real human names from the participant list or transcript evidence.
If you cannot identify anyone with certainty, return: {}
DO NOT return phrases, sentences, or common English words as names.`;

  let rawContent = '';

  try {
    if (llmProvider === 'anthropic') {
      // ── Anthropic Claude ────────────────────────────────────────────
      const model = llmModel || 'claude-3-5-sonnet-20241022';
      const res = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01'
        },
        body: JSON.stringify({
          model,
          max_tokens: 400,
          messages: [{ role: 'user', content: promptText }]
        })
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        console.warn('[Zappy BG] Anthropic speaker ID error:', res.status, errText);
        return { success: false, error: `Anthropic API error: ${res.status}` };
      }
      const data = await res.json();
      rawContent = (data.content?.[0]?.text || '').trim();

    } else if (llmProvider === 'google') {
      // ── Google Gemini ────────────────────────────────────────────────
      const model = llmModel || 'gemini-1.5-pro';
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: promptText }] }],
          generationConfig: { maxOutputTokens: 400, temperature: 0.0 }
        })
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        console.warn('[Zappy BG] Gemini speaker ID error:', res.status, errText);
        return { success: false, error: `Google Gemini API error: ${res.status}` };
      }
      const data = await res.json();
      rawContent = (data.candidates?.[0]?.content?.parts?.[0]?.text || '').trim();

    } else {
      // ── OpenAI or OpenAI-compatible (custom) ────────────────────────
      const model   = llmModel || 'gpt-4o-mini';
      const baseUrl = (llmProvider === 'custom' && llmBaseUrl)
        ? llmBaseUrl.replace(/\/+$/, '')
        : 'https://api.openai.com/v1';
      const res = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          model,
          messages: [{ role: 'user', content: promptText }],
          temperature: 0.0,
          max_tokens: 400
        })
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        console.warn('[Zappy BG] OpenAI speaker ID error:', res.status, errText);
        return { success: false, error: `LLM API error: ${res.status}` };
      }
      const data = await res.json();
      rawContent = (data.choices?.[0]?.message?.content || '').trim();
    }
  } catch (fetchErr) {
    console.warn('[Zappy BG] Speaker ID fetch error:', fetchErr);
    return { success: false, error: fetchErr.message };
  }

  console.log('[Zappy BG] Speaker ID response:', rawContent);

  // Parse JSON response
  let nameMap = {};
  try {
    const cleaned = rawContent.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
    nameMap = JSON.parse(cleaned);
  } catch (parseErr) {
    return { success: false, error: 'Could not parse response', raw: rawContent };
  }

  return { success: true, nameMap };
}

// ── Generic LLM Call Endpoint (CORS-safe) ──────────────────────────────────
async function handleCallLlm({ llmConfig, messages, maxTokens = 4096, temperature = 0.3, jsonMode = false }) {
  const { provider, model, apiKey, baseUrl } = llmConfig;

  if (!apiKey) {
    return { success: false, error: `No API key provided for ${provider}.` };
  }

  try {
    if (provider === 'anthropic') {
      // ── Anthropic Claude ─────────────────────────────────────────────
      const m = model || 'claude-3-5-sonnet-20241022';
      // System message must be separate in Anthropic API
      const sysMsg = messages.find(msg => msg.role === 'system')?.content || '';
      const userMsgs = messages.filter(msg => msg.role !== 'system');
      
      const res = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': apiKey,
          'anthropic-version': '2023-06-01'
        },
        body: JSON.stringify({
          model: m,
          max_tokens: maxTokens,
          system: sysMsg,
          messages: userMsgs
        })
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        return { success: false, error: `Anthropic API error ${res.status}: ${errText}` };
      }
      const data = await res.json();
      return { success: true, data: (data.content?.[0]?.text || '').trim() };

    } else if (provider === 'google') {
      // ── Google Gemini ──────────────────────────────────────────────
      const m = model || 'gemini-1.5-pro';
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent?key=${apiKey}`;
      
      // Convert OpenAI-style messages to Gemini format
      const contents = messages
        .filter(msg => msg.role !== 'system')
        .map(msg => ({ parts: [{ text: msg.content }], role: msg.role === 'assistant' ? 'model' : 'user' }));
      
      // Prepend system message into first user turn if present
      const sysMsg = messages.find(msg => msg.role === 'system');
      if (sysMsg && contents.length > 0) {
        contents[0].parts[0].text = sysMsg.content + '\n\n' + contents[0].parts[0].text;
      } else if (sysMsg && contents.length === 0) {
        // If there were only system messages (rare)
        contents.push({ parts: [{ text: sysMsg.content }], role: 'user' });
      }

      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents,
          generationConfig: { maxOutputTokens: maxTokens, temperature }
        })
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        return { success: false, error: `Google Gemini API error ${res.status}: ${errText}` };
      }
      const data = await res.json();
      return { success: true, data: (data.candidates?.[0]?.content?.parts?.[0]?.text || '').trim() };

    } else {
      // ── OpenAI or OpenAI-compatible (custom) ────────────────────────
      const m = model || 'gpt-4o';
      const endpoint = (provider === 'custom' && baseUrl)
        ? baseUrl.replace(/\/+$/, '') + '/chat/completions'
        : 'https://api.openai.com/v1/chat/completions';

      const body = {
        model: m,
        messages,
        temperature,
        max_tokens: maxTokens
      };

      // Gemini-style json_object is only guaranteed to work on modern OpenAI models, 
      // but only apply it if asked and if it's explicitly the 'openai' provider to avoid custom server errors.
      if (jsonMode && provider === 'openai') {
        body.response_format = { type: 'json_object' };
      }

      const res = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${apiKey}`
        },
        body: JSON.stringify(body)
      });
      
      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        return { success: false, error: `LLM API error ${res.status}: ${errText}` };
      }
      const data = await res.json();
      return { success: true, data: (data.choices?.[0]?.message?.content || '').trim() };
    }
  } catch (err) {
    return { success: false, error: err.message };
  }
}

// ── Keep-Alive Alarm ───────────────────────────────────────────────────────────
// MV3 service workers can be terminated after ~30 s of inactivity.
// We use a repeating alarm (every 20 s) during recording so the SW stays
// alive to relay transcript messages from the offscreen document.
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === 'swKeepAlive') {
    // Just waking up the service worker is enough — no action needed.
  }
});

// ── Offscreen Document Management ─────────────────────────────────────────────
const OFFSCREEN_URL = chrome.runtime.getURL('offscreen.html');

/**
 * Create the offscreen document if it doesn't already exist.
 * The offscreen doc handles getUserMedia + transcription because Chrome MV3
 * only allows chromeMediaSource:'tab' getUserMedia calls from extension pages,
 * not from content scripts running inside web pages.
 */
async function ensureOffscreenDocument() {
  // getContexts is the recommended way to check (Chrome 116+)
  if (chrome.runtime.getContexts) {
    const existing = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [OFFSCREEN_URL]
    });
    if (existing.length > 0) return;
  }

  await chrome.offscreen.createDocument({
    url: OFFSCREEN_URL,
    reasons: ['USER_MEDIA', 'AUDIO_PLAYBACK'],
    justification: 'Capture tab audio and microphone for real-time meeting transcription, and play tab audio back to the user so they can still hear the meeting'
  });
}

/**
 * Send a message to the offscreen document and await its response.
 */
function msgOffscreen(payload) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage({ ...payload, target: 'offscreen' }, (resp) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
      } else {
        resolve(resp || {});
      }
    });
  });
}

// ── Capture Handlers ───────────────────────────────────────────────────────────
/**
 * Start capturing audio from the meeting tab.
 *
 * MV3 flow:
 *   1. background calls chrome.tabCapture.getMediaStreamId({ targetTabId })
 *      — this is the only context that can call tabCapture.
 *   2. background creates/ensures the offscreen document.
 *   3. background sends streamId + API config to offscreen document.
 *   4. offscreen document calls getUserMedia with the streamId — this works
 *      because it IS an extension page (not a content script).
 *   5. offscreen handles transcription and sends TRANSCRIPT_UPDATE messages
 *      back to background, which relays them to the content script.
 *
 * The content script only drives the UI; it never touches audio directly.
 */
async function handleStartCapture(message, sender) {
  if (recordingState && recordingState.isRecording) {
    return { success: true, provider: recordingState.provider || 'deepgram', startTime: recordingState.startTime };
  }

  // ── 1. Validate API key ────────────────────────────────────────────────────
  const settings = await getSettings();
  const provider = settings.transcriptionProvider || 'deepgram';
  const keyMap = {
    deepgram: 'deepgramApiKey',
    whisper:  'openaiApiKey'
  };

  if (!settings[keyMap[provider]]) {
    throw new Error(`No API key configured for ${provider}. Please open Settings.`);
  }

  // ── 2. Resolve tab ID ──────────────────────────────────────────────────────
  const tabId = message.tabId || sender.tab?.id;
  if (!tabId) throw new Error('No tab ID available for capture.');

  // ── 3. Validate the tab is capturable ─────────────────────────────────────
  let tab;
  try { tab = await chrome.tabs.get(tabId); } catch (_) {}

  if (tab) {
    const url = tab.url || tab.pendingUrl || '';
    if (
      url.startsWith('chrome://') ||
      url.startsWith('chrome-extension://') ||
      url.startsWith('edge://') ||
      url.startsWith('about:') ||
      url === ''
    ) {
      throw new Error(
        'Browser internal pages cannot be captured. ' +
        'Please navigate to your meeting (Zoho, Zoom, or Teams) and try again.'
      );
    }
  }

  // ── 4. Warm up offscreen document BEFORE getting the streamId ────────────
  // Critical ordering: getMediaStreamId() returns a streamId that expires
  // in ~5 seconds.  If we create the offscreen doc AFTER getting the ID,
  // the page-load latency can cause getUserMedia to fail with a stale ID.
  // By ensuring the offscreen doc is alive first, we minimise that window.
  await ensureOffscreenDocument();

  // ── 6. Obtain the media stream ID via tabCapture ───────────────────────────
  const streamId = await new Promise((resolve, reject) => {
    chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }, (id) => {
      if (chrome.runtime.lastError) {
        const msg = chrome.runtime.lastError.message || '';
        if (
          msg.toLowerCase().includes('activetab') ||
          msg.toLowerCase().includes('not been invoked') ||
          msg.toLowerCase().includes('not invoked')
        ) {
          reject(new Error(
            'ACTION REQUIRED: Click the 🧩 extension icon in your Chrome toolbar ' +
            'once on this meeting tab to enable recording, then click Record again.'
          ));
        } else if (
          msg.toLowerCase().includes('chrome pages') ||
          msg.toLowerCase().includes('cannot be captured') ||
          msg.toLowerCase().includes('internal')
        ) {
          reject(new Error(
            'This page cannot be captured. Navigate to your meeting page first.'
          ));
        } else {
          reject(new Error(msg || 'tabCapture failed — please reload the meeting page and try again.'));
        }
      } else {
        resolve(id);
      }
    });
  });

  // ── 7. Kick off audio capture in offscreen (streamId is fresh) ────────────
  const offResult = await msgOffscreen({
    type:     'START_AUDIO_CAPTURE',
    streamId,
    provider,
    apiKey:   settings[keyMap[provider]]
  });

  if (!offResult.success) {
    throw new Error(offResult.error || 'Offscreen audio capture failed.');
  }

  // ── 8. Update state, persist tabId, start keep-alive alarm ───────────────
  recordingState = {
    isRecording: true,
    isPaused:    false,
    tabId,
    startTime:   Date.now(),
    streamId
  };

  // Persist tabId so the service worker can relay transcripts even if it
  // restarts (MV3 service workers can be killed at any time).
  await saveRecordingTabId(tabId);

  // Keep the service worker alive (alarm fires every 20 s) so it doesn't
  // sleep and miss transcript relay messages from the offscreen document.
  chrome.alarms.create('swKeepAlive', { periodInMinutes: 1/3 }); // ~20 s

  chrome.action.setBadgeText({ text: '●', tabId }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ color: '#F44336', tabId }).catch(() => {});

  broadcastState();

  return {
    success:   true,
    provider,
    startTime: recordingState.startTime
  };
}

/**
 * Stop the current recording session.
 */
async function handleStopCapture() {
  const tabId = recordingState.tabId || await getRecordingTabId();

  // Stop audio capture and transcription in the offscreen document
  await msgOffscreen({ type: 'STOP_AUDIO_CAPTURE' }).catch(() => {});

  // Clear keepAlive alarm — no longer needed
  chrome.alarms.clear('swKeepAlive').catch(() => {});

  // Clear persisted tab ID
  await clearRecordingTabId();

  recordingState = {
    isRecording: false,
    isPaused:    false,
    tabId:       null,
    startTime:   null,
    streamId:    null
  };

  if (tabId) {
    chrome.action.setBadgeText({ text: '', tabId }).catch(() => {});
    chrome.tabs.sendMessage(tabId, { type: 'CAPTURE_STOPPED' }).catch(() => {});
  }

  broadcastState();
  return { success: true };
}

// ── Utilities ──────────────────────────────────────────────────────────────────
/**
 * Broadcast the current recording state to all interested parties.
 */
function broadcastState() {
  const stateMsg = { type: 'STATE_UPDATE', state: { ...recordingState } };

  // Notify content script
  if (recordingState.tabId) {
    chrome.tabs.sendMessage(recordingState.tabId, stateMsg).catch(() => {});
  }

  // Notify popup if open
  chrome.runtime.sendMessage(stateMsg).catch(() => {});
}

/**
 * Retrieve stored settings.
 */
function getSettings() {
  return new Promise((resolve) => {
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
      'llmBaseUrl'
    ], resolve);
  });
}

// ── API Key Testing (runs in background to bypass CORS) ────────────────────────
/**
 * Test an API key by making a lightweight validation request.
 * Runs in the service worker context where host_permissions grant
 * full cross-origin access — no CORS restrictions.
 *
 * @param {string} provider - 'deepgram' | 'whisper' | 'google'
 * @param {string} apiKey - The API key to test
 * @returns {Object} { success: true } or throws an Error
 */
async function handleTestApiKey(provider, apiKey) {
  if (!apiKey || !apiKey.trim()) {
    throw new Error('Please enter an API key first.');
  }

  switch (provider) {
    case 'deepgram': {
      const res = await fetch('https://api.deepgram.com/v1/projects', {
        method: 'GET',
        headers: { 'Authorization': `Token ${apiKey}` }
      });
      if (res.status === 401 || res.status === 403) {
        throw new Error('Invalid Deepgram API key. Please check your key at console.deepgram.com');
      }
      if (!res.ok) {
        throw new Error(`Deepgram returned status ${res.status}. Key may be invalid.`);
      }
      return { success: true, message: 'Deepgram key is valid!' };
    }

    case 'whisper': {
      const res = await fetch('https://api.openai.com/v1/models', {
        method: 'GET',
        headers: { 'Authorization': `Bearer ${apiKey}` }
      });
      if (res.status === 401) {
        throw new Error('Invalid OpenAI API key. Please check your key at platform.openai.com');
      }
      if (res.status === 429) {
        return { success: true, message: 'OpenAI key is valid (rate-limited currently).' };
      }
      if (!res.ok) {
        throw new Error(`OpenAI returned status ${res.status}. Key may be invalid.`);
      }
      return { success: true, message: 'OpenAI key is valid!' };
    }

    default:
      throw new Error(`Unknown provider: ${provider}`);
  }
}

/**
 * Test an LLM API key (Anthropic, Google Gemini, or OpenAI-compatible).
 * Runs in the service worker context where host_permissions grant full cross-origin access.
 */
async function handleTestLlmKey(llmProvider, apiKey, baseUrl) {
  if (!apiKey || !apiKey.trim()) {
    throw new Error('Please enter an API key first.');
  }

  switch (llmProvider) {
    case 'anthropic': {
      // List models — lightweight validate endpoint
      const res = await fetch('https://api.anthropic.com/v1/models', {
        method: 'GET',
        headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' }
      });
      if (res.status === 401 || res.status === 403) {
        throw new Error('Invalid Anthropic API key. Check your key at console.anthropic.com');
      }
      if (!res.ok) {
        // Some accounts may not have model listing; accept 4xx except 401/403
        if (res.status >= 400 && res.status < 500) {
          return { success: true, message: 'Anthropic key appears valid.' };
        }
        throw new Error(`Anthropic returned status ${res.status}.`);
      }
      return { success: true, message: 'Anthropic key is valid!' };
    }

    case 'google': {
      // List Gemini models
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models?key=${apiKey}`,
        { method: 'GET' }
      );
      if (res.status === 400 || res.status === 403) {
        throw new Error('Invalid Google AI key. Get one at aistudio.google.com');
      }
      if (res.ok || res.status === 404) {
        return { success: true, message: 'Google AI key is valid!' };
      }
      throw new Error(`Google AI returned status ${res.status}.`);
    }

    case 'custom': {
      // Hit /models on the custom base URL with the provided key
      const base = (baseUrl || '').replace(/\/+$/, '') || 'http://localhost:11434/v1';
      try {
        const res = await fetch(`${base}/models`, {
          method: 'GET',
          headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {}
        });
        // Accept any non-5xx (custom servers vary widely)
        if (res.status < 500) {
          return { success: true, message: `Custom endpoint responded with HTTP ${res.status} — looks reachable.` };
        }
        throw new Error(`Server returned ${res.status}. Check your base URL and key.`);
      } catch (fetchErr) {
        if (fetchErr.message.includes('Failed to fetch') || fetchErr.message.includes('ERR_CONNECTION')) {
          throw new Error('Could not reach custom endpoint. Check your base URL.');
        }
        throw fetchErr;
      }
    }

    default: {
      // openai or fallback
      const res = await fetch('https://api.openai.com/v1/models', {
        method: 'GET',
        headers: { Authorization: `Bearer ${apiKey}` }
      });
      if (res.status === 401) throw new Error('Invalid OpenAI API key.');
      if (res.status === 429) return { success: true, message: 'OpenAI key is valid (rate-limited).' };
      if (!res.ok) throw new Error(`OpenAI returned status ${res.status}.`);
      return { success: true, message: 'OpenAI key is valid!' };
    }
  }
}

// ── Install/Update Handler ─────────────────────────────────────────────────────
chrome.runtime.onInstalled.addListener((details) => {
  if (details.reason === 'install') {
    // Set defaults
    chrome.storage.local.set({
      transcriptionProvider: 'deepgram',
      deepgramApiKey: '',
      openaiApiKey: '',
      autoStart: false,
      summaryEmail: '',
      slackWebhook: '',
      // LLM defaults
      llmProvider: 'openai',
      llmModel: '',
      llmApiKey: '',
      llmBaseUrl: ''
    });
    // Open settings page on first install
    chrome.runtime.openOptionsPage();
  }
});
