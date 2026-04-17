# AI Meeting Transcriber - Daily Recap & Revision Log

**Date**: April 14, 2026  
**Session Focus**: Speaker Name Hallucination Fix

---

## Issues Fixed (April 14, 2026)

### 1. Speaker Identification Hallucination [FIXED]
**Problem**: The LLM responsible for mapping speaker numbers to names during live transcription was frequently inventing random fictitious speaker names (e.g., "Godwin Xavier", "Sarah Chen").
**Root Cause**: The zero-shot prompt in `background.js` was too loose, actively instructing the LLM to "make your best guess based on context" and "Even if you're not 100% certain". Additionally, the prompt provided explicit examples of names formatting which inadvertently served as a hallucination dictionary for the low-temperature LLM when it lacked clear participant context.
**Solution**: 
- Removed all "guessing" instructions from the prompt.
- Explicitly enforced a rule: "DO NOT GUESS OR MAKE UP NAMES... ONLY assign a name if there is definitive evidence".
- Swapped explicit naming examples inside the prompt constraints to abstract values ("Extracted Name").
- Validated LLM fallback mapping to simply omit speakers (`{}`) rather than hallucinating when uncertain.

### 2. Dual-Stream Echo Bleed and False Speaker Merges [FIXED]
**Problem**: The local microphone sometimes picked up audio from the computer speakers (remote participants), falsely attributing remote speech to the local user. Additionally, Deepgram's acoustic diarization occasionally flipped remote speaker IDs for very short utterances, causing confusing transcript interleaving.
**Solution**:
- **Echo Gate Tightening (`audioStream.js`)**: Reduced the threshold for the Echo Suppression Gate so that mic audio is dropped if its RMS is less than 80% of the tab audio (up from 70%).
- **Cross-Correlation Check (`audioStream.js`)**: Implemented a Pearson cross-correlation calculation between the `mic` Int16 PCM payload and the most recent `tab` PCM payload. If the waveform similarity exceeds a 0.45 correlation threshold, the frame is forcefully dropped as acoustic echo.
- **Improved Temporal Consistency (`content.js`)**: Tuned the speaker consistency tracker to prevent false merges by reducing the `stickyWindow` from 2000ms down to 1200ms, and restricting the tracker to only group interjections of 2 words or less.

---

## Session Recap (April 6, 2026)
**Date**: April 6, 2026  
**Session Focus**: Interactive Tour CSP compliance and positioning fixes

## Issues Fixed (April 6, 2026)

### 1. "Take a Tour" Button Inoperative / CSP Violation [FIXED]
**Problem**: The "Take a Tour" feature added in the settings page stopped working. Checking Chrome Extensions revealed a Content Security Policy (CSP) violation (`script-src 'self'`) blocking execution.
**Root Cause**: The interactive tour was implemented using inline `<style>` and `<script>` blocks inside `settings.html`. Chrome Extension Manifest V3 enforces a strict CSP that explicitly blocks all inline execution inside extension pages. Additionally, the dynamically rendered tooltip HTML included inline event handlers (e.g., `onclick="endTour()"`), which also violate extension CSP.
**Solution**: 
- Extracted all inline CSS into a new standalone file `tour.css`.
- Extracted all inline JavaScript into a new standalone file `tour.js`.
- Refactored the tooltip rendering logic in `tour.js` to remove all inline `onclick` attributes. Bound all button interactions strictly via standard `addEventListener` calls post-DOM injection.
- Replaced the inline blocks in `settings.html` with explicit `<link rel="stylesheet" href="tour.css">` and `<script src="tour.js"></script>` references.

### 2. Tour Tooltip Cut Off at Top of Screen [FIXED]
**Problem**: When the spotlight highlighted an option card positioned near the middle or lower half of the screen, the popup tooltip would calculate a negative `top` value, rendering the top half of the tooltip completely off-screen and cutting off the explanation text.
**Root Cause**: The positioning logic had a single fallback. If the tooltip bled off the bottom of the screen, it blindly tried flipping directly above the spotlight padding using `spotRect.top - tooltipH - padding`. For elements in the viewport center, the available space above was often smaller than the height of the tooltip, resulting in a negative Y coordinate.
**Solution**: 
- Reimplemented `positionTooltip()` in `tour.js` with a robust 3-tier bounds-checking priority system:
  1. Try placing it **below** the spotlight. If it fully fits within viewport constraints, use this.
  2. Try placing it **above** the spotlight. If `top` remains positive (≥ `padding`), use this.
  3. **Fallback**: If neither direction fits perfectly (common on smaller displays), clamp the tooltip cleanly within the center of the viewport height boundaries.
- Refactored width calculations to enforce a maximum width of `viewport width - 40px`, ensuring horizontal clipping is mathematically impossible on narrow windows.

---

## Technical Architecture Update

### Interactive Settings Tour Architecture
```
Settings HTML (options_page)
       │
       ├── settings.js (core config logic)
       │
       └── tour.js (Walkthrough logic)
              ↓
   Creates dynamically appended overlay elements:
   - #tour-overlay   (Dark background cover)
   - #tour-spotlight (Position:fixed highlight border)
   - #tour-tooltip   (Positionally calculated explanation card)
              ↓
   Interaction Flow:
   nextStep() → targetElement.scrollIntoView → 350ms delay → positionTooltip bounds evaluation
```

---

## Session Recap (April 5, 2026)
**Date**: April 5, 2026  
**Session Focus**: LLM Provider Refactor (CORS-safe), Speaker Analytics Fixes, and Recording Stability.

### 1. LLM Provider Refactor & CORS-Safe API Routing [IMPLEMENTED]
**Problem**: Content scripts were blocked by CORS when trying to call LLM APIs (Anthropic, Gemini, OpenAI) directly. Also, the extension was hardcoded to OpenAI.
**Solution**: 
- Centralized all LLM API calls into a new `CALL_LLM` message handler in `background.js`. Since background service workers are not subject to the same CORS restrictions as content scripts, this bypasses the browser block.
- Implemented a provider-agnostic architecture supporting **OpenAI**, **Anthropic (Claude 3.5)**, **Google (Gemini 1.5)**, and **Custom OpenAI-compatible** endpoints.
- Updated `Settings` page to allow dynamic switching of providers and models.
- **Files Modified**: `background.js`, `settings.js`, `settings.html`, `analysisService.js`, `zohoBlueprintService.js`, `content.js`.

### 2. "Cannot capture a tab with an active stream" Error [FIXED]
**Problem**: Users intermittently saw a red error message "Cannot capture a tab with an active stream" when starting a recording, especially with "Auto-start" enabled.
**Root Cause**: A race condition where multiple "Start" commands (e.g., auto-start + manual click + extension icon click) fired simultaneously. Chrome only allows one active capture stream per tab; attempting a second one while the first is initializing throws this error.
**Solution**:
- Added `isRecording` guards in `content.js` to prevent double-triggering `onStartClick`.
- Added a "Recording in progress" check in `background.js` (`handleStartCapture`) that gracefully syncs the UI rather than attempting a new capture if a stream already exists.
- **Files Modified**: `content.js`, `background.js`.

### 3. Speaker Identification Duplication in Intel [FIXED]
**Problem**: The "Live Intel" section showed both "Speaker 1" and the identified name (e.g., "Godwin Xavier") as separate bars, even if they were the same person.
**Root Cause**: The analytics object (`state.speakerStats`) was accumulating word counts under the old label before identification happened. Renaming was only updating the *labels*, not merging the historical counts.
**Solution**:
- Implemented `recalculateSpeakerStats()` which completely rebuilds the analytics from the ground up using the current transcript entries.
- Hooked this into all renaming pathways: Automatic AI Identification, Bulk Name Apply, and individual Speaker Label clicks.
- **Files Modified**: `content.js`.

### 4. Intel Section Sync [FIXED]
**Problem**: Action items and other "Live Intel" metrics continued to show "Speaker 1" even after the transcript was updated with a real name.
**Solution**: 
- Updated all renaming functions to also iterate through and update speaker names in `state.liveActionItems`.
- Added forced UI refreshes (`renderSpeakerParticipation`, `updateLiveActionDisplay`) to the renaming logic.
- **Files Modified**: `content.js`.

### 5. Google Speech-to-Text Removal [DEPRECATED]
- Removed all references and code for Google Cloud Speech-to-Text as it was no longer needed for the project's pivot to Deepgram/Whisper.
- **Files Deleted/Modified**: `googleSpeechClient.js` (removed), `manifest.json`, `offscreen.html`, `offscreen.js`.

---

## Session Recap (March 17, 2026)
**Date**: March 17, 2026  
**Session Focus**: Bug fixes and feature additions for audio, transcript persistence, and meeting history

### 1. Audio Not Audible During Recording [FIXED]
**Problem**: When the extension was active, users couldn't hear the meeting audio. The tab capture was "stealing" the audio stream.
**Solution**: Added audio monitoring in `audioStream.js` that plays the captured tab stream back to the user via an HTML5 audio element.

### 2. Transcripts Not Persisting [FIXED]
**Problem**: Previous transcripts disappeared when refreshing the page or restarting the extension.
**Solution**: Implemented full persistence layer (`chrome.storage.local`) in `content.js` with auto-saving.

### 3. Speaker Names Showing as "Speaker 1, Speaker 2" Instead of Actual Names [FIXED]
**Solution**: Added two manual speaker naming mechanisms:
- Participant Names Input Bar for bulk mapping.
- Click-to-Rename on individual Speaker Labels.

### 4. Transcript Scrollbar Not Functional [FIXED]
**Solution**: Changed `#ai-transcriber-panel` CSS from `max-height` to `height` to establish a definite flex chain, allowing `overflow-y:scroll` to function correctly. Width and visibility styling applied to scrollbar.
