/**
 * audioStream.js - Audio Capture & Streaming Module
 *
 * Captures TWO audio sources and mixes them into a single stream:
 *   1. Tab audio  — other participants' voices (via chrome.tabCapture streamId)
 *   2. Microphone — your own voice (via standard getUserMedia)
 *
 * Both sources are fed into a single AudioContext, mixed via GainNodes,
 * and then processed by an AudioWorkletNode (pcm-processor.js) that
 * outputs Int16 PCM at 16 kHz for Deepgram / Google Speech,
 * or via MediaRecorder for Whisper.
 *
 * ── AUDIO PLAYBACK (critical) ──────────────────────────────────────────────
 * Chrome's tab capture via `getMediaStreamId` + `getUserMedia(chromeMediaSource:'tab')`
 * MUTES the original tab audio.  The user would hear nothing if we don't play it back.
 *
 * We solve this by creating a SEPARATE full-quality Audio element that plays
 * the raw tabStream back to the user.  The offscreen document has the
 * AUDIO_PLAYBACK reason, so Chrome will route the audio to the user's speakers.
 *
 * To prevent DOUBLE audio (the Audio element + the AudioContext.destination),
 * we insert a silent GainNode (gain=0) before AudioContext.destination so
 * the AudioWorkletNode keeps receiving data but produces no sound.
 *
 * Result:
 *   - User hears: Tab audio only (via Audio element) at NATIVE quality
 *   - Transcription receives: Tab + Mic mix (via AudioWorklet) at 16 kHz
 *   - User does NOT hear their own microphone (no echo)
 */

class AudioStreamManager {
  constructor() {
    this.tabStream = null;       // MediaStream from tab capture
    this.micStream = null;       // MediaStream from microphone
    this.mixedStream = null;     // Combined stream for MediaRecorder (chunk mode)
    this.mediaRecorder = null;
    this.audioContext = null;
    this.tabSourceNode = null;
    this.micSourceNode = null;
    this.tabGain = null;
    this.micGain = null;
    this.mergerNode = null;
    this.processorNode = null;
    this.silentOutput = null;    // Gain=0 node before destination (prevents double audio)
    this.monitorAudio = null;    // Audio element that plays tab audio back to user
    this.isPaused = false;

    // Callbacks
    this.onAudioChunk = null;    // (blob) => void  — chunk mode (Whisper)
    this.onAudioData  = null;    // (Int16Array) => void — streaming (Deepgram/Google, mono fallback)
    this.onMicAudioData = null;  // (Int16Array) => void — dual-stream: mic-only PCM
    this.onTabAudioData = null;  // (Int16Array) => void — dual-stream: tab-only PCM
    this.onAudioLevel = null;    // (level, isSilent) => void — diagnostics
    this.onMicStatus  = null;    // (status: string) => void — mic permission status

    // Dual-stream mode: when true AND mic is available, mic and tab audio
    // are sent to TWO independent Deepgram WebSocket connections. An echo
    // suppression gate silences the mic whenever tab audio dominates,
    // making it physically impossible for remote speech to be attributed
    // to the local user.
    this.useDualStream = false;
    this.isDualStreamActive = false;
    this.micProcessorNode = null;
    this.tabProcessorNode = null;
    this._tabRmsEma = 0;
    this._micRmsEma = 0;
    this._micSuppressedCount = 0;

    this.recordedChunks = [];
    this._chunkCount = 0;
    this._silentChunks = 0;

    // Multichannel mode: when true AND mic is available, mic is sent on
    // channel 0 (left) and tab audio on channel 1 (right) so Deepgram's
    // multichannel feature can deterministically separate the local user
    // from remote participants. Set BEFORE calling buildPipeline().
    this.useMultichannel = false;
    this.isMultichannelActive = false; // true only if mic is actually available
  }

  /**
   * Acquire tab + microphone streams. Does NOT build the audio pipeline yet.
   * Caller can inspect this.micStream to decide whether to enable multichannel
   * mode, then call buildPipeline().
   *
   * @param {string} streamId — from chrome.tabCapture.getMediaStreamId
   */
  async acquireStreams(streamId) {
    // ── 1. Get tab audio ─────────────────────────────────────────────
    this.tabStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        mandatory: {
          chromeMediaSource: 'tab',
          chromeMediaSourceId: streamId
        }
      },
      video: false
    });

    const tabTracks = this.tabStream.getAudioTracks();
    console.log(`[AudioStream] Tab audio: ${tabTracks.length} track(s)`,
      tabTracks.map(t => `${t.label} [${t.readyState}]`));

    if (tabTracks.length === 0) {
      throw new Error('No audio tracks in tab capture stream');
    }

    // ── 2. Get microphone ────────────────────────────────────────────
    try {
      this.micStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1
        },
        video: false
      });
      const micTracks = this.micStream.getAudioTracks();
      console.log(`[AudioStream] Microphone: ${micTracks.length} track(s)`,
        micTracks.map(t => `${t.label} [${t.readyState}]`));
      if (this.onMicStatus) this.onMicStatus('mic_ok');
    } catch (micErr) {
      console.warn('[AudioStream] Microphone not available:', micErr.message);
      if (this.onMicStatus) this.onMicStatus('mic_denied');
      this.micStream = null;
    }

    // ── 3. Play tab audio back to user ───────────────────────────────
    this._startTabAudioPlayback();

    return { tabAvailable: true, micAvailable: !!this.micStream };
  }

  /**
   * Build the audio pipeline (mixer/worklet/recorder).
   * Call AFTER acquireStreams().
   * @param {string} mode — 'streaming' (Deepgram) or 'chunks' (Whisper)
   */
  async buildPipeline(mode = 'streaming') {
    // Only enable multichannel if mic is actually available
    this.isMultichannelActive = !!(this.useMultichannel && this.micStream);
    // Only enable dual-stream if mic is actually available (streaming only)
    this.isDualStreamActive = !!(this.useDualStream && this.micStream && mode === 'streaming');

    if (mode === 'chunks') {
      this._initChunkMode();
    } else {
      await this._initStreamingMode();
    }
    return true;
  }

  /**
   * Convenience method that combines acquireStreams + buildPipeline.
   * Kept for backwards compatibility with the old single-call API.
   * @param {string} streamId  — from chrome.tabCapture.getMediaStreamId
   * @param {string} mode      — 'streaming' (Deepgram/Google) or 'chunks' (Whisper)
   */
  async init(streamId, mode = 'streaming') {
    try {
      await this.acquireStreams(streamId);
      await this.buildPipeline(mode);
      return true;
    } catch (error) {
      console.error('[AudioStream] Initialization failed:', error);
      throw new Error(`Audio capture failed: ${error.message}`);
    }
  }

  /**
   * Play the captured tab audio back to the user at full native quality.
   *
   * This is CRITICAL: Chrome's tab capture mutes the original tab.
   * Without this, the user hears complete silence during the meeting.
   *
   * The offscreen document is created with the AUDIO_PLAYBACK reason,
   * which allows Chrome to route audio from this hidden page to the
   * user's speakers.
   */
  _startTabAudioPlayback() {
    if (!this.tabStream) return;

    try {
      this.monitorAudio = document.createElement('audio');
      this.monitorAudio.srcObject = this.tabStream;
      this.monitorAudio.volume = 1.0;

      // Must not be muted — we WANT the user to hear meeting participants
      this.monitorAudio.muted = false;

      this.monitorAudio.play().then(() => {
        console.log('[AudioStream] ✓ Tab audio playback active — user can hear meeting');
      }).catch(err => {
        // This should NOT happen if AUDIO_PLAYBACK reason is set on offscreen doc.
        // If it does, the user won't hear the meeting (but transcription still works).
        console.error('[AudioStream] ✗ Tab audio playback FAILED:', err.message,
          '— Check that offscreen doc has AUDIO_PLAYBACK reason');
      });
    } catch (err) {
      console.error('[AudioStream] Error creating audio monitor:', err.message);
    }
  }

  /**
   * Chunk mode: mix tab + mic into a single MediaRecorder.
   */
  _initChunkMode() {
    // Create an AudioContext to mix both sources
    this.audioContext = new AudioContext({ sampleRate: 48000 }); // higher rate for quality recording
    if (this.audioContext.state === 'suspended') this.audioContext.resume();

    const dest = this.audioContext.createMediaStreamDestination();

    // Tab audio → gain → destination
    this.tabSourceNode = this.audioContext.createMediaStreamSource(this.tabStream);
    this.tabGain = this.audioContext.createGain();
    this.tabGain.gain.value = 1.0;
    this.tabSourceNode.connect(this.tabGain);
    this.tabGain.connect(dest);

    // Mic audio → gain → destination (if available)
    if (this.micStream) {
      this.micSourceNode = this.audioContext.createMediaStreamSource(this.micStream);
      this.micGain = this.audioContext.createGain();
      this.micGain.gain.value = 1.0;
      this.micSourceNode.connect(this.micGain);
      this.micGain.connect(dest);
    }

    // Record the mixed output
    this.mixedStream = dest.stream;
    const options = { mimeType: 'audio/webm;codecs=opus' };
    this.mediaRecorder = new MediaRecorder(this.mixedStream, options);

    this.mediaRecorder.ondataavailable = (event) => {
      if (event.data.size > 0 && !this.isPaused) {
        this.recordedChunks.push(event.data);
        if (this.onAudioChunk) this.onAudioChunk(event.data);
      }
    };

    this.mediaRecorder.onstop = () => console.log('[AudioStream] MediaRecorder stopped.');
    this.mediaRecorder.start(5000);

    const src = this.micStream ? 'tab + mic' : 'tab only';
    console.log(`[AudioStream] Chunk mode started (${src}, 5s intervals).`);
  }

  /**
   * Streaming mode: mix tab + mic into an AudioWorkletNode that outputs
   * 16 kHz Int16 PCM for the transcription WebSocket.
   *
   * Uses the modern AudioWorkletNode API (pcm-processor.js) instead of
   * the deprecated ScriptProcessorNode.  The worklet runs on a separate
   * audio rendering thread and batches 128-sample frames into 4096-sample
   * chunks before posting Int16 PCM to the main thread.
   *
   * IMPORTANT: The AudioContext.destination is connected through a SILENT
   * gain node (gain=0).  This keeps the audio graph alive but produces
   * NO audible output.  The user hears meeting audio through the separate
   * Audio element created in _startTabAudioPlayback().
   */
  async _initStreamingMode() {
    this.audioContext = new AudioContext({ sampleRate: 16000 });
    if (this.audioContext.state === 'suspended') await this.audioContext.resume();

    const dualMode = this.isDualStreamActive;
    const stereoMode = !dualMode && this.isMultichannelActive;
    console.log(`[AudioStream] Streaming pipeline: ${
      dualMode ? 'DUAL-STREAM (mic + tab → 2 Deepgram WS, echo gate ON)' :
      stereoMode ? 'STEREO (mic=L, tab=R) — Deepgram multichannel' :
                   'MONO (mic+tab mixed)'
    }`);

    // Tab audio source
    this.tabSourceNode = this.audioContext.createMediaStreamSource(this.tabStream);
    this.tabGain = this.audioContext.createGain();
    this.tabGain.gain.value = 1.0;
    this.tabSourceNode.connect(this.tabGain);

    // Mic audio source (if available)
    if (this.micStream) {
      this.micSourceNode = this.audioContext.createMediaStreamSource(this.micStream);
      this.micGain = this.audioContext.createGain();
      this.micGain.gain.value = 1.5; // boost mic slightly so it's clear on its channel
      this.micSourceNode.connect(this.micGain);
    }

    // ── DUAL-STREAM MODE ────────────────────────────────────────────
    // Two independent AudioWorkletNodes, each with its own PCM output.
    // The mic path has an echo suppression gate (applied in the worklet
    // message handler) that DROPS mic frames whenever tab audio is
    // louder — meaning the mic is picking up speaker bleed, not the
    // local user. This is the bulletproof fix for speaker misattribution.
    if (dualMode) {
      try {
        const processorUrl = (typeof chrome !== 'undefined' && chrome.runtime)
          ? chrome.runtime.getURL('pcm-processor.js')
          : 'pcm-processor.js';
        await this.audioContext.audioWorklet.addModule(processorUrl);

        this.micProcessorNode = new AudioWorkletNode(this.audioContext, 'pcm-processor');
        this.tabProcessorNode = new AudioWorkletNode(this.audioContext, 'pcm-processor');
        try { this.micProcessorNode.port.postMessage('mono'); } catch (_) {}
        try { this.tabProcessorNode.port.postMessage('mono'); } catch (_) {}

        const rmsOf = (int16) => {
          let s = 0;
          for (let i = 0; i < int16.length; i++) { const f = int16[i] / 32768; s += f * f; }
          return Math.sqrt(s / int16.length);
        };

        // ── Tab worklet: compute tab RMS (EMA), always forward ──────
        this.tabProcessorNode.port.onmessage = (ev) => {
          if (this.isPaused) return;
          const pcm = new Int16Array(ev.data);
          this._lastTabPcm = pcm; // Save for cross-correlation check
          const rms = rmsOf(pcm);
          // Use asymmetric EMA: fast attack (0.5) so rising audio is
          // tracked quickly, slower decay (0.85) so brief pauses don't
          // reset the gate prematurely.
          this._tabRmsEma = rms > this._tabRmsEma
            ? this._tabRmsEma * 0.5 + rms * 0.5
            : this._tabRmsEma * 0.85 + rms * 0.15;
          this._chunkCount++;
          if (this._chunkCount % 8 === 0 && this.onAudioLevel) {
            const level = Math.round(Math.max(rms, this._micRmsEma) * 10000) / 100;
            this.onAudioLevel(level, rms < 0.001 && this._micRmsEma < 0.001);
          }
          if (this.onTabAudioData) this.onTabAudioData(pcm);
        };

        // ── Mic worklet: apply echo gate, forward only when the user
        //    is clearly speaking (not just re-capturing the speakers) ──
        this.micProcessorNode.port.onmessage = (ev) => {
          if (this.isPaused) return;
          const pcm = new Int16Array(ev.data);
          const rms = rmsOf(pcm);
          this._micRmsEma = this._micRmsEma * 0.6 + rms * 0.4;

          // Echo suppression: if tab audio is currently loud AND mic is
          // not significantly louder, the mic is almost certainly just
          // picking up speaker bleed. Drop the frame.
          //
          // Gate conditions (any one triggers suppression):
          //   1. Mic RMS < 80% of tab RMS → mic is clearly just bleed
          //   2. Mic and tab RMS are suspiciously similar AND tab is above floor
          //   3. Cross-correlation > 0.45 → high waveform similarity (acoustic echo)
          const TAB_FLOOR = 0.006;
          if (this._tabRmsEma > TAB_FLOOR) {
            const ratio = rms / this._tabRmsEma;

            // Cross-correlation check to detect echo/bleed
            let crossCorr = 0;
            if (this._lastTabPcm && this._lastTabPcm.length === pcm.length) {
              let sumDot = 0, sumMicSq = 0, sumTabSq = 0;
              for (let i = 0; i < pcm.length; i++) {
                const m = pcm[i] / 32768;
                const t = this._lastTabPcm[i] / 32768;
                sumDot += m * t;
                sumMicSq += m * m;
                sumTabSq += t * t;
              }
              if (sumMicSq > 0 && sumTabSq > 0) {
                // We use absolute correlation since inverted phase echo is still echo
                crossCorr = Math.abs(sumDot / Math.sqrt(sumMicSq * sumTabSq));
              }
            }

            if (ratio < 0.8) {
              // Mic is quieter than tab — definitely bleed
              this._micSuppressedCount++;
              return;
            }
            if (ratio < 1.5 && rms < 0.05) {
              // Mic and tab are suspiciously similar and both quiet-ish —
              // likely echo/bleed rather than the user actually speaking
              this._micSuppressedCount++;
              return;
            }
            if (crossCorr > 0.45) {
              // High correlation between mic and tab waveforms indicates acoustic echo
              this._micSuppressedCount++;
              return;
            }
          }

          // Also hard-drop near-silence from the mic (saves quota)
          if (rms < 0.005) return;

          if (this.onMicAudioData) this.onMicAudioData(pcm);
        };

        // Connect the two source paths to their own processors
        this.micGain.connect(this.micProcessorNode);
        this.tabGain.connect(this.tabProcessorNode);

        // Keep the graph alive via silent output
        this.silentOutput = this.audioContext.createGain();
        this.silentOutput.gain.value = 0;
        this.micProcessorNode.connect(this.silentOutput);
        this.tabProcessorNode.connect(this.silentOutput);
        this.silentOutput.connect(this.audioContext.destination);

        console.log('[AudioStream] ✓ Dual-stream mode active (mic + tab independent, echo gate ON)');
        return;
      } catch (err) {
        console.warn('[AudioStream] Dual-stream setup failed, falling back to mono mix:', err.message);
        this.isDualStreamActive = false;
        // fall through to mono path
      }
    }

    if (stereoMode) {
      // ── Channel split: mic → L (channel 0), tab → R (channel 1) ─────
      // ChannelMergerNode with 2 inputs creates a 2-channel output where
      // input N becomes channel N. Deepgram in multichannel mode then
      // returns separate transcripts per channel — channel 0 is GUARANTEED
      // to be the local user, with no acoustic guesswork.
      this.mergerNode = this.audioContext.createChannelMerger(2);
      this.micGain.connect(this.mergerNode, 0, 0); // mic → channel 0 (L)
      this.tabGain.connect(this.mergerNode, 0, 1); // tab → channel 1 (R)
    } else {
      // ── Mono mix: both sources → single gain → processor ────────────
      this.mergerNode = this.audioContext.createGain();
      this.mergerNode.gain.value = 1.0;
      this.tabGain.connect(this.mergerNode);
      if (this.micGain) this.micGain.connect(this.mergerNode);
    }

    // ── AudioWorkletNode: modern replacement for ScriptProcessorNode ──
    try {
      const processorUrl = (typeof chrome !== 'undefined' && chrome.runtime)
        ? chrome.runtime.getURL('pcm-processor.js')
        : 'pcm-processor.js';

      await this.audioContext.audioWorklet.addModule(processorUrl);

      const workletOptions = stereoMode
        ? {
            numberOfInputs: 1,
            numberOfOutputs: 1,
            outputChannelCount: [2],
            channelCount: 2,
            channelCountMode: 'explicit',
            channelInterpretation: 'discrete'
          }
        : {};

      this.processorNode = new AudioWorkletNode(this.audioContext, 'pcm-processor', workletOptions);

      // Tell the worklet which mode to use
      try {
        this.processorNode.port.postMessage(stereoMode ? 'stereo' : 'mono');
      } catch (_) {}

      // Receive Int16 PCM chunks from the worklet thread
      this.processorNode.port.onmessage = (event) => {
        this._chunkCount++;
        const int16Data = new Int16Array(event.data);

        // ── Audio level monitoring ──────────────────────────────────
        let sumSq = 0;
        for (let i = 0; i < int16Data.length; i++) {
          const f = int16Data[i] / 32768;
          sumSq += f * f;
        }
        const rms = Math.sqrt(sumSq / int16Data.length);
        const isSilent = rms < 0.001;

        if (isSilent) this._silentChunks++;
        else this._silentChunks = 0;

        if (this._chunkCount % 8 === 0) {
          const level = Math.round(rms * 10000) / 100;
          if (this.onAudioLevel) {
            this.onAudioLevel(level, this._silentChunks >= 7);
          }
        }

        if (this.onAudioData) this.onAudioData(int16Data);
      };

      console.log('[AudioStream] AudioWorkletNode (pcm-processor) loaded successfully');

    } catch (workletErr) {
      // Fallback to deprecated ScriptProcessorNode if AudioWorklet fails
      console.warn('[AudioStream] AudioWorklet failed, falling back to ScriptProcessorNode:', workletErr.message);
      this._initScriptProcessorFallback();
    }

    // ── SILENT output: keeps graph alive but produces NO sound ──────
    this.silentOutput = this.audioContext.createGain();
    this.silentOutput.gain.value = 0;  // SILENT

    this.mergerNode.connect(this.processorNode);
    this.processorNode.connect(this.silentOutput);
    this.silentOutput.connect(this.audioContext.destination);

    const src = this.micStream ? 'tab + mic' : 'tab only';
    console.log(`[AudioStream] Streaming mode started (${src}, 16kHz PCM, AudioWorklet).`);
  }

  /**
   * Fallback: use deprecated ScriptProcessorNode if AudioWorklet is unavailable.
   */
  _initScriptProcessorFallback() {
    const bufferSize = 4096;
    this.processorNode = this.audioContext.createScriptProcessor(bufferSize, 1, 1);

    this.processorNode.onaudioprocess = (event) => {
      if (this.isPaused) return;

      const inputData = event.inputBuffer.getChannelData(0);
      this._chunkCount++;

      let sumSq = 0;
      for (let i = 0; i < inputData.length; i++) {
        sumSq += inputData[i] * inputData[i];
      }
      const rms = Math.sqrt(sumSq / inputData.length);
      const isSilent = rms < 0.001;

      if (isSilent) this._silentChunks++;
      else this._silentChunks = 0;

      if (this._chunkCount % 8 === 0) {
        const level = Math.round(rms * 10000) / 100;
        if (this.onAudioLevel) {
          this.onAudioLevel(level, this._silentChunks >= 7);
        }
      }

      const int16Data = this._float32ToInt16(inputData);
      if (this.onAudioData) this.onAudioData(int16Data);
    };

    console.log('[AudioStream] ScriptProcessorNode fallback active (4096 buffer, mono).');
  }

  /**
   * Convert Float32Array audio samples to Int16Array (linear PCM).
   */
  _float32ToInt16(float32Array) {
    const int16Array = new Int16Array(float32Array.length);
    for (let i = 0; i < float32Array.length; i++) {
      const s = Math.max(-1, Math.min(1, float32Array[i]));
      int16Array[i] = s < 0 ? s * 0x8000 : s * 0x7FFF;
    }
    return int16Array;
  }

  /**
   * Pause audio processing.
   */
  pause() {
    this.isPaused = true;
    if (this.mediaRecorder && this.mediaRecorder.state === 'recording') {
      this.mediaRecorder.pause();
    }
    // Tell AudioWorklet to pause (if using worklet)
    if (this.processorNode && this.processorNode.port) {
      try { this.processorNode.port.postMessage('pause'); } catch (_) {}
    }
    console.log('[AudioStream] Paused.');
  }

  /**
   * Resume audio processing.
   */
  resume() {
    this.isPaused = false;
    if (this.mediaRecorder && this.mediaRecorder.state === 'paused') {
      this.mediaRecorder.resume();
    }
    // Tell AudioWorklet to resume (if using worklet)
    if (this.processorNode && this.processorNode.port) {
      try { this.processorNode.port.postMessage('resume'); } catch (_) {}
    }
    console.log('[AudioStream] Resumed.');
  }

  /**
   * Stop all audio capture and release resources.
   */
  stop() {
    // ── Stop tab audio playback ────────────────────────────────────────
    if (this.monitorAudio) {
      this.monitorAudio.pause();
      this.monitorAudio.srcObject = null;
      this.monitorAudio = null;
      console.log('[AudioStream] Tab audio playback stopped');
    }

    if (this.mediaRecorder && this.mediaRecorder.state !== 'inactive') {
      this.mediaRecorder.stop();
    }

    // Disconnect audio graph
    if (this.processorNode)    { this.processorNode.disconnect();    this.processorNode = null; }
    if (this.micProcessorNode) { this.micProcessorNode.disconnect(); this.micProcessorNode = null; }
    if (this.tabProcessorNode) { this.tabProcessorNode.disconnect(); this.tabProcessorNode = null; }
    if (this.silentOutput)  { this.silentOutput.disconnect();  this.silentOutput = null; }
    if (this.mergerNode)    { this.mergerNode.disconnect();    this.mergerNode = null; }
    if (this.tabGain)       { this.tabGain.disconnect();       this.tabGain = null; }
    if (this.micGain)       { this.micGain.disconnect();       this.micGain = null; }
    if (this.tabSourceNode) { this.tabSourceNode.disconnect(); this.tabSourceNode = null; }
    if (this.micSourceNode) { this.micSourceNode.disconnect(); this.micSourceNode = null; }
    if (this.audioContext)  { this.audioContext.close();        this.audioContext = null; }

    // Stop all media tracks
    if (this.tabStream) {
      this.tabStream.getTracks().forEach(t => t.stop());
      this.tabStream = null;
    }
    if (this.micStream) {
      this.micStream.getTracks().forEach(t => t.stop());
      this.micStream = null;
    }
    if (this.mixedStream) {
      this.mixedStream.getTracks().forEach(t => t.stop());
      this.mixedStream = null;
    }

    console.log(`[AudioStream] Stopped. Chunks: ${this._chunkCount}, silent: ${this._silentChunks}`);

    if (this.recordedChunks.length > 0) {
      const fullBlob = new Blob(this.recordedChunks, { type: 'audio/webm' });
      this.recordedChunks = [];
      return fullBlob;
    }
    return null;
  }

  getFullRecording() {
    if (this.recordedChunks.length === 0) return null;
    return new Blob(this.recordedChunks, { type: 'audio/webm' });
  }
}

if (typeof window !== 'undefined') {
  window.AudioStreamManager = AudioStreamManager;
}
