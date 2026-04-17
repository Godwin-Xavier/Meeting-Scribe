# AI Meeting Transcriber, Requirement Analyzer & Zoho Blueprint Generator

A production-grade Chrome Extension that records and transcribes meetings directly from the browser, then automatically generates structured requirement documentation and Zoho implementation blueprints.

## Supported Meeting Platforms

- **Zoho Meeting** — `https://meeting.zoho.com/*`, `https://meet.zoho.com/*`
- **Zoom Web** — `https://*.zoom.us/*`
- **Microsoft Teams Web** — `https://teams.microsoft.com/*`

## Features

1. **Tab Audio Capture** — Records meeting audio directly from the browser tab using Chrome's `tabCapture` API
2. **Real-Time Transcription** — Three provider options: Deepgram (WebSocket streaming), OpenAI Whisper (chunk-based), Google Speech-to-Text (REST)
3. **Speaker Diarization** — Identifies different speakers in the meeting
4. **Floating Meeting Assistant** — Draggable in-page panel with live transcript, controls, and analysis tabs
5. **Meeting Summary** — AI-generated summaries with key decisions and action items
6. **Requirement Extraction** — Automatically identifies business, functional, non-functional, integration requirements, risks, and open questions
7. **Zoho Blueprint Generation** — Generates implementation plans with recommended Zoho products, modules, fields, workflows, Deluge scripts, and API integrations
8. **Multi-Format Export** — TXT, Markdown, JSON, and full combined report

## Installation (Developer Mode)

1. Download or clone this repository
2. Open Chrome and navigate to `chrome://extensions`
3. Enable **Developer Mode** (toggle in the top-right corner)
4. Click **Load unpacked**
5. Select the `ai-meeting-transcriber` folder
6. The extension icon will appear in your toolbar

## Configuration

1. Click the extension icon → **Settings** (or right-click → Options)
2. Select your **Transcription Provider**:
   - **Deepgram** (recommended) — lowest latency, best accuracy, native speaker diarization
   - **OpenAI Whisper** — good accuracy, higher latency
   - **Google Speech-to-Text** — moderate performance
3. Enter your **API keys**:
   - **Deepgram**: Get a key at [console.deepgram.com](https://console.deepgram.com/)
   - **OpenAI**: Get a key at [platform.openai.com/api-keys](https://platform.openai.com/api-keys) — also required for AI analysis
   - **Google Speech**: Get a key at [console.cloud.google.com](https://console.cloud.google.com/apis/credentials)
4. Click **Test** to validate each key
5. Click **Save Settings**

> **Important:** The OpenAI API key is always required for the AI analysis features (summaries, requirements, Zoho blueprints), regardless of which transcription provider you choose.

## Usage

1. Navigate to a supported meeting platform (Zoho Meeting, Zoom Web, or MS Teams Web)
2. The floating assistant panel appears automatically
3. Click **Start Recording** to begin capturing audio
4. Watch the **Live Transcript** tab for real-time transcription
5. Click **Pause** / **Resume** as needed
6. Click **Stop** when the meeting ends
7. Click **Analyze** to generate:
   - Meeting Summary (key decisions, action items)
   - Structured Requirements
   - Zoho Implementation Blueprint
8. Use the **Export** bar to download results in your preferred format

## Testing

### Zoho Meeting
Navigate to `https://meeting.zoho.com/` and join or start a meeting. The extension panel will appear automatically.

### Zoom Web
Navigate to `https://zoom.us/` and join a meeting through the web client. The panel will inject into the meeting page.

### Microsoft Teams
Navigate to `https://teams.microsoft.com/` and join a meeting. The panel will appear on the meeting page.

## Project Structure

```
ai-meeting-transcriber/
├── manifest.json              # Extension manifest (MV3)
├── background.js              # Service worker: tab capture, message routing
├── content.js                 # Content script: UI injection, recording lifecycle
├── audioStream.js             # Audio capture via MediaRecorder / Web Audio API
├── deepgramClient.js          # Deepgram WebSocket streaming client
├── whisperClient.js           # OpenAI Whisper REST client
├── googleSpeechClient.js      # Google Speech-to-Text REST client
├── analysisService.js         # AI meeting analysis (GPT-4o)
├── zohoBlueprintService.js    # Zoho implementation blueprint generator
├── ui.html                    # Extension popup UI
├── ui.js                      # Popup script
├── styles.css                 # Floating panel styles (injected)
├── settings.html              # Settings/options page
├── settings.js                # Settings logic
├── settings.css               # Settings styles
├── icons/
│   ├── icon16.png
│   ├── icon48.png
│   └── icon128.png
└── README.md
```

## Distribution

### Package as ZIP
```bash
cd ai-meeting-transcriber
zip -r ai-meeting-transcriber.zip . -x "*.svg" "*.git*" "README.md"
```

### Chrome Web Store
1. Go to the [Chrome Web Store Developer Dashboard](https://chrome.google.com/webstore/devconsole)
2. Click **New Item**
3. Upload the ZIP file
4. Fill in the listing details (description, screenshots, category)
5. Submit for review

### Share Directly
For internal distribution, share the ZIP file and instruct users to load it via `chrome://extensions` in developer mode.

## Error Handling

The extension handles these error scenarios gracefully:

- **Missing API keys** — Prompts user to configure keys in settings
- **Network errors** — Retries with exponential backoff; displays error banner
- **Provider failures** — Falls back to alternate models (e.g., GPT-4o → GPT-3.5-turbo)
- **Invalid API keys** — Test button validates keys before use
- **Tab capture denied** — Shows clear permission error message

## Privacy & Security

- API keys are stored locally via `chrome.storage.local` — never transmitted to third parties
- Audio is streamed directly to the selected transcription provider — no intermediary servers
- All AI analysis is performed via direct API calls to OpenAI — no data is stored externally
- The extension only activates on supported meeting URLs
