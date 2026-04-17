/**
 * deepgramClient.js - Deepgram Real-Time Transcription Client
 *
 * Uses Deepgram's WebSocket streaming API (Nova-2) for real-time
 * speech-to-text with built-in speaker diarization.
 *
 * Authentication: Uses the official Deepgram browser auth method —
 * the API key is passed via WebSocket **sub-protocol** header:
 *   new WebSocket(url, ['token', '<apiKey>'])
 * Deepgram's server reads the second sub-protocol value as the key
 * and echoes back 'token' as the accepted sub-protocol.
 *
 * Status reporting: the optional `onStatusChange(status, detail)`
 * callback lets the caller display connection/audio state in the UI.
 */

class DeepgramClient {
  /**
   * @param {string} apiKey
   * @param {Object} [options]
   * @param {boolean} [options.multichannel=false] - When true, expect 2-channel
   *   interleaved PCM where channel 0 = local mic and channel 1 = remote tab
   *   audio. Speaker IDs from channel 0 will be emitted as 'me' (the local
   *   user). Speaker IDs from channel 1 are returned as 'r0', 'r1', 'r2'…
   *   This eliminates speaker confusion between you and other participants.
   */
  constructor(apiKey, options = {}) {
    if (!apiKey) throw new Error('Deepgram API key is required.');
    this.apiKey = apiKey.trim();
    this.multichannel = !!options.multichannel;
    // Diarization: default ON. Set false for a dedicated single-speaker
    // stream (e.g. the local mic in dual-stream mode — there's only one
    // speaker so diarization wastes cycles and can produce phantom IDs).
    this.diarize = options.diarize !== false;
    // A fixed speaker tag applied to every transcript from this client.
    // In dual-stream mode: 'me' for the mic client, undefined for the tab client.
    this.fixedSpeakerTag = options.fixedSpeakerTag || null;
    // Prefix for remote speaker IDs (tab client uses 'r' → r0, r1, …).
    this.remoteSpeakerPrefix = options.remoteSpeakerPrefix || null;
    this.ws = null;
    this.isConnected = false;

    // Callbacks — set by caller
    this.onTranscript    = null;  // ({ text, speaker, timestamp, isFinal, words }) => void
    this.onError         = null;  // (Error) => void
    this.onClose         = null;  // () => void
    this.onStatusChange  = null;  // (statusKey: string, detail: string) => void

    this.reconnectAttempts    = 0;
    this.maxReconnectAttempts = 3;
    this.audioChunksSent      = 0;
    this._connectTimer        = null;
    this._bufferQueue         = [];   // queue audio while WS is still connecting
  }

  // ── Helpers ─────────────────────────────────────────────────────────────────
  _status(key, detail) {
    console.log(`[Deepgram] ${key}: ${detail}`);
    if (this.onStatusChange) this.onStatusChange(key, detail);
  }

  /**
   * Translate a WebSocket close code into a human-readable reason.
   */
  _closeReason(code, reason) {
    if (reason) return reason;
    const map = {
      1000: 'Normal closure',
      1001: 'Going away (page unload)',
      1002: 'Protocol error',
      1003: 'Unsupported data type',
      1006: 'Abnormal closure (no close frame)',
      1008: 'Policy violation',
      1009: 'Message too big',
      1011: 'Server error',
      1015: 'TLS handshake failure',
      // Deepgram-specific
      4000: 'Bad request — invalid parameters',
      4001: 'Authentication failed — check API key',
      4002: 'Insufficient permissions',
      4003: 'Not found',
      4004: 'Request timeout',
      4008: 'Quota exceeded or rate limit',
      4009: 'Audio too short',
    };
    return map[code] || `Unknown (code ${code})`;
  }

  // ── Connect ─────────────────────────────────────────────────────────────────
  /**
   * Open a WebSocket connection to Deepgram's streaming endpoint.
   * Configures: Nova-2, English, diarization, punctuation, interim results.
   *
   * Auth is via sub-protocol header — the official Deepgram browser method.
   */
  connect() {
    // ── Build the URL with model/audio params only (no auth in URL) ─────
    const params = new URLSearchParams({
      model:            'nova-2',
      language:         'en',
      smart_format:     'true',
      diarize:          this.diarize ? 'true' : 'false',
      punctuate:        'true',
      interim_results:  'true',
      utterance_end_ms: '1000',
      utterances:       this.diarize ? 'true' : 'false',
      vad_events:       'true',
      encoding:         'linear16',
      sample_rate:      '16000',
      channels:         this.multichannel ? '2' : '1'
    });
    if (this.multichannel) {
      params.set('multichannel', 'true');
    }

    const url = `wss://api.deepgram.com/v1/listen?${params.toString()}`;

    this._status('ws_connecting', 'Opening WebSocket to Deepgram…');

    // ── Sub-protocol auth ──────────────────────────────────────────────
    // Deepgram reads the SECOND sub-protocol value as the API key and
    // echoes 'token' back as the accepted sub-protocol.
    try {
      this.ws = new WebSocket(url, ['token', this.apiKey]);
    } catch (err) {
      this._status('ws_create_error', err.message);
      if (this.onError) this.onError(new Error(`WebSocket creation failed: ${err.message}`));
      return;
    }
    this.ws.binaryType = 'arraybuffer';

    // ── Connection timeout (8 s) ─────────────────────────────────────────
    this._connectTimer = setTimeout(() => {
      if (!this.isConnected) {
        this._status('ws_timeout', 'Connection timed out (8 s)');
        if (this.onError) {
          this.onError(new Error(
            'Deepgram connection timed out after 8 seconds. ' +
            'Check your network and that api.deepgram.com is reachable.'
          ));
        }
        try { this.ws.close(); } catch (_) {}
      }
    }, 8_000);

    // ── onopen ───────────────────────────────────────────────────────────
    this.ws.onopen = () => {
      clearTimeout(this._connectTimer);
      this.isConnected = true;
      this.reconnectAttempts = 0;
      this.audioChunksSent = 0;
      this._status('ws_connected', 'Connected to Deepgram Nova-2 ✓');

      // Flush any audio that arrived while connecting
      while (this._bufferQueue.length > 0) {
        const buf = this._bufferQueue.shift();
        this.ws.send(buf);
        this.audioChunksSent++;
      }
    };

    // ── onmessage ────────────────────────────────────────────────────────
    this.ws.onmessage = (event) => {
      this._handleMessage(event.data);
    };

    // ── onerror ──────────────────────────────────────────────────────────
    this.ws.onerror = (event) => {
      clearTimeout(this._connectTimer);
      this._status('ws_error', 'WebSocket error event fired');
      // Don't call onError here — onclose always follows onerror and
      // gives us the close code for a better diagnostic message.
    };

    // ── onclose ──────────────────────────────────────────────────────────
    this.ws.onclose = (event) => {
      clearTimeout(this._connectTimer);
      const wasConnected = this.isConnected;
      this.isConnected = false;
      const reason = this._closeReason(event.code, event.reason);
      this._status('ws_closed', `Closed — ${reason} (code ${event.code})`);

      // ── Auth failure detection ─────────────────────────────────────
      const isAuthError = (
        event.code === 4001 || event.code === 4002 ||
        event.code === 1008 || event.code === 403
      );

      if (isAuthError) {
        if (this.onError) {
          this.onError(new Error(
            `Deepgram authentication failed (code ${event.code}). ` +
            'Please verify your API key in Settings → Test.'
          ));
        }
        // Don't reconnect on auth errors — they'll fail every time
        return;
      }

      // ── Rate-limit / quota detection ───────────────────────────────
      if (event.code === 4008) {
        if (this.onError) {
          this.onError(new Error(
            'Deepgram rate limit or quota exceeded. Wait a moment and try again.'
          ));
        }
        return;
      }

      // ── Unexpected closure → auto-reconnect ────────────────────────
      if (event.code !== 1000 && this.reconnectAttempts < this.maxReconnectAttempts) {
        this.reconnectAttempts++;
        const delay = 1000 * this.reconnectAttempts;
        this._status('ws_reconnecting',
          `Reconnecting in ${delay/1000}s (${this.reconnectAttempts}/${this.maxReconnectAttempts})…`);
        setTimeout(() => this.connect(), delay);
      } else {
        // All retries exhausted or clean close
        if (!wasConnected && event.code !== 1000) {
          if (this.onError) {
            this.onError(new Error(
              `Failed to connect to Deepgram after ${this.maxReconnectAttempts} attempts ` +
              `(last close: ${reason}, code ${event.code}). ` +
              'Check your API key, network, and that your Deepgram plan is active.'
            ));
          }
        }
        if (this.onClose) this.onClose();
      }
    };
  }

  // ── Send Audio ──────────────────────────────────────────────────────────────
  /**
   * Send raw Int16 PCM audio to Deepgram.
   * If the WebSocket is still connecting, audio is buffered and flushed on open.
   */
  sendAudio(audioData) {
    if (!this.ws) return;

    const buf = audioData.buffer.slice(
      audioData.byteOffset,
      audioData.byteOffset + audioData.byteLength
    );

    if (this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(buf);
      this.audioChunksSent++;

      if (this.audioChunksSent === 1) {
        this._status('audio_first_chunk', 'First audio chunk sent to Deepgram');
      } else if (this.audioChunksSent % 100 === 0) {
        this._status('audio_flowing', `${this.audioChunksSent} audio chunks sent`);
      }
    } else if (this.ws.readyState === WebSocket.CONNECTING) {
      // Buffer until open (max 20 chunks ≈ 5 s at ~4 chunks/s)
      if (this._bufferQueue.length < 20) {
        this._bufferQueue.push(buf);
      }
    }
  }

  // ── Parse Transcript ──────────────────────────────────────────────────────
  _handleMessage(data) {
    try {
      const response = JSON.parse(data);

      if (response.type === 'Results' && response.channel) {
        const alt = response.channel.alternatives[0];
        if (!alt || !alt.transcript) return;

        const text = alt.transcript.trim();
        if (!text) return;

        const isFinal = response.is_final;
        const start   = response.start || 0;

        // ── Determine which channel this transcript came from ──────────
        // Deepgram multichannel responses include `channel_index: [N, total]`.
        // In single-channel mode, channel_index is undefined or [0, 1].
        let channelIndex = 0;
        if (Array.isArray(response.channel_index) && response.channel_index.length > 0) {
          channelIndex = response.channel_index[0] | 0;
        }

        // ── Majority-vote speaker ID across all words ───────────────
        // Deepgram sometimes assigns different speaker IDs to different
        // words within the SAME utterance. Using only words[0].speaker
        // was fragile and caused misattribution. We now count speaker
        // IDs across ALL words and pick the majority — this dramatically
        // reduces speaker flipping within a single segment.
        let rawSpeaker = 0;
        if (alt.words?.length > 0) {
          const speakerVotes = {};
          for (const w of alt.words) {
            const s = w.speaker ?? 0;
            speakerVotes[s] = (speakerVotes[s] || 0) + 1;
          }
          let maxVotes = 0;
          for (const [s, count] of Object.entries(speakerVotes)) {
            if (count > maxVotes) {
              maxVotes = count;
              rawSpeaker = parseInt(s, 10) || 0;
            }
          }
        }

        // ── Encode speaker ID for content.js ───────────────────────────
        // Multichannel mode:
        //   channel 0 (mic)  → 'me'  — guaranteed to be the local user
        //   channel 1 (tab)  → 'r0', 'r1', 'r2'… — diarized remote speakers
        // Mono mode:
        //   numeric speaker IDs (0, 1, 2…) — unchanged legacy behavior
        let speaker;
        if (this.fixedSpeakerTag) {
          // Dedicated stream (e.g. mic-only) — every line is the same speaker
          speaker = this.fixedSpeakerTag;
        } else if (this.remoteSpeakerPrefix) {
          // Dedicated stream for remote participants with diarization on
          speaker = `${this.remoteSpeakerPrefix}${rawSpeaker}`;
        } else if (this.multichannel) {
          if (channelIndex === 0) {
            speaker = 'me';
          } else {
            speaker = `r${rawSpeaker}`;
          }
        } else {
          speaker = rawSpeaker;
        }

        this._status('transcript_rx',
          `${isFinal ? 'Final' : 'Interim'} [${this.multichannel ? `ch${channelIndex}` : 'mono'}]: "${text.substring(0, 40)}${text.length > 40 ? '…' : ''}"`);

        if (this.onTranscript) {
          this.onTranscript({
            text,
            speaker,
            channelIndex,
            timestamp: start,
            isFinal,
            words: alt.words || []
          });
        }
      }

      if (response.type === 'UtteranceEnd') {
        // Silence detected — can finalize current segment in UI
      }

    } catch (err) {
      console.error('[Deepgram] Parse error:', err);
    }
  }

  // ── Keep Alive ────────────────────────────────────────────────────────────
  keepAlive() {
    if (this.isConnected && this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: 'KeepAlive' }));
    }
  }

  // ── Disconnect ────────────────────────────────────────────────────────────
  disconnect() {
    clearTimeout(this._connectTimer);
    this.maxReconnectAttempts = 0;   // prevent reconnect during teardown
    this._bufferQueue = [];
    if (this.ws) {
      if (this.ws.readyState === WebSocket.OPEN) {
        try { this.ws.send(JSON.stringify({ type: 'CloseStream' })); } catch (_) {}
      }
      try { this.ws.close(1000, 'Client disconnected'); } catch (_) {}
      this.ws = null;
    }
    this.isConnected = false;
    this._status('disconnected', 'Disconnected');
  }
}

if (typeof window !== 'undefined') {
  window.DeepgramClient = DeepgramClient;
}
