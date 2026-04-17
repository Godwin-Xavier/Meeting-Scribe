# Zappy AI Scribe — Project Recap
**Last updated:** April 15, 2026
**Current version:** 1.8.2
**Extension name:** Zappy AI Scribe — Meeting Transcriber & Analyzer
**Type:** Chrome Extension Manifest V3 (MV3)

---

## Quick Context

To get up to speed fast, read this file first. The extension is a **floating panel** injected into Zoho Meeting, Zoom Web, Microsoft Teams, and Google Meet pages. It captures audio via an offscreen document, transcribes in real time using Deepgram Nova-2 (or OpenAI Whisper), and runs AI analysis through any LLM the user chooses (OpenAI, Anthropic Claude, Google Gemini, or custom/self-hosted).

---

## Project File Map

```
ai-meeting-transcriber/
├── manifest.json          — MV3 manifest (v1.6.0), permissions, host_permissions
├── background.js          — Service worker: handles LLM routing (CALL_LLM, TEST_LLM_KEY),
│                            speaker identification, settings management, tab capture relay
├── content.js             — Main floating panel UI (~4100 lines):
│                            transcript, live intel, summary, requirements, blueprint, Q&A,
│                            history, speaker detection, export
├── offscreen.js           — Audio capture + transcription bridge (runs in offscreen doc)
├── offscreen.html         — Offscreen doc HTML (AUDIO_PLAYBACK + USER_MEDIA reasons)
├── audioStream.js         — AudioStreamManager: tab+mic capture, ChannelMergerNode (multichannel),
│                            AudioWorklet, playback
├── pcm-processor.js       — AudioWorkletProcessor: 16kHz PCM extraction (mono + stereo interleaved)
├── deepgramClient.js      — DeepgramClient: WebSocket to Deepgram Nova-2 (mono + multichannel)
├── whisperClient.js       — WhisperClient: chunk-based OpenAI Whisper transcription
├── analysisService.js     — AnalysisService: LLM-based summary + requirements extraction
├── zohoBlueprintService.js— ZohoBlueprintService: Zoho implementation blueprint generator
├── settings.html          — Options/settings page (CSP-compliant: NO inline scripts/styles)
├── settings.js            — Settings page logic: load/save all settings, key tests, LLM UI
├── settings.css           — Settings page styles
├── tour.js                — Interactive settings walkthrough (7 steps, spotlight, tooltip)
├── tour.css               — Tour overlay/spotlight/tooltip styles (external = CSP-safe)
├── styles.css             — Floating panel styles (injected into meeting pages)
├── ui.html / ui.js        — Extension popup (icon click) — simple launcher
├── pcm-processor.js       — AudioWorkletProcessor (runs in audio rendering thread)
├── RECAP.md               — THIS FILE
├── PROGRESS.md            — Older high-level progress log
└── REVISIONS.md           — Older revision notes
```

---

## Architecture Overview

### How transcription works (Deepgram path)

```
Meeting Tab
  └── chrome.tabCapture.getMediaStreamId()
        ↓ (streamId via message)
Offscreen Document (offscreen.js)
  ├── AudioStreamManager.acquireStreams()
  │     ├── Tab audio  → getUserMedia(chromeMediaSource:'tab')
  │     └── Mic audio  → getUserMedia() [if permitted]
  │
  ├── [MULTICHANNEL MODE — if mic available + Deepgram]
  │     ChannelMergerNode: mic→ch0 (Left), tab→ch1 (Right)
  │     ↓ 2-channel 16kHz PCM (interleaved L,R,L,R…)
  │
  ├── AudioWorkletNode (pcm-processor.js)
  │     ↓ Int16Array chunks to main thread
  │
  ├── DeepgramClient (multichannel=true)
  │     WebSocket to wss://api.deepgram.com/v1/listen
  │     ↓ Transcript results with channel_index
  │     channel 0 → speaker = 'me'   (always the local user)
  │     channel 1 → speaker = 'r0'/'r1'/…  (remote participants)
  │
  └── chrome.runtime.sendMessage({ type:'TRANSCRIPT_UPDATE', data })
        ↓
Content Script (content.js)
  └── onTranscriptResult() → resolveSpeakerName() → renderTranscript()
```

### How LLM analysis works

```
content.js → onAnalyzeClick()
  └── resolveLlmConfig(settings) → { provider, model, apiKey, baseUrl }
        ↓
  AnalysisService.fullAnalysis(transcript)
  ZohoBlueprintService.generateBlueprint(requirements, summary)
        ↓ chrome.runtime.sendMessage({ type:'CALL_LLM', llmConfig, messages })
              ↓
  background.js → handleCallLlm()
    ├── openai   → POST https://api.openai.com/v1/chat/completions
    ├── anthropic→ POST https://api.anthropic.com/v1/messages
    ├── google   → POST https://generativelanguage.googleapis.com/v1beta/…
    └── custom   → POST {baseUrl}/chat/completions
```

---

## Key Technical Constraints

| Constraint | Detail |
|---|---|
| MV3 CSP | All extension pages enforce `script-src 'self'`. **Zero inline scripts or styles allowed.** `tour.js` and `tour.css` must be external files. |
| Tab capture | Only works from offscreen documents (not content scripts). |
| Service worker | background.js has no DOM. Cannot use `fetch` to meeting-tab APIs. |
| Deepgram auth | API key passed as WebSocket sub-protocol: `new WebSocket(url, ['token', apiKey])` |
| Audio playback | Tab capture mutes the tab — `audioStream.js` plays it back via an `<audio>` element (requires `AUDIO_PLAYBACK` offscreen reason). |
| LLM keys | All API calls routed through `background.js` to avoid CORS on meeting pages. |

---

## Version History

### v1.8.2 — April 15, 2026 ✅ CURRENT
**Problem:** Despite v1.8.1 prompt hardening, the LLM was STILL returning garbage phrases as speaker names (e.g., "Not Only"), because the returned names were never validated before being applied to the transcript.
**Fix: Multi-Layer Person-Name Validation (bulletproof)**
- `content.js` — New `isPlausiblePersonName()` function: a 120-line strict validator that rejects ~200+ banned English phrases, names starting with non-name words, multi-word strings where all words are common dictionary words, names with >3 words, and strings lacking proper noun capitalization. This is called at ALL three entry points: (1) `_applySpeakerNames()` for LLM results, (2) `detectNameFromIntro()` for transcript intro detection, and (3) `resolveSpeakerName()` for real-time speaker resolution.
- `content.js` — `_applySpeakerNames()` now cross-checks LLM-proposed names against the DOM-scraped participant list (when available) — names not matching any known participant are rejected.
- `content.js` — `detectNameFromIntro()` regex patterns tightened to require `[A-Z][a-z]+` (uppercase start) instead of `\w+`, preventing lowercase/common-word matches.
- `background.js` — LLM prompt rewritten with explicit FORBIDDEN output examples and temperature lowered to 0.0.

---

### v1.8.1 — April 14, 2026
**Problem 1:** During auto-diarization identification the LLM in `background.js` would frequently invent and assign fictitious speaker names by "guessing" from context.
**Fix: Strict Zero-Shot Speaker Mapping Prompts**
- `background.js` — Re-wrote the system prompt inside the LLM routing proxy for speaker mapping to forcibly eliminate hallucinations. The core AI instruction "Even if you're not 100% certain... make your best guess" was replaced with an absolute mandate prohibiting inferences without explicitly cited DOM metadata or dialog context. Example formats containing hallucination risks (like literal generic names "Godwin Xavier") were abstracted.

---

### v1.8.0 — April 9, 2026
**Problem 1:** The guided video/tour tutorial was an overlay that blocked the very UI it was trying to explain, frustrating the user and breaking context.
**Fix: Side-Panel Guide Rail Tour**
- `tour.js` / `tour.css` — Completely rewritten. The dark overlay was abolished. A clean 360px guide panel now slides in from the right edge.
- The `body` element adds 360px of right-padding dynamically so the settings page content shifts left and stays fully visible without clipping.
- Added a pulsing `.tour-target-active` highlight ring and an animated `tour-arrow` that points from the panel directly to the targeted settings card.

**Problem 2:** Even in dual-stream mode, AI-identified remote speakers (Speaker 1 → Ram) were reverting back to generic "Speaker 1" on subsequent utterances, and Deepgram occasionally flipped remote speaker IDs mid-conversation.
**Fix: Dual-Stream Speaker Key Mapping & Target Tracking**
- `deepgramClient.js` — Deepgram sometimes returns a different speaker ID for the *first* word of an utterance than the rest. The logic was changed from blindly reading `alt.words[0].speaker` to performing a majority-vote across *all* words in the utterance, significantly stabilizing the raw speaker ID. Also enabled the `utterances=true` parameter.
- `content.js` — The `resolveSpeakerName` and `_applySpeakerNames` AI logic used hardcoded integer keys (`0`) instead of dual-stream prefixed keys (`r0`). Added a `_speakerLabelToKey()` helper to ensure that when the user maps "Speaker 1" to "Priya", it updates `speakerNameMap['r0']`, not `speakerNameMap['0']`.
- `content.js` — Added temporal consistency tracking: if Deepgram suddenly flips from `r0` to `r1` but the new utterance is < 3 words and occurs within 2 seconds of the last `r0` utterance, it overrides the flip and attributes it to `r0`.

---

### v1.7.0 — April 9, 2026
**Problem 1:** Even with v1.6.0 multichannel mode, speakers were STILL being misidentified. Root cause: without headphones, the microphone physically picks up remote speakers through the computer speakers. Channel 0 (mic) then contained "me + echoes of everyone else", and Deepgram dutifully tagged all of it as the local user.

**Fix: Dual-Stream Mode with Echo Suppression Gate (bulletproof)**
- `deepgramClient.js` — New `options.diarize`, `options.fixedSpeakerTag`, and `options.remoteSpeakerPrefix`. A mic-only client can now be created with `{ diarize: false, fixedSpeakerTag: 'me' }` so every transcript from that connection is unambiguously the local user. A tab-only client uses `{ diarize: true, remoteSpeakerPrefix: 'r' }` for remote speakers.
- `audioStream.js` — New `useDualStream`/`isDualStreamActive` flags. `_initStreamingMode()` creates **two independent AudioWorkletNodes** (micProcessorNode, tabProcessorNode) — the mic path and tab path are fully separate, no merging. The tab worklet computes an EMA of tab audio RMS; the mic worklet applies an echo gate: if `tabEma > 0.008 && micRms < tabEma * 0.55`, the mic frame is DROPPED — it's just speaker bleed. Near-silent mic frames (rms < 0.004) are also hard-dropped.
- `offscreen.js` — Creates **two** DeepgramClient instances in dual-stream mode, wires `onMicAudioData` → micDgClient and `onTabAudioData` → tabDgClient. keepAlive sent to both. Multichannel mode has been retired as the default — dual-stream is strictly better because it makes cross-contamination **physically impossible** at the WebSocket level.
- `settings.html` — Added prominent "🎧 Wear headphones for perfect speaker separation" note in the microphone card.

**Problem 2:** Summary still wasn't detailed enough — user wanted headings, bullet points, action plan, to-do list.

**Fix: Enhanced Summary with headline, sections, and interactive to-do list**
- `analysisService.js` — `fullAnalysis()` prompt now also requests: `headline` (newspaper-style one-liner), `sections[]` (3-8 themed sections, each with heading + 3-6 bullets), `todoList[]` (every concrete commitment with owner/due/done), `risksAndBlockers[]`, and `quotesOfNote[]`. New "CRITICAL RULES FOR THE SUMMARY STRUCTURE" section enforces 3+ sections and a substantive todo list.
- `content.js` `renderSummary()` — Renders: gradient headline banner → Executive Summary → Topical Sections (with heading+bullets each) → Key Decisions → Discussion Highlights → Action Plan table → Who Does What → Next Steps → Open Questions → **Interactive To-Do List** (click a checkbox to mark done — persists for the session) → Risks & Blockers → Quotes of Note. New CSS classes: `.ai-t-headline`, `.ai-t-todo-list`, `.ai-t-todo-item`, `.ai-t-todo-chk`, `.ai-t-count-badge`.

**Problem 3:** The guided video/tour tutorial was covering the entire screen, making it impossible to see what was being explained.

**Fix: Bottom-Pinned Tour Tooltip**
- `tour.js` — `positionTooltip()` now pins the tooltip to the bottom-centre of the viewport (fixed `bottom: 24px`). `showStep()` scrolls the target to near the top of the viewport (not centre) and clamps the spotlight height to leave a reserved 260px band at the bottom — the spotlight is guaranteed to never overlap the pinned tooltip. No more large cards swallowing the screen.
- `tour.css` — `.tour-tooltip` now has `max-width: 560px`, `max-height: 220px`, with `.tour-tooltip-description { max-height: 90px; overflow-y: auto; }` so long descriptions scroll within the card instead of growing it.

---

### v1.6.0 — April 8, 2026 (SUPERSEDED by v1.7.0 dual-stream mode)
**Problem:** Speaker names were being assigned to the wrong people. Even with voice fingerprinting heuristics, Deepgram's acoustic diarization could not reliably distinguish the local user from remote participants.

**Fix: Deepgram Multichannel Mode (deterministic local-user separation)**
- `pcm-processor.js` — Added stereo interleaved mode (L,R,L,R…). The worklet switches via `port.postMessage('stereo'|'mono')`.
- `audioStream.js` — Refactored `init()` into `acquireStreams()` + `buildPipeline()` so offscreen.js can check mic availability before creating the Deepgram client. When multichannel is active, a `ChannelMergerNode` routes mic → channel 0, tab → channel 1 (instead of mixing both to mono).
- `deepgramClient.js` — New `options.multichannel` constructor flag. Sets `channels=2&multichannel=true`. Parses `channel_index` from responses: channel 0 emits `speaker='me'`, channel 1 emits `speaker='r0'/'r1'/…`.
- `offscreen.js` — Auto-enables multichannel when provider=deepgram and mic is available. Creates `DeepgramClient({ multichannel: true })` accordingly.
- `content.js` — `resolveSpeakerName('me')` returns `state.userDisplayName || 'You'` and is stable for the whole meeting. `resolveSpeakerName('r0')` → "Speaker 1", etc. Loads `userDisplayName` from chrome.storage. Live-updates via `chrome.storage.onChanged`.
- `settings.html/js` — New **👤 Your Identity** card with `user-display-name` input. Saved to `chrome.storage.local.userDisplayName`.

**Fix: Improved Summary with full Action Plan**
- `analysisService.js` — `fullAnalysis()` prompt now requests a structured `actionPlan[]` (task, owner, deadline, priority, status, dependencies, context) plus `discussionHighlights`, `nextSteps`, `openQuestions`, `meetingTopic`, `sentiment`. Strict rules force the LLM to use real participant names.
- `content.js` `renderSummary()` — Rebuilt to show: executive summary, key decisions, discussion highlights, **Action Plan table** (with priority chips, owner badges, context), **"Who Does What"** (plan grouped by owner), next steps, open questions.
- New CSS classes: `.ai-t-action-plan-tbl`, `.ai-t-owner-chip`, `.ai-t-prio`, `.ai-t-owner-block`, `.ai-t-owner-grid`, `.ai-t-due`, etc.

---

### v1.5.0 — April 6, 2026
**Multi-LLM provider support + speaker improvements + interactive tour**

**LLM Provider Selector**
- `settings.html` — New "🤖 AI Analysis Provider" card with provider dropdown (OpenAI / Anthropic / Google / Custom), model text input, LLM API key field with test button, custom base URL field (hidden unless Custom selected).
- `settings.js` — `LLM_DEFAULTS` object per provider. `updateLlmUI(provider)` populates labels/placeholders/notes dynamically.
- `background.js` — `CALL_LLM` message handler routes to the right API per provider (OpenAI, Anthropic messages API, Google Gemini REST, custom OpenAI-compatible). `TEST_LLM_KEY` validates keys per provider.
- `analysisService.js`, `zohoBlueprintService.js` — Both accept `{ provider, model, apiKey, baseUrl }` config object and call `CALL_LLM` through background.
- `manifest.json` — Added `api.anthropic.com/*` and `generativelanguage.googleapis.com/*` to `host_permissions`. Removed Google Cloud Speech. Version bumped to 1.5.0.

**Speaker Misidentification (partial fix — fully solved in v1.6.0)**
- `content.js` — Added `speakerWordProfile` tracking (segment count, avg word count, first/last seen, sample texts). `identifySpeakersWithAI()` sends richer context to LLM including profile hints. Force-assign fallback sorts by activity level instead of sequential order.

**Live Intel Panel Redesign**
- 5 new sections: Speaker Participation (bar chart), Sentiment v2 (bar chart, center baseline, positive up / negative down), Action Items (live count badge), Key Topics (word cloud tags), Key Moments (count badge).
- New render functions: `renderSpeakerParticipation()`, `renderKeyTopics()`, updated `renderSentimentChart()`.
- `onTranscriptResult()` calls participation every 3 entries, key topics every 8 entries.

**Interactive Settings Tour**
- `tour.js` — 7-step spotlight walkthrough with Next/Previous/Close buttons. Uses `getBoundingClientRect()` + `position:fixed` (NOT `scrollY`). Auto-shows on first visit, remembers via `localStorage`. Correctly handles DOM ready state.
- `tour.css` — External CSS (required for CSP compliance). Tour overlay, spotlight, tooltip, progress bar, buttons.
- `settings.html` — "🎓 Take a Tour" button in header. Links to `tour.js` and `tour.css` via `<script src>` / `<link rel="stylesheet">` (no inline scripts).

**Other fixes in v1.5.0**
- Removed hourly rate / meeting cost section from settings (analytics tab removed).
- Removed Google Cloud Speech-to-Text option from transcription provider.
- Fixed `isContextValid()` / `showRefreshBanner()` / `safeChromeCall()` for extension context invalidation.
- Fixed Analyze button grayed out after loading from meeting history.
- Fixed `"content:"` appearing as speaker name (expanded `isValidName()` blocklist).

---

### v1.4.x and earlier (pre-session work)
- Initial floating panel with transcript, summary, requirements, Zoho blueprint tabs.
- Deepgram Nova-2 WebSocket streaming (mono).
- OpenAI Whisper chunk-based transcription.
- Speaker diarization with DOM-scraping name detection.
- Meeting history (chrome.storage.local).
- Export: TXT, Markdown, JSON, Notion, Confluence, Jira.
- Meeting Q&A (ask questions about the transcript).
- Meeting score (engagement, clarity, actionability).
- Live captions overlay.
- Slack webhook and email sharing.
- Auto-start recording when meeting is detected.
- SPA survival via MutationObserver + history API patch.

---

## Settings Fields (chrome.storage.local)

| Key | Default | Description |
|---|---|---|
| `transcriptionProvider` | `'deepgram'` | `'deepgram'` or `'whisper'` |
| `deepgramApiKey` | `''` | Deepgram API key |
| `openaiApiKey` | `''` | OpenAI API key (Whisper + fallback for GPT) |
| `llmProvider` | `'openai'` | `'openai'` / `'anthropic'` / `'google'` / `'custom'` |
| `llmModel` | `''` | Model name string (blank = provider default) |
| `llmApiKey` | `''` | LLM-specific API key |
| `llmBaseUrl` | `''` | Custom base URL for OpenAI-compatible endpoints |
| `userDisplayName` | `''` | Your name — labels your channel in multichannel transcripts |
| `autoStart` | `false` | Auto-start recording on meeting join |
| `summaryEmail` | `''` | Email address for post-meeting summary |
| `slackWebhook` | `''` | Slack incoming webhook URL |

---

## Speaker ID Encoding (v1.6.0+)

| Value | Meaning | Displayed As |
|---|---|---|
| `'me'` | Local user (mic, channel 0, multichannel mode) | `userDisplayName` or `'You'` |
| `'r0'` | Remote participant 0 (channel 1, multichannel) | `'Speaker 1'` (until AI identifies) |
| `'r1'` | Remote participant 1 (channel 1, multichannel) | `'Speaker 2'` |
| `0, 1, 2…` | Mono mode (no mic / Whisper) — legacy | `'Speaker 1'`, `'Speaker 2'`… |

---

## Known Limitations / Future Work

- **Whisper mode** still uses mono (no multichannel support — Whisper doesn't support it).
- **Speaker AI identification** skips `'me'` automatically (it's already resolved). Remote speakers (`'rN'`) still rely on intro-phrase detection + periodic LLM identification.
- **Manual speaker rename** is available: click any speaker name in the transcript to rename it across all entries.
- The **"Apply Names"** input at the top of the transcript tab lets users type a comma-separated list of names to bulk-assign to speakers in order of first appearance.
- If a user switches away from Deepgram (e.g., to Whisper), multichannel is disabled automatically and falls back to mono + LLM-based identification.
- Action plan `dependencies` field currently rendered as plain text — future: linkable cross-references between tasks.
- Tour walkthrough (settings page) does not cover the floating panel UI — future: in-panel tooltip tour.

---

## How to Resume Work

1. Tell Claude: **"Read RECAP.md first"** — this gives full context in ~30 seconds.
2. Load the extension: `chrome://extensions` → Load unpacked → select the `ai-meeting-transcriber/` folder.
3. To test multichannel: open any supported meeting, start recording, check the status hint — it should say "✓ Multichannel mode: your mic is on channel 0…".
4. The settings page at `chrome-extension://<id>/settings.html` shows v1.6.0 in the footer.
