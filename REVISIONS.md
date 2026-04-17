# Project Revision History

## [1.8.2] - April 15, 2026
Permanent fix for garbage speaker names ("Not Only", common phrases) leaking into transcript.

### Fixed
- **Garbage Speaker Names (PERMANENT FIX)**: Added a comprehensive `isPlausiblePersonName()` validator in `content.js` that acts as the final gatekeeper before ANY name is written into the speaker map. The validator rejects: (a) ~200 common English phrases/words often hallucinated by LLMs ("Not Only", "Let Me", "Thank You", etc.), (b) names starting with articles, prepositions, pronouns, or conjunctions, (c) multi-word strings where ALL words are common dictionary words (catches "Not Only", "Let Me", etc.), and (d) names with more than 3 words or lacking proper noun capitalization.
- **LLM Output Validation**: `_applySpeakerNames()` now validates every name returned by the LLM through `isPlausiblePersonName()` before applying it. Additionally, when a participant list is available from DOM scraping, the function cross-checks that the LLM's proposed name fuzzy-matches at least one known participant — completely blocking hallucinated names.
- **Intro Detection Hardening**: `detectNameFromIntro()` regex patterns were tightened to require uppercase-starting words (`[A-Z][a-z]+` instead of `\w+`), and all extracted names are now validated through `isPlausiblePersonName()`. The overly broad `(\w+)\s+(?:here|speaking)` pattern (which could match "Not here", "Everyone here") was replaced with `([A-Z][a-z]{2,15})\s+(?:here|speaking)\b`.
- **LLM Prompt Hardening**: Rewrote the speaker identification prompt in `background.js` with explicit FORBIDDEN output examples ("Not Only", "Let Me", "Thank You", etc.), stricter rules requiring names come only from the participant list or explicit transcript evidence, and lowered temperature to 0.0 for maximum determinism.
- **Double-Safety in `resolveSpeakerName()`**: Added `isPlausiblePersonName()` check before accepting intro-detected names into the speaker map.

---

## [1.8.1] - April 14, 2026
Fixed speaker name hallucination during LLM diarization.

### Fixed
- **Speaker Identification Hallucination**: Modified the prompt in `background.js` used by the LLM for mapping "Speaker 1" to real names. Replaced the "make your best guess based on context" instruction with strict guidelines prohibiting guessing, and enforcing absolute accuracy to either use definitively matched names or leave it blank. Also swapped out the explicit example names to generic placeholders to prevent prompt-based extraction leakage.
- **Dual-Stream Echo Bleed**: Tightened the echo gate in `audioStream.js` (ratio `< 0.8`) and introduced a real-time Pearson cross-correlation waveform check to forcefully drop mic frames exceeding `0.45` similarity with tab streaming (acoustic echo).
- **False Speaker Merges**: Tuned the `_speakerConsistency` temporal tracker in `content.js`, dropping the `stickyWindow` from 2000ms to 1200ms and lowering the required word count to `<= 2`, thereby preventing short interruptions from falsely absorbing ongoing speaker sessions.

---

## [1.5.1] - April 6, 2026
Settings page CSP compliance and Tour tooltip positioning fixes.

### Changed
- **CSP Compliance**: Extracted all inline `<style>` and `<script>` blocks from `settings.html` into independent `tour.css` and `tour.js` files to comply with Chrome Extension MV3 `script-src 'self'` policy.
- **Event Binding**: Refactored the tour's dynamically generated tooltip HTML to remove all inline `onclick` execution attributes. Bound events dynamically using `addEventListener`.

### Fixed
- **Tooltip Overflow**: Fixed an issue where the tour tooltip would calculate a negative `top` coordinate and disappear above the viewport when highlighting elements in the vertical center of the screen. Implemented a robust "Try Below → Try Above → Clamp to Center" fallback system in `positionTooltip()`. 

---

## [1.5.0] - April 5, 2026
Major architectural refactor and bug fix session for AI integration and recording stability.

### Added
- **Multi-Provider LLM Support**: Added a provider-agnostic LLM interface in `background.js` supporting Anthropic (Claude), Google (Gemini/Flash), and Custom OpenAI endpoints.
- **CORS-Safe Proxying**: Centralized all AI-driven features (Analysis, Q&A, Blueprinting, Speaker ID) into `background.js` to bypass browser-enforced CORS restrictions.
- **`recalculateSpeakerStats()`**: New logic in `content.js` to rebuild participation metrics from scratch upon speaker renaming, preventing duplicate bar charts.

### Changed
- **`manifest.json`**: Bumped version to `1.5.0`. Added host permissions for `api.anthropic.com` and `generativelanguage.googleapis.com`.
- **`analysisService.js`**: Refactored `_callLLM` to route through the background proxy message `CALL_LLM`.
- **`zohoBlueprintService.js`**: Refactored `_callLLM` to route through the background proxy message `CALL_LLM`.
- **`content.js`**: Refactored `callLlm` to route through the background proxy message `CALL_LLM`.
- **`settings.js` / `settings.html`**: Redesigned settings to include provider selection and model configuration.
- **`background.js`**: Implemented `handleCallLlm` for cross-origin LLM routing. Added concurrency guards to `handleStartCapture`.

### Fixed
- **Recording Race Condition**: Resolved "Cannot capture a tab with an active stream" by adding state guards in both content script and background worker for synchronized initialization. 
- **Speaker Naming Sync**: Fixed "Speaker 1" persisting in Intelligence panel after identification by bridging renaming events to `state.liveActionItems` and triggering a stats recalculation.

### Removed
- **Google Cloud Speech-to-Text**: Completely removed `googleSpeechClient.js` and all associated UI/manifest references (deprecated in favor of Deepgram).
- **Hourly Rate Settings**: Removed deprecated meeting cost configuration.

---

## [1.4.0] - March 17, 2026
Audio monitoring and persistence update.

- **Feature**: Added audio monitoring (user can hear meeting audio).
- **Feature**: Implemented meeting history tab with `chrome.storage.local` persistence.
- **Feature**: Added manual speaker renaming (bulk and individual).
- **Fix**: Adjusted CSS height chain to fix scrollbar functionality on the main panel.
