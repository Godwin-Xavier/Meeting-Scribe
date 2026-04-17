/**
 * pcm-processor.js — AudioWorkletProcessor for real-time PCM extraction
 *
 * Runs on the audio rendering thread.  Receives Float32 samples from the
 * Web Audio graph, batches them, converts to Int16 PCM, and posts the
 * buffer to the main thread via MessagePort.
 *
 * MONO MODE (default):
 *   Reads inputs[0][0] (channel 0 only).
 *   Buffer = 4096 samples → posts 8192 bytes (~256 ms @ 16 kHz).
 *
 * STEREO MODE (multichannel = true, set via port message):
 *   Reads inputs[0][0] AND inputs[0][1].
 *   Output is interleaved L,R,L,R,L,R… (Deepgram multichannel format).
 *   Buffer = 4096 frames → 8192 Int16 samples → posts 16384 bytes.
 *
 * Stereo mode is used when the offscreen document feeds the local
 * microphone on channel 0 (left) and the remote tab audio on channel 1
 * (right) via a ChannelMergerNode. Deepgram with multichannel=true then
 * returns separate transcript streams per channel, eliminating any
 * speaker confusion between the local user and remote participants.
 *
 * Registered as 'pcm-processor' in the AudioWorklet scope.
 */

class PcmProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._paused = false;
    this._stereo = false;

    // Buffer holds 4096 FRAMES. In mono → 4096 samples. In stereo → 8192
    // interleaved samples (L,R,L,R…). We allocate the larger size so we
    // can switch modes at runtime without re-allocation.
    this._frameCapacity = 4096;
    this._buffer = new Float32Array(this._frameCapacity * 2); // up to stereo
    this._framePos = 0;

    this.port.onmessage = (event) => {
      const data = event.data;
      if (data === 'pause')   { this._paused = true;  return; }
      if (data === 'resume')  { this._paused = false; return; }
      if (data === 'stereo')  { this._stereo = true;  this._framePos = 0; return; }
      if (data === 'mono')    { this._stereo = false; this._framePos = 0; return; }
    };
  }

  /**
   * Called ~125 times/sec with 128-frame blocks.
   * inputs[0] is an array of channels, each Float32Array(128).
   */
  process(inputs) {
    if (this._paused) return true;

    const input = inputs[0];
    if (!input || input.length === 0 || !input[0] || input[0].length === 0) {
      return true;
    }

    const left = input[0];
    // In stereo mode, fall back to duplicating left if right isn't present yet
    const right = (this._stereo && input.length > 1 && input[1]) ? input[1] : left;
    const blockFrames = left.length;

    if (this._stereo) {
      // Interleave L,R into the buffer
      for (let i = 0; i < blockFrames; i++) {
        const idx = this._framePos * 2;
        this._buffer[idx]     = left[i];
        this._buffer[idx + 1] = right[i];
        this._framePos++;

        if (this._framePos >= this._frameCapacity) {
          this._flushStereo();
          this._framePos = 0;
        }
      }
    } else {
      // Mono — just append left channel
      for (let i = 0; i < blockFrames; i++) {
        this._buffer[this._framePos++] = left[i];
        if (this._framePos >= this._frameCapacity) {
          this._flushMono();
          this._framePos = 0;
        }
      }
    }

    return true;
  }

  _flushMono() {
    const int16 = new Int16Array(this._frameCapacity);
    for (let j = 0; j < this._frameCapacity; j++) {
      const s = Math.max(-1, Math.min(1, this._buffer[j]));
      int16[j] = s < 0 ? s * 0x8000 : s * 0x7FFF;
    }
    this.port.postMessage(int16.buffer, [int16.buffer]);
  }

  _flushStereo() {
    const total = this._frameCapacity * 2; // interleaved samples
    const int16 = new Int16Array(total);
    for (let j = 0; j < total; j++) {
      const s = Math.max(-1, Math.min(1, this._buffer[j]));
      int16[j] = s < 0 ? s * 0x8000 : s * 0x7FFF;
    }
    this.port.postMessage(int16.buffer, [int16.buffer]);
  }
}

registerProcessor('pcm-processor', PcmProcessor);
