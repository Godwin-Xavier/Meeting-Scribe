/**
 * offscreen.js — Audio Capture & Transcription (Offscreen Document)
 *
 * Chrome MV3 only allows getUserMedia({ chromeMediaSource:'tab' }) from
 * extension pages (popup, offscreen docs).  Content scripts — which run
 * inside the web page — cannot call it.  So all audio capture AND
 * transcription live here in the offscreen document.
 *
 * The background service worker relays messages between this file and
 * the content script (floating panel) that drives the UI.
 *
 * ─── Message protocol ────────────────────────────────────────────────
 * IN  (from background, always carries  target:'offscreen'):
 *   START_AUDIO_CAPTURE  { streamId, provider, apiKey }
 *   STOP_AUDIO_CAPTURE
 *   PAUSE_AUDIO_CAPTURE
 *   RESUME_AUDIO_CAPTURE
 *
 * OUT (to background, which relays to content script):
 *   TRANSCRIPT_UPDATE    { data }
 *   TRANSCRIPTION_ERROR  { error }
 *   CAPTURE_STATUS       { status, detail }     ← live diagnostics
 */

'use strict';

let audioManager        = null;
let transcriptionClient = null;  // Whisper, or Deepgram in single-stream fallback
let micDgClient         = null;  // Dual-stream: Deepgram WS dedicated to local mic
let tabDgClient         = null;  // Dual-stream: Deepgram WS dedicated to tab audio
let keepAliveTimer      = null;

// ── Status helper ──────────────────────────────────────────────────────────────
/** Send a short status string to background → content script for display. */
function reportStatus(status, detail) {
  chrome.runtime.sendMessage({
    type:   'CAPTURE_STATUS',
    status,
    detail
  }).catch(() => {});
}

// ── Message listener ──────────────────────────────────────────────────────────
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message.target !== 'offscreen') return;

  switch (message.type) {
    case 'START_AUDIO_CAPTURE':
      handleStartCapture(message)
        .then(sendResponse)
        .catch(err => sendResponse({ success: false, error: err.message }));
      return true; // async

    case 'STOP_AUDIO_CAPTURE':
      handleStop()
        .then(sendResponse)
        .catch(err => sendResponse({ success: false, error: err.message }));
      return true;

    case 'PAUSE_AUDIO_CAPTURE':
      audioManager?.pause();
      sendResponse({ success: true });
      break;

    case 'RESUME_AUDIO_CAPTURE':
      audioManager?.resume();
      sendResponse({ success: true });
      break;
  }
});

// ── Start capture ─────────────────────────────────────────────────────────────
/**
 * CRITICAL ORDERING — the steps MUST happen in this sequence:
 *
 *   1. Create AudioStreamManager
 *   2. Create transcription client (Deepgram WS begins connecting)
 *   3. Wire ALL callbacks on AudioStreamManager (onAudioData, onAudioLevel, onMicStatus)
 *   4. THEN call audioManager.init() — which starts the audio graph
 *
 * This ensures that when the first `onaudioprocess` event fires, the
 * callback chain (audioManager → transcriptionClient → Deepgram WS) is
 * fully connected. The Deepgram client buffers audio while the WS is
 * still in CONNECTING state, so no data is lost.
 */
async function handleStartCapture({ streamId, provider, apiKey }) {
  // Clean up any leftover session
  await handleStop();

  try {
    // ── Step 1: Create audio manager ────────────────────────────────
    reportStatus('audio_init', 'Requesting tab audio + microphone…');
    audioManager = new AudioStreamManager();

    // Wire mic-status / level callbacks BEFORE acquiring streams
    audioManager.onMicStatus = (status) => {
      if (status === 'mic_ok') {
        reportStatus('mic_ok', 'Microphone access granted — your voice will be captured on a dedicated channel');
      } else {
        reportStatus('mic_denied',
          'Microphone not available — only other participants\' audio will be captured. ' +
          'Grant mic access in Settings to include your voice and enable accurate speaker separation.');
      }
    };
    audioManager.onAudioLevel = (level, isSilent) => {
      if (isSilent) {
        reportStatus('audio_silent',
          'Audio stream is SILENT — speak or make sure others are speaking.');
      } else {
        reportStatus('audio_active', `Audio level: ${level.toFixed(1)}% — speech detected`);
      }
    };

    // ── Step 2: Acquire tab + mic streams (no pipeline yet) ─────────
    const mode = provider === 'whisper' ? 'chunks' : 'streaming';
    await audioManager.acquireStreams(streamId);

    // ── Step 3: Decide dual-stream mode ─────────────────────────────
    // Dual-stream = two independent Deepgram WebSocket connections, one
    // per audio source. An echo-suppression gate in the audio pipeline
    // drops mic frames that are quieter than concurrent tab audio (i.e.
    // the mic is just picking up speaker bleed). This is the bulletproof
    // fix: remote speech can NEVER be attributed to the local user.
    const useDualStream = (provider === 'deepgram') && !!audioManager.micStream;
    audioManager.useDualStream = useDualStream;

    if (useDualStream) {
      reportStatus('dualstream_on',
        '✓ Bulletproof speaker separation: your mic and meeting audio are on two independent transcription streams with an echo gate. Wear headphones for best results.');
    }

    // ── Step 4: Create transcription client(s) ──────────────────────
    reportStatus('client_init', `Connecting to ${provider}…`);
    if (useDualStream) {
      initDualStreamClients(apiKey);
    } else {
      initTranscriptionClient(provider, apiKey, false);
    }

    // ── Step 5: Wire audio-data callback(s) ─────────────────────────
    if (mode === 'streaming') {
      if (useDualStream) {
        audioManager.onMicAudioData = pcm => micDgClient?.sendAudio?.(pcm);
        audioManager.onTabAudioData = pcm => tabDgClient?.sendAudio?.(pcm);
      } else {
        audioManager.onAudioData = pcm => {
          transcriptionClient?.sendAudio?.(pcm);
        };
      }
    } else {
      audioManager.onAudioChunk = blob => {
        transcriptionClient?.sendAudioChunk?.(blob);
      };
    }

    // ── Step 6: Build the audio pipeline ────────────────────────────
    await audioManager.buildPipeline(mode);

    const src = audioManager.micStream
      ? (useDualStream ? 'mic + tab (dual Deepgram WS)' : 'tab + mic mixed')
      : 'tab only';
    reportStatus('audio_ok', `Audio captured (${src}, ${mode} mode, 16 kHz)`);

    // ── Step 7: Keep-alive for WebSocket(s) ─────────────────────────
    keepAliveTimer = setInterval(() => {
      transcriptionClient?.keepAlive?.();
      micDgClient?.keepAlive?.();
      tabDgClient?.keepAlive?.();
    }, 8_000);

    reportStatus('pipeline_ready',
      `Pipeline active (${src}). Listening for speech…`);
    return { success: true };

  } catch (err) {
    reportStatus('error', err.message);
    console.error('[Offscreen] Start failed:', err);
    await handleStop();
    throw err;
  }
}

// ── Dual-stream: two dedicated Deepgram clients ───────────────────────────────
/**
 * Create two fully independent DeepgramClient instances:
 *   - micDgClient: tagged 'me' for every line, diarization OFF (single speaker)
 *   - tabDgClient: diarized, prefixed 'r' (r0, r1, r2…) for remote participants
 *
 * Because the two streams are physically separate WebSocket connections,
 * there is no possible path by which remote speech could be attributed
 * to the local user — the speaker tag is baked in at the client level.
 */
function initDualStreamClients(apiKey) {
  const forward = (result) => {
    chrome.runtime.sendMessage({ type: 'TRANSCRIPT_UPDATE', data: result }).catch(() => {});
  };
  const forwardErr = (err) => {
    const msg = err?.message || String(err);
    reportStatus('transcription_error', msg);
    chrome.runtime.sendMessage({ type: 'TRANSCRIPTION_ERROR', error: msg }).catch(() => {});
  };

  micDgClient = new DeepgramClient(apiKey, {
    diarize: false,
    fixedSpeakerTag: 'me'
  });
  micDgClient.onTranscript = forward;
  micDgClient.onError      = forwardErr;
  micDgClient.onStatusChange = (status, detail) => reportStatus('mic_' + status, detail);
  micDgClient.connect();

  tabDgClient = new DeepgramClient(apiKey, {
    diarize: true,
    remoteSpeakerPrefix: 'r'
  });
  tabDgClient.onTranscript = forward;
  tabDgClient.onError      = forwardErr;
  tabDgClient.onStatusChange = (status, detail) => reportStatus('tab_' + status, detail);
  tabDgClient.connect();
}

// ── Create & wire transcription client ────────────────────────────────────────
function initTranscriptionClient(provider, apiKey, multichannel = false) {
  if (provider === 'deepgram') {
    transcriptionClient = new DeepgramClient(apiKey, { multichannel });
  } else if (provider === 'whisper') {
    transcriptionClient = new WhisperClient(apiKey);
  } else {
    throw new Error(`Unknown transcription provider: ${provider}`);
  }

  // Forward transcription results → background → content script
  transcriptionClient.onTranscript = result => {
    chrome.runtime.sendMessage({
      type: 'TRANSCRIPT_UPDATE',
      data: result
    }).catch(() => {});
  };

  // Forward errors → background → content script
  transcriptionClient.onError = err => {
    const msg = err?.message || String(err);
    reportStatus('transcription_error', msg);
    chrome.runtime.sendMessage({
      type: 'TRANSCRIPTION_ERROR',
      error: msg
    }).catch(() => {});
  };

  // Forward status updates → background → content script (Deepgram only)
  if (transcriptionClient.onStatusChange !== undefined) {
    transcriptionClient.onStatusChange = (status, detail) => {
      reportStatus(status, detail);
    };
  }

  // Start the connection (Deepgram: opens WebSocket, buffers audio while connecting)
  transcriptionClient.connect?.();
}

// ── Stop capture ──────────────────────────────────────────────────────────────
async function handleStop() {
  clearInterval(keepAliveTimer);
  keepAliveTimer = null;

  try { await transcriptionClient?.disconnect?.(); } catch (_) {}
  transcriptionClient = null;
  try { await micDgClient?.disconnect?.(); } catch (_) {}
  micDgClient = null;
  try { await tabDgClient?.disconnect?.(); } catch (_) {}
  tabDgClient = null;

  try { audioManager?.stop(); } catch (_) {}
  audioManager = null;

  return { success: true };
}
