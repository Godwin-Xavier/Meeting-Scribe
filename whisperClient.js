/**
 * whisperClient.js - OpenAI Whisper Transcription Client
 *
 * Uses OpenAI's Whisper API for chunk-based transcription.
 * Audio chunks (webm blobs from MediaRecorder) are sent to the
 * /v1/audio/transcriptions endpoint as multipart form data.
 *
 * Note: Whisper does not natively support speaker diarization.
 * We use a heuristic approach based on silence gaps to approximate speakers.
 */

class WhisperClient {
  constructor(apiKey) {
    if (!apiKey) throw new Error('OpenAI API key is required.');
    this.apiKey = apiKey;
    this.onTranscript = null;   // callback: ({ text, speaker, timestamp, isFinal }) => void
    this.onError = null;        // callback: (error) => void
    this.isProcessing = false;
    this.queue = [];             // Queue of audio blobs waiting to be processed
    this.chunkIndex = 0;
    this.cumulativeTime = 0;     // Approximate running time in seconds
    this.currentSpeaker = 1;     // Simple speaker toggle heuristic
    this.lastTranscriptEnd = 0;
  }

  /**
   * No persistent connection needed — just validate the API key.
   */
  async connect() {
    try {
      // Validate the key with a lightweight API call
      const response = await fetch('https://api.openai.com/v1/models', {
        headers: { 'Authorization': `Bearer ${this.apiKey}` }
      });
      if (!response.ok) {
        throw new Error(`OpenAI API key validation failed: ${response.status}`);
      }
      console.log('[Whisper] API key validated successfully.');
    } catch (error) {
      console.error('[Whisper] Connection test failed:', error);
      if (this.onError) this.onError(error);
      throw error;
    }
  }

  /**
   * Enqueue an audio chunk for transcription.
   * @param {Blob} audioBlob - WebM audio blob from MediaRecorder
   */
  sendAudioChunk(audioBlob) {
    this.queue.push(audioBlob);
    this._processQueue();
  }

  /**
   * Process queued audio blobs sequentially to avoid overwhelming the API.
   */
  async _processQueue() {
    if (this.isProcessing || this.queue.length === 0) return;
    this.isProcessing = true;

    while (this.queue.length > 0) {
      const blob = this.queue.shift();
      try {
        await this._transcribeChunk(blob);
      } catch (error) {
        console.error('[Whisper] Transcription error:', error);
        if (this.onError) this.onError(error);
      }
    }

    this.isProcessing = false;
  }

  /**
   * Send a single audio chunk to the Whisper API.
   */
  async _transcribeChunk(audioBlob) {
    const formData = new FormData();

    // Whisper expects a file with an audio extension
    const audioFile = new File([audioBlob], `chunk_${this.chunkIndex}.webm`, {
      type: 'audio/webm'
    });
    formData.append('file', audioFile);
    formData.append('model', 'whisper-1');
    formData.append('language', 'en');
    formData.append('response_format', 'verbose_json');
    formData.append('timestamp_granularities[]', 'word');

    const response = await fetch('https://api.openai.com/v1/audio/transcriptions', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${this.apiKey}`
      },
      body: formData
    });

    if (!response.ok) {
      const errorBody = await response.text();
      throw new Error(`Whisper API error ${response.status}: ${errorBody}`);
    }

    const result = await response.json();
    this.chunkIndex++;

    if (result.text && result.text.trim()) {
      // Estimate timestamp based on accumulated chunk time
      const chunkDuration = result.duration || 5; // seconds
      const timestamp = this.cumulativeTime;
      this.cumulativeTime += chunkDuration;

      // Simple speaker detection: if there's a long silence gap, toggle speaker
      if (timestamp - this.lastTranscriptEnd > 2) {
        this.currentSpeaker = this.currentSpeaker === 1 ? 2 : 1;
      }
      this.lastTranscriptEnd = timestamp + chunkDuration;

      if (this.onTranscript) {
        this.onTranscript({
          text: result.text.trim(),
          speaker: this.currentSpeaker,
          timestamp: timestamp,
          isFinal: true,
          words: result.words || []
        });
      }
    }
  }

  /**
   * No WebSocket to keep alive, but included for interface consistency.
   */
  keepAlive() {
    // No-op for REST-based client
  }

  /**
   * Flush any remaining queued chunks and clean up.
   */
  async disconnect() {
    // Process any remaining items in queue
    if (this.queue.length > 0) {
      await this._processQueue();
    }
    this.queue = [];
    this.isProcessing = false;
    console.log('[Whisper] Client disconnected.');
  }
}

if (typeof window !== 'undefined') {
  window.WhisperClient = WhisperClient;
}
