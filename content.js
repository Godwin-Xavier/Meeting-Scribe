/**
 * content.js  —  AI Meeting Transcriber · Full In-Page Panel
 *
 * Injected by Chrome (via manifest content_scripts) alongside the other
 * JS modules (audioStream, deepgramClient, etc.) which are listed BEFORE
 * this file in manifest.json so they are already available when this runs.
 *
 * The panel is fully self-contained: Record → Live Transcript → Analyze →
 * Summary / Requirements / Zoho Blueprint → Export — all without leaving
 * the meeting page.
 */

(function () {
  'use strict';

  if (window.__aiMeetingTranscriberInjected) return;
  window.__aiMeetingTranscriberInjected = true;

  // ── Extension Context Validation ─────────────────────────────────────────────
  // When the extension is reloaded/updated while a page is open, the old content
  // script loses access to chrome.* APIs. We detect this and show a friendly
  // banner instead of crashing with "Extension context invalidated".
  let _contextInvalidated = false;

  function isContextValid() {
    if (_contextInvalidated) return false;
    try {
      // Accessing chrome.runtime.id throws if context is invalidated
      void chrome.runtime.id;
      return true;
    } catch (e) {
      _contextInvalidated = true;
      showRefreshBanner();
      return false;
    }
  }

  function showRefreshBanner() {
    // Only show once
    if (document.getElementById('ai-t-refresh-banner')) return;
    const banner = document.createElement('div');
    banner.id = 'ai-t-refresh-banner';
    banner.style.cssText = `
      position: fixed; top: 0; left: 0; right: 0; z-index: 2147483647;
      background: #ff6b35; color: #fff; text-align: center;
      padding: 12px 20px; font-family: -apple-system, sans-serif;
      font-size: 14px; font-weight: 600; box-shadow: 0 2px 8px rgba(0,0,0,0.3);
      display: flex; align-items: center; justify-content: center; gap: 12px;
    `;
    banner.innerHTML = `
      <span>⚠️ Zappy AI Scribe was updated — please refresh this page to continue.</span>
      <button onclick="location.reload()" style="
        background: #fff; color: #ff6b35; border: none; border-radius: 6px;
        padding: 6px 16px; font-weight: 700; cursor: pointer; font-size: 13px;
      ">Refresh Now</button>
    `;
    document.body.appendChild(banner);

    // Also disable the main panel interactions to prevent further errors
    const panel = document.getElementById('ai-transcriber-panel');
    if (panel) panel.style.opacity = '0.5';
  }

  /** Safe wrapper for any async chrome API call — catches context invalidation */
  async function safeChromeCall(fn) {
    if (!isContextValid()) return undefined;
    try {
      return await fn();
    } catch (err) {
      if (err && err.message && err.message.includes('Extension context invalidated')) {
        _contextInvalidated = true;
        showRefreshBanner();
        return undefined;
      }
      throw err; // Re-throw non-context errors
    }
  }

  // ── Runtime state ────────────────────────────────────────────────────────────
  // Audio capture and transcription are handled entirely in the offscreen
  // document (offscreen.js).  This content script only drives the UI.

  const state = {
    isRecording   : false,
    isPaused      : false,
    startTime     : null,
    meetingId     : null,     // Unique ID for this meeting session
    provider      : 'deepgram',
    transcriptEntries : [],   // { timestamp, speaker, text }
    interimText   : '',
    meetingSummary: null,
    requirements  : null,
    zohoBlueprint : null,
    // ── Real-Time Intelligence ─────────────────────────────────────
    liveActionItems    : [],  // Detected action items during recording
    sentimentHistory   : [],  // Sentiment over time: { timestamp, score }
    currentSentiment   : 'neutral',
    keyMoments         : [],  // Bookmarked moments: { timestamp, note, id }
    // ── Analytics ──────────────────────────────────────────────────
    speakerStats       : {},  // { speakerId: { talkTime, wordCount, segments } }
    totalWords         : 0,
    meetingScore       : null,  // { overall, engagement, clarity, actionability }
    // ── Search ──────────────────────────────────────────────────────
    searchQuery        : '',
    searchResults      : [],
    // ── Meeting Templates ───────────────────────────────────────────
    meetingTemplate    : null, // 'sales', 'standup', 'retrospective', 'interview', null
    // ── AI Q&A ─────────────────────────────────────────────────────
    qaHistory          : [],   // { question, answer, timestamp }
    // ── Auto-Start & Auto-Share settings (loaded from storage) ──────
    autoStart          : false,
    summaryEmail       : '',
    slackWebhook       : '',
    platform           : '',
    followUpEmail      : null,
    captionsEnabled    : true,
    selectedEntryIdx   : -1,    // index of selected transcript entry for AI context
    // ── LLM settings (loaded from storage) ──────────────────────
    llmProvider        : 'openai',  // 'openai' | 'anthropic' | 'google' | 'custom'
    llmModel           : '',        // e.g. 'gpt-4o', 'claude-3-5-sonnet-20241022'
    llmApiKey          : '',        // LLM-specific key (falls back to openaiApiKey for openai)
    llmBaseUrl         : '',        // custom base URL for OpenAI-compatible endpoints
    // ── Local user identity (used to label channel-0 transcripts) ───
    userDisplayName    : '',        // your name — labels the local user in the transcript
  };

  // ── Meeting History Storage ──────────────────────────────────────────────────
  const STORAGE_KEY = 'meetingHistory';

  /** Generate a unique meeting ID */
  function generateMeetingId() {
    return 'mtg_' + Date.now() + '_' + Math.random().toString(36).substr(2, 9);
  }

  /** Save current meeting to storage */
  async function saveMeetingToHistory() {
    if (!state.meetingId || state.transcriptEntries.length === 0) return;
    if (!isContextValid()) return;

    const meetingData = {
      id: state.meetingId,
      date: new Date(state.startTime).toISOString(),
      platform: location.hostname,
      transcriptCount: state.transcriptEntries.length,
      transcriptEntries: state.transcriptEntries,
      meetingSummary: state.meetingSummary,
      requirements: state.requirements,
      zohoBlueprint: state.zohoBlueprint,
      hasAnalysis: !!(state.meetingSummary || state.requirements || state.zohoBlueprint),
      // New fields for enhanced features
      liveActionItems: state.liveActionItems,
      keyMoments: state.keyMoments,
      sentimentHistory: state.sentimentHistory,
      speakerStats: state.speakerStats,
      totalWords: state.totalWords,
      meetingTemplate: state.meetingTemplate
    };

    try {
      const result = await chrome.storage.local.get([STORAGE_KEY]);
      const history = result[STORAGE_KEY] || [];

      // Check if this meeting already exists in history
      const existingIndex = history.findIndex(m => m.id === state.meetingId);
      if (existingIndex >= 0) {
        history[existingIndex] = meetingData;
      } else {
        history.unshift(meetingData); // Add to beginning
      }

      // Keep only last 50 meetings to prevent storage bloat
      const trimmedHistory = history.slice(0, 50);
      await chrome.storage.local.set({ [STORAGE_KEY]: trimmedHistory });
      console.log('[AI Meeting Transcriber] Meeting saved to history:', state.meetingId);
    } catch (err) {
      if (err?.message?.includes('Extension context invalidated')) {
        _contextInvalidated = true; showRefreshBanner(); return;
      }
      console.error('[AI Meeting Transcriber] Failed to save meeting:', err);
    }
  }

  /** Load meeting history from storage */
  async function loadMeetingHistory() {
    if (!isContextValid()) return [];
    try {
      const result = await chrome.storage.local.get([STORAGE_KEY]);
      return result[STORAGE_KEY] || [];
    } catch (err) {
      if (err?.message?.includes('Extension context invalidated')) {
        _contextInvalidated = true; showRefreshBanner(); return [];
      }
      console.error('[AI Meeting Transcriber] Failed to load history:', err);
      return [];
    }
  }

  /** Load a specific meeting from history into current state */
  async function loadMeetingFromHistory(meetingId) {
    const history = await loadMeetingHistory();
    const meeting = history.find(m => m.id === meetingId);
    if (!meeting) {
      setError('Meeting not found in history.');
      return false;
    }

    state.meetingId = meeting.id;
    state.startTime = new Date(meeting.date).getTime();
    state.transcriptEntries = meeting.transcriptEntries || [];
    state.meetingSummary = meeting.meetingSummary || null;
    state.requirements = meeting.requirements || null;
    state.zohoBlueprint = meeting.zohoBlueprint || null;
    state.liveActionItems = meeting.liveActionItems || [];
    state.keyMoments = meeting.keyMoments || [];
    state.sentimentHistory = meeting.sentimentHistory || [];
    state.speakerStats = meeting.speakerStats || {};
    state.totalWords = meeting.totalWords || 0;
    state.meetingTemplate = meeting.meetingTemplate || null;

    renderTranscript();
    if (state.meetingSummary) renderSummary();
    if (state.requirements) renderRequirements();
    if (state.zohoBlueprint) renderBlueprint();
    renderIntelligencePanel();

    // Ensure recording state is off so buttons enable correctly
    state.isRecording = false;
    state.isPaused = false;

    // Enable exports AND Analyze button since we have transcript data
    if (state.transcriptEntries.length > 0) {
      document.querySelectorAll('.ai-t-exp-btn').forEach(b => b.disabled = false);
      const analyzeBtn = document.getElementById('ai-t-analyze');
      if (analyzeBtn) {
        analyzeBtn.disabled = false;
        analyzeBtn.textContent = '🤖 Analyze';
      }
      const shareBtn = document.getElementById('ai-t-share');
      if (shareBtn) shareBtn.disabled = false;
    }

    // Update full panel UI state
    updatePanelUI();

    // Switch to transcript tab and show feedback
    switchTab('transcript');
    const date = new Date(meeting.date);
    setHint(`📂 Loaded meeting from ${date.toLocaleDateString()} ${date.toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'})} — ${state.transcriptEntries.length} entries`);
    setError(null);

    return true;
  }

  /** Delete a meeting from history */
  async function deleteMeetingFromHistory(meetingId) {
    if (!isContextValid()) return false;
    try {
      const result = await chrome.storage.local.get([STORAGE_KEY]);
      const history = result[STORAGE_KEY] || [];
      const filtered = history.filter(m => m.id !== meetingId);
      await chrome.storage.local.set({ [STORAGE_KEY]: filtered });
      return true;
    } catch (err) {
      if (err?.message?.includes('Extension context invalidated')) {
        _contextInvalidated = true; showRefreshBanner(); return false;
      }
      console.error('[AI Meeting Transcriber] Failed to delete meeting:', err);
      return false;
    }
  }

  // ── Speaker Name Detection ────────────────────────────────────────────────────
  // Deepgram only returns speaker IDs (0,1,2…). We map these to real names
  // by scraping the meeting platform's participant list / video tile names.
  //
  // Approach:
  //   1. Broad DOM scraping with many selectors (covers Zoho, Zoom, Teams)
  //   2. MutationObserver watches for participant list changes
  //   3. Intro phrase detection ("Hi, I'm John")
  //   4. Click-to-rename: user can click a speaker name in transcript to correct it
  const speakerNameMap = {};  // { '0': 'John', '1': 'Sarah', … }
  const speakerWordProfile = {}; // { speakerId: { totalSegments: 0, avgWordCount: 0, firstSeen: null, lastSeen: null, sampleTexts: [] } }
  let participantNames = []; // names scraped from meeting platform UI
  let _participantObserver = null;

  /** Validate a scraped name — filter out noise */
  function isValidName(text) {
    if (!text || text.length < 2 || text.length > 60) return false;
    // Skip common non-name strings and page element text that gets scraped accidentally
    const skip = /^(you|me|host|co-host|participant|guest|organizer|presenter|mute|unmute|more|join|leave|audio|video|screen|chat|recording|raise hand|lower hand|content|search|settings|share|menu|close|cancel|ok|apply|submit|loading|general|meeting|call|unknown|everyone|group|team|room|lobby|waiting|options|main|panel|sidebar|header|footer|button|click|tap|type|view|edit|delete|copy|paste|send|open|save|file|document|upload|download|home|back|next|prev|new|add|remove|start|stop|pause|resume|record|end|\d+$)/i;
    if (skip.test(text)) return false;
    // Skip platform/product names and meeting UI branding
    const platformSkip = /^(zoho|zoho meeting|zoho meet|zoom|zoom meeting|microsoft teams|ms teams|teams|google meet|google|webex|cisco|skype|slack|discord|jitsi|bluejeans|gotomeeting|goto meeting|ringcentral|whereby|livestorm|demio|webinar|conference|meeting room|breakout room|main room|waiting room|personal room|meeting id|passcode|invite link|recording started|recording stopped|screen sharing|share screen|end meeting|leave meeting|join meeting|start meeting|mute all|unmute all|admit|remove|make host|make co-host|rename|participants|attendees|people|chat box|reactions|hand raised|lower all hands|polls|transcription|captions|live captions|closed captions|interpretation|whiteboard|apps|breakout rooms|security|more options|meeting info|meeting details|copy link|report|feedback|help center|keyboard shortcuts|about|what's new|privacy|terms)$/i;
    if (platformSkip.test(text)) return false;
    // Must contain at least one letter
    if (!/[a-zA-Z]/.test(text)) return false;
    // Skip if text is a single common English word (likely UI element, not a name)
    if (text.length <= 6 && /^[a-z]+$/i.test(text)) {
      const uiWords = ['content','details','about','info','help','alert','input','title','label','image','icon','link','item','list','card','form','data','text','body','head','foot','wrap','grid','flex','main','side','drop','drag','pick','sort','show','hide','zoom','move','size','crop','undo','redo','bold','font','code','mark','note','sign','logo','page','link','tool','tabs','step','mode','dark','lite','beta','test','demo','live','auto','sync','lock','user','role','name','mail','chat','feed','news','blog','vote','poll','quiz','game','play','time','date','hour','week','year','term','rule','plan','goal','task','work','flow','pipe','hook','slot','node','edge','root','leaf','flag','type','kind','sort','rank','rate','stat','cost','cost','bill','cart','deal','loan','rent','sale','gain','loss','risk','rate','high','peak','base','core','deep','wide','full','half','thin','flat','hard','soft','fast','slow','long','tall','rich','pure','true','real','fake','null','void','skip','exit','fail','warn','deny','pass','miss','read','send','post','push','pull','swap','join','bind','emit','init','load','dump','ping','poll','seek','scan','trim','wipe','cast','pack','wrap','link','plug','hook','wire','turn','flip','spin','tilt','roll','snap'];
      if (uiWords.includes(text.toLowerCase())) return false;
    }
    return true;
  }

  /**
   * Strict person-name plausibility check — rejects common English phrases,
   * sentence fragments, and anything that doesn't resemble a real human name.
   * This is the FINAL GATEKEEPER before any name is written into speakerNameMap.
   *
   * isValidName() filters UI/platform junk.
   * isPlausiblePersonName() filters LLM hallucinations and transcript fragments.
   */
  function isPlausiblePersonName(text) {
    if (!text || typeof text !== 'string') return false;
    const t = text.trim();
    if (t.length < 2 || t.length > 40) return false;

    // Must pass basic validation first
    if (!isValidName(t)) return false;

    // ── Reject common English words/phrases that LLMs hallucinate as names ──
    // This is the core fix for "Not Only", "Let Me", "Thank You", etc.
    const phraseBanList = [
      // Two-word phrases frequently hallucinated
      'not only', 'let me', 'thank you', 'can you', 'just give', 'give me',
      'welcome to', 'i am', 'i will', 'we are', 'we will', 'you are',
      'it is', 'do not', 'can not', 'will not', 'how are', 'what is',
      'who is', 'that is', 'there is', 'here is', 'this is',
      'come on', 'go ahead', 'hold on', 'hang on', 'look at',
      'sit down', 'stand up', 'move on', 'check out', 'find out',
      'set up', 'pick up', 'put down', 'take off', 'come in',
      'get out', 'go on', 'so that', 'as well', 'in fact',
      'of course', 'at least', 'no one', 'any one', 'some one',
      'each other', 'right now', 'just now', 'by the', 'for the',
      'all right', 'good morning', 'good afternoon', 'good evening',
      'see you', 'talk to', 'nice to', 'want to', 'need to',
      'have to', 'going to', 'try to', 'able to', 'used to',
      'more than', 'less than', 'such as', 'due to', 'up to',
      'out of', 'kind of', 'sort of', 'lot of', 'part of',
      'end of', 'one of', 'some of', 'most of', 'all of',
      'next step', 'action item', 'follow up', 'looking forward',
      'sounds good', 'makes sense', 'no problem', 'for sure',
      'got it', 'i see', 'oh well', 'too bad', 'by the way',
      'on the', 'in the', 'at the', 'to the', 'and the',
      'but the', 'or the', 'with the', 'from the', 'about the',
      // Single common words that slip through isValidName
      'actually', 'basically', 'certainly', 'definitely', 'exactly',
      'honestly', 'obviously', 'probably', 'really', 'seriously',
      'absolutely', 'currently', 'generally', 'literally', 'naturally',
      'normally', 'actually', 'already', 'always', 'another',
      'because', 'before', 'between', 'business', 'company',
      'different', 'during', 'enough', 'especially', 'everything',
      'however', 'important', 'information', 'interest', 'morning',
      'nothing', 'number', 'without', 'yesterday', 'together',
      'welcome', 'screen', 'sharing', 'presentation', 'everyone',
      'meeting', 'today', 'tomorrow', 'please', 'thanks',
      'sorry', 'minutes', 'seconds', 'question', 'answer',
      'correct', 'understand', 'perfect', 'wonderful', 'fantastic',
      'amazing', 'awesome', 'excellent', 'regarding', 'concerning',
      'basically', 'alright', 'okay',
    ];
    if (phraseBanList.includes(t.toLowerCase())) return false;

    // ── Reject if it starts with common non-name words ──
    const badStarts = /^(the|a|an|is|am|are|was|were|be|been|being|have|has|had|do|does|did|will|would|shall|should|may|might|can|could|must|not|no|yes|but|and|or|if|so|for|nor|yet|at|by|in|on|to|up|of|it|its|my|me|we|us|our|he|she|his|her|they|them|their|this|that|what|which|who|whom|how|when|where|why|all|both|each|every|few|more|most|other|some|such|than|too|very|just|only|also|then|now|here|there|still|already|well|quite|rather|almost|even|much|many|really|been|never|after|before|during|while|about|above|below|between|into|through|until|upon|with|from|over|under|again|further|else|instead|whether|though|although|because|since|unless|like|near|next|once|since|thus|per|via|hence|therefore|moreover|furthermore|however|nevertheless|meanwhile|otherwise|instead|regardless|notwithstanding)\b/i;
    if (badStarts.test(t)) return false;

    // ── Must contain at least one word that starts with an uppercase letter ──
    // Real names are capitalized: "Godwin", "Sarah Chen", "Ram"
    const words = t.split(/\s+/);
    const hasCapitalizedWord = words.some(w => /^[A-Z]/.test(w));
    if (!hasCapitalizedWord) return false;

    // ── Reject if ALL words are common English dictionary words ──
    // Names like "Godwin Xavier" have at least one proper noun.
    // Phrases like "Not Only" are ALL common dictionary words.
    const commonWords = new Set([
      'not', 'only', 'just', 'also', 'very', 'well', 'much', 'more', 'most',
      'all', 'any', 'some', 'each', 'every', 'both', 'few', 'many', 'such',
      'own', 'other', 'another', 'same', 'different', 'new', 'old', 'big',
      'small', 'long', 'short', 'high', 'low', 'good', 'bad', 'great',
      'little', 'large', 'first', 'last', 'next', 'right', 'left',
      'best', 'better', 'sure', 'true', 'real', 'full', 'free', 'clear',
      'let', 'get', 'got', 'set', 'put', 'run', 'say', 'said', 'tell',
      'told', 'ask', 'asked', 'give', 'gave', 'take', 'took', 'make',
      'made', 'come', 'came', 'keep', 'kept', 'find', 'found', 'know',
      'knew', 'think', 'thought', 'see', 'saw', 'look', 'looked',
      'want', 'need', 'use', 'used', 'try', 'tried', 'call', 'called',
      'work', 'worked', 'show', 'showed', 'help', 'helped', 'start',
      'move', 'live', 'play', 'turn', 'hold', 'bring', 'happen', 'write',
      'provide', 'stand', 'lose', 'pay', 'meet', 'include', 'continue',
      'learn', 'change', 'lead', 'close', 'feel', 'seem', 'leave', 'mean',
      'thank', 'please', 'sorry', 'yes', 'yeah', 'okay', 'yep', 'nope',
      'the', 'and', 'but', 'for', 'with', 'from', 'about', 'into',
      'over', 'after', 'before', 'between', 'under', 'above', 'below',
      'can', 'could', 'will', 'would', 'shall', 'should', 'may', 'might',
      'must', 'have', 'had', 'has', 'been', 'being', 'are', 'was', 'were',
      'going', 'done', 'doing', 'having', 'getting', 'making', 'taking',
      'coming', 'saying', 'looking', 'working', 'trying', 'using',
      'here', 'there', 'where', 'when', 'what', 'which', 'who', 'how',
      'why', 'this', 'that', 'these', 'those', 'then', 'than', 'enough',
      'never', 'always', 'often', 'still', 'again', 'back', 'away',
      'around', 'down', 'off', 'out', 'even', 'also', 'really', 'quite',
      'actually', 'basically', 'probably', 'definitely', 'certainly',
    ]);
    const allCommon = words.every(w => commonWords.has(w.toLowerCase()));
    if (allCommon && words.length <= 3) return false;

    // ── Reject if more than 3 words (names are typically 1-3 words) ──
    if (words.length > 3) return false;

    // ── Final: at least the first word should look like a proper noun ──
    // Proper nouns start with uppercase and are NOT all-caps (acronyms)
    const firstWord = words[0];
    if (!/^[A-Z][a-z]/.test(firstWord) && !/^[A-Z]{2,}$/.test(firstWord)) {
      // First word doesn't start with capital letter followed by lowercase
      // Exception: allow single-char initials like "S" or acronyms like "DJ"
      if (firstWord.length > 1) return false;
    }

    return true;
  }

  /** Scrape participant names from meeting platform UI — broad selector coverage */
  function scrapeParticipantNames() {
    const names = [];
    const host = location.hostname;

    // Helper: push unique valid names
    const addName = (el) => {
      const text = (el.textContent || el.getAttribute('data-participant-name') || '').trim();
      // Remove role tags like "(Host)", "(Guest)", "(You)"
      const cleaned = text.replace(/\s*\((Host|Guest|You|Organizer|Co-host|Presenter)\)/gi, '').trim();
      if (isValidName(cleaned) && !names.includes(cleaned)) {
        // Skip elements that are inside headers, toolbars, navigation, or branding areas
        const ancestor = el.closest(
          'header, nav, [class*="toolbar"], [class*="header"], [class*="brand"], ' +
          '[class*="logo"], [class*="title-bar"], [class*="meeting-title"], ' +
          '[class*="app-name"], [class*="product-name"], [class*="nav-bar"], ' +
          '[class*="footer"], [class*="banner"], [role="banner"], [role="navigation"], ' +
          '[class*="menu-bar"], [class*="topbar"], [class*="top-bar"]'
        );
        if (ancestor) return; // skip — this is UI chrome, not a participant name
        names.push(cleaned);
      }
    };

    // ── Zoho Meeting — broad selector coverage ───────────────
    if (host.includes('zoho')) {
      document.querySelectorAll([
        // Participant panel
        '[class*="participant-name"]', '[class*="attendee-name"]',
        '[class*="userName"]', '[class*="user-name"]',
        '[data-participant-name]',
        '.participant-item .name', '.zmParticipant-name',
        '.participant-list-item .name-text',
        '.zm-participant .zm-name',
        // Video tile overlays
        '[class*="video-name"]', '[class*="tile-name"]',
        '.video-tile .name', '.zm-video-name',
        '[class*="videoName"]', '[class*="displayName"]',
        // Zoho's React components (data attributes) — only participant-specific ones
        '[data-participant-name]', '[data-displayname]',
        // Speaker active indicator
        '[class*="speaker"] [class*="name"]',
        '[class*="active-speaker"] [class*="name"]',
        // Chat sender names
        '.chat-sender-name', '[class*="senderName"]'
      ].join(',')).forEach(addName);

      // Also scrape data-* attributes (only participant-specific ones, NOT generic [data-name])
      document.querySelectorAll('[data-displayname], [data-participant-name]').forEach(el => {
        const val = el.getAttribute('data-displayname') || el.getAttribute('data-participant-name') || '';
        const cleaned = val.trim().replace(/\s*\((Host|Guest|You|Organizer)\)/gi, '').trim();
        if (isValidName(cleaned) && !names.includes(cleaned)) names.push(cleaned);
      });
    }

    // ── Zoom Web — broad selector coverage ───────────────────
    if (host.includes('zoom.us')) {
      document.querySelectorAll([
        '.participants-item__display-name', '.participant-item-name',
        '[class*="participant-name"]', '[class*="ParticipantName"]',
        '.video-avatar__avatar-name', '.gallery-video-container__name-label',
        '[class*="video-avatar"] [class*="name"]',
        '[class*="attendee-name"]', '[class*="display-name"]',
        // Zoom's newer web client
        '[class*="userName"]', '[class*="participantName"]',
        'span[class*="Name"]', '[data-testid*="participant"] span',
        // Video tile names
        '[class*="tile"] [class*="name"]',
        '[class*="gallery"] [class*="name"]'
      ].join(',')).forEach(addName);
    }

    // ── Microsoft Teams — broad selector coverage ────────────
    if (host.includes('teams.microsoft') || host.includes('teams.live') || host.includes('microsoft.com')) {
      document.querySelectorAll([
        '[data-tid="roster-participant-displayname"]',
        '[data-tid*="participant"] [class*="name"]',
        '[class*="participant-name"]', '[class*="roster-name"]',
        '.ts-calling-participant-name',
        '[class*="displayName"]', '[class*="DisplayName"]',
        // Teams video gallery
        '[class*="video-tile"] [class*="name"]',
        '[class*="calling-participant"] [class*="name"]',
        // Teams roster panel
        '[class*="roster"] span[class*="name"]',
        '[role="listitem"] span[title]',
        // New Teams (2024+) — React-based UI
        '[data-cid="roster-participant"] span',
        '[data-cid*="calling-participant"] [class*="name"]',
        '[class*="fui-StyledText"][class*="name"]',
        '[class*="ui-chat__message__author"]',
        // Teams profile cards / hover cards
        '[class*="persona"][class*="name"]',
        '[class*="ms-Persona-primaryText"]',
        // Video tile overlays (new Teams)
        '[class*="videoGalleryTile"] [class*="displayName"]',
        '[class*="stream-renderer"] [class*="name"]',
        '[class*="calling-stage"] [class*="name"]',
        '[data-tid="video-tile-name"]',
        // Compact roster
        '[class*="peopleListItem"] [class*="name"]',
        '[class*="roster-person"] [class*="name"]'
      ].join(',')).forEach(addName);

      // Teams stores names in title/aria-label/data-* attributes extensively
      document.querySelectorAll('[role="listitem"][title], [aria-label*="participant"], [data-tid*="roster"] [title], [class*="avatar"][title], [class*="persona"][title]').forEach(el => {
        const val = (el.getAttribute('title') || el.getAttribute('aria-label') || '').trim();
        const cleaned = val.replace(/\s*\((Host|Guest|You|Organizer|Presenter)\)/gi, '').replace(/,.*$/, '').trim();
        if (isValidName(cleaned) && !names.includes(cleaned)) names.push(cleaned);
      });

      // Scrape from data attributes (new Teams) — only participant-specific ones
      document.querySelectorAll('[data-username], [data-displayname]').forEach(el => {
        const val = el.getAttribute('data-username') || el.getAttribute('data-displayname') || '';
        const cleaned = val.trim().replace(/\s*\((Host|Guest|You|Organizer)\)/gi, '').trim();
        if (isValidName(cleaned) && !names.includes(cleaned)) names.push(cleaned);
      });

      // Try to get names from the meeting header / info bar
      document.querySelectorAll('[class*="meeting-info"] [class*="name"], [class*="callMonitor"] [class*="name"]').forEach(addName);
    }

    // ── Google Meet — broad selector coverage ──────────────────
    if (host.includes('meet.google.com')) {
      document.querySelectorAll([
        // Participant panel names
        '[data-participant-id] [class*="ZjFb7c"]',     // Main name element
        '[data-participant-id] [class*="cS7aqe"]',     // Alternate name class
        '[data-participant-id] span[jsname]',
        // People panel / sidebar
        '[class*="participant"] [class*="name"]',
        '[role="listitem"] [class*="name"]',
        '[data-self-name]',
        // Video tile name overlays
        '[class*="KV1GEc"]',                            // Name on video tile
        '[class*="XEazBc"]',                            // Another tile name variant
        '[class*="display-name"]',
        '[class*="zWGUib"]',                             // Name label class
        // Bottom bar / self name
        '[class*="R3Gmyc"]',                             // Self-view name
        // Chat messages sender names
        '[class*="sender"]', '[class*="YTbUzc"]',
        // Newer Google Meet (2024+)
        '[data-requested-participant-id] [class*="name"]',
        '[class*="gV3Svc"]', '[class*="NkJEBe"]'
      ].join(',')).forEach(addName);

      // Google Meet uses data-self-name for the local user
      const selfNameEl = document.querySelector('[data-self-name]');
      if (selfNameEl) {
        const selfName = selfNameEl.getAttribute('data-self-name') || '';
        const cleaned = selfName.trim();
        if (isValidName(cleaned) && !names.includes(cleaned)) names.push(cleaned);
      }

      // Scrape aria-labels on participant tiles
      document.querySelectorAll('[data-participant-id]').forEach(el => {
        const label = el.getAttribute('aria-label') || '';
        // Google Meet format: "John Smith" or "John Smith (presentation)"
        const cleaned = label.replace(/\s*\(presentation\)/gi, '').replace(/\s*\(you\)/gi, '').trim();
        if (isValidName(cleaned) && !names.includes(cleaned)) names.push(cleaned);
      });
    }

    // ── Universal Fallback Scanner ──────────────────────────────
    // If platform-specific selectors found nothing, do a smart scan:
    // Look for visible text elements that appear to be person names —
    // short text (2-4 words), near video/avatar elements, not inside
    // main content areas.
    if (names.length === 0) {
      console.log('[Zappy] Platform selectors found 0 names, running universal scanner…');

      /** Check if an element is inside UI chrome (headers, nav, toolbars, branding) */
      const isInsideUIChrome = (el) => {
        return !!el.closest(
          'header, nav, [class*="toolbar"], [class*="header"], [class*="brand"], ' +
          '[class*="logo"], [class*="title-bar"], [class*="meeting-title"], ' +
          '[class*="app-name"], [class*="product-name"], [class*="nav-bar"], ' +
          '[class*="footer"], [class*="banner"], [role="banner"], [role="navigation"], ' +
          '[class*="menu-bar"], [class*="topbar"], [class*="top-bar"], ' +
          '[class*="status-bar"], [class*="control-bar"], [class*="action-bar"]'
        );
      };

      // Strategy 1: aria-label / title attributes on interactive elements
      // Meeting platforms often put participant names in these attributes
      document.querySelectorAll('[aria-label], [title]').forEach(el => {
        if (isInsideUIChrome(el)) return;
        // Only check small elements (buttons, spans, divs) not large containers
        const rect = el.getBoundingClientRect();
        if (rect.width > 600 || rect.height > 400) return; // skip large containers
        if (rect.width === 0 || rect.height === 0) return; // skip hidden elements

        const attrs = [
          el.getAttribute('aria-label') || '',
          el.getAttribute('title') || ''
        ];
        for (const val of attrs) {
          if (!val || val.length < 3 || val.length > 60) continue;
          // Remove common suffixes
          const cleaned = val
            .replace(/\s*\((Host|Guest|You|Organizer|Co-host|Presenter|presentation|Muted|Unmuted|Speaking)\)/gi, '')
            .replace(/\s*-\s*(Muted|Unmuted|Speaking|Audio off|Video off)$/gi, '')
            .trim();
          // Must look like a name: 1-4 words, starts with uppercase
          const words = cleaned.split(/\s+/);
          if (words.length >= 1 && words.length <= 4 && /^[A-Z]/.test(cleaned)) {
            if (isValidName(cleaned) && !names.includes(cleaned)) {
              names.push(cleaned);
            }
          }
        }
      });

      // Strategy 2: Small visible text elements that look like name labels
      // Video tiles typically have a small overlay with the person's name
      document.querySelectorAll('span, div, p').forEach(el => {
        if (isInsideUIChrome(el)) return;
        // Must be visible and small (name labels are compact)
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) return;
        if (rect.width > 300 || rect.height > 40) return;

        // Must be a leaf text node (no large child elements)
        if (el.children.length > 2) return;

        const text = el.textContent?.trim() || '';
        if (!text || text.length < 3 || text.length > 40) return;

        // Must look like a name: 1-3 words, first word capitalized, no special chars
        const words = text.split(/\s+/);
        if (words.length < 1 || words.length > 3) return;
        if (!/^[A-Z][a-z]/.test(words[0])) return;
        // Should not contain numbers, special chars, or be a sentence
        if (/[0-9:;!?<>{}[\]()@#$%^&*=+|\\\/]/.test(text)) return;

        // Check if this element has styling typical of name overlays:
        // small font, positioned absolutely or relative to a video element
        const style = window.getComputedStyle(el);
        const fontSize = parseFloat(style.fontSize);
        if (fontSize > 20) return; // too big — probably not a name label

        if (isValidName(text) && !names.includes(text)) {
          names.push(text);
        }
      });

      if (names.length > 0) {
        console.log('[Zappy] Universal scanner found names:', names);
      }
    }

    if (names.length > 0 && JSON.stringify(names) !== JSON.stringify(participantNames)) {
      participantNames = names;
      console.log('[Zappy] Scraped participant names:', names);
    }
    return names;
  }

  /** Set up a MutationObserver to detect participant list changes in real-time */
  function startParticipantObserver() {
    if (_participantObserver) return; // already active

    _participantObserver = new MutationObserver(() => {
      if (state.isRecording) scrapeParticipantNames();
    });

    // Observe the whole body for subtree changes — meeting platforms dynamically
    // inject participant panels, video tiles, etc.
    _participantObserver.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true
    });

    console.log('[Zappy AI Scribe] Participant observer started');
  }

  function stopParticipantObserver() {
    if (_participantObserver) {
      _participantObserver.disconnect();
      _participantObserver = null;
    }
  }

  /** Try to detect speaker name from introduction phrases.
   *  HARDENED: All extracted names must pass isPlausiblePersonName() to prevent
   *  garbage phrases like "Not Only" from being accepted as speaker names. */
  function detectNameFromIntro(text) {
    const introPatterns = [
      // "Hi, I'm John" / "Hello, my name is Sarah Chen"
      /(?:^|\.\s+)(?:hi|hey|hello|good morning|good afternoon|good evening),?\s+(?:I'm|I am|my name is)\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)/,
      // "This is John from..." / "It's Sarah at..."
      /(?:^|\.\s+)(?:this is|it's|it is)\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)\s+(?:from|at|with)/,
      // "John here" / "Sarah speaking" — ONLY if the word is capitalized
      /(?:^|\.\s+)([A-Z][a-z]{2,15})\s+(?:here|speaking)\b/
    ];
    for (const p of introPatterns) {
      const m = text.match(p);
      if (m && m[1]) {
        const name = m[1].trim();
        // CRITICAL: Must pass the strict person-name validator
        const formatted = name.split(' ').map(w => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()).join(' ');
        if (isPlausiblePersonName(formatted)) {
          return formatted;
        }
      }
    }
    return null;
  }

  /**
   * Derive the correct speakerNameMap key for a "Speaker N" label.
   * In dual-stream mode, "Speaker 1" corresponds to key 'r0'.
   * In mono mode, "Speaker 1" corresponds to key '0'.
   */
  function _speakerLabelToKey(label) {
    const numMatch = label.match(/^Speaker (\d+)$/i);
    if (!numMatch) return null;
    const n = parseInt(numMatch[1]) - 1;
    // Detect dual-stream mode by checking for 'r'-prefixed keys in profiles
    // or the 'me' key in the name map (both only exist in dual-stream mode)
    const hasDualStreamKeys =
      Object.keys(speakerWordProfile).some(k => k.startsWith('r')) ||
      speakerNameMap['me'] !== undefined;
    return hasDualStreamKeys ? `r${n}` : String(n);
  }

  // ── Speaker consistency tracking ─────────────────────────────────────────────
  // Deepgram's diarization on the tab-audio stream is acoustic; it can
  // flip speaker IDs between utterances even for the same person. This
  // tracker groups utterances that are temporally close (<2 s gap) and
  // share similar content length into the same speaker, preventing false
  // speaker transitions.
  const _speakerConsistency = {
    lastKey: null,       // last raw speaker key (e.g. 'r0')
    lastTime: 0,         // Date.now() of last utterance
    lastWordCount: 0,    // word count of last utterance
    stickyWindow: 1200,  // ms: tightened from 2000ms to reduce false merges
  };

  /**
   * Resolve a speaker ID to a display name.
   *
   * Speaker ID can be:
   *   - 'me'           — local user (Deepgram dual-stream mode, mic client)
   *   - 'r0', 'r1', …  — remote participant N (dual-stream tab client, diarized)
   *   - 0, 1, 2, …     — single-channel diarized speaker (legacy mono mode)
   */
  function resolveSpeakerName(speakerId, text) {
    const key = String(speakerId);

    // Track speaker word profiles for voice fingerprinting
    if (!speakerWordProfile[key]) {
      speakerWordProfile[key] = { totalSegments: 0, avgWordCount: 0, firstSeen: Date.now(), lastSeen: Date.now(), sampleTexts: [] };
    }
    const profile = speakerWordProfile[key];
    profile.totalSegments++;
    profile.lastSeen = Date.now();
    if (text && profile.sampleTexts.length < 5) {
      profile.sampleTexts.push(text.substring(0, 100));
    }
    const wordCount = (text || '').split(/\s+/).filter(w => w).length;
    profile.avgWordCount = Math.round(((profile.avgWordCount * (profile.totalSegments - 1)) + wordCount) / profile.totalSegments);

    // ── 'me' → local user (dual-stream mode, dedicated mic client) ──────
    // This is GUARANTEED to be the local user — there's no acoustic guesswork.
    if (key === 'me') {
      if (speakerNameMap['me']) return speakerNameMap['me'];
      const localName = (state.userDisplayName && state.userDisplayName.trim()) || 'You';
      speakerNameMap['me'] = localName;
      return localName;
    }

    // ── Speaker consistency: prevent rapid ID flipping ──────────────────
    // If Deepgram says this is a DIFFERENT remote speaker but we're within
    // the sticky window and the previous speaker was also remote, keep the
    // previous speaker. This counteracts diarization instability for short
    // utterances ("yeah", "okay", "right") that Deepgram mis-attributes.
    let effectiveKey = key;
    if (key.startsWith('r') && _speakerConsistency.lastKey && _speakerConsistency.lastKey.startsWith('r')) {
      const gap = Date.now() - _speakerConsistency.lastTime;
      if (gap < _speakerConsistency.stickyWindow && key !== _speakerConsistency.lastKey) {
        // Short utterances (1-2 words) during rapid exchanges are most likely
        // from the same speaker — Deepgram just mis-tagged them.
        if (wordCount <= 2) {
          console.log(`[Zappy] Speaker consistency: kept ${_speakerConsistency.lastKey} instead of flipping to ${key} (${wordCount} words, ${gap}ms gap)`);
          effectiveKey = _speakerConsistency.lastKey;
        }
      }
    }
    // Update tracker
    _speakerConsistency.lastKey = effectiveKey;
    _speakerConsistency.lastTime = Date.now();
    _speakerConsistency.lastWordCount = wordCount;

    // Already mapped (by OpenAI, manual rename, or user Apply)?
    if (speakerNameMap[effectiveKey]) return speakerNameMap[effectiveKey];

    // Try detecting name from self-introduction in this utterance
    // HARDENED: detectNameFromIntro already uses isPlausiblePersonName internally,
    // but we double-check here as an extra safety layer.
    const introName = detectNameFromIntro(text || '');
    if (introName && isPlausiblePersonName(introName)) {
      speakerNameMap[effectiveKey] = introName;
      console.log(`[Zappy] Detected Speaker ${speakerId} → ${introName} (from intro)`);
      return introName;
    }

    // ── Generic label fallback ─────────────────────────────────────────
    // 'r0' → "Speaker 1", 'r1' → "Speaker 2", … (dual-stream remote)
    //  0   → "Speaker 1",  1   → "Speaker 2", … (mono mode)
    if (effectiveKey.startsWith('r')) {
      const n = parseInt(effectiveKey.slice(1), 10);
      return `Speaker ${isNaN(n) ? 1 : n + 1}`;
    }
    return `Speaker ${(parseInt(effectiveKey, 10) || 0) + 1}`;
  }

  /**
   * Programmatically rename a speaker — updates all existing transcript entries
   * and speakerNameMap.  Used by OpenAI speaker identification.
   */
  function renameSpeakerBulk(oldName, newName) {
    if (!newName || !newName.trim()) return;
    const trimmed = newName.trim();

    for (const [key, val] of Object.entries(speakerNameMap)) {
      if (val === oldName) speakerNameMap[key] = trimmed;
    }

    let count = 0;
    state.transcriptEntries.forEach(e => {
      if (e.speaker === oldName) { e.speaker = trimmed; count++; }
    });

    if (state.speakerStats[oldName]) {
      state.speakerStats[trimmed] = state.speakerStats[oldName];
      delete state.speakerStats[oldName];
    }
    console.log(`[Zappy AI Scribe] Renamed "${oldName}" → "${trimmed}" (${count} entries)`);
  }

  // ── OpenAI-Based Speaker Identification ─────────────────────────────────────
  let _speakerIdInterval = null;
  let _speakerIdTimeout = null;
  let _speakerIdRunning = false;
  let _lastSpeakerIdEntryCount = 0;

  /**
   * Apply identified names (shared by both auto and manual paths).
   * Returns number of renamed transcript entries.
   */
  function _applySpeakerNames(nameMap) {
    let renamed = 0;
    for (const [oldLabel, newName] of Object.entries(nameMap)) {
      if (!newName || typeof newName !== 'string' || newName.trim().length < 2) continue;
      const trimmed = newName.trim();

      // ── CRITICAL VALIDATION: reject garbage names from LLM ──────────
      // This is the PRIMARY fix for "Not Only" and similar hallucinations.
      // The LLM sometimes returns common English phrases as speaker names.
      // isPlausiblePersonName() rejects anything that doesn't look like a
      // real human name (proper noun, not a common phrase, etc.).
      if (!isPlausiblePersonName(trimmed)) {
        console.warn(`[Zappy] REJECTED LLM speaker name "${trimmed}" for "${oldLabel}" — failed person-name validation`);
        continue;
      }

      // If we have a participant list, cross-check: the identified name should
      // be a fuzzy match to at least one known participant.
      if (participantNames.length > 0) {
        const lowerTrimmed = trimmed.toLowerCase();
        const matchesParticipant = participantNames.some(pn => {
          const lowerPn = pn.toLowerCase();
          return lowerPn === lowerTrimmed ||
                 lowerPn.includes(lowerTrimmed) ||
                 lowerTrimmed.includes(lowerPn) ||
                 // Match first name: "Godwin" matches "Godwin Xavier S"
                 lowerPn.split(/\s+/)[0] === lowerTrimmed.split(/\s+/)[0];
        });
        if (!matchesParticipant) {
          console.warn(`[Zappy] REJECTED LLM speaker name "${trimmed}" — not found in participant list: [${participantNames.join(', ')}]`);
          continue;
        }
      }

      // Use _speakerLabelToKey to get the correct key ('rN' in dual-stream, 'N' in mono)
      const key = _speakerLabelToKey(oldLabel);
      if (key !== null) speakerNameMap[key] = trimmed;
      
      // Update transcript entries
      state.transcriptEntries.forEach(e => {
        if (e.speaker === oldLabel) { e.speaker = trimmed; renamed++; }
      });
      
      // Update live action items
      state.liveActionItems.forEach(item => {
        if (item.speaker === oldLabel) item.speaker = trimmed;
      });

      console.log(`[Zappy] Renamed: "${oldLabel}" → "${trimmed}" (key: ${key})`);
    }

    if (renamed > 0) {
      recalculateSpeakerStats();
      renderSpeakerParticipation();
      updateLiveActionDisplay();
    }
    return renamed;
  }

  /**
   * Automatic speaker identification — runs periodically during recording.
   * Uses OpenAI via background SW, with DOM-name force-assign as fallback.
   */
  async function identifySpeakersWithAI() {
    if (_speakerIdRunning) return;
    if (state.transcriptEntries.length < 2) return;
    if (state.transcriptEntries.length === _lastSpeakerIdEntryCount) return;

    const unresolvedArr = [];
    state.transcriptEntries.forEach(e => {
      if (/^Speaker \d+$/i.test(e.speaker) && !unresolvedArr.includes(e.speaker))
        unresolvedArr.push(e.speaker);
    });
    if (unresolvedArr.length === 0) return;

    _speakerIdRunning = true;
    _lastSpeakerIdEntryCount = state.transcriptEntries.length;

    try {
      scrapeParticipantNames();
      console.log('[Zappy] Auto speaker ID:', { unresolved: unresolvedArr, domNames: participantNames });

      // ─── Fast path: DOM names available → try background OpenAI first ───
      // Send more transcript context and speaker profiles for better identification
      const entries = state.transcriptEntries.slice(-100);
      const transcript = entries.map(e => `[${e.timestamp}] ${e.speaker}: ${e.text}`).join('\n');

      // Build speaker profile hints
      let profileHints = '';
      const profiles = Object.entries(speakerWordProfile);
      if (profiles.length > 0) {
        profileHints = '\n\nSPEAKER ACTIVITY PROFILES:';
        for (const [id, p] of profiles) {
          const label = speakerNameMap[id] || `Speaker ${parseInt(id) + 1}`;
          profileHints += `\n- ${label}: ${p.totalSegments} segments spoken, avg ${p.avgWordCount} words/segment`;
          if (p.sampleTexts.length > 0) {
            profileHints += `\n  Sample: "${p.sampleTexts[0]}"`;
          }
        }
      }

      let nameMap = null;

      try {
        const result = await bgMsg({
          type: 'IDENTIFY_SPEAKERS',
          transcriptText: transcript,
          allSpeakers: [...new Set(state.transcriptEntries.map(e => e.speaker))],
          unresolvedSpeakers: unresolvedArr,
          participantNames: participantNames || [],
          speakerProfiles: profileHints
        });
        if (result?.success && result?.nameMap && Object.keys(result.nameMap).length > 0) {
          nameMap = result.nameMap;
        }
      } catch (e) { console.warn('[Zappy] BG route error:', e); }

      // ─── Fallback: if LLM returned nothing but DOM has names, force-assign ───
      // Only assign DOM names that look like actual person names (2+ words,
      // contain a capital letter pattern like "Firstname Lastname").
      // Single-word names or product/platform names are skipped.
      if ((!nameMap || Object.keys(nameMap).length === 0) && participantNames.length > 0) {
        // Re-validate scraped names with stricter person-name heuristics
        const validPersonNames = participantNames.filter(name => {
          // Must pass basic validation
          if (!isValidName(name)) return false;
          // Reject names that look like product/platform branding
          if (/zoho|zoom|teams|google|microsoft|webex|skype|slack|meeting|conference|webinar|recording|screen/i.test(name)) return false;
          // Prefer multi-word names (first + last) — single words are more likely UI noise
          // But allow single-word names if they look like a first name (3-15 chars, starts uppercase)
          const words = name.split(/\s+/);
          if (words.length === 1) {
            // Single word: only accept if it looks like a proper first name
            return /^[A-Z][a-z]{2,14}$/.test(name);
          }
          // Multi-word: first word must start uppercase
          return /^[A-Z]/.test(words[0]);
        });

        if (validPersonNames.length > 0) {
          console.log('[Zappy] Force-assigning validated DOM names to speakers:', validPersonNames);
          nameMap = {};

          // Sort unresolved speakers by their activity level (most active first)
          const sortedSpeakers = unresolvedArr.sort((a, b) => {
            const idA = String(parseInt(a.match(/\d+/)?.[0] || 0) - 1);
            const idB = String(parseInt(b.match(/\d+/)?.[0] || 0) - 1);
            const segA = speakerWordProfile[idA]?.totalSegments || 0;
            const segB = speakerWordProfile[idB]?.totalSegments || 0;
            return segB - segA; // Most active speaker first
          });

          // Only assign if we have a reasonable confidence
          // If there's only 1 unresolved speaker, assign the first valid DOM name
          // If multiple, only assign the first (most active) to avoid wrong assignments
          if (sortedSpeakers.length === 1 && validPersonNames.length >= 1) {
            nameMap[sortedSpeakers[0]] = validPersonNames[0];
          } else if (sortedSpeakers.length <= validPersonNames.length) {
            for (let i = 0; i < sortedSpeakers.length && i < validPersonNames.length; i++) {
              nameMap[sortedSpeakers[i]] = validPersonNames[i];
            }
          }
        }
      }

      if (nameMap && Object.keys(nameMap).length > 0) {
        const renamed = _applySpeakerNames(nameMap);
        if (renamed > 0) {
          renderTranscript();
          saveMeetingToHistory();
          setHint('🧠 Speaker names updated!');
        }
      }

    } catch (err) {
      console.warn('[Zappy] Auto speaker ID error:', err);
    } finally {
      _speakerIdRunning = false;
    }
  }

  /** Start periodic OpenAI speaker identification during recording */
  function startSpeakerIdentification() {
    stopSpeakerIdentification();
    // First run after 5 seconds (give time for first few utterances)
    _speakerIdTimeout = setTimeout(() => {
      identifySpeakersWithAI();
    }, 5000);
    // Then every 20 seconds while recording
    _speakerIdInterval = setInterval(() => {
      if (state.isRecording) identifySpeakersWithAI();
    }, 20000);
  }

  function stopSpeakerIdentification() {
    if (_speakerIdTimeout) { clearTimeout(_speakerIdTimeout); _speakerIdTimeout = null; }
    if (_speakerIdInterval) { clearInterval(_speakerIdInterval); _speakerIdInterval = null; }
    _speakerIdRunning = false;
    _lastSpeakerIdEntryCount = 0;
  }

  // Periodically re-scrape names from DOM (participants may join late)
  setInterval(() => {
    if (state.isRecording) scrapeParticipantNames();
  }, 10000);

  // ── Real-Time Intelligence Functions ───────────────────────────────────────────

  /** Detect action items in transcript text using stricter pattern matching.
   *  Only captures clear, substantive action items — not greetings or trivial statements. */
  function detectActionItems(text, speaker, timestamp) {
    // Skip very short utterances (greetings, small talk)
    if (!text || text.split(/\s+/).length < 8) return [];

    // Skip common non-actionable phrases
    const skipPatterns = [
      /^(hi|hey|hello|good morning|good afternoon|good evening|thanks|thank you|welcome|bye|goodbye)/i,
      /^(my name is|i'm|this is|nice to meet|how are you|can you hear me)/i,
      /^(let me share|let me present|as you can see|moving on)/i
    ];
    if (skipPatterns.some(p => p.test(text.trim()))) return [];

    // Only detect clear, specific action items with verbs + objects
    const actionPatterns = [
      // Explicit future commitments: "I will send the report by Friday"
      /\b(I'll|I will|we'll|we will)\s+(send|email|prepare|create|review|update|schedule|follow up|set up|complete|deliver|draft|share|submit|build|deploy|fix|implement|test|write|document)\s+(.{10,})/gi,
      // Explicit assignments: "need to finalize the budget"
      /\b(need to|have to|must|should)\s+(send|email|prepare|create|review|update|schedule|follow up|set up|complete|deliver|draft|share|submit|finalize|fix|implement|test|resolve|escalate|migrate|configure|integrate)\s+(.{8,})/gi,
      // Explicit keywords: "action item: ...", "next step: ..."
      /\b(action item|todo|next step|follow[- ]?up|deliverable)[:\s]+(.{10,})/gi,
      // Deadline mentions with specific tasks: "... by next Friday"
      /\b(send|prepare|complete|deliver|submit|review|update|finalize|schedule)\s+(.{8,}?)\s+by\s+(?:next\s+)?(?:week|month|monday|tuesday|wednesday|thursday|friday|tomorrow|eod|cob|end of day|end of week)/gi
    ];

    const items = [];
    const seen = new Set(); // deduplicate

    for (const pattern of actionPatterns) {
      const matches = text.matchAll(pattern);
      for (const match of matches) {
        // Get the most meaningful capture group
        const item = (match[3] || match[2] || match[1] || '').trim();
        if (item && item.length > 10 && item.length < 200 && !seen.has(item.toLowerCase())) {
          seen.add(item.toLowerCase());
          items.push({
            id: `act_${Date.now()}_${Math.random().toString(36).substr(2, 5)}`,
            text: item,
            speaker,
            timestamp,
            detected: true,
            completed: false
          });
        }
      }
    }
    return items;
  }

  /** Analyze sentiment of text using keyword scoring */
  function analyzeSentiment(text) {
    const positive = ['great', 'excellent', 'amazing', 'wonderful', 'fantastic', 'good', 'love', 'happy', 'excited', 'perfect', 'success', 'agree', 'yes', 'absolutely', 'definitely', 'sure', 'thanks', 'thank you', 'appreciate', 'glad', 'pleased', 'impressive'];
    const negative = ['bad', 'terrible', 'awful', 'horrible', 'hate', 'disappointed', 'frustrated', 'angry', 'upset', 'worried', 'concern', 'problem', 'issue', 'fail', 'failed', 'wrong', 'mistake', 'sorry', 'unfortunately', 'disagree', 'no', 'cannot', 'can\'t', 'won\'t', 'impossible'];
    
    const words = text.toLowerCase().split(/\s+/);
    let score = 0;
    
    for (const word of words) {
      if (positive.some(p => word.includes(p))) score += 1;
      if (negative.some(n => word.includes(n))) score -= 1;
    }
    
    // Normalize to -1 to 1 range
    const normalized = Math.max(-1, Math.min(1, score / Math.max(words.length / 5, 1)));
    
    if (normalized > 0.2) return { sentiment: 'positive', score: normalized };
    if (normalized < -0.2) return { sentiment: 'negative', score: normalized };
    return { sentiment: 'neutral', score: normalized };
  }

  /** Add a key moment bookmark */
  function addKeyMoment(note = '') {
    if (!state.isRecording) return;
    const moment = {
      id: `km_${Date.now()}`,
      timestamp: fmtTimestamp((Date.now() - state.startTime) / 1000),
      timestampMs: Date.now() - state.startTime,
      note: note || `Key moment at ${fmtTimestamp((Date.now() - state.startTime) / 1000)}`,
      transcriptIndex: state.transcriptEntries.length
    };
    state.keyMoments.push(moment);
    renderKeyMoments();
    saveMeetingToHistory();
    return moment;
  }

  /** Update speaker analytics */
  function updateSpeakerStats(speaker, text, duration = 0) {
    if (!state.speakerStats[speaker]) {
      state.speakerStats[speaker] = {
        talkTime: 0,
        wordCount: 0,
        segments: 0,
        avgWordsPerSegment: 0
      };
    }
    const stats = state.speakerStats[speaker];
    const wordCount = text.split(/\s+/).length;
    stats.wordCount += wordCount;
    stats.segments += 1;
    stats.talkTime += duration || (wordCount * 0.3); // Estimate ~0.3s per word
    stats.avgWordsPerSegment = Math.round(stats.wordCount / stats.segments);
    state.totalWords += wordCount;
  }

  /** Safely recalculate all speaker analytics cleanly from transcript */
  function recalculateSpeakerStats() {
    state.speakerStats = {};
    state.totalWords = 0;
    for (const e of state.transcriptEntries) {
      updateSpeakerStats(e.speaker, e.text);
    }
  }

  /** Global search across all meetings */
  async function globalSearch(query) {
    if (!query || query.length < 2) return [];
    
    const history = await loadMeetingHistory();
    const results = [];
    const queryLower = query.toLowerCase();
    
    for (const meeting of history) {
      const matches = [];
      
      // Search in transcript entries
      for (const entry of (meeting.transcriptEntries || [])) {
        if (entry.text.toLowerCase().includes(queryLower)) {
          matches.push({
            type: 'transcript',
            timestamp: entry.timestamp,
            speaker: entry.speaker,
            text: entry.text,
            context: getContext(entry.text, query)
          });
        }
      }
      
      // Search in summary
      if (meeting.meetingSummary?.summary?.toLowerCase().includes(queryLower)) {
        matches.push({
          type: 'summary',
          text: meeting.meetingSummary.summary,
          context: getContext(meeting.meetingSummary.summary, query)
        });
      }
      
      if (matches.length > 0) {
        results.push({
          meetingId: meeting.id,
          date: meeting.date,
          platform: meeting.platform,
          matches,
          matchCount: matches.length
        });
      }
    }
    
    return results.sort((a, b) => b.matchCount - a.matchCount);
  }

  /** Get context around search match */
  function getContext(text, query, contextLength = 50) {
    const idx = text.toLowerCase().indexOf(query.toLowerCase());
    if (idx === -1) return text.slice(0, 100);
    const start = Math.max(0, idx - contextLength);
    const end = Math.min(text.length, idx + query.length + contextLength);
    return (start > 0 ? '...' : '') + text.slice(start, end) + (end < text.length ? '...' : '');
  }

  // ── Panel HTML ───────────────────────────────────────────────────────────────
  function buildPanelHTML() {
    return `
<div id="ai-t-header">
  <div class="ai-t-title">
    <span>🎙️</span>
    <span>Zappy AI Scribe</span>
    <span id="ai-t-rec-dot" class="ai-t-rec-dot" style="display:none"></span>
  </div>
  <div class="ai-t-hbtns">
    <span id="ai-t-autostart-badge" class="ai-t-autostart-badge" style="display:none" title="Auto-start is ON">⚡ Auto</span>
    <button id="ai-t-settings-link" class="ai-t-hbtn" title="Open Settings">⚙️</button>
    <button id="ai-t-min"  class="ai-t-hbtn" title="Minimise">—</button>
    <button id="ai-t-close" class="ai-t-hbtn" title="Close">✕</button>
  </div>
</div>

<!-- ── Auto-start banner ─────────────────────────────── -->
<div id="ai-t-autostart-bar" class="ai-t-autostart-bar" style="display:none">
  <span class="ai-t-autostart-label">⚡ Auto-recording active — transcription will start automatically</span>
  <label class="ai-t-toggle-wrap" title="Toggle auto-start">
    <input type="checkbox" id="ai-t-autostart-toggle">
    <span class="ai-t-toggle-slider"></span>
  </label>
</div>

<div id="ai-t-body">

  <!-- ── Controls ─────────────────────────────────────── -->
  <div class="ai-t-controls">
    <button id="ai-t-start"   class="ai-t-btn ai-t-green">● Record</button>
    <button id="ai-t-pause"   class="ai-t-btn ai-t-amber" disabled>⏸ Pause</button>
    <button id="ai-t-stop"    class="ai-t-btn ai-t-red"   disabled>■ Stop</button>
    <button id="ai-t-analyze" class="ai-t-btn ai-t-purple" disabled>🤖 Analyze</button>
    <button id="ai-t-bookmark" class="ai-t-btn ai-t-blue" disabled title="Bookmark key moment (Ctrl+B)">🔖 Moment</button>
    <button id="ai-t-share"   class="ai-t-btn ai-t-teal"  disabled>📤 Share</button>
  </div>

  <!-- ── Live Intelligence Bar ─────────────────────────────── -->
  <div id="ai-t-intel-bar" style="display:none">
    <div class="ai-t-intel-row">
      <div class="ai-t-sentiment-indicator" id="ai-t-sentiment">
        <span class="ai-t-sentiment-dot"></span>
        <span id="ai-t-sentiment-label">Neutral</span>
      </div>
      <div class="ai-t-live-actions" id="ai-t-live-actions">
        <span class="ai-t-action-count">0 action items detected</span>
      </div>
      <div class="ai-t-key-moments-count" id="ai-t-km-count">
        <span>0 bookmarks</span>
      </div>
    </div>
  </div>

  <!-- ── Timer ────────────────────────────────────────── -->
  <div id="ai-t-timer" style="display:none">
    <span class="ai-t-dot-pulse"></span>
    <span id="ai-t-timer-val">00:00:00</span>
    <span id="ai-t-provider-badge"></span>
  </div>

  <!-- ── Error ────────────────────────────────────────── -->
  <div id="ai-t-err" style="display:none"></div>

  <!-- ── Status hint ──────────────────────────────────── -->
  <div id="ai-t-hint" class="ai-t-hint">
    Click the <strong>🧩 extension icon</strong> in your Chrome toolbar or press <strong>● Record</strong> to begin.
  </div>

  <!-- ── Template Selector ─────────────────────────────── -->
  <div id="ai-t-template-bar" class="ai-t-template-bar">
    <span class="ai-t-template-lbl">Meeting Type:</span>
    <select id="ai-t-template-select" class="ai-t-template-select">
      <option value="">General Meeting</option>
      <option value="sales">💼 Sales Call</option>
      <option value="standup">🚀 Daily Standup</option>
      <option value="retrospective">🔄 Retrospective</option>
      <option value="interview">👤 Interview</option>
      <option value="planning">📅 Sprint Planning</option>
      <option value="client">🤝 Client Meeting</option>
    </select>
  </div>

  <!-- ── Global Search Bar ─────────────────────────────── -->
  <div id="ai-t-search-bar" class="ai-t-search-bar">
    <input type="text" id="ai-t-search-input" placeholder="🔍 Search all meetings..." class="ai-t-search-input">
    <button id="ai-t-search-btn" class="ai-t-search-btn">Search</button>
  </div>

  <!-- ── Tabs ─────────────────────────────────────────── -->
  <div class="ai-t-tabs" id="ai-t-tabs">
    <button class="ai-t-tab active" data-tab="transcript">📝 Transcript</button>
    <button class="ai-t-tab"        data-tab="intelligence">🧠 Live Intel</button>
    <button class="ai-t-tab"        data-tab="summary">📋 Summary</button>
    <button class="ai-t-tab"        data-tab="requirements">⚙️ Requirements</button>
    <button class="ai-t-tab"        data-tab="blueprint">🏢 Zoho Blueprint</button>
    <button class="ai-t-tab"        data-tab="history">📚 History</button>
    <button class="ai-t-tab"        data-tab="search">🔍 Search</button>
    <button class="ai-t-tab"        data-tab="qa">💬 Q&amp;A</button>
  </div>

  <!-- ── Tab panels ───────────────────────────────────── -->
  <div class="ai-t-panels">

    <div id="ai-t-pane-transcript" class="ai-t-pane active">
      <div class="ai-t-names-bar">
        <input type="text" id="ai-t-names-input" placeholder="Enter participant names (comma-separated)..." class="ai-t-names-input">
        <button id="ai-t-names-apply" class="ai-t-names-btn">Apply</button>
        <button id="ai-t-id-speakers" class="ai-t-names-btn" style="background:#10b981;" title="Use AI to auto-identify speakers">🔍 ID Speakers</button>
      </div>
      <div id="ai-t-transcript-list">
        <div class="ai-t-empty">Start recording — live transcript will appear here.</div>
      </div>
    </div>

    <div id="ai-t-pane-intelligence" class="ai-t-pane">
      <div id="ai-t-intel-body">

        <!-- Speaker Participation -->
        <div class="ai-t-sec">
          <h3 class="ai-t-sec-title">👥 Speaker Participation</h3>
          <div id="ai-t-speaker-participation">
            <div class="ai-t-empty">Speaker stats will appear once recording starts.</div>
          </div>
        </div>

        <!-- Sentiment Timeline (redesigned) -->
        <div class="ai-t-sec">
          <h3 class="ai-t-sec-title">
            😊 Sentiment
            <span id="ai-t-sentiment-current" class="ai-t-sentiment-badge neutral">Neutral</span>
          </h3>
          <div id="ai-t-sentiment-timeline" class="ai-t-sentiment-chart-v2">
            <div class="ai-t-empty">Sentiment will be tracked during recording.</div>
          </div>
          <div id="ai-t-sentiment-legend" class="ai-t-sentiment-legend" style="display:none">
            <span class="ai-t-legend-item"><span class="ai-t-legend-dot positive"></span> Positive</span>
            <span class="ai-t-legend-item"><span class="ai-t-legend-dot neutral"></span> Neutral</span>
            <span class="ai-t-legend-item"><span class="ai-t-legend-dot negative"></span> Negative</span>
          </div>
          <div id="ai-t-sentiment-summary" class="ai-t-sentiment-summary" style="display:none"></div>
        </div>

        <!-- Live Action Items -->
        <div class="ai-t-sec">
          <h3 class="ai-t-sec-title">
            ⚡ Action Items
            <span id="ai-t-action-count-badge" class="ai-t-count-badge">0</span>
          </h3>
          <div id="ai-t-live-action-list" class="ai-t-live-list">
            <div class="ai-t-empty">Action items will be detected automatically during recording.</div>
          </div>
        </div>

        <!-- Key Topics -->
        <div class="ai-t-sec">
          <h3 class="ai-t-sec-title">💬 Key Topics</h3>
          <div id="ai-t-key-topics" class="ai-t-topics-cloud">
            <div class="ai-t-empty">Topics will be extracted during recording.</div>
          </div>
        </div>

        <!-- Key Moments -->
        <div class="ai-t-sec">
          <h3 class="ai-t-sec-title">
            🔖 Key Moments
            <span id="ai-t-km-count-badge" class="ai-t-count-badge">0</span>
          </h3>
          <div id="ai-t-key-moments-list">
            <div class="ai-t-empty">Press <strong>🔖 Moment</strong> or <strong>Ctrl+B</strong> to bookmark important moments.</div>
          </div>
        </div>

      </div>
    </div>

    <div id="ai-t-pane-summary" class="ai-t-pane">
      <div id="ai-t-summary-body" class="ai-t-empty">
        Stop recording then click <strong>🤖 Analyze</strong> to generate the meeting summary.
      </div>
      <div id="ai-t-followup-bar" class="ai-t-followup-bar" style="display:none">
        <button id="ai-t-followup-btn" class="ai-t-btn ai-t-purple">✉️ Draft Follow-Up Email</button>
        <div id="ai-t-followup-body" class="ai-t-followup-body" style="display:none"></div>
      </div>
    </div>

    <div id="ai-t-pane-requirements" class="ai-t-pane">
      <div id="ai-t-req-body" class="ai-t-empty">
        Requirements will be extracted automatically after analysis.
      </div>
    </div>

    <div id="ai-t-pane-blueprint" class="ai-t-pane">
      <div id="ai-t-bp-body" class="ai-t-empty">
        Zoho implementation blueprint will be generated after analysis.
      </div>
    </div>

    <div id="ai-t-pane-history" class="ai-t-pane">
      <div id="ai-t-history-body" class="ai-t-empty">
        <div class="ai-t-history-header">
          <h3>📚 Meeting History</h3>
          <span id="ai-t-history-count"></span>
        </div>
        <div id="ai-t-history-toolbar" class="ai-t-history-toolbar" style="display:none;">
          <label class="ai-t-history-select-all"><input type="checkbox" id="ai-t-history-select-all"> Select All</label>
          <button id="ai-t-history-delete-selected" class="ai-t-history-bulk-btn" disabled>🗑️ Delete Selected</button>
          <button id="ai-t-history-clear-all" class="ai-t-history-bulk-btn ai-t-history-clear-btn">🗑️ Clear All</button>
        </div>
        <div id="ai-t-history-list">
          <div class="ai-t-history-empty">No previous meetings found. Start recording to create your first meeting transcript.</div>
        </div>
      </div>
    </div>

    <div id="ai-t-pane-search" class="ai-t-pane">
      <div id="ai-t-search-body">
        <div class="ai-t-sec">
          <h3>🔍 Global Search Results</h3>
          <div id="ai-t-search-results">
            <div class="ai-t-empty">Enter a search query above to search across all meetings.</div>
          </div>
        </div>
      </div>
    </div>

    <div id="ai-t-pane-qa" class="ai-t-pane">
      <div id="ai-t-qa-body">
        <div class="ai-t-sec">
          <h3>💬 Ask About This Meeting</h3>
          <p class="ai-t-qa-desc">Ask AI anything about your transcript — decisions, action items, what was agreed, who said what.</p>
        </div>
        <div class="ai-t-qa-input-row">
          <input type="text" id="ai-t-qa-input" placeholder="e.g. What were the main decisions?" class="ai-t-qa-input">
          <button id="ai-t-qa-send" class="ai-t-qa-btn">Ask</button>
        </div>
        <div id="ai-t-qa-suggestions" class="ai-t-qa-suggestions">
          <span class="ai-t-qa-chip" data-q="What were the key decisions made?">Key decisions</span>
          <span class="ai-t-qa-chip" data-q="List all action items with owners">Action items</span>
          <span class="ai-t-qa-chip" data-q="What was agreed vs what is still open?">Agreed vs open</span>
          <span class="ai-t-qa-chip" data-q="Summarise in 3 bullet points">Quick summary</span>
        </div>
        <div id="ai-t-qa-history" class="ai-t-qa-history">
          <div class="ai-t-empty">Ask a question — OpenAI will answer based on your meeting transcript.</div>
        </div>
      </div>
    </div>

  </div>

  <!-- ── Share Modal (hidden by default) ──────────────── -->
  <div id="ai-t-share-modal" class="ai-t-share-modal" style="display:none">
    <div class="ai-t-share-box">
      <div class="ai-t-share-header">
        <span>📤 Share Meeting Summary</span>
        <button id="ai-t-share-close" class="ai-t-hbtn">✕</button>
      </div>
      <div class="ai-t-share-body">
        <div class="ai-t-share-row">
          <span class="ai-t-share-icon">📧</span>
          <div class="ai-t-share-info">
            <strong>Send by Email</strong>
            <p>Opens your email client with the full summary pre-filled</p>
          </div>
          <button id="ai-t-share-email" class="ai-t-share-btn">Send Email</button>
        </div>
        <div class="ai-t-share-row">
          <span class="ai-t-share-icon">💬</span>
          <div class="ai-t-share-info">
            <strong>Post to Slack</strong>
            <p>Sends summary to your configured Slack webhook</p>
          </div>
          <button id="ai-t-share-slack" class="ai-t-share-btn">Post to Slack</button>
        </div>
        <div class="ai-t-share-row">
          <span class="ai-t-share-icon">📋</span>
          <div class="ai-t-share-info">
            <strong>Copy to Clipboard</strong>
            <p>Copy the formatted summary text</p>
          </div>
          <button id="ai-t-share-copy" class="ai-t-share-btn">Copy</button>
        </div>
        <div id="ai-t-share-status" class="ai-t-share-status"></div>
      </div>
    </div>
  </div>

  <!-- ── Real-Time AI Assistant (visible during recording) ── -->
  <div id="ai-t-realtime-assist" class="ai-t-realtime-assist" style="display:none">
    <div class="ai-t-assist-header">
      <span>🤖 AI Assistant</span>
      <button id="ai-t-assist-toggle" class="ai-t-hbtn" title="Collapse">▾</button>
    </div>
    <div id="ai-t-assist-body" class="ai-t-assist-body">
      <div id="ai-t-assist-answer" class="ai-t-assist-answer">
        Click <strong>💡 Ask AI</strong> to get real-time help based on the conversation so far.
      </div>
      <div class="ai-t-assist-actions">
        <button id="ai-t-assist-ask" class="ai-t-btn ai-t-purple" title="Ask AI for help on what's being discussed">💡 Ask AI</button>
        <button id="ai-t-assist-answer-q" class="ai-t-btn ai-t-blue" title="Get an answer to the last question asked in the meeting">❓ Answer Last Question</button>
      </div>
    </div>
  </div>

  <!-- ── Export bar ───────────────────────────────────── -->
  <div class="ai-t-export-bar">
    <span class="ai-t-export-lbl">Export:</span>
    <button class="ai-t-exp-btn" data-fmt="txt"  disabled>TXT</button>
    <button class="ai-t-exp-btn" data-fmt="md"   disabled>Markdown</button>
    <button class="ai-t-exp-btn" data-fmt="json" disabled>JSON</button>
    <button class="ai-t-exp-btn" data-fmt="full" disabled>Full Report</button>
    <button class="ai-t-exp-btn" data-fmt="notion" disabled>Notion</button>
    <button class="ai-t-exp-btn" data-fmt="confluence" disabled>Confluence</button>
  </div>

</div>`;
  }

  // ── Panel CSS (injected inline so it's guaranteed to load) ───────────────────
  function injectPanelStyles() {
    if (document.getElementById('ai-t-styles')) return;
    const s = document.createElement('style');
    s.id = 'ai-t-styles';
    s.textContent = `
#ai-transcriber-panel{position:fixed;top:18px;right:18px;width:430px;height:88vh;
  background:#fff;border-radius:14px;box-shadow:0 8px 36px rgba(0,0,0,.22);
  z-index:2147483647;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;
  font-size:13px;color:#1a1a2e;display:flex;flex-direction:column;overflow:hidden;
  border:1px solid rgba(0,0,0,.08);}
#ai-t-header{display:flex;align-items:center;justify-content:space-between;
  padding:10px 14px;background:linear-gradient(135deg,#667eea,#764ba2);
  color:#fff;cursor:grab;user-select:none;border-radius:14px 14px 0 0;flex-shrink:0;}
.ai-t-title{display:flex;align-items:center;gap:8px;font-weight:700;font-size:14px;}
.ai-t-rec-dot{width:10px;height:10px;background:#ff4d4d;border-radius:50%;
  animation:ai-t-blink 1.1s infinite;}
@keyframes ai-t-blink{0%,100%{opacity:1}50%{opacity:.25}}
.ai-t-hbtns{display:flex;gap:4px;}
.ai-t-hbtn{background:rgba(255,255,255,.2);border:none;color:#fff;width:26px;height:26px;
  border-radius:6px;cursor:pointer;font-size:14px;display:flex;align-items:center;
  justify-content:center;transition:background .15s;}
.ai-t-hbtn:hover{background:rgba(255,255,255,.38);}
#ai-t-body{display:flex;flex-direction:column;overflow:hidden;flex:1;min-height:0;}
.ai-t-controls{display:flex;gap:6px;padding:10px 12px;border-bottom:1px solid #f0f0f5;flex-wrap:wrap;}
.ai-t-btn{padding:6px 12px;border:none;border-radius:7px;font-size:12px;font-weight:600;
  cursor:pointer;transition:all .15s;white-space:nowrap;}
.ai-t-btn:disabled{opacity:.38;cursor:not-allowed;}
.ai-t-green{background:#22c55e;color:#fff;} .ai-t-green:hover:not(:disabled){background:#16a34a;}
.ai-t-amber{background:#f59e0b;color:#fff;} .ai-t-amber:hover:not(:disabled){background:#d97706;}
.ai-t-red{background:#ef4444;color:#fff;}   .ai-t-red:hover:not(:disabled){background:#dc2626;}
.ai-t-purple{background:linear-gradient(135deg,#667eea,#764ba2);color:#fff;}
.ai-t-purple:hover:not(:disabled){filter:brightness(1.1);}
#ai-t-timer{display:flex;align-items:center;gap:8px;padding:6px 14px;
  background:#fef2f2;border-bottom:1px solid #fecaca;font-size:12px;font-weight:600;color:#dc2626;flex-shrink:0;}
.ai-t-dot-pulse{width:9px;height:9px;background:#ef4444;border-radius:50%;animation:ai-t-blink 1.1s infinite;}
#ai-t-provider-badge{margin-left:auto;font-size:11px;font-weight:500;color:#6b7280;
  background:#f3f4f6;padding:2px 8px;border-radius:10px;}
#ai-t-err{padding:7px 14px;background:#fef2f2;color:#dc2626;font-size:12px;
  border-bottom:1px solid #fecaca;flex-shrink:0;}
#ai-t-err.ai-t-action-required{background:#fffbeb;color:#92400e;border-bottom:1px solid #fde68a;
  padding:8px 14px;line-height:1.5;font-size:12px;}
.ai-t-hint{padding:6px 14px;font-size:12px;color:#6b7280;background:#f9fafb;
  border-bottom:1px solid #f0f0f5;flex-shrink:0;}
.ai-t-tabs{display:flex;border-bottom:2px solid #f0f0f5;padding:0 8px;
  overflow-x:auto;flex-shrink:0;}
.ai-t-tab{padding:8px 10px;border:none;background:none;font-size:12px;font-weight:500;
  color:#6b7280;cursor:pointer;white-space:nowrap;border-bottom:2px solid transparent;
  margin-bottom:-2px;transition:all .15s;}
.ai-t-tab:hover{color:#1a1a2e;} .ai-t-tab.active{color:#667eea;border-bottom-color:#667eea;}
.ai-t-panels{flex:1;overflow:hidden;min-height:0;}
.ai-t-pane{display:none;height:100%;overflow-y:scroll;padding:12px 14px;-webkit-overflow-scrolling:touch;}
.ai-t-pane.active{display:block;}
.ai-t-empty{color:#9ca3af;text-align:center;padding:36px 16px;font-style:italic;font-size:12px;}
/* Transcript entries */
#ai-t-transcript-list{display:flex;flex-direction:column;gap:5px;padding-bottom:40px;}
/* Participant names bar */
.ai-t-names-bar{display:flex;gap:6px;padding-bottom:10px;margin-bottom:8px;border-bottom:1px solid #f0f0f5;position:sticky;top:0;background:#fff;z-index:1;}
.ai-t-names-input{flex:1;padding:6px 10px;border:1px solid #d1d5db;border-radius:6px;font-size:12px;font-family:inherit;}
.ai-t-names-input:focus{outline:none;border-color:#667eea;box-shadow:0 0 0 2px rgba(102,126,234,.15);}
.ai-t-names-btn{padding:6px 12px;background:#667eea;color:#fff;border:none;border-radius:6px;font-size:11px;font-weight:600;cursor:pointer;white-space:nowrap;}
.ai-t-names-btn:hover{background:#5b67d6;}
.ai-t-entry{padding:6px 8px;border-radius:6px;background:#f8f9fa;line-height:1.5;}
.ai-t-entry{cursor:pointer;transition:background .15s,border-color .15s;border:2px solid transparent;}
.ai-t-entry:hover{background:#eef2ff;}
.ai-t-entry.ai-t-selected{background:#e0e7ff;border-color:#667eea;border-radius:8px;}
.ai-t-entry.interim{background:#fef9c3;opacity:.75;}
.ai-t-ts{color:#9ca3af;font-size:11px;font-family:monospace;margin-right:4px;}
.ai-t-spk{color:#667eea;font-weight:700;margin-right:4px;}
.ai-t-spk-editable{cursor:pointer;text-decoration-style:dashed;text-decoration-line:underline;text-underline-offset:2px;text-decoration-color:rgba(102,126,234,.4);}
.ai-t-spk-editable:hover{background:#e0e7ff;border-radius:3px;text-decoration-color:#667eea;}
/* Section headings inside panes */
.ai-t-sec{margin-bottom:16px;}
.ai-t-sec h3{font-size:13px;font-weight:700;margin:0 0 7px;color:#1a1a2e;
  border-bottom:1px solid #f0f0f5;padding-bottom:3px;}
.ai-t-sec h4{font-size:12px;font-weight:600;margin:8px 0 3px;color:#374151;}
.ai-t-sec p{margin:3px 0;line-height:1.6;}
.ai-t-sec ul{margin:4px 0;padding-left:18px;}
.ai-t-sec li{margin-bottom:4px;line-height:1.5;}
/* Tables */
.ai-t-tbl{width:100%;border-collapse:collapse;margin:7px 0;font-size:12px;}
.ai-t-tbl th{background:#f3f4f6;padding:5px 7px;text-align:left;font-weight:600;
  border-bottom:2px solid #e5e7eb;}
.ai-t-tbl td{padding:4px 7px;border-bottom:1px solid #f0f0f5;}
/* Action plan */
.ai-t-action-plan-tbl{font-size:12px;}
.ai-t-action-plan-tbl td{vertical-align:top;padding:8px 7px;}
.ai-t-task-title{font-weight:600;color:#1a1a2e;line-height:1.4;margin-bottom:3px;}
.ai-t-task-ctx{font-size:11px;color:#6b7280;font-style:italic;line-height:1.4;}
.ai-t-owner-chip{display:inline-block;background:linear-gradient(135deg,#667eea,#764ba2);
  color:#fff;padding:2px 9px;border-radius:11px;font-size:11px;font-weight:600;}
.ai-t-prio{display:inline-block;padding:2px 8px;border-radius:10px;font-size:10px;
  font-weight:700;text-transform:uppercase;letter-spacing:0.3px;}
.ai-t-prio-high{background:#fee2e2;color:#dc2626;}
.ai-t-prio-med{background:#fef3c7;color:#d97706;}
.ai-t-prio-low{background:#dcfce7;color:#16a34a;}
.ai-t-sec-sub{font-size:11px;color:#6b7280;margin:0 0 8px;}
.ai-t-meta{font-size:11px;color:#4b5563;margin:4px 0;}
.ai-t-empty-inline{font-size:12px;color:#9ca3af;font-style:italic;}
/* Owner-grouped view */
.ai-t-owner-grid{display:grid;grid-template-columns:1fr;gap:10px;margin-top:8px;}
.ai-t-owner-block{background:#f9fafb;border:1px solid #e5e7eb;border-radius:8px;padding:10px 12px;}
.ai-t-owner-head{font-size:13px;font-weight:700;color:#1a1a2e;margin-bottom:6px;
  padding-bottom:5px;border-bottom:1px solid #e5e7eb;}
.ai-t-owner-count{font-weight:500;color:#6b7280;font-size:11px;}
.ai-t-owner-list{margin:4px 0 0;padding-left:0;list-style:none;}
.ai-t-owner-list li{margin-bottom:6px;font-size:12px;line-height:1.5;display:flex;
  flex-wrap:wrap;gap:6px;align-items:baseline;}
.ai-t-owner-list strong{color:#1a1a2e;font-weight:500;}
.ai-t-due{font-size:11px;color:#dc2626;font-weight:600;}
/* Priority badges */
.badge{display:inline-block;padding:1px 7px;border-radius:10px;font-size:10px;font-weight:700;text-transform:uppercase;}
.badge-high{background:#fee2e2;color:#dc2626;}
.badge-medium{background:#fef3c7;color:#d97706;}
.badge-low{background:#dcfce7;color:#16a34a;}
/* Enhanced summary: headline, to-do list, risks, quotes */
.ai-t-headline{font-size:15px;font-weight:700;color:#fff;background:linear-gradient(135deg,#667eea,#764ba2);
  padding:12px 14px;border-radius:9px;margin-bottom:10px;line-height:1.45;}
.ai-t-todo-list{list-style:none;padding:0;margin:4px 0 0;}
.ai-t-todo-item{display:flex;flex-wrap:wrap;gap:8px;align-items:baseline;padding:8px 10px;
  border-bottom:1px dashed #e5e7eb;}
.ai-t-todo-item:last-child{border-bottom:none;}
.ai-t-todo-item label{display:flex;align-items:center;gap:8px;flex:1;cursor:pointer;}
.ai-t-todo-chk{width:16px;height:16px;cursor:pointer;accent-color:#667eea;}
.ai-t-todo-text{font-size:12px;color:#1a1a2e;line-height:1.5;}
.ai-t-todo-item.done .ai-t-todo-text{text-decoration:line-through;color:#9ca3af;}
.ai-t-count-badge{display:inline-block;background:#667eea;color:#fff;font-size:10px;
  font-weight:700;padding:2px 7px;border-radius:10px;margin-left:6px;vertical-align:middle;}
/* Blueprint stages */
.ai-t-stages{display:flex;flex-wrap:wrap;gap:4px;padding:5px 0;}
.ai-t-stage{display:inline-block;padding:3px 10px;background:linear-gradient(135deg,#667eea,#764ba2);
  color:#fff;border-radius:14px;font-size:11px;}
/* Code */
.ai-t-code{background:#1e1e2e;color:#cdd6f4;padding:9px 11px;border-radius:7px;
  overflow-x:auto;font-size:11px;font-family:'SF Mono',Monaco,monospace;line-height:1.5;margin:6px 0;}
/* Module box */
.ai-t-module{margin-bottom:10px;padding:8px;border:1px solid #f0f0f5;border-radius:8px;}
/* Export bar */
.ai-t-export-bar{display:flex;align-items:center;gap:5px;padding:7px 12px;
  border-top:1px solid #f0f0f5;background:#fafafa;flex-shrink:0;}
.ai-t-export-lbl{font-size:12px;font-weight:600;color:#6b7280;}
.ai-t-exp-btn{padding:3px 9px;border:1px solid #d1d5db;background:#fff;border-radius:5px;
  font-size:11px;cursor:pointer;transition:all .15s;}
.ai-t-exp-btn:hover:not(:disabled){background:#667eea;color:#fff;border-color:#667eea;}
.ai-t-exp-btn:disabled{opacity:.38;cursor:not-allowed;}
/* History panel */
.ai-t-history-header{display:flex;align-items:center;justify-content:space-between;margin-bottom:12px;padding-bottom:8px;border-bottom:1px solid #f0f0f5;}
.ai-t-history-header h3{margin:0;font-size:13px;color:#1a1a2e;}
#ai-t-history-count{font-size:11px;color:#6b7280;font-weight:500;}
.ai-t-history-empty{color:#9ca3af;text-align:center;padding:30px 16px;font-style:italic;font-size:12px;}
.ai-t-history-item{display:flex;align-items:center;justify-content:space-between;padding:10px;background:#f8f9fa;border-radius:8px;margin-bottom:8px;border:1px solid #e5e7eb;transition:all .15s;}
.ai-t-history-item:hover{background:#f3f4f6;border-color:#d1d5db;}
.ai-t-history-info{flex:1;min-width:0;}
.ai-t-history-date{font-weight:600;font-size:12px;color:#1a1a2e;margin-bottom:2px;}
.ai-t-history-platform{font-size:11px;color:#6b7280;}
.ai-t-history-actions{display:flex;gap:6px;flex-shrink:0;}
.ai-t-history-btn{padding:4px 10px;border:1px solid #d1d5db;background:#fff;border-radius:5px;font-size:11px;cursor:pointer;transition:all .15s;white-space:nowrap;}
.ai-t-history-btn:hover{background:#667eea;color:#fff;border-color:#667eea;}
.ai-t-history-delete:hover{background:#ef4444;border-color:#ef4444;}
.ai-t-history-toolbar{display:flex;align-items:center;gap:8px;padding:8px 0;margin-bottom:6px;border-bottom:1px solid #e5e7eb;}
.ai-t-history-select-all{display:flex;align-items:center;gap:4px;font-size:11px;color:#6b7280;cursor:pointer;}
.ai-t-history-select-all input{cursor:pointer;}
.ai-t-history-bulk-btn{padding:4px 10px;border:1px solid #d1d5db;background:#fff;border-radius:5px;font-size:11px;cursor:pointer;transition:all .15s;}
.ai-t-history-bulk-btn:hover{background:#ef4444;color:#fff;border-color:#ef4444;}
.ai-t-history-bulk-btn:disabled{opacity:.4;cursor:not-allowed;background:#fff;color:#9ca3af;border-color:#e5e7eb;}
.ai-t-history-clear-btn{margin-left:auto;}
.ai-t-history-cb{margin-right:8px;cursor:pointer;flex-shrink:0;}
/* Intelligence bar */
#ai-t-intel-bar{padding:6px 12px;background:#f0fdf4;border-bottom:1px solid #bbf7d0;font-size:11px;flex-shrink:0;}
.ai-t-intel-row{display:flex;align-items:center;gap:12px;flex-wrap:wrap;}
.ai-t-sentiment-indicator{display:flex;align-items:center;gap:4px;padding:2px 8px;background:#fff;border-radius:12px;border:1px solid #e5e7eb;}
.ai-t-sentiment-dot{width:8px;height:8px;border-radius:50%;background:#9ca3af;}
.ai-t-sentiment-dot.positive{background:#22c55e;}
.ai-t-sentiment-dot.negative{background:#ef4444;}
.ai-t-sentiment-dot.neutral{background:#9ca3af;}
.ai-t-live-actions,.ai-t-key-moments-count{color:#6b7280;}
.ai-t-action-count{font-weight:500;}
/* Template bar */
.ai-t-template-bar{display:flex;align-items:center;gap:8px;padding:6px 12px;background:#f8fafc;border-bottom:1px solid #f0f0f5;flex-shrink:0;}
.ai-t-template-lbl{font-size:11px;font-weight:600;color:#6b7280;}
.ai-t-template-select{padding:4px 8px;border:1px solid #d1d5db;border-radius:5px;font-size:11px;background:#fff;cursor:pointer;}
/* Search bar */
.ai-t-search-bar{display:flex;gap:6px;padding:6px 12px;background:#f8fafc;border-bottom:1px solid #f0f0f5;flex-shrink:0;}
.ai-t-search-input{flex:1;padding:6px 10px;border:1px solid #d1d5db;border-radius:6px;font-size:12px;}
.ai-t-search-input:focus{outline:none;border-color:#667eea;}
.ai-t-search-btn{padding:6px 12px;background:#667eea;color:#fff;border:none;border-radius:6px;font-size:11px;font-weight:600;cursor:pointer;}
.ai-t-search-btn:hover{background:#5b67d6;}
/* Blue button */
.ai-t-blue{background:#3b82f6;color:#fff;}
.ai-t-blue:hover:not(:disabled){background:#2563eb;}
/* Stats grid */
.ai-t-stats-grid{display:grid;grid-template-columns:repeat(4,1fr);gap:8px;margin-bottom:12px;}
.ai-t-stat-card{display:flex;flex-direction:column;align-items:center;padding:12px 8px;background:#f8f9fa;border-radius:8px;border:1px solid #e5e7eb;}
.ai-t-stat-val{font-size:18px;font-weight:700;color:#1a1a2e;}
.ai-t-stat-lbl{font-size:10px;color:#6b7280;margin-top:2px;}
/* Speaker analytics */
.ai-t-speaker-row{display:flex;align-items:center;justify-content:space-between;padding:8px;background:#f8f9fa;border-radius:6px;margin-bottom:6px;}
.ai-t-speaker-name{font-weight:600;font-size:12px;color:#1a1a2e;}
.ai-t-speaker-stats{display:flex;gap:12px;font-size:11px;color:#6b7280;}
/* Talk time bar */
.ai-t-talk-bar{height:24px;background:#e5e7eb;border-radius:12px;overflow:hidden;display:flex;margin-top:8px;}
.ai-t-talk-segment{height:100%;display:flex;align-items:center;justify-content:center;font-size:10px;color:#fff;font-weight:600;}
/* Live action items */
.ai-t-live-list{max-height:200px;overflow-y:auto;}
.ai-t-action-item{display:flex;align-items:flex-start;gap:8px;padding:8px;background:#fefce8;border-radius:6px;margin-bottom:6px;border-left:3px solid #eab308;}
.ai-t-action-item.completed{background:#f0fdf4;border-left-color:#22c55e;opacity:.7;}
.ai-t-action-checkbox{margin-top:2px;}
.ai-t-action-text{flex:1;font-size:12px;line-height:1.4;}
.ai-t-action-meta{font-size:10px;color:#6b7280;margin-top:2px;}
/* Key moments */
.ai-t-key-moment{display:flex;align-items:center;gap:8px;padding:8px;background:#eff6ff;border-radius:6px;margin-bottom:6px;border-left:3px solid #3b82f6;cursor:pointer;}
.ai-t-key-moment:hover{background:#dbeafe;}
.ai-t-km-time{font-family:monospace;font-size:11px;color:#3b82f6;font-weight:600;}
.ai-t-km-note{flex:1;font-size:12px;}
/* Section title with badge */
.ai-t-sec-title{display:flex;align-items:center;gap:8px;}
.ai-t-count-badge{background:#667eea;color:#fff;font-size:11px;font-weight:700;padding:1px 8px;border-radius:10px;min-width:20px;text-align:center;}
/* Sentiment badge */
.ai-t-sentiment-badge{font-size:11px;font-weight:600;padding:2px 10px;border-radius:10px;margin-left:auto;}
.ai-t-sentiment-badge.positive{background:#dcfce7;color:#16a34a;}
.ai-t-sentiment-badge.negative{background:#fee2e2;color:#dc2626;}
.ai-t-sentiment-badge.neutral{background:#f3f4f6;color:#6b7280;}
/* Sentiment chart v2 — visual timeline with labeled axis */
.ai-t-sentiment-chart-v2{position:relative;padding:12px 0 4px;min-height:80px;}
.ai-t-sentiment-bars{display:flex;align-items:center;gap:1px;height:60px;position:relative;}
.ai-t-sentiment-bars::before{content:'';position:absolute;top:50%;left:0;right:0;height:1px;background:#e5e7eb;z-index:0;}
.ai-t-sbar{flex:1;min-width:3px;max-width:12px;border-radius:2px;position:relative;z-index:1;transition:all .2s;cursor:default;}
.ai-t-sbar.positive{background:linear-gradient(to top,#bbf7d0,#22c55e);align-self:flex-start;margin-top:auto;}
.ai-t-sbar.negative{background:linear-gradient(to bottom,#fecaca,#ef4444);align-self:flex-end;margin-bottom:auto;}
.ai-t-sbar.neutral{background:#d1d5db;height:4px !important;align-self:center;}
.ai-t-sbar:hover{opacity:.8;transform:scaleY(1.1);}
/* Sentiment legend */
.ai-t-sentiment-legend{display:flex;gap:12px;justify-content:center;padding:6px 0;font-size:11px;color:#6b7280;}
.ai-t-legend-item{display:flex;align-items:center;gap:4px;}
.ai-t-legend-dot{width:8px;height:8px;border-radius:50%;display:inline-block;}
.ai-t-legend-dot.positive{background:#22c55e;}
.ai-t-legend-dot.negative{background:#ef4444;}
.ai-t-legend-dot.neutral{background:#9ca3af;}
/* Sentiment summary stats */
.ai-t-sentiment-summary{display:flex;gap:8px;justify-content:center;padding:4px 0 2px;font-size:11px;}
.ai-t-sentiment-stat{padding:3px 10px;border-radius:8px;font-weight:600;}
.ai-t-sentiment-stat.pos{background:#f0fdf4;color:#16a34a;}
.ai-t-sentiment-stat.neg{background:#fef2f2;color:#dc2626;}
.ai-t-sentiment-stat.neu{background:#f9fafb;color:#6b7280;}
/* Speaker participation */
.ai-t-speaker-part{margin-bottom:8px;}
.ai-t-speaker-part-row{display:flex;align-items:center;gap:8px;margin-bottom:6px;}
.ai-t-speaker-part-name{font-size:12px;font-weight:600;color:#1a1a2e;min-width:80px;max-width:100px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.ai-t-speaker-part-bar-wrap{flex:1;height:18px;background:#f3f4f6;border-radius:9px;overflow:hidden;position:relative;}
.ai-t-speaker-part-bar{height:100%;border-radius:9px;transition:width .4s ease;display:flex;align-items:center;justify-content:flex-end;padding-right:6px;}
.ai-t-speaker-part-pct{font-size:10px;font-weight:700;color:#fff;text-shadow:0 1px 2px rgba(0,0,0,.2);}
.ai-t-speaker-part-words{font-size:10px;color:#6b7280;min-width:55px;text-align:right;}
/* Speaker colors */
.ai-t-spk-c0{background:linear-gradient(90deg,#667eea,#764ba2);}
.ai-t-spk-c1{background:linear-gradient(90deg,#f093fb,#f5576c);}
.ai-t-spk-c2{background:linear-gradient(90deg,#4facfe,#00f2fe);}
.ai-t-spk-c3{background:linear-gradient(90deg,#43e97b,#38f9d7);}
.ai-t-spk-c4{background:linear-gradient(90deg,#fa709a,#fee140);}
.ai-t-spk-c5{background:linear-gradient(90deg,#a18cd1,#fbc2eb);}
/* Topics cloud */
.ai-t-topics-cloud{display:flex;flex-wrap:wrap;gap:6px;padding:4px 0;}
.ai-t-topic-tag{padding:4px 10px;border-radius:12px;font-size:11px;font-weight:600;cursor:default;transition:transform .15s;}
.ai-t-topic-tag:hover{transform:scale(1.05);}
.ai-t-topic-tag.size-lg{font-size:13px;padding:5px 12px;}
.ai-t-topic-tag.size-md{font-size:11px;}
.ai-t-topic-tag.size-sm{font-size:10px;padding:3px 8px;}
.ai-t-topic-c0{background:#eff6ff;color:#2563eb;border:1px solid #bfdbfe;}
.ai-t-topic-c1{background:#f0fdf4;color:#16a34a;border:1px solid #bbf7d0;}
.ai-t-topic-c2{background:#fef3c7;color:#b45309;border:1px solid #fde68a;}
.ai-t-topic-c3{background:#fce7f3;color:#be185d;border:1px solid #fbcfe8;}
.ai-t-topic-c4{background:#ede9fe;color:#7c3aed;border:1px solid #ddd6fe;}
.ai-t-topic-c5{background:#ecfdf5;color:#059669;border:1px solid #a7f3d0;}
/* Search results */
.ai-t-search-result{padding:10px;background:#f8f9fa;border-radius:8px;margin-bottom:8px;border:1px solid #e5e7eb;}
.ai-t-search-header{display:flex;justify-content:space-between;margin-bottom:6px;}
.ai-t-search-date{font-size:11px;color:#6b7280;}
.ai-t-search-platform{font-size:11px;font-weight:600;color:#1a1a2e;}
.ai-t-search-match{padding:6px;background:#fff;border-radius:4px;margin-top:4px;font-size:11px;line-height:1.4;}
.ai-t-search-highlight{background:#fef08a;padding:1px 2px;border-radius:2px;}
/* Scrollbar */
.ai-t-pane{scrollbar-width:thin;scrollbar-color:#b0b8c8 #f0f1f3;}
.ai-t-pane::-webkit-scrollbar{width:8px;}
.ai-t-pane::-webkit-scrollbar-track{background:#f0f1f3;border-radius:4px;}
.ai-t-pane::-webkit-scrollbar-thumb{background:#b0b8c8;border-radius:4px;border:1px solid #f0f1f3;}
.ai-t-pane::-webkit-scrollbar-thumb:hover{background:#8b95a5;}
/* Teal button */
.ai-t-teal{background:#0d9488;color:#fff;}
.ai-t-teal:hover:not(:disabled){background:#0f766e;}
/* Auto-start bar */
.ai-t-autostart-bar{display:flex;align-items:center;justify-content:space-between;padding:6px 12px;background:linear-gradient(90deg,#f0fdf4,#dcfce7);border-bottom:1px solid #bbf7d0;font-size:12px;flex-shrink:0;}
.ai-t-autostart-label{font-weight:500;color:#16a34a;}
.ai-t-autostart-badge{font-size:11px;font-weight:700;background:#16a34a;color:#fff;padding:2px 8px;border-radius:10px;cursor:pointer;}
/* Toggle switch */
.ai-t-toggle-wrap{position:relative;display:inline-block;width:36px;height:20px;cursor:pointer;}
.ai-t-toggle-wrap input{opacity:0;width:0;height:0;}
.ai-t-toggle-slider{position:absolute;top:0;left:0;right:0;bottom:0;background:#d1d5db;border-radius:20px;transition:.2s;}
.ai-t-toggle-slider::before{content:'';position:absolute;height:14px;width:14px;left:3px;bottom:3px;background:#fff;border-radius:50%;transition:.2s;}
.ai-t-toggle-wrap input:checked+.ai-t-toggle-slider{background:#16a34a;}
.ai-t-toggle-wrap input:checked+.ai-t-toggle-slider::before{transform:translateX(16px);}
/* Q&A panel */
.ai-t-qa-desc{font-size:12px;color:#6b7280;margin:0 0 8px;}
.ai-t-qa-input-row{display:flex;gap:6px;margin-bottom:8px;}
.ai-t-qa-input{flex:1;padding:8px 10px;border:1px solid #d1d5db;border-radius:8px;font-size:12px;}
.ai-t-qa-input:focus{outline:none;border-color:#667eea;}
.ai-t-qa-btn{padding:8px 14px;background:linear-gradient(135deg,#667eea,#764ba2);color:#fff;border:none;border-radius:8px;font-size:12px;font-weight:600;cursor:pointer;white-space:nowrap;}
.ai-t-qa-btn:hover{filter:brightness(1.1);}
.ai-t-qa-suggestions{display:flex;flex-wrap:wrap;gap:5px;margin-bottom:10px;}
.ai-t-qa-chip{padding:4px 10px;background:#eff6ff;border:1px solid #bfdbfe;border-radius:12px;font-size:11px;cursor:pointer;color:#2563eb;font-weight:500;transition:all .15s;}
.ai-t-qa-chip:hover{background:#dbeafe;}
.ai-t-qa-history{display:flex;flex-direction:column;gap:8px;}
.ai-t-qa-item{padding:10px;border-radius:8px;background:#f8f9fa;border:1px solid #e5e7eb;}
.ai-t-qa-q{font-size:12px;font-weight:600;color:#1a1a2e;margin-bottom:4px;}
.ai-t-qa-a{font-size:12px;color:#374151;line-height:1.6;}
.ai-t-qa-loading{color:#6b7280;font-size:12px;font-style:italic;padding:10px;}
/* Meeting score */
.ai-t-score-card{display:flex;flex-direction:column;align-items:center;padding:16px;background:linear-gradient(135deg,#667eea,#764ba2);border-radius:12px;color:#fff;margin-bottom:12px;}
.ai-t-score-num{font-size:48px;font-weight:700;line-height:1;}
.ai-t-score-label{font-size:13px;opacity:.8;margin-top:4px;}
.ai-t-score-breakdown{display:grid;grid-template-columns:repeat(3,1fr);gap:6px;margin-top:10px;width:100%;}
.ai-t-score-item{background:rgba(255,255,255,.2);border-radius:8px;padding:6px;text-align:center;}
.ai-t-score-item-val{font-size:16px;font-weight:700;}
.ai-t-score-item-lbl{font-size:10px;opacity:.8;}
/* Share modal */
.ai-t-share-modal{position:absolute;top:0;left:0;right:0;bottom:0;background:rgba(0,0,0,.5);display:flex;align-items:center;justify-content:center;z-index:10;border-radius:14px;}
.ai-t-share-box{background:#fff;border-radius:12px;width:90%;max-width:360px;overflow:hidden;box-shadow:0 20px 60px rgba(0,0,0,.3);}
.ai-t-share-header{display:flex;align-items:center;justify-content:space-between;padding:12px 16px;background:linear-gradient(135deg,#667eea,#764ba2);color:#fff;font-weight:700;font-size:14px;}
.ai-t-share-body{padding:16px;display:flex;flex-direction:column;gap:12px;}
.ai-t-share-row{display:flex;align-items:center;gap:12px;padding:10px;background:#f8f9fa;border-radius:8px;}
.ai-t-share-icon{font-size:22px;}
.ai-t-share-info{flex:1;}
.ai-t-share-info strong{font-size:13px;display:block;}
.ai-t-share-info p{font-size:11px;color:#6b7280;margin:2px 0 0;}
.ai-t-share-btn{padding:6px 12px;background:#667eea;color:#fff;border:none;border-radius:6px;font-size:12px;font-weight:600;cursor:pointer;white-space:nowrap;}
.ai-t-share-btn:hover{background:#5b67d6;}
.ai-t-share-status{font-size:12px;color:#16a34a;min-height:18px;text-align:center;}
/* ── Real-Time AI Assistant ───────────────────────────────────── */
.ai-t-realtime-assist{border-top:2px solid #667eea;background:#f8f9ff;flex-shrink:0;}
.ai-t-assist-header{display:flex;align-items:center;justify-content:space-between;padding:6px 12px;background:linear-gradient(135deg,#667eea,#764ba2);color:#fff;font-size:12px;font-weight:700;}
.ai-t-assist-body{padding:8px 12px;}
.ai-t-assist-answer{font-size:12px;line-height:1.6;color:#1a1a2e;background:#fff;padding:8px 10px;border-radius:8px;border:1px solid #e5e7eb;margin-bottom:8px;max-height:120px;overflow-y:auto;white-space:pre-wrap;}
.ai-t-assist-answer strong{color:#667eea;}
.ai-t-assist-actions{display:flex;gap:6px;flex-wrap:wrap;}
.ai-t-assist-loading{color:#667eea;font-style:italic;}
/* ── Live Captions Overlay ─────────────────────────────────── */
#ai-t-captions-overlay{position:fixed;bottom:20px;left:50%;transform:translateX(-50%);
  max-width:72vw;min-width:280px;padding:10px 20px;
  background:rgba(0,0,0,.82);color:#fff;border-radius:10px;
  font-size:15px;line-height:1.5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;
  z-index:2147483646;text-align:center;pointer-events:none;
  transition:opacity .25s;opacity:0;backdrop-filter:blur(4px);}
#ai-t-captions-overlay.visible{opacity:1;pointer-events:auto;}
#ai-t-captions-overlay .ai-cc-spk{color:#a78bfa;font-weight:600;margin-right:4px;font-size:13px;}
#ai-t-captions-overlay .ai-cc-close{position:absolute;top:2px;right:8px;background:none;border:none;
  color:rgba(255,255,255,.5);font-size:14px;cursor:pointer;pointer-events:auto;}
#ai-t-captions-overlay .ai-cc-close:hover{color:#fff;}
/* ── Follow-up email ───────────────────────────────────────── */
.ai-t-followup-bar{padding:10px 0;border-top:1px solid #f0f0f5;}
.ai-t-followup-body{margin-top:10px;padding:10px;background:#f8f9fa;border-radius:8px;font-size:12px;
  line-height:1.7;white-space:pre-wrap;max-height:200px;overflow-y:auto;border:1px solid #e5e7eb;}
.ai-t-followup-actions{display:flex;gap:6px;margin-top:8px;}
/* ── Stats cost card ───────────────────────────────────────── */
.ai-t-stat-cost{background:linear-gradient(135deg,#fef3c7,#fde68a);border-color:#fbbf24;}
.ai-t-stat-cost .ai-t-stat-val{color:#92400e;}
    `;
    document.head.appendChild(s);
  }

  // ── Create panel ─────────────────────────────────────────────────────────────
  function createPanel() {
    injectPanelStyles();
    const existing = document.getElementById('ai-transcriber-panel');
    if (existing) return existing;

    const panel = document.createElement('div');
    panel.id = 'ai-transcriber-panel';
    panel.innerHTML = buildPanelHTML();
    document.body.appendChild(panel);

    attachPanelEvents(panel);
    makeDraggable(panel);
    return panel;
  }

  function ensurePanel() {
    if (!document.getElementById('ai-transcriber-panel')) createPanel();
  }

  // ── Panel events ──────────────────────────────────────────────────────────────
  function attachPanelEvents(panel) {
    // Minimise
    panel.querySelector('#ai-t-min').onclick = () => {
      const body = panel.querySelector('#ai-t-body');
      body.style.display = body.style.display === 'none' ? '' : 'none';
    };
    // Close
    panel.querySelector('#ai-t-close').onclick = () => {
      panel.style.display = 'none';
    };

    // Recording controls
    panel.querySelector('#ai-t-start').onclick   = onStartClick;
    panel.querySelector('#ai-t-pause').onclick   = onPauseClick;
    panel.querySelector('#ai-t-stop').onclick    = onStopClick;
    panel.querySelector('#ai-t-analyze').onclick = onAnalyzeClick;
    panel.querySelector('#ai-t-bookmark').onclick = () => addKeyMoment();
    panel.querySelector('#ai-t-share').onclick   = () => showShareModal();
    panel.querySelector('#ai-t-settings-link').onclick = () => {
      if (!isContextValid()) return;
      chrome.runtime.sendMessage({ type: 'OPEN_SETTINGS' });
    };
    panel.querySelector('#ai-t-followup-btn')?.addEventListener('click', generateFollowUpEmail);

    // Auto-start toggle
    const autoToggle = panel.querySelector('#ai-t-autostart-toggle');
    if (autoToggle) {
      autoToggle.checked = state.autoStart;
      autoToggle.onchange = async () => {
        if (!isContextValid()) return;
        state.autoStart = autoToggle.checked;
        try {
          await chrome.storage.local.set({ autoStart: state.autoStart });
        } catch (err) {
          if (err?.message?.includes('Extension context invalidated')) {
            _contextInvalidated = true; showRefreshBanner(); return;
          }
        }
        updateAutoStartBadge();
      };
    }

    // Share modal controls
    panel.querySelector('#ai-t-share-close')?.addEventListener('click', () => {
      document.getElementById('ai-t-share-modal').style.display = 'none';
    });
    panel.querySelector('#ai-t-share-email')?.addEventListener('click', doShareEmail);
    panel.querySelector('#ai-t-share-slack')?.addEventListener('click', doShareSlack);
    panel.querySelector('#ai-t-share-copy')?.addEventListener('click', doShareCopy);

    // Template selector
    panel.querySelector('#ai-t-template-select').onchange = (e) => {
      state.meetingTemplate = e.target.value || null;
    };

    // Participant names
    const namesApplyBtn = panel.querySelector('#ai-t-names-apply');
    const namesInput    = panel.querySelector('#ai-t-names-input');
    if (namesApplyBtn && namesInput) {
      namesApplyBtn.onclick = () => applyParticipantNames(namesInput.value);
      namesInput.onkeypress = (e) => { if (e.key === 'Enter') applyParticipantNames(namesInput.value); };
    }

    // AI Speaker Identification button — bulletproof with multiple fallbacks
    const idSpeakersBtn = panel.querySelector('#ai-t-id-speakers');
    if (idSpeakersBtn) {
      idSpeakersBtn.onclick = async () => {
        const log = (msg) => console.log('[Zappy ID]', msg);

        try {
          if (state.transcriptEntries.length === 0) {
            setHint('⚠️ No transcript entries yet — start recording first.');
            return;
          }

          idSpeakersBtn.disabled = true;
          idSpeakersBtn.textContent = '⏳ Working…';
          setHint('🔍 Identifying speakers…');

          // Get unique speaker labels in the transcript
          const speakers = [...new Set(state.transcriptEntries.map(e => e.speaker))];
          const unresolvedSpeakers = speakers.filter(s => /^Speaker \d+$/i.test(s));

          if (unresolvedSpeakers.length === 0) {
            setHint('✅ All speakers already identified!');
            return;
          }

          // Scrape participant names from the meeting page
          scrapeParticipantNames();
          log('DOM names: ' + JSON.stringify(participantNames));
          log('Unresolved: ' + JSON.stringify(unresolvedSpeakers));

          // ─── FAST PATH: If DOM found names and count matches speakers, assign directly ───
          if (participantNames.length > 0 && participantNames.length >= unresolvedSpeakers.length) {
            log('Fast path: assigning DOM names directly');
            // Sort unresolved by speaker number
            unresolvedSpeakers.sort((a, b) => {
              const na = parseInt(a.match(/\d+/)?.[0] || 0);
              const nb = parseInt(b.match(/\d+/)?.[0] || 0);
              return na - nb;
            });

            let renamed = 0;
            for (let i = 0; i < unresolvedSpeakers.length && i < participantNames.length; i++) {
              const oldLabel = unresolvedSpeakers[i];
              const newName = participantNames[i];
              const numMatch = oldLabel.match(/^Speaker (\d+)$/i);
              const key = numMatch ? String(parseInt(numMatch[1]) - 1) : null;
              if (key !== null) speakerNameMap[key] = newName;
              state.transcriptEntries.forEach(e => {
                if (e.speaker === oldLabel) { e.speaker = newName; renamed++; }
              });
              log('Assigned: ' + oldLabel + ' → ' + newName);
            }

            if (renamed > 0) {
              renderTranscript();
              saveMeetingToHistory();
              setHint('🧠 Speaker names assigned from meeting participants! (' + renamed + ' entries)');
              return;
            }
          }

          // ─── AI PATH: Use OpenAI to identify speakers ───
          const settings = await bgMsg({ type: 'GET_SETTINGS' });
          const apiKey = settings?.openaiApiKey;

          if (!apiKey) {
            // No API key — prompt user to enter names manually
            if (participantNames.length > 0) {
              // Put scraped names into the input field for user to verify
              const namesInput = panel.querySelector('#ai-t-names-input');
              if (namesInput) namesInput.value = participantNames.join(', ');
              setHint('No OpenAI key. Found names from meeting page — click Apply to use them.');
            } else {
              setHint('⚠️ No OpenAI API key. Enter names manually and click Apply.');
            }
            return;
          }

          // Build transcript text
          const entries = state.transcriptEntries.slice(-60);
          const transcript = entries.map(e => `[${e.timestamp}] ${e.speaker}: ${e.text}`).join('\n');

          // Build a forceful prompt
          let participantSection = '';
          if (participantNames.length > 0) {
            participantSection = `\n\nCRITICAL: The meeting app shows these people are in this meeting: ${participantNames.join(', ')}
You MUST assign these names to the speakers. There are ${unresolvedSpeakers.length} unidentified speaker(s) and ${participantNames.length} participant name(s).
Assign Speaker 1 to the first participant, Speaker 2 to the second, etc. DO NOT return an empty object.`;
          }

          const prompt = `Map speaker labels to real names in this meeting transcript.

Speakers to identify: ${unresolvedSpeakers.join(', ')}
${participantSection}

TRANSCRIPT:
${transcript}

Rules:
- Return a JSON object mapping speaker labels to names, e.g. {"Speaker 1": "John Smith"}
- If participant names are provided above, you MUST use them
- If no participant names are provided, look for introductions or name mentions
- NEVER return an empty object if participant names were provided

JSON response:`;

          // Try background route, then direct fetch
          let nameMap = null;

          // Background route
          try {
            log('Trying background route…');
            const bgResult = await bgMsg({
              type: 'IDENTIFY_SPEAKERS',
              transcriptText: transcript,
              allSpeakers: speakers,
              unresolvedSpeakers,
              participantNames: participantNames || []
            });
            log('BG result: ' + JSON.stringify(bgResult));
            if (bgResult?.success && bgResult?.nameMap && Object.keys(bgResult.nameMap).length > 0) {
              nameMap = bgResult.nameMap;
            }
          } catch (e) { log('BG error: ' + e.message); }

          // Direct fetch fallback
          if (!nameMap || Object.keys(nameMap).length === 0) {
            try {
              log('Trying direct fetch…');
              const res = await fetch('https://api.openai.com/v1/chat/completions', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + apiKey },
                body: JSON.stringify({
                  model: 'gpt-4o-mini',
                  messages: [{ role: 'user', content: prompt }],
                  temperature: 0.2,
                  max_tokens: 400
                })
              });
              log('Status: ' + res.status);
              if (res.ok) {
                const data = await res.json();
                const raw = (data.choices?.[0]?.message?.content || '').trim();
                log('Response: ' + raw);
                const cleaned = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
                nameMap = JSON.parse(cleaned);
              }
            } catch (e) { log('Direct error: ' + e.message); }
          }

          // Last resort: if AI still returned {} but we have DOM names, force-assign
          if ((!nameMap || Object.keys(nameMap).length === 0) && participantNames.length > 0) {
            log('AI returned empty — force-assigning DOM names');
            nameMap = {};
            for (let i = 0; i < unresolvedSpeakers.length && i < participantNames.length; i++) {
              nameMap[unresolvedSpeakers[i]] = participantNames[i];
            }
          }

          // Apply results
          if (nameMap && Object.keys(nameMap).length > 0) {
            let renamed = 0;
            for (const [oldLabel, newName] of Object.entries(nameMap)) {
              if (!newName || typeof newName !== 'string' || newName.trim().length < 2) continue;
              const trimmed = newName.trim();
              const key = _speakerLabelToKey(oldLabel);
              if (key !== null) speakerNameMap[key] = trimmed;
              state.transcriptEntries.forEach(e => {
                if (e.speaker === oldLabel) { e.speaker = trimmed; renamed++; }
              });
              // Update live action items as well
              state.liveActionItems.forEach(item => {
                if (item.speaker === oldLabel) item.speaker = trimmed;
              });
              log('Renamed: ' + oldLabel + ' → ' + trimmed);
            }
            if (renamed > 0) {
              recalculateSpeakerStats();
              renderTranscript();
              renderSpeakerParticipation();
              updateLiveActionDisplay();
              saveMeetingToHistory();
              setHint('🧠 Speaker names updated! (' + renamed + ' entries)');
            } else {
              setHint('⚠️ Names returned but could not match to speakers. Enter names manually.');
            }
          } else {
            // Final fallback: populate input with any DOM names for manual apply
            const namesInput = panel.querySelector('#ai-t-names-input');
            if (namesInput && participantNames.length > 0) {
              namesInput.value = participantNames.join(', ');
              setHint('Could not auto-identify. Found these names — edit if needed and click Apply.');
            } else {
              setHint('⚠️ Could not identify speakers. Enter names manually (comma-separated) and click Apply.');
            }
          }

        } catch (err) {
          setHint('⚠️ Error: ' + err.message);
          console.error('[Zappy ID]', err);
        } finally {
          idSpeakersBtn.disabled = false;
          idSpeakersBtn.textContent = '🔍 ID Speakers';
        }
      };
    }

    // Search
    const searchBtn = panel.querySelector('#ai-t-search-btn');
    const searchInput = panel.querySelector('#ai-t-search-input');
    searchBtn.onclick = () => performGlobalSearch();
    searchInput.onkeypress = (e) => {
      if (e.key === 'Enter') performGlobalSearch();
    };

    // Tabs
    panel.querySelectorAll('.ai-t-tab').forEach(tab => {
      tab.onclick = () => {
        panel.querySelectorAll('.ai-t-tab').forEach(t => t.classList.remove('active'));
        panel.querySelectorAll('.ai-t-pane').forEach(p => p.classList.remove('active'));
        tab.classList.add('active');
        panel.querySelector(`#ai-t-pane-${tab.dataset.tab}`).classList.add('active');
        // Special handling for tabs that need data loaded
        if (tab.dataset.tab === 'history') renderHistory();
        if (tab.dataset.tab === 'intelligence') renderIntelligencePanel();
        if (tab.dataset.tab === 'qa') document.getElementById('ai-t-qa-input')?.focus();
      };
    });

    // Export
    panel.querySelectorAll('.ai-t-exp-btn').forEach(btn => {
      btn.onclick = () => doExport(btn.dataset.fmt);
    });

    // Q&A wiring
    const qaInput = panel.querySelector('#ai-t-qa-input');
    const qaSend  = panel.querySelector('#ai-t-qa-send');
    if (qaSend && qaInput) {
      qaSend.onclick = () => askQuestion();
      qaInput.onkeypress = (e) => { if (e.key === 'Enter') askQuestion(); };
    }
    panel.querySelectorAll('.ai-t-qa-chip').forEach(chip => {
      chip.onclick = () => {
        const q = chip.dataset.q;
        if (qaInput) { qaInput.value = q; }
        askQuestion(q);
      };
    });

    // Real-time AI Assistant
    panel.querySelector('#ai-t-assist-ask')?.addEventListener('click', () => realtimeAIAssist('suggest'));
    panel.querySelector('#ai-t-assist-answer-q')?.addEventListener('click', () => realtimeAIAssist('answer'));
    panel.querySelector('#ai-t-assist-toggle')?.addEventListener('click', () => {
      const body = document.getElementById('ai-t-assist-body');
      const btn = document.getElementById('ai-t-assist-toggle');
      if (body && btn) {
        const collapsed = body.style.display === 'none';
        body.style.display = collapsed ? '' : 'none';
        btn.textContent = collapsed ? '▾' : '▸';
      }
    });

    // Keyboard shortcut for bookmark (Ctrl+B)
    document.addEventListener('keydown', (e) => {
      if (e.ctrlKey && e.key === 'b' && state.isRecording) {
        e.preventDefault();
        addKeyMoment();
      }
    });
  }

  // ── Draggable ────────────────────────────────────────────────────────────────
  function makeDraggable(panel) {
    const header = panel.querySelector('#ai-t-header');
    let dragging = false, ox = 0, oy = 0;
    header.onmousedown = e => {
      dragging = true;
      ox = e.clientX - panel.getBoundingClientRect().left;
      oy = e.clientY - panel.getBoundingClientRect().top;
      header.style.cursor = 'grabbing';
    };
    document.addEventListener('mousemove', e => {
      if (!dragging) return;
      panel.style.left  = (e.clientX - ox) + 'px';
      panel.style.top   = (e.clientY - oy) + 'px';
      panel.style.right = 'auto';
    });
    document.addEventListener('mouseup', () => {
      dragging = false;
      header.style.cursor = 'grab';
    });
  }

  // ── Recording controls ────────────────────────────────────────────────────────
  async function onStartClick() {
    if (state.isRecording) return;
    setError(null);
    setHint('Connecting to transcription service…');

    try {
      // background.js handles tabCapture + offscreen doc creation + transcription.
      // Content script only needs the provider name and start time for the UI.
      const result = await bgMsg({ type: 'START_CAPTURE' });
      if (!result || !result.success) throw new Error(result?.error || 'Capture failed.');

      beginRecordingUI(result.provider, result.startTime);

    } catch (err) {
      const msg = (err.message || '').toLowerCase();
      if (msg.includes('action required') || msg.includes('activetab') ||
          msg.includes('not been invoked') || msg.includes('not invoked') ||
          msg.includes('extension icon')) {
        // tabCapture needs the user to click the extension icon first
        setError(null);
        setHint(
          '👆 <strong>Click the 🧩 extension icon</strong> in your Chrome toolbar ' +
          '(top-right of the browser) to start recording. ' +
          'This is required by Chrome for audio capture permissions.'
        );
      } else {
        setError(err.message);
        setHint('');
      }
      state.isRecording = false;
      updatePanelUI();
    }
  }

  /** Shared helper — start recording UI (called from onStartClick or RECORDING_STARTED msg) */
  function beginRecordingUI(provider, startTime) {
    state.provider        = provider || state.provider;
    state.startTime       = startTime || Date.now();
    state.meetingId       = generateMeetingId();
    state.isRecording     = true;
    state.isPaused        = false;
    state.transcriptEntries = [];
    state.interimText     = '';
    state.meetingSummary  = null;
    state.requirements    = null;
    state.zohoBlueprint   = null;
    state.liveActionItems = [];
    state.sentimentHistory = [];
    state.currentSentiment = 'neutral';
    state.keyMoments      = [];
    state.speakerStats    = {};
    state.totalWords      = 0;

    // Reset speaker name mapping for fresh recording
    Object.keys(speakerNameMap).forEach(k => delete speakerNameMap[k]);
    Object.keys(speakerWordProfile).forEach(k => delete speakerWordProfile[k]);
    participantNames = [];
    // Reset speaker consistency tracker
    _speakerConsistency.lastKey = null;
    _speakerConsistency.lastTime = 0;
    _speakerConsistency.lastWordCount = 0;

    updatePanelUI();
    startTimer();
    startParticipantObserver();
    startSpeakerIdentification();
    setHint('Recording… speak now.');
  }

  async function onPauseClick() {
    if (state.isPaused) {
      state.isPaused = false;
      await bgMsg({ type: 'RESUME_CAPTURE' });
      setHint('Resumed recording.');
    } else {
      state.isPaused = true;
      await bgMsg({ type: 'PAUSE_CAPTURE' });
      setHint('Paused. Click Resume to continue.');
    }
    updatePanelUI();
  }

  async function onStopClick() {
    await bgMsg({ type: 'STOP_CAPTURE' });

    state.isRecording = false;
    state.isPaused    = false;
    hideCaptions();
    stopTimer();
    stopParticipantObserver();
    stopSpeakerIdentification();
    // Run one final speaker identification pass before finishing
    identifySpeakersWithAI().catch(() => {});
    updatePanelUI();

    const count = state.transcriptEntries.length;
    if (count > 0) {
      setHint(`Recording stopped — ${count} segments captured. Click <strong>🤖 Analyze</strong> to generate summary.`);
      // Enable transcript export immediately
      document.querySelectorAll('.ai-t-exp-btn[data-fmt="txt"], .ai-t-exp-btn[data-fmt="md"]')
        .forEach(b => b.disabled = false);
      // Enable share button
      const shareBtn = document.getElementById('ai-t-share');
      if (shareBtn) shareBtn.disabled = false;
      // Save meeting to history
      await saveMeetingToHistory();
      // Calculate meeting score
      state.meetingScore = calculateMeetingScore();
    } else {
      setHint('Recording stopped. No transcript captured.');
    }
  }

  async function onAnalyzeClick() {
    if (state.transcriptEntries.length === 0) {
      setError('No transcript to analyse. Please record a meeting first.');
      return;
    }
    setError(null);

    const btn = document.getElementById('ai-t-analyze');
    btn.disabled = true;

    try {
      const settings = await bgMsg({ type: 'GET_SETTINGS' });
      const llmConfig = resolveLlmConfig(settings);
      if (!llmConfig.apiKey) throw new Error(`No API key configured for LLM provider "${llmConfig.provider}" — open Settings.`);

      const transcriptText = state.transcriptEntries
        .map(e => `[${e.timestamp}] ${e.speaker}: ${e.text}`)
        .join('\n');

      // Step 1 — Summary + Requirements
      btn.textContent = '⏳ Analysing transcript…';
      setHint('Generating summary and requirements (this may take 30–60 s)…');
      const analysisSvc = new AnalysisService(llmConfig);
      const full = await analysisSvc.fullAnalysis(transcriptText);
      state.meetingSummary = full.meetingSummary;
      state.requirements   = full.requirements;
      renderSummary();
      renderRequirements();

      // Step 2 — Zoho Blueprint
      btn.textContent = '⏳ Generating blueprint…';
      setHint('Generating Zoho implementation blueprint…');
      const bpSvc = new ZohoBlueprintService(llmConfig);
      state.zohoBlueprint = await bpSvc.generateBlueprint(state.requirements, state.meetingSummary);
      renderBlueprint();

      btn.textContent = '✅ Done';
      setHint('Analysis complete — switch tabs to view Summary, Requirements and Blueprint.');
      enableAllExports();

      // Update meeting score with analysis data
      state.meetingScore = calculateMeetingScore();

      // Save meeting with analysis results
      await saveMeetingToHistory();

      // Switch to summary tab automatically
      switchTab('summary');

      // Auto-share if email is configured
      const shareSettings = await bgMsg({ type: 'GET_SETTINGS' });
      if (shareSettings?.summaryEmail && state.meetingSummary) {
        setTimeout(() => showShareModal(true), 1500);
      }

    } catch (err) {
      setError(err.message);
      btn.textContent = '🤖 Analyze';
      btn.disabled = false;
    }
  }

  // ── Transcript ────────────────────────────────────────────────────────────────
  function onTranscriptResult(result) {
    const ts = fmtTimestamp(result.timestamp || 0);
    const spk = resolveSpeakerName(result.speaker || 0, result.text);

    if (result.isFinal) {
      state.transcriptEntries.push({ timestamp: ts, speaker: spk, text: result.text });
      state.interimText = '';

      // Live captions overlay (like Google Meet CC)
      showCaption(spk, result.text, true);

      // Real-time intelligence: detect action items
      const actionItems = detectActionItems(result.text, spk, ts);
      if (actionItems.length > 0) {
        state.liveActionItems.push(...actionItems);
        updateLiveActionDisplay();
      }

      // Real-time intelligence: analyze sentiment
      const sentiment = analyzeSentiment(result.text);
      state.sentimentHistory.push({ timestamp: ts, score: sentiment.score, sentiment: sentiment.sentiment });
      state.currentSentiment = sentiment.sentiment;
      updateSentimentDisplay();

      // Analytics: update speaker stats
      updateSpeakerStats(spk, result.text);

      // Update speaker participation display (every 3 entries to avoid too-frequent DOM updates)
      if (state.transcriptEntries.length % 3 === 0) {
        renderSpeakerParticipation();
      }

      // Update key topics (every 8 entries)
      if (state.transcriptEntries.length % 8 === 0) {
        renderKeyTopics();
      }

      // Save to history periodically (every 5 transcript entries)
      if (state.transcriptEntries.length % 5 === 0) {
        saveMeetingToHistory();
      }
    } else {
      state.interimText = result.text;
      // Show interim captions too (more responsive feel)
      showCaption('', result.text, false);
    }
    renderTranscript();
  }

  /** Apply participant names entered by the user to replace Speaker 1, 2, etc. */
  function applyParticipantNames(input) {
    if (!input || !input.trim()) return;
    const names = input.split(',').map(n => n.trim()).filter(n => n.length > 0);
    if (names.length === 0) return;

    // Store for future speaker ID resolution
    participantNames = names;

    // Collect unique speaker labels currently in the transcript, in order of first appearance
    const seen = new Set();
    const orderedSpeakers = [];
    for (const e of state.transcriptEntries) {
      if (!seen.has(e.speaker)) {
        seen.add(e.speaker);
        orderedSpeakers.push(e.speaker);
      }
    }

    // Map each existing speaker label to the corresponding provided name
    const renameMap = {};
    for (let i = 0; i < orderedSpeakers.length && i < names.length; i++) {
      renameMap[orderedSpeakers[i]] = names[i];
      // Also update speakerNameMap so future transcription uses these names
      // Use _speakerLabelToKey for correct key in dual-stream mode
      const mapKey = _speakerLabelToKey(orderedSpeakers[i]) || String(i);
      speakerNameMap[mapKey] = names[i];
    }

    // Rename all transcript entries
    state.transcriptEntries.forEach(e => {
      if (renameMap[e.speaker]) e.speaker = renameMap[e.speaker];
    });

    // Rename speaker in live action items
    state.liveActionItems.forEach(item => {
      if (renameMap[item.speaker]) item.speaker = renameMap[item.speaker];
    });

    // Recalculate stats with new names
    recalculateSpeakerStats();

    renderTranscript();
    renderSpeakerParticipation();
    updateLiveActionDisplay();
    saveMeetingToHistory();
    setHint(`Applied ${names.length} participant name${names.length > 1 ? 's' : ''}: ${names.join(', ')}`);
  }

  /** Rename a speaker across all transcript entries */
  function renameSpeaker(currentName) {
    const newName = prompt(`Enter the actual name for "${currentName}":`, currentName);
    if (!newName || newName.trim() === '' || newName.trim() === currentName) return;
    const trimmed = newName.trim();

    // Update all transcript entries with this speaker name
    state.transcriptEntries.forEach(e => {
      if (e.speaker === currentName) e.speaker = trimmed;
    });

    // Update live action items
    state.liveActionItems.forEach(item => {
      if (item.speaker === currentName) item.speaker = trimmed;
    });

    // Update the speakerNameMap so future entries use this name
    for (const [key, val] of Object.entries(speakerNameMap)) {
      if (val === currentName) {
        speakerNameMap[key] = trimmed;
        break;
      }
    }

    // Recalculate stats with new name
    recalculateSpeakerStats();

    // Re-render and persist
    renderTranscript();
    renderSpeakerParticipation();
    updateLiveActionDisplay();
    saveMeetingToHistory();
  }

  function renderTranscript() {
    const list = document.getElementById('ai-t-transcript-list');
    if (!list) return;

    let html = state.transcriptEntries.map((e, i) => `
      <div class="ai-t-entry${i === state.selectedEntryIdx ? ' ai-t-selected' : ''}" data-idx="${i}">
        <span class="ai-t-ts">[${e.timestamp}]</span>
        <span class="ai-t-spk ai-t-spk-editable" data-speaker="${esc(e.speaker)}" title="Click to rename this speaker">${esc(e.speaker)}:</span>
        <span>${esc(e.text)}</span>
      </div>`).join('');

    if (state.interimText) {
      html += `<div class="ai-t-entry interim"><span>${esc(state.interimText)}</span></div>`;
    }

    if (!html) {
      html = '<div class="ai-t-empty">Start recording — live transcript will appear here.</div>';
    }

    list.innerHTML = html;

    // Attach click handlers to select a transcript entry for AI context
    list.querySelectorAll('.ai-t-entry[data-idx]').forEach(el => {
      el.addEventListener('click', (evt) => {
        // Don't select entry when clicking speaker name to rename
        if (evt.target.classList.contains('ai-t-spk-editable')) return;
        const idx = parseInt(el.dataset.idx);
        // Toggle selection
        if (state.selectedEntryIdx === idx) {
          state.selectedEntryIdx = -1;
          el.classList.remove('ai-t-selected');
          updateAssistHint(null);
        } else {
          // Deselect previous
          list.querySelectorAll('.ai-t-selected').forEach(s => s.classList.remove('ai-t-selected'));
          state.selectedEntryIdx = idx;
          el.classList.add('ai-t-selected');
          const entry = state.transcriptEntries[idx];
          updateAssistHint(entry);
        }
      });
    });

    // Auto-scroll the pane (which is the scrollable container)
    const pane = document.getElementById('ai-t-pane-transcript');
    if (pane) pane.scrollTop = pane.scrollHeight;

    // Attach click handlers to speaker labels for renaming
    list.querySelectorAll('.ai-t-spk-editable').forEach(spkEl => {
      spkEl.addEventListener('click', (evt) => {
        evt.stopPropagation();
        const currentName = spkEl.dataset.speaker;
        renameSpeaker(currentName);
      });
    });
  }

  /** Update the AI assistant hint when a transcript entry is selected */
  function updateAssistHint(entry) {
    const answerEl = document.getElementById('ai-t-assist-answer');
    if (!answerEl) return;
    if (entry) {
      answerEl.innerHTML = `📌 Selected: <strong>"${esc(entry.text.substring(0, 80))}${entry.text.length > 80 ? '…' : ''}"</strong><br>Click <strong>💡 Ask AI</strong> for suggestions or <strong>❓ Answer</strong> to get an answer.`;
    } else {
      answerEl.innerHTML = 'Click a transcript entry to select it, then click <strong>💡 Ask AI</strong> for help.';
    }
  }

  // ── Render Summary ────────────────────────────────────────────────────────────
  function renderSummary() {
    const el = document.getElementById('ai-t-summary-body');
    if (!el || !state.meetingSummary) return;
    const s = state.meetingSummary;

    // Prefer the rich actionPlan; fall back to legacy actionItems
    const plan = (Array.isArray(s.actionPlan) && s.actionPlan.length > 0)
      ? s.actionPlan
      : (s.actionItems || []).map(a => ({
          task: a.action, owner: a.owner, deadline: a.deadline,
          priority: 'Medium', status: 'Not Started', dependencies: 'None', context: ''
        }));

    // Group action plan by owner for the "Who does what" view
    const byOwner = {};
    plan.forEach(item => {
      const owner = (item.owner || 'Unassigned').trim() || 'Unassigned';
      if (!byOwner[owner]) byOwner[owner] = [];
      byOwner[owner].push(item);
    });

    const priorityClass = (p) => {
      const v = (p || '').toLowerCase();
      if (v === 'high')   return 'ai-t-prio-high';
      if (v === 'low')    return 'ai-t-prio-low';
      return 'ai-t-prio-med';
    };

    const planTableRows = plan.map(item => `
      <tr>
        <td class="ai-t-task">
          <div class="ai-t-task-title">${esc(item.task || item.action || '')}</div>
          ${item.context ? `<div class="ai-t-task-ctx">${esc(item.context)}</div>` : ''}
        </td>
        <td><span class="ai-t-owner-chip">${esc(item.owner || 'Unassigned')}</span></td>
        <td>${esc(item.deadline || 'TBD')}</td>
        <td><span class="ai-t-prio ${priorityClass(item.priority)}">${esc(item.priority || 'Medium')}</span></td>
        <td>${esc(item.dependencies || 'None')}</td>
      </tr>`).join('');

    const ownerSections = Object.keys(byOwner).sort().map(owner => `
      <div class="ai-t-owner-block">
        <div class="ai-t-owner-head">👤 ${esc(owner)} <span class="ai-t-owner-count">(${byOwner[owner].length})</span></div>
        <ul class="ai-t-owner-list">
          ${byOwner[owner].map(item => `
            <li>
              <span class="ai-t-prio ${priorityClass(item.priority)}">${esc(item.priority || 'Medium')}</span>
              <strong>${esc(item.task || item.action || '')}</strong>
              ${item.deadline && item.deadline !== 'TBD' ? `<span class="ai-t-due">⏰ ${esc(item.deadline)}</span>` : ''}
            </li>`).join('')}
        </ul>
      </div>`).join('');

    const sectionsHtml = (Array.isArray(s.sections) ? s.sections : [])
      .map(sec => `
        <div class="ai-t-sec">
          <h3>📌 ${esc(sec.heading || '')}</h3>
          <ul>${(sec.bullets || []).map(b => `<li>${esc(b)}</li>`).join('')}</ul>
        </div>`).join('');

    const todoHtml = (Array.isArray(s.todoList) && s.todoList.length > 0) ? `
      <div class="ai-t-sec">
        <h3>☑️ To-Do List <span class="ai-t-count-badge">${s.todoList.length}</span></h3>
        <p class="ai-t-sec-sub">Every concrete commitment from the meeting. Click the checkbox to mark an item done — it stays checked for this meeting.</p>
        <ul class="ai-t-todo-list">
          ${s.todoList.map((t, i) => `
            <li class="ai-t-todo-item${t.done ? ' done' : ''}">
              <label>
                <input type="checkbox" class="ai-t-todo-chk" data-idx="${i}" ${t.done ? 'checked' : ''}>
                <span class="ai-t-todo-text">${esc(t.item || '')}</span>
              </label>
              ${t.owner ? `<span class="ai-t-owner-chip">${esc(t.owner)}</span>` : ''}
              ${t.due && t.due !== 'TBD' ? `<span class="ai-t-due">⏰ ${esc(t.due)}</span>` : ''}
            </li>`).join('')}
        </ul>
      </div>` : '';

    const risksHtml = (Array.isArray(s.risksAndBlockers) && s.risksAndBlockers.length > 0) ? `
      <div class="ai-t-sec">
        <h3>⚠️ Risks & Blockers</h3>
        <ul>${s.risksAndBlockers.map(r => `<li>${esc(r)}</li>`).join('')}</ul>
      </div>` : '';

    const quotesHtml = (Array.isArray(s.quotesOfNote) && s.quotesOfNote.length > 0) ? `
      <div class="ai-t-sec">
        <h3>💬 Quotes of Note</h3>
        <ul>${s.quotesOfNote.map(q => `<li><em>"${esc(q)}"</em></li>`).join('')}</ul>
      </div>` : '';

    el.innerHTML = `
      ${s.headline ? `<div class="ai-t-headline">${esc(s.headline)}</div>` : ''}

      <div class="ai-t-sec">
        <h3>📋 Meeting Summary</h3>
        <p>${esc(s.summary || '')}</p>
        ${s.meetingTopic ? `<p class="ai-t-meta"><strong>Topic:</strong> ${esc(s.meetingTopic)}</p>` : ''}
        ${s.sentiment ? `<p class="ai-t-meta"><strong>Overall sentiment:</strong> ${esc(s.sentiment)}</p>` : ''}
      </div>

      ${sectionsHtml}

      ${(s.keyDecisions || []).length > 0 ? `
      <div class="ai-t-sec">
        <h3>✅ Key Decisions</h3>
        <ul>${(s.keyDecisions || []).map(d => `<li>${esc(d)}</li>`).join('')}</ul>
      </div>` : ''}

      ${(s.discussionHighlights || []).length > 0 ? `
      <div class="ai-t-sec">
        <h3>💬 Discussion Highlights</h3>
        <ul>${(s.discussionHighlights || []).map(d => `<li>${esc(d)}</li>`).join('')}</ul>
      </div>` : ''}

      ${plan.length > 0 ? `
      <div class="ai-t-sec">
        <h3>🎯 Action Plan <span class="ai-t-count-badge">${plan.length}</span></h3>
        <p class="ai-t-sec-sub">Detailed action plan with owner, deadline, priority, and dependencies.</p>
        <table class="ai-t-tbl ai-t-action-plan-tbl">
          <thead>
            <tr>
              <th>Task</th>
              <th>Owner</th>
              <th>Deadline</th>
              <th>Priority</th>
              <th>Dependencies</th>
            </tr>
          </thead>
          <tbody>${planTableRows}</tbody>
        </table>
      </div>

      <div class="ai-t-sec">
        <h3>👥 Who Does What</h3>
        <p class="ai-t-sec-sub">Action plan grouped by owner — see at a glance what each person committed to.</p>
        <div class="ai-t-owner-grid">${ownerSections}</div>
      </div>` : `
      <div class="ai-t-sec">
        <h3>🎯 Action Plan</h3>
        <p class="ai-t-empty-inline">No action items were captured in this meeting.</p>
      </div>`}

      ${(s.nextSteps || []).length > 0 ? `
      <div class="ai-t-sec">
        <h3>➡️ Next Steps</h3>
        <ul>${(s.nextSteps || []).map(d => `<li>${esc(d)}</li>`).join('')}</ul>
      </div>` : ''}

      ${(s.openQuestions || []).length > 0 ? `
      <div class="ai-t-sec">
        <h3>❓ Open Questions</h3>
        <ul>${(s.openQuestions || []).map(d => `<li>${esc(d)}</li>`).join('')}</ul>
      </div>` : ''}

      ${todoHtml}
      ${risksHtml}
      ${quotesHtml}
    `;
    el.classList.remove('ai-t-empty');

    // Wire todo checkboxes — persist in state so re-renders keep the state
    el.querySelectorAll('.ai-t-todo-chk').forEach(chk => {
      chk.addEventListener('change', (e) => {
        const idx = parseInt(e.target.dataset.idx, 10);
        if (!Number.isNaN(idx) && state.meetingSummary?.todoList?.[idx]) {
          state.meetingSummary.todoList[idx].done = e.target.checked;
          e.target.closest('.ai-t-todo-item')?.classList.toggle('done', e.target.checked);
        }
      });
    });

    // Show follow-up email bar
    const followupBar = document.getElementById('ai-t-followup-bar');
    if (followupBar) followupBar.style.display = '';
  }

  // ── Render Requirements ───────────────────────────────────────────────────────
  function renderRequirements() {
    const el = document.getElementById('ai-t-req-body');
    if (!el || !state.requirements) return;
    const r = state.requirements;

    const sections = [
      ['businessRequirements',    '💼 Business Requirements'],
      ['functionalRequirements',  '⚙️ Functional Requirements'],
      ['nonFunctionalRequirements','📊 Non-Functional Requirements'],
      ['integrationRequirements', '🔗 Integration Requirements'],
      ['automationOpportunities', '🤖 Automation Opportunities'],
      ['risks',                   '⚠️ Risks & Dependencies'],
      ['openQuestions',           '❓ Open Questions'],
    ];

    let html = '';
    for (const [key, title] of sections) {
      const items = r[key];
      if (!items?.length) continue;
      html += `<div class="ai-t-sec"><h3>${title}</h3><ul>`;
      for (const item of items) {
        const desc = esc(item.description || item.question || '');
        const id   = item.id ? `<strong>${esc(item.id)}</strong> ` : '';
        const pri  = item.priority
          ? ` <span class="badge badge-${(item.priority||'').toLowerCase()}">${esc(item.priority)}</span>`
          : '';
        html += `<li>${id}${desc}${pri}</li>`;
      }
      html += '</ul></div>';
    }

    el.innerHTML = html || '<p>No requirements extracted.</p>';
    el.classList.remove('ai-t-empty');
  }

  // ── Render Blueprint ──────────────────────────────────────────────────────────
  function renderBlueprint() {
    const el = document.getElementById('ai-t-bp-body');
    if (!el || !state.zohoBlueprint) return;
    const bp = state.zohoBlueprint;
    let html = '';

    if (bp.projectOverview) {
      const p = bp.projectOverview;
      html += `<div class="ai-t-sec">
        <h3>📋 ${esc(p.title || 'Project Overview')}</h3>
        <p>${esc(p.description || '')}</p>
        <p><strong>Timeline:</strong> ${esc(p.estimatedTimeline || 'TBD')} &nbsp;|&nbsp;
           <strong>Complexity:</strong> ${esc(p.complexity || 'TBD')}</p>
      </div>`;
    }

    if (bp.recommendedProducts?.length) {
      html += '<div class="ai-t-sec"><h3>🏢 Recommended Zoho Products</h3><ul>';
      for (const p of bp.recommendedProducts) {
        html += `<li><strong>${esc(p.product)}</strong>${p.isPrimary?' (Primary)':''} — ${esc(p.purpose)} [${esc(p.licenseTier||'')}]</li>`;
      }
      html += '</ul></div>';
    }

    if (bp.modules?.length) {
      html += '<div class="ai-t-sec"><h3>📦 Modules &amp; Fields</h3>';
      for (const mod of bp.modules) {
        html += `<div class="ai-t-module">
          <h4>${esc(mod.product)} → ${esc(mod.moduleName)}</h4>
          <p>${esc(mod.description||'')}</p>
          <table class="ai-t-tbl">
            <thead><tr><th>Field</th><th>Type</th><th>Req</th></tr></thead>
            <tbody>${(mod.fields||[]).map(f =>
              `<tr><td>${esc(f.fieldName)}</td><td>${esc(f.fieldType)}</td><td>${f.required?'✓':''}</td></tr>`
            ).join('')}</tbody>
          </table>
        </div>`;
      }
      html += '</div>';
    }

    if (bp.workflows?.length) {
      html += '<div class="ai-t-sec"><h3>⚡ Workflows</h3><ul>';
      for (const w of bp.workflows) {
        html += `<li><strong>${esc(w.name)}</strong> (${esc(w.module||'')})<br>
          <span style="color:#6b7280">Trigger: ${esc(w.trigger||'')}</span></li>`;
      }
      html += '</ul></div>';
    }

    if (bp.blueprintStages?.length) {
      html += '<div class="ai-t-sec"><h3>🗺️ Blueprint Stages</h3>';
      for (const stage of bp.blueprintStages) {
        html += `<h4>${esc(stage.name)}</h4><div class="ai-t-stages">`;
        for (const s of (stage.stages||[])) {
          html += `<span class="ai-t-stage">${esc(s.stageName)}</span>`;
        }
        html += '</div>';
      }
      html += '</div>';
    }

    if (bp.delugeScripts?.length) {
      html += '<div class="ai-t-sec"><h3>📝 Deluge Scripts</h3>';
      for (const sc of bp.delugeScripts) {
        html += `<div class="ai-t-module">
          <h4>${esc(sc.name)}</h4>
          <p>${esc(sc.purpose||'')}</p>
          <pre class="ai-t-code">${esc(sc.pseudocode||'')}</pre>
        </div>`;
      }
      html += '</div>';
    }

    if (bp.apiIntegrations?.length) {
      html += '<div class="ai-t-sec"><h3>🔌 API Integrations</h3><ul>';
      for (const a of bp.apiIntegrations) {
        html += `<li><strong>${esc(a.name)}</strong> — ${esc(a.direction||'')} via ${esc(a.method||'')} (${esc(a.frequency||'')})</li>`;
      }
      html += '</ul></div>';
    }

    if (bp.reports?.length) {
      html += '<div class="ai-t-sec"><h3>📊 Reports</h3><ul>';
      for (const rep of bp.reports) {
        html += `<li><strong>${esc(rep.name)}</strong> (${esc(rep.type||'')}) — ${esc(rep.schedule||'')}</li>`;
      }
      html += '</ul></div>';
    }

    if (bp.implementationPhases?.length) {
      html += '<div class="ai-t-sec"><h3>🚀 Implementation Phases</h3>';
      for (const ph of bp.implementationPhases) {
        html += `<h4>Phase ${ph.phase}: ${esc(ph.name)} (${esc(ph.duration||'')})</h4><ul>`;
        (ph.tasks||[]).forEach(t => { html += `<li>${esc(t)}</li>`; });
        html += '</ul>';
      }
      html += '</div>';
    }

    el.innerHTML = html || '<p>No blueprint generated.</p>';
    el.classList.remove('ai-t-empty');
  }

  // ── Render History ────────────────────────────────────────────────────────────
  async function renderHistory() {
    const el = document.getElementById('ai-t-history-body');
    if (!el) return;

    const history = await loadMeetingHistory();
    const countEl = document.getElementById('ai-t-history-count');
    const listEl = document.getElementById('ai-t-history-list');
    const toolbar = document.getElementById('ai-t-history-toolbar');

    if (countEl) countEl.textContent = `(${history.length} meeting${history.length !== 1 ? 's' : ''})`;

    if (history.length === 0) {
      if (listEl) {
        listEl.innerHTML = '<div class="ai-t-history-empty">No previous meetings found. Start recording to create your first meeting transcript.</div>';
      }
      if (toolbar) toolbar.style.display = 'none';
      el.classList.remove('ai-t-empty');
      return;
    }

    // Show toolbar when there are meetings
    if (toolbar) toolbar.style.display = 'flex';

    let html = '';
    for (const meeting of history) {
      const date = new Date(meeting.date);
      const dateStr = date.toLocaleDateString();
      const timeStr = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      const hasAnalysis = meeting.hasAnalysis ? '✨ Analyzed' : '📝 Transcript only';

      html += `
        <div class="ai-t-history-item" data-meeting-id="${esc(meeting.id)}">
          <input type="checkbox" class="ai-t-history-cb" data-mid="${esc(meeting.id)}">
          <div class="ai-t-history-info" style="flex:1;min-width:0;">
            <div class="ai-t-history-date">${esc(dateStr)} ${esc(timeStr)}</div>
            <div class="ai-t-history-platform">${esc(meeting.platform)} • ${esc(meeting.transcriptCount)} entries • ${hasAnalysis}</div>
          </div>
          <div class="ai-t-history-actions">
            <button class="ai-t-history-btn ai-t-history-load" title="Load this meeting">📂 Load</button>
            <button class="ai-t-history-btn ai-t-history-delete" title="Delete this meeting">🗑️</button>
          </div>
        </div>
      `;
    }

    if (listEl) listEl.innerHTML = html;
    el.classList.remove('ai-t-empty');

    // ── Wire up individual item buttons ──
    listEl?.querySelectorAll('.ai-t-history-item').forEach(item => {
      const meetingId = item.dataset.meetingId;
      item.querySelector('.ai-t-history-load')?.addEventListener('click', async () => {
        setHint('📂 Loading meeting…');
        await loadMeetingFromHistory(meetingId);
      });
      item.querySelector('.ai-t-history-delete')?.addEventListener('click', async () => {
        if (confirm('Delete this meeting from history?')) {
          await deleteMeetingFromHistory(meetingId);
          renderHistory();
          setHint('🗑️ Meeting deleted.');
        }
      });
    });

    // ── Wire up toolbar: checkboxes, select all, delete selected, clear all ──
    const selectAllCb = document.getElementById('ai-t-history-select-all');
    const deleteSelectedBtn = document.getElementById('ai-t-history-delete-selected');
    const clearAllBtn = document.getElementById('ai-t-history-clear-all');

    const updateDeleteSelectedState = () => {
      const checked = listEl?.querySelectorAll('.ai-t-history-cb:checked') || [];
      if (deleteSelectedBtn) {
        deleteSelectedBtn.disabled = checked.length === 0;
        deleteSelectedBtn.textContent = checked.length > 0
          ? `🗑️ Delete Selected (${checked.length})`
          : '🗑️ Delete Selected';
      }
    };

    // Individual checkboxes
    listEl?.querySelectorAll('.ai-t-history-cb').forEach(cb => {
      cb.addEventListener('change', () => {
        updateDeleteSelectedState();
        // Update "Select All" checkbox state
        const allCbs = listEl.querySelectorAll('.ai-t-history-cb');
        const checkedCbs = listEl.querySelectorAll('.ai-t-history-cb:checked');
        if (selectAllCb) selectAllCb.checked = allCbs.length === checkedCbs.length;
      });
    });

    // Select All
    if (selectAllCb) {
      selectAllCb.checked = false;
      selectAllCb.addEventListener('change', () => {
        listEl?.querySelectorAll('.ai-t-history-cb').forEach(cb => {
          cb.checked = selectAllCb.checked;
        });
        updateDeleteSelectedState();
      });
    }

    // Delete Selected
    if (deleteSelectedBtn) {
      deleteSelectedBtn.addEventListener('click', async () => {
        const checkedIds = [];
        listEl?.querySelectorAll('.ai-t-history-cb:checked').forEach(cb => {
          checkedIds.push(cb.dataset.mid);
        });
        if (checkedIds.length === 0) return;
        if (!confirm(`Delete ${checkedIds.length} selected meeting${checkedIds.length > 1 ? 's' : ''}?`)) return;
        for (const id of checkedIds) {
          await deleteMeetingFromHistory(id);
        }
        renderHistory();
        setHint(`🗑️ Deleted ${checkedIds.length} meeting${checkedIds.length > 1 ? 's' : ''}.`);
      });
    }

    // Clear All
    if (clearAllBtn) {
      clearAllBtn.addEventListener('click', async () => {
        if (!confirm(`Delete ALL ${history.length} meetings from history? This cannot be undone.`)) return;
        if (!isContextValid()) return;
        try { await chrome.storage.local.set({ [STORAGE_KEY]: [] }); }
        catch (err) { if (err?.message?.includes('Extension context invalidated')) { _contextInvalidated = true; showRefreshBanner(); return; } throw err; }
        renderHistory();
        setHint('🗑️ All meeting history cleared.');
      });
    }
  }

  // ── Export ────────────────────────────────────────────────────────────────────
  function enableAllExports() {
    document.querySelectorAll('.ai-t-exp-btn').forEach(b => b.disabled = false);
  }

  function doExport(fmt) {
    const lines = state.transcriptEntries.map(e => `[${e.timestamp}] ${e.speaker}: ${e.text}`);
    const txText = lines.join('\n');
    const stamp  = new Date().toISOString().slice(0,10).replace(/-/g,'');

    let content, filename, mime;
    switch (fmt) {
      case 'txt':
        content = txText; filename = `transcript_${stamp}.txt`; mime = 'text/plain'; break;
      case 'md':
        content = mdTranscript(); filename = `transcript_${stamp}.md`; mime = 'text/markdown'; break;
      case 'json':
        content = JSON.stringify({
          transcript   : state.transcriptEntries,
          summary      : state.meetingSummary,
          requirements : state.requirements,
          zohoBlueprint: state.zohoBlueprint,
          liveActionItems: state.liveActionItems,
          keyMoments   : state.keyMoments,
          speakerStats : state.speakerStats
        }, null, 2);
        filename = `meeting_analysis_${stamp}.json`; mime = 'application/json'; break;
      case 'full':
        content = fullReport(); filename = `full_report_${stamp}.md`; mime = 'text/markdown'; break;
      case 'notion':
        content = notionExport(); filename = `meeting_${stamp}.md`; mime = 'text/markdown'; break;
      case 'confluence':
        content = confluenceExport(); filename = `meeting_${stamp}.txt`; mime = 'text/plain'; break;
      default: return;
    }
    download(content, filename, mime);
  }

  function mdTranscript() {
    let md = `# Meeting Transcript\n**Date:** ${new Date().toLocaleDateString()}\n\n`;
    state.transcriptEntries.forEach(e => { md += `**[${e.timestamp}] ${e.speaker}:** ${e.text}\n\n`; });
    return md;
  }

  function fullReport() {
    let md = `# AI Meeting Analysis Report\n**Generated:** ${new Date().toISOString()}\n\n---\n\n`;
    md += '## 1. Transcript\n\n';
    state.transcriptEntries.forEach(e => { md += `**[${e.timestamp}] ${e.speaker}:** ${e.text}\n\n`; });

    if (state.meetingSummary) {
      const s = state.meetingSummary;
      md += `---\n\n## 2. Meeting Summary\n\n${s.summary||''}\n\n### Key Decisions\n\n`;
      (s.keyDecisions||[]).forEach(d => { md += `- ${d}\n`; });
      md += '\n### Action Items\n\n|Action|Owner|Deadline|\n|---|---|---|\n';
      (s.actionItems||[]).forEach(a => { md += `|${a.action}|${a.owner}|${a.deadline}|\n`; });
    }

    if (state.requirements) {
      md += '\n---\n\n## 3. Requirements\n\n';
      [['businessRequirements','Business'],['functionalRequirements','Functional'],
       ['nonFunctionalRequirements','Non-Functional'],['integrationRequirements','Integration'],
       ['automationOpportunities','Automation'],['risks','Risks'],['openQuestions','Open Questions']
      ].forEach(([k,t]) => {
        const items = state.requirements[k];
        if (items?.length) {
          md += `### ${t}\n\n`;
          items.forEach(i => { md += `- **${i.id||''}** ${i.description||i.question||''}\n`; });
          md += '\n';
        }
      });
    }

    if (state.zohoBlueprint) {
      const bp = state.zohoBlueprint;
      md += '---\n\n## 4. Zoho Implementation Blueprint\n\n';
      (bp.recommendedProducts||[]).forEach(p => {
        md += `- **${p.product}**${p.isPrimary?' (Primary)':''}: ${p.purpose}\n`;
      });
      (bp.modules||[]).forEach(m => {
        md += `\n### ${m.product} → ${m.moduleName}\n\n${m.description||''}\n\n`;
        md += '|Field|Type|Required|\n|---|---|---|\n';
        (m.fields||[]).forEach(f => { md += `|${f.fieldName}|${f.fieldType}|${f.required?'✓':''}|\n`; });
      });
      (bp.delugeScripts||[]).forEach(sc => {
        md += `\n### ${sc.name}\n\n${sc.purpose||''}\n\n\`\`\`deluge\n${sc.pseudocode||''}\n\`\`\`\n`;
      });
    }
    return md;
  }

  function download(content, filename, mime) {
    const a  = document.createElement('a');
    a.href   = URL.createObjectURL(new Blob([content], { type: mime }));
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(a.href);
  }

  // ── Panel UI helpers ──────────────────────────────────────────────────────────
  function updatePanelUI() {
    const startBtn   = document.getElementById('ai-t-start');
    const pauseBtn   = document.getElementById('ai-t-pause');
    const stopBtn    = document.getElementById('ai-t-stop');
    const analyzeBtn = document.getElementById('ai-t-analyze');
    const bookmarkBtn = document.getElementById('ai-t-bookmark');
    const shareBtn   = document.getElementById('ai-t-share');
    const timer      = document.getElementById('ai-t-timer');
    const recDot     = document.getElementById('ai-t-rec-dot');
    const intelBar   = document.getElementById('ai-t-intel-bar');

    const assistPanel = document.getElementById('ai-t-realtime-assist');

    if (state.isRecording) {
      startBtn.disabled = true;
      pauseBtn.disabled = false;
      stopBtn.disabled  = false;
      analyzeBtn.disabled = true;
      bookmarkBtn.disabled = false;
      if (shareBtn) shareBtn.disabled = true;
      timer.style.display = '';
      recDot.style.display = '';
      intelBar.style.display = '';
      if (assistPanel) assistPanel.style.display = '';
      pauseBtn.textContent = state.isPaused ? '▶ Resume' : '⏸ Pause';
      const badge = document.getElementById('ai-t-provider-badge');
      if (badge) badge.textContent = state.provider;
    } else {
      startBtn.disabled = false;
      pauseBtn.disabled = true;
      stopBtn.disabled  = true;
      bookmarkBtn.disabled = true;
      timer.style.display = 'none';
      recDot.style.display = 'none';
      intelBar.style.display = 'none';
      if (assistPanel) assistPanel.style.display = 'none';
      if (state.transcriptEntries.length > 0) {
        if (shareBtn) shareBtn.disabled = false;
        // Always enable Analyze for loaded/completed meetings so user can re-analyze
        analyzeBtn.disabled = false;
        // Enable ALL export buttons when there's transcript data
        document.querySelectorAll('.ai-t-exp-btn').forEach(b => b.disabled = false);
      }
    }
    updateAutoStartBadge();
  }

  function updateAutoStartBadge() {
    const badge = document.getElementById('ai-t-autostart-badge');
    const bar   = document.getElementById('ai-t-autostart-bar');
    const toggle = document.getElementById('ai-t-autostart-toggle');
    if (badge) badge.style.display = state.autoStart ? '' : 'none';
    if (bar)   bar.style.display   = state.autoStart ? '' : 'none';
    if (toggle) toggle.checked = state.autoStart;
  }

  function setError(msg) {
    const el = document.getElementById('ai-t-err');
    if (!el) return;
    if (!msg) { el.style.display = 'none'; el.className = ''; return; }

    // "ACTION REQUIRED:" prefix → render as a special instructional banner
    if (msg.startsWith('ACTION REQUIRED:')) {
      const body = msg.replace('ACTION REQUIRED:', '').trim();
      el.innerHTML =
        '<strong style="display:block;margin-bottom:3px">👆 Action required</strong>' +
        body;
      el.className = 'ai-t-action-required';
    } else {
      el.textContent = `⚠ ${msg}`;
      el.className = '';
    }
    el.style.display = '';
  }

  function setHint(msg) {
    const el = document.getElementById('ai-t-hint');
    if (el) el.innerHTML = msg;
  }

  function switchTab(name) {
    document.querySelectorAll('.ai-t-tab').forEach(t => t.classList.remove('active'));
    document.querySelectorAll('.ai-t-pane').forEach(p => p.classList.remove('active'));
    const tab = document.querySelector(`.ai-t-tab[data-tab="${name}"]`);
    const pane = document.getElementById(`ai-t-pane-${name}`);
    if (tab)  tab.classList.add('active');
    if (pane) pane.classList.add('active');

    // Load data when switching to specific tabs
    if (name === 'history') renderHistory();
    if (name === 'intelligence') renderIntelligencePanel();
  }

  // ── Timer ─────────────────────────────────────────────────────────────────────
  let timerInterval = null;
  function startTimer() {
    const el = document.getElementById('ai-t-timer-val');
    timerInterval = setInterval(() => {
      if (!state.startTime || state.isPaused) return;
      const s = Math.floor((Date.now() - state.startTime) / 1000);
      const h = String(Math.floor(s/3600)).padStart(2,'0');
      const m = String(Math.floor((s%3600)/60)).padStart(2,'0');
      const sec = String(s%60).padStart(2,'0');
      if (el) el.textContent = `${h}:${m}:${sec}`;
    }, 1000);
  }
  function stopTimer() {
    clearInterval(timerInterval);
    timerInterval = null;
  }

  // ── Utilities ─────────────────────────────────────────────────────────────────
  function fmtTimestamp(sec) {
    const m = String(Math.floor(sec/60)).padStart(2,'0');
    const s = String(Math.floor(sec%60)).padStart(2,'0');
    return `${m}:${s}`;
  }

  function esc(str) {
    const d = document.createElement('div');
    d.textContent = String(str || '');
    return d.innerHTML;
  }

  function bgMsg(msg) {
    if (!isContextValid()) return Promise.resolve({});
    return new Promise(resolve => {
      try {
        chrome.runtime.sendMessage(msg, resp => {
          if (chrome.runtime.lastError) resolve({});
          else resolve(resp || {});
        });
      } catch (err) {
        if (err?.message?.includes('Extension context invalidated')) {
          _contextInvalidated = true; showRefreshBanner();
        }
        resolve({});
      }
    });
  }

  // ── Real-Time Intelligence Render Functions ────────────────────────────────────

  /** Render speaker participation bars */
  function renderSpeakerParticipation() {
    const el = document.getElementById('ai-t-speaker-participation');
    if (!el) return;

    const speakers = Object.keys(state.speakerStats);
    if (speakers.length === 0) {
      el.innerHTML = '<div class="ai-t-empty">Speaker stats will appear once recording starts.</div>';
      return;
    }

    const totalWords = speakers.reduce((sum, s) => sum + (state.speakerStats[s].wordCount || 0), 0) || 1;
    const colors = ['c0','c1','c2','c3','c4','c5'];

    el.innerHTML = speakers.map((spk, i) => {
      const stats = state.speakerStats[spk];
      const pct = Math.round((stats.wordCount / totalWords) * 100);
      const color = colors[i % colors.length];
      return `
        <div class="ai-t-speaker-part-row">
          <span class="ai-t-speaker-part-name" title="${esc(spk)}">${esc(spk)}</span>
          <div class="ai-t-speaker-part-bar-wrap">
            <div class="ai-t-speaker-part-bar ai-t-spk-${color}" style="width:${Math.max(pct, 3)}%">
              <span class="ai-t-speaker-part-pct">${pct}%</span>
            </div>
          </div>
          <span class="ai-t-speaker-part-words">${stats.wordCount} words</span>
        </div>`;
    }).join('');
  }

  /** Update action items display */
  function updateLiveActionDisplay() {
    const countEl = document.querySelector('#ai-t-live-actions .ai-t-action-count');
    if (countEl) countEl.textContent = `${state.liveActionItems.length} action items detected`;

    // Update count badge
    const badge = document.getElementById('ai-t-action-count-badge');
    if (badge) badge.textContent = state.liveActionItems.length;

    const listEl = document.getElementById('ai-t-live-action-list');
    if (!listEl) return;

    if (state.liveActionItems.length === 0) {
      listEl.innerHTML = '<div class="ai-t-empty">Action items will be detected automatically during recording.</div>';
      return;
    }

    listEl.innerHTML = state.liveActionItems.map(item => `
      <div class="ai-t-action-item ${item.completed ? 'completed' : ''}" data-id="${item.id}">
        <input type="checkbox" class="ai-t-action-checkbox" ${item.completed ? 'checked' : ''}
          onchange="this.closest('.ai-t-action-item').classList.toggle('completed')">
        <div class="ai-t-action-text">
          ${esc(item.text)}
          <div class="ai-t-action-meta">${esc(item.speaker)} at ${esc(item.timestamp)}</div>
        </div>
      </div>
    `).join('');
  }

  /** Update the sentiment badge and chart */
  function updateSentimentDisplay() {
    // Update current sentiment badge
    const badgeEl = document.getElementById('ai-t-sentiment-current');
    if (badgeEl) {
      badgeEl.className = 'ai-t-sentiment-badge ' + state.currentSentiment;
      const labels = { positive: 'Positive', negative: 'Negative', neutral: 'Neutral' };
      const emojis = { positive: '😊', negative: '😟', neutral: '😐' };
      badgeEl.textContent = `${emojis[state.currentSentiment] || '😐'} ${labels[state.currentSentiment] || 'Neutral'}`;
    }

    // Update the bar in the intelligence bar (top of panel)
    const dotEl = document.querySelector('.ai-t-sentiment-dot');
    const labelEl = document.getElementById('ai-t-sentiment-label');
    if (dotEl) dotEl.className = 'ai-t-sentiment-dot ' + state.currentSentiment;
    if (labelEl) labelEl.textContent = state.currentSentiment.charAt(0).toUpperCase() + state.currentSentiment.slice(1);

    renderSentimentChart();
  }

  /** Render the new visual sentiment timeline */
  function renderSentimentChart() {
    const chartEl = document.getElementById('ai-t-sentiment-timeline');
    if (!chartEl) return;

    if (state.sentimentHistory.length === 0) {
      chartEl.innerHTML = '<div class="ai-t-empty">Sentiment will be tracked during recording.</div>';
      const legend = document.getElementById('ai-t-sentiment-legend');
      if (legend) legend.style.display = 'none';
      const summary = document.getElementById('ai-t-sentiment-summary');
      if (summary) summary.style.display = 'none';
      return;
    }

    // Show last 40 sentiment samples as a centered bar chart
    const recent = state.sentimentHistory.slice(-40);

    const barsHtml = recent.map(s => {
      // Positive bars grow upward from center, negative grow downward
      const absScore = Math.abs(s.score);
      if (s.sentiment === 'neutral') {
        return `<div class="ai-t-sbar neutral" style="height:4px" title="Neutral (${s.timestamp})"></div>`;
      }
      const height = Math.round(absScore * 28 + 4);
      return `<div class="ai-t-sbar ${s.sentiment}" style="height:${height}px" title="${s.sentiment}: ${s.score.toFixed(2)} (${s.timestamp})"></div>`;
    }).join('');

    chartEl.innerHTML = `<div class="ai-t-sentiment-bars">${barsHtml}</div>`;

    // Show legend
    const legend = document.getElementById('ai-t-sentiment-legend');
    if (legend) legend.style.display = 'flex';

    // Compute summary percentages
    const total = state.sentimentHistory.length;
    const posCount = state.sentimentHistory.filter(s => s.sentiment === 'positive').length;
    const negCount = state.sentimentHistory.filter(s => s.sentiment === 'negative').length;
    const neuCount = total - posCount - negCount;
    const posPct = Math.round((posCount / total) * 100);
    const negPct = Math.round((negCount / total) * 100);
    const neuPct = 100 - posPct - negPct;

    const summaryEl = document.getElementById('ai-t-sentiment-summary');
    if (summaryEl) {
      summaryEl.style.display = 'flex';
      summaryEl.innerHTML = `
        <span class="ai-t-sentiment-stat pos">${posPct}% Positive</span>
        <span class="ai-t-sentiment-stat neu">${neuPct}% Neutral</span>
        <span class="ai-t-sentiment-stat neg">${negPct}% Negative</span>
      `;
    }
  }

  /** Extract and render key topics from transcript */
  function renderKeyTopics() {
    const el = document.getElementById('ai-t-key-topics');
    if (!el) return;

    if (state.transcriptEntries.length === 0) {
      el.innerHTML = '<div class="ai-t-empty">Topics will be extracted during recording.</div>';
      return;
    }

    // Extract keywords from transcript — simple TF approach
    const stopWords = new Set(['the','a','an','is','are','was','were','be','been','being','have','has','had',
      'do','does','did','will','would','shall','should','may','might','must','can','could',
      'i','you','he','she','it','we','they','me','him','her','us','them','my','your','his',
      'its','our','their','this','that','these','those','am','not','no','so','if','or','and',
      'but','for','of','in','on','at','to','from','by','with','about','into','through','up',
      'out','off','over','under','again','then','once','here','there','when','where','why',
      'how','all','each','every','both','few','more','most','other','some','such','what',
      'which','who','whom','than','too','very','just','also','now','only','just','like',
      'going','think','know','get','got','yeah','yes','okay','ok','right','well','actually',
      'really','thing','things','something','let','said','say','one','two','get','go','come',
      'make','take','see','look','want','need','use','tell','give','find','work','call',
      'try','ask','put','keep','start','show','hear','play','run','move','live','believe',
      'hold','bring','happen','write','provide','sit','stand','lose','pay','meet','include',
      'continue','set','learn','change','lead','understand','watch','follow','stop','speak',
      'talk','turn','because','um','uh','gonna','kind','sort','maybe','probably','dont']);

    const wordFreq = {};
    const allText = state.transcriptEntries.map(e => e.text).join(' ').toLowerCase();
    const words = allText.split(/[^a-zA-Z]+/).filter(w => w.length >= 4 && !stopWords.has(w));

    for (const w of words) {
      wordFreq[w] = (wordFreq[w] || 0) + 1;
    }

    // Also detect 2-word phrases (bigrams)
    for (let i = 0; i < words.length - 1; i++) {
      const bigram = words[i] + ' ' + words[i+1];
      if (!stopWords.has(words[i]) && !stopWords.has(words[i+1])) {
        wordFreq[bigram] = (wordFreq[bigram] || 0) + 1;
      }
    }

    // Filter to meaningful topics (frequency >= 2)
    const topics = Object.entries(wordFreq)
      .filter(([w, c]) => c >= 2 && w.length >= 4)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 12);

    if (topics.length === 0) {
      el.innerHTML = '<div class="ai-t-empty">Keep talking — topics will emerge as the conversation develops.</div>';
      return;
    }

    const maxCount = topics[0][1];
    const colorClasses = ['c0','c1','c2','c3','c4','c5'];

    el.innerHTML = topics.map(([word, count], i) => {
      const sizeClass = count >= maxCount * 0.7 ? 'size-lg' : count >= maxCount * 0.4 ? 'size-md' : 'size-sm';
      const colorClass = colorClasses[i % colorClasses.length];
      return `<span class="ai-t-topic-tag ${sizeClass} ai-t-topic-${colorClass}" title="Mentioned ${count} times">${esc(word)}</span>`;
    }).join('');
  }

  /** Render key moments list */
  function renderKeyMoments() {
    // Update count badge
    const badge = document.getElementById('ai-t-km-count-badge');
    if (badge) badge.textContent = state.keyMoments.length;

    // Also update the old counter
    const countEl = document.querySelector('#ai-t-km-count span');
    if (countEl) countEl.textContent = `${state.keyMoments.length} bookmarks`;

    const listEl = document.getElementById('ai-t-key-moments-list');
    if (!listEl) return;

    if (state.keyMoments.length === 0) {
      listEl.innerHTML = '<div class="ai-t-empty">Press <strong>🔖 Moment</strong> or <strong>Ctrl+B</strong> to bookmark important moments.</div>';
      return;
    }

    listEl.innerHTML = state.keyMoments.map(km => `
      <div class="ai-t-key-moment" data-index="${km.transcriptIndex}">
        <span class="ai-t-km-time">${esc(km.timestamp)}</span>
        <span class="ai-t-km-note">${esc(km.note)}</span>
      </div>
    `).join('');

    // Click to scroll to transcript position
    listEl.querySelectorAll('.ai-t-key-moment').forEach(el => {
      el.onclick = () => {
        const idx = parseInt(el.dataset.index);
        const entries = document.querySelectorAll('.ai-t-entry');
        if (entries[idx]) {
          entries[idx].scrollIntoView({ behavior: 'smooth', block: 'center' });
          entries[idx].style.background = '#fef3c7';
          setTimeout(() => entries[idx].style.background = '', 2000);
        }
      };
    });
  }

  /** Main render for the Intelligence panel */
  function renderIntelligencePanel() {
    renderSpeakerParticipation();
    updateLiveActionDisplay();
    renderKeyMoments();
    renderSentimentChart();
    renderKeyTopics();
  }

  // ── Analytics Render Functions ──────────────────────────────────────────────────
  function renderMeetingScore() {
    const score = state.meetingScore || calculateMeetingScore();
    if (!score) return '';
    const emoji = score.overall >= 80 ? '🌟' : score.overall >= 60 ? '👍' : '📈';
    return `
      <div class="ai-t-sec">
        <h3>${emoji} Meeting Score</h3>
        <div class="ai-t-score-card">
          <div class="ai-t-score-num">${score.overall}</div>
          <div class="ai-t-score-label">Overall Effectiveness</div>
          <div class="ai-t-score-breakdown">
            <div class="ai-t-score-item">
              <div class="ai-t-score-item-val">${score.engagement}</div>
              <div class="ai-t-score-item-lbl">Engagement</div>
            </div>
            <div class="ai-t-score-item">
              <div class="ai-t-score-item-val">${score.balance}</div>
              <div class="ai-t-score-item-lbl">Balance</div>
            </div>
            <div class="ai-t-score-item">
              <div class="ai-t-score-item-val">${score.actionability}</div>
              <div class="ai-t-score-item-lbl">Actionability</div>
            </div>
          </div>
        </div>
      </div>
    `;
  }

  function renderAnalytics() {
    // Update stats
    const duration = state.startTime ? Math.floor((Date.now() - state.startTime) / 1000) : 0;
    const durEl = document.getElementById('ai-t-stat-duration');
    if (durEl) durEl.textContent = fmtTimestamp(duration);
    
    const wordsEl = document.getElementById('ai-t-stat-words');
    if (wordsEl) wordsEl.textContent = state.totalWords.toLocaleString();
    
    const segEl = document.getElementById('ai-t-stat-segments');
    if (segEl) segEl.textContent = state.transcriptEntries.length;
    
    const spkEl = document.getElementById('ai-t-stat-speakers');
    if (spkEl) spkEl.textContent = Object.keys(state.speakerStats).length;

    // Meeting cost
    const costEl = document.getElementById('ai-t-stat-cost');
    if (costEl) costEl.textContent = `$${calculateMeetingCost()}`;

    // Meeting score (inject before speaker analytics)
    const analyticsBody = document.getElementById('ai-t-analytics-body');
    const existingScore = analyticsBody?.querySelector('.ai-t-sec:first-child');
    if (analyticsBody && (state.meetingScore || state.transcriptEntries.length > 0)) {
      const scoreHtml = renderMeetingScore();
      if (scoreHtml) {
        const scoreDiv = document.createElement('div');
        scoreDiv.id = 'ai-t-score-section';
        scoreDiv.innerHTML = scoreHtml;
        // Insert or replace score section
        const prev = document.getElementById('ai-t-score-section');
        if (prev) prev.replaceWith(scoreDiv);
        else analyticsBody.insertBefore(scoreDiv, analyticsBody.firstChild);
      }
    }

    const speakerEl = document.getElementById('ai-t-speaker-analytics');
    if (speakerEl) {
      const speakers = Object.entries(state.speakerStats);
      if (speakers.length === 0) {
        speakerEl.innerHTML = '<div class="ai-t-empty">Speaker statistics will appear during recording.</div>';
      } else {
        speakerEl.innerHTML = speakers.map(([name, stats]) => `
          <div class="ai-t-speaker-row">
            <span class="ai-t-speaker-name">${esc(name)}</span>
            <div class="ai-t-speaker-stats">
              <span>📝 ${stats.wordCount} words</span>
              <span>💬 ${stats.segments} segments</span>
              <span>⏱️ ${Math.round(stats.talkTime)}s talk time</span>
            </div>
          </div>
        `).join('');
      }
    }
    
    // Talk time distribution chart
    renderTalkTimeChart();
  }

  function renderTalkTimeChart() {
    const chartEl = document.getElementById('ai-t-talk-time-chart');
    if (!chartEl) return;
    
    const speakers = Object.entries(state.speakerStats);
    if (speakers.length === 0) {
      chartEl.innerHTML = '<div class="ai-t-empty">Talk time distribution will be calculated during recording.</div>';
      return;
    }
    
    const colors = ['#667eea', '#22c55e', '#f59e0b', '#ef4444', '#8b5cf6', '#06b6d4'];
    const total = speakers.reduce((sum, [_, s]) => sum + s.talkTime, 0) || 1;
    
    chartEl.innerHTML = `
      <div class="ai-t-talk-bar">
        ${speakers.map(([name, stats], i) => {
          const pct = (stats.talkTime / total * 100).toFixed(1);
          if (pct < 5) return '';
          return `<div class="ai-t-talk-segment" style="width:${pct}%;background:${colors[i % colors.length]}">${pct}%</div>`;
        }).join('')}
      </div>
      <div style="display:flex;flex-wrap:wrap;gap:8px;margin-top:8px">
        ${speakers.map(([name, stats], i) => `
          <span style="display:flex;align-items:center;gap:4px;font-size:11px">
            <span style="width:10px;height:10px;border-radius:50%;background:${colors[i % colors.length]}"></span>
            ${esc(name)}: ${(stats.talkTime / total * 100).toFixed(1)}%
          </span>
        `).join('')}
      </div>
    `;
  }

  // ── Global Search ───────────────────────────────────────────────────────────────
  async function performGlobalSearch() {
    const input = document.getElementById('ai-t-search-input');
    const query = input?.value?.trim();
    
    if (!query) return;
    
    state.searchQuery = query;
    state.searchResults = await globalSearch(query);
    renderSearchResults();
    switchTab('search');
  }

  function renderSearchResults() {
    const resultsEl = document.getElementById('ai-t-search-results');
    if (!resultsEl) return;
    
    if (state.searchResults.length === 0) {
      resultsEl.innerHTML = `<div class="ai-t-empty">No results found for "${esc(state.searchQuery)}"</div>`;
      return;
    }
    
    resultsEl.innerHTML = state.searchResults.map(result => {
      const date = new Date(result.date);
      return `
        <div class="ai-t-search-result">
          <div class="ai-t-search-header">
            <span class="ai-t-search-platform">${esc(result.platform)}</span>
            <span class="ai-t-search-date">${date.toLocaleDateString()} ${date.toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'})}</span>
          </div>
          <div>${result.matchCount} match${result.matchCount !== 1 ? 'es' : ''}</div>
          ${result.matches.slice(0, 3).map(m => `
            <div class="ai-t-search-match">
              ${m.type === 'transcript' ? `<strong>[${esc(m.timestamp)}] ${esc(m.speaker)}:</strong> ` : ''}
              ${highlightMatch(m.context, state.searchQuery)}
            </div>
          `).join('')}
          <button class="ai-t-history-btn" onclick="window.aiTranscriberLoadMeeting('${result.meetingId}')" style="margin-top:6px">📂 Load Meeting</button>
        </div>
      `;
    }).join('');
  }

  function highlightMatch(text, query) {
    const regex = new RegExp(`(${query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`, 'gi');
    return esc(text).replace(regex, '<span class="ai-t-search-highlight">$1</span>');
  }

  // ── Export Functions ────────────────────────────────────────────────────────────
  function notionExport() {
    let md = `# Meeting Notes\n\n`;
    md += `**Date:** ${new Date().toLocaleDateString()}\n`;
    md += `**Platform:** ${location.hostname}\n\n`;
    
    md += `## 📝 Transcript\n\n`;
    state.transcriptEntries.forEach(e => {
      md += `- **[${e.timestamp}] ${e.speaker}:** ${e.text}\n`;
    });
    
    if (state.keyMoments.length > 0) {
      md += `\n## 🔖 Key Moments\n\n`;
      state.keyMoments.forEach(km => {
        md += `- **${km.timestamp}:** ${km.note}\n`;
      });
    }
    
    if (state.liveActionItems.length > 0) {
      md += `\n## ✅ Action Items\n\n`;
      md += `- [ ] ${state.liveActionItems.map(a => a.text).join('\n- [ ] ')}\n`;
    }
    
    if (state.meetingSummary) {
      md += `\n## 📋 Summary\n\n${state.meetingSummary.summary || ''}\n`;
    }
    
    return md;
  }

  function confluenceExport() {
    let text = `h1. Meeting Notes\n\n`;
    text += `*Date:* ${new Date().toLocaleDateString()}\n`;
    text += `*Platform:* ${location.hostname}\n\n`;
    
    text += `h2. Transcript\n\n`;
    state.transcriptEntries.forEach(e => {
      text += `*[${e.timestamp}] ${e.speaker}:* ${e.text}\n`;
    });
    
    if (state.meetingSummary) {
      text += `\nh2. Summary\n\n${state.meetingSummary.summary || ''}\n`;
      
      if (state.meetingSummary.actionItems?.length) {
        text += `\nh2. Action Items\n\n`;
        text += `||Action||Owner||Deadline||\n`;
        state.meetingSummary.actionItems.forEach(a => {
          text += `|${a.action}|${a.owner}|${a.deadline}|\n`;
        });
      }
    }
    
    return text;
  }

  // ── Meeting Score ───────────────────────────────────────────────────────────────
  function calculateMeetingScore() {
    const entries  = state.transcriptEntries;
    if (entries.length === 0) return null;

    const speakers  = Object.keys(state.speakerStats).length;
    const totalTime = state.startTime ? (Date.now() - state.startTime) / 1000 : 1;
    const wpm       = (state.totalWords / totalTime) * 60;

    // Engagement: talk time vs silence, words per minute
    const engagementScore = Math.min(100, Math.round(
      (Math.min(wpm, 150) / 150) * 50 +
      (Math.min(speakers, 4) / 4) * 50
    ));

    // Balance: how evenly speakers split talk time (1 speaker = 20, 4 equal = 100)
    let balanceScore = 20;
    if (speakers > 1) {
      const times = Object.values(state.speakerStats).map(s => s.talkTime);
      const avg   = times.reduce((a, b) => a + b, 0) / times.length;
      const variance = times.reduce((a, b) => a + Math.pow(b - avg, 2), 0) / times.length;
      const stdDev = Math.sqrt(variance);
      const cv     = avg > 0 ? stdDev / avg : 1;
      balanceScore = Math.round(Math.max(0, 100 - cv * 100));
    }

    // Actionability: action items detected
    const actionScore = Math.min(100, state.liveActionItems.length * 20);

    // Overall (weighted)
    const overall = Math.round(engagementScore * 0.4 + balanceScore * 0.3 + actionScore * 0.3);

    return { overall, engagement: engagementScore, balance: balanceScore, actionability: actionScore };
  }

  // ── LLM config resolver ────────────────────────────────────────────────────
  /**
   * Resolve the effective LLM config from stored settings.
   * Returns { provider, model, apiKey, baseUrl, openaiCompatibleKey }.
   * openaiCompatibleKey is the OpenAI key to use for services that only support OpenAI
   * (ZohoBlueprintService, realtimeAIAssist). It can be overridden by llmApiKey.
   */
  function resolveLlmConfig(settings) {
    const provider = settings?.llmProvider || state.llmProvider || 'openai';
    const model    = settings?.llmModel    || state.llmModel    || '';
    const baseUrl  = settings?.llmBaseUrl  || state.llmBaseUrl  || '';
    let   apiKey   = settings?.llmApiKey   || state.llmApiKey   || '';
    // Fall back to openaiApiKey for OpenAI provider
    if (provider === 'openai' && !apiKey) apiKey = settings?.openaiApiKey || '';
    // openaiCompatibleKey for services that always use OpenAI (blueprints, realtime assist)
    const openaiCompatibleKey = settings?.openaiApiKey || apiKey || '';
    return { provider, model, apiKey, baseUrl, openaiCompatibleKey };
  }

  /**
   * Make an LLM chat completion call using the configured provider.
   * Returns the assistant's text content.
   */
  async function callLlm(llmConfig, messages, maxTokens = 400) {
    if (!isContextValid()) return Promise.reject(new Error('Extension context invalidated — please refresh the page.'));
    return new Promise((resolve, reject) => {
      try {
        chrome.runtime.sendMessage({
          type: 'CALL_LLM',
          llmConfig,
          messages,
          maxTokens,
          temperature: 0.7,
          jsonMode: false
        }, (response) => {
          if (chrome.runtime.lastError) {
            reject(new Error(chrome.runtime.lastError.message));
          } else if (!response || !response.success) {
            reject(new Error(response?.error || 'Unknown LLM Error'));
          } else {
            resolve(response.data);
          }
        });
      } catch (err) {
        if (err?.message?.includes('Extension context invalidated')) {
          _contextInvalidated = true; showRefreshBanner();
        }
        reject(err);
      }
    });
  }

  // ── Q&A ───────────────────────────────────────────────────────────────────────
  async function askQuestion(overrideQ) {
    const input   = document.getElementById('ai-t-qa-input');
    const question = overrideQ || input?.value?.trim();
    if (!question) return;

    if (state.transcriptEntries.length === 0) {
      setError('No transcript available to query. Please record a meeting first.');
      return;
    }

    const historyEl = document.getElementById('ai-t-qa-history');
    if (historyEl) {
      const loadingDiv = document.createElement('div');
      loadingDiv.className = 'ai-t-qa-loading';
      loadingDiv.textContent = `🤔 Thinking about: "${question}"…`;
      historyEl.prepend(loadingDiv);
    }

    if (input) input.value = '';

    try {
      const settings = await bgMsg({ type: 'GET_SETTINGS' });
      const llmConfig = resolveLlmConfig(settings);
      if (!llmConfig.apiKey) throw new Error(`No API key for LLM provider "${llmConfig.provider}" — open Settings.`);

      const transcript = state.transcriptEntries
        .map(e => `[${e.timestamp}] ${e.speaker}: ${e.text}`)
        .join('\n');

      const answer = await callLlm(llmConfig, [
        { role: 'system', content: 'You are a meeting assistant. Answer questions concisely based on the meeting transcript provided. If something was not discussed, say so clearly.' },
        { role: 'user', content: `Meeting transcript:\n${transcript}\n\nQuestion: ${question}` }
      ], 300);

      const qaItem = { question, answer, timestamp: new Date().toLocaleTimeString() };
      state.qaHistory.unshift(qaItem);

      // Remove loading indicator and render
      historyEl?.querySelector('.ai-t-qa-loading')?.remove();
      renderQAHistory();

    } catch (err) {
      const loadingEl = document.getElementById('ai-t-qa-history')?.querySelector('.ai-t-qa-loading');
      if (loadingEl) loadingEl.textContent = `⚠ ${err.message}`;
    }
  }

  function renderQAHistory() {
    const el = document.getElementById('ai-t-qa-history');
    if (!el) return;

    if (state.qaHistory.length === 0) {
      el.innerHTML = '<div class="ai-t-empty">Ask a question — OpenAI will answer based on your meeting transcript.</div>';
      return;
    }

    el.innerHTML = state.qaHistory.map(item => `
      <div class="ai-t-qa-item">
        <div class="ai-t-qa-q">❓ ${esc(item.question)}</div>
        <div class="ai-t-qa-a">${esc(item.answer)}</div>
      </div>
    `).join('');
  }

  // ── Share / Auto-Send ──────────────────────────────────────────────────────────
  function buildSummaryText() {
    const date = new Date().toLocaleDateString();
    let text = `📋 MEETING SUMMARY — ${date}\n\n`;

    if (state.meetingSummary?.summary) {
      text += `OVERVIEW\n${state.meetingSummary.summary}\n\n`;
    }

    if (state.meetingSummary?.keyDecisions?.length) {
      text += `KEY DECISIONS\n${state.meetingSummary.keyDecisions.map(d => `• ${d}`).join('\n')}\n\n`;
    }

    if (state.meetingSummary?.actionItems?.length) {
      text += `ACTION ITEMS\n${state.meetingSummary.actionItems.map(a =>
        `• ${a.action} — ${a.owner} (by ${a.deadline})`).join('\n')}\n\n`;
    }

    if (state.liveActionItems?.length) {
      const pending = state.liveActionItems.filter(i => !i.completed);
      if (pending.length) {
        text += `ADDITIONAL TODOS\n${pending.map(a => `• ${a.text}`).join('\n')}\n\n`;
      }
    }

    text += `Transcript: ${state.transcriptEntries.length} segments | Duration: ${
      state.startTime ? Math.round((Date.now() - state.startTime) / 60000) : 0
    } min\nGenerated by Zappy AI Scribe`;

    return text;
  }

  function showShareModal(autoTriggered = false) {
    const modal = document.getElementById('ai-t-share-modal');
    if (!modal) return;
    if (!state.meetingSummary && !state.transcriptEntries.length) {
      setError('No content to share yet. Record a meeting and analyze it first.');
      return;
    }
    modal.style.display = '';
    const statusEl = document.getElementById('ai-t-share-status');
    if (statusEl) {
      statusEl.textContent = autoTriggered
        ? '✨ Analysis complete — share your summary below!'
        : '';
    }
  }

  function doShareEmail() {
    const summary = buildSummaryText();
    const subject = encodeURIComponent(`Meeting Summary — ${new Date().toLocaleDateString()}`);
    const body    = encodeURIComponent(summary);
    const to      = encodeURIComponent(state.summaryEmail || '');
    window.open(`mailto:${to}?subject=${subject}&body=${body}`);
    const statusEl = document.getElementById('ai-t-share-status');
    if (statusEl) statusEl.textContent = '✅ Email client opened!';
  }

  async function doShareSlack() {
    const statusEl = document.getElementById('ai-t-share-status');
    if (!state.slackWebhook) {
      if (statusEl) statusEl.textContent = '⚠ No Slack webhook configured in Settings.';
      return;
    }
    try {
      const summary = buildSummaryText();
      const res = await fetch(state.slackWebhook, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: `*Meeting Summary*\n\n${summary}` })
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      if (statusEl) statusEl.textContent = '✅ Posted to Slack!';
    } catch (err) {
      if (statusEl) statusEl.textContent = `⚠ Slack error: ${err.message}`;
    }
  }

  async function doShareCopy() {
    const summary = buildSummaryText();
    try {
      await navigator.clipboard.writeText(summary);
      const statusEl = document.getElementById('ai-t-share-status');
      if (statusEl) statusEl.textContent = '✅ Copied to clipboard!';
    } catch (_) {
      // Fallback
      const ta = document.createElement('textarea');
      ta.value = summary;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
      const statusEl = document.getElementById('ai-t-share-status');
      if (statusEl) statusEl.textContent = '✅ Copied!';
    }
  }

  // ── Real-Time AI Assistant ──────────────────────────────────────────────────
  async function realtimeAIAssist(mode) {
    const answerEl = document.getElementById('ai-t-assist-answer');
    if (!answerEl) return;

    if (state.transcriptEntries.length === 0) {
      answerEl.innerHTML = '⚠ No transcript yet. Start recording first.';
      return;
    }

    answerEl.innerHTML = '<span class="ai-t-assist-loading">🤔 Thinking…</span>';

    try {
      const settings = await bgMsg({ type: 'GET_SETTINGS' });
      const llmConfig = resolveLlmConfig(settings);
      if (!llmConfig.apiKey) throw new Error(`No API key for LLM provider "${llmConfig.provider}" — open Settings.`);

      // Get the last ~30 transcript entries for context (recent conversation)
      const recentEntries = state.transcriptEntries.slice(-30);
      const transcript = recentEntries
        .map(e => `[${e.timestamp}] ${e.speaker}: ${e.text}`)
        .join('\n');

      // Check if user has selected a specific transcript entry
      const selectedEntry = (state.selectedEntryIdx >= 0 && state.selectedEntryIdx < state.transcriptEntries.length)
        ? state.transcriptEntries[state.selectedEntryIdx]
        : null;

      let systemPrompt, userPrompt;

      if (selectedEntry && mode === 'answer') {
        systemPrompt = 'You are a real-time meeting assistant. The user has selected a specific line from the meeting transcript. ' +
          'Analyze what was said and provide a clear, helpful answer or response they can use. ' +
          'If it is a question, answer it directly. If it is a statement or topic, provide useful talking points. ' +
          'Keep it concise (2-5 sentences). Be direct and practical.';
        userPrompt = `Full recent meeting context:\n${transcript}\n\n` +
          `SELECTED LINE by ${selectedEntry.speaker}: "${selectedEntry.text}"\n\n` +
          'Provide a helpful answer or response to this specific line that I can use in the meeting.';
      } else if (selectedEntry && mode === 'suggest') {
        systemPrompt = 'You are a real-time meeting assistant. The user has selected a specific line from the meeting transcript. ' +
          'Based on this specific topic, provide practical talking points and suggestions they can bring up. ' +
          'Keep it to 3-5 concise bullet points. Be practical and actionable.';
        userPrompt = `Full recent meeting context:\n${transcript}\n\n` +
          `SELECTED LINE by ${selectedEntry.speaker}: "${selectedEntry.text}"\n\n` +
          'Based on this specific topic, what should I say or bring up? Give me practical talking points.';
      } else if (mode === 'answer') {
        systemPrompt = 'You are a real-time meeting assistant. Someone in the meeting just asked a question. ' +
          'Based on your knowledge and the meeting context, provide a clear, concise answer. ' +
          'Keep it to 2-4 sentences. Be direct and helpful.';
        userPrompt = `Here is the recent meeting transcript:\n${transcript}\n\n` +
          'Identify the most recent question that was asked in the meeting and provide a helpful answer I can use to respond.';
      } else {
        systemPrompt = 'You are a real-time meeting assistant. Based on the current conversation context, ' +
          'provide useful talking points, suggestions, or information the user might want to bring up. ' +
          'Keep it to 3-5 concise bullet points. Be practical and actionable.';
        userPrompt = `Here is the recent meeting transcript:\n${transcript}\n\n` +
          'Based on what is being discussed, what should I bring up or contribute? Give me practical suggestions.';
      }

      const answer = await callLlm(llmConfig, [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt }
      ], 400);

      answerEl.textContent = answer;

      // Clear selection after answering
      state.selectedEntryIdx = -1;
      document.querySelectorAll('.ai-t-entry.ai-t-selected').forEach(el => el.classList.remove('ai-t-selected'));

    } catch (err) {
      answerEl.innerHTML = `⚠ ${esc(err.message)}`;
    }
  }

  // ── Live Captions Overlay ───────────────────────────────────────────────────
  let captionsTimer = null;

  function ensureCaptionsOverlay() {
    if (document.getElementById('ai-t-captions-overlay')) return;
    const overlay = document.createElement('div');
    overlay.id = 'ai-t-captions-overlay';
    overlay.innerHTML = '<button class="ai-cc-close" title="Hide captions">✕</button><span></span>';
    document.body.appendChild(overlay);
    overlay.querySelector('.ai-cc-close').onclick = () => {
      overlay.classList.remove('visible');
      state.captionsEnabled = false;
    };
  }

  function showCaption(speaker, text, isFinal) {
    if (!state.isRecording) return;
    ensureCaptionsOverlay();
    const overlay = document.getElementById('ai-t-captions-overlay');
    if (!overlay) return;

    const spkHtml = speaker ? `<span class="ai-cc-spk">${esc(speaker)}</span>` : '';
    overlay.querySelector('span:last-child').innerHTML = spkHtml + esc(text);
    overlay.classList.add('visible');

    clearTimeout(captionsTimer);
    if (isFinal) {
      captionsTimer = setTimeout(() => overlay.classList.remove('visible'), 4000);
    }
  }

  function hideCaptions() {
    const overlay = document.getElementById('ai-t-captions-overlay');
    if (overlay) overlay.classList.remove('visible');
  }

  // ── Follow-Up Email Generator ──────────────────────────────────────────────
  async function generateFollowUpEmail() {
    const btn = document.getElementById('ai-t-followup-btn');
    const body = document.getElementById('ai-t-followup-body');
    if (!btn || !body) return;

    if (!state.meetingSummary) {
      setError('Run analysis first to generate a follow-up email.');
      return;
    }

    btn.disabled = true;
    btn.textContent = '⏳ Drafting…';
    body.style.display = 'none';

    try {
      const settings = await bgMsg({ type: 'GET_SETTINGS' });
      const llmConfig = resolveLlmConfig(settings);
      if (!llmConfig.apiKey) throw new Error(`No API key for LLM provider "${llmConfig.provider}" — open Settings.`);

      const s = state.meetingSummary;
      const actions = (s.actionItems || []).map(a => `• ${a.action} — ${a.owner} (${a.deadline})`).join('\n');
      const decisions = (s.keyDecisions || []).map(d => `• ${d}`).join('\n');

      const prompt = `Write a professional follow-up email for a meeting. Be concise and warm.

Meeting Summary: ${s.summary || ''}

Key Decisions:
${decisions || 'None recorded'}

Action Items:
${actions || 'None recorded'}

Write the email with Subject line, then the body. Address it as "Hi team," and sign off as the sender. Keep it under 200 words.`;

      const email = await callLlm(llmConfig, [
        { role: 'system', content: 'You write concise professional follow-up emails.' },
        { role: 'user', content: prompt }
      ], 400);

      state.followUpEmail = email;
      body.innerHTML = `<div>${esc(email)}</div>
        <div class="ai-t-followup-actions">
          <button class="ai-t-btn ai-t-blue" id="ai-t-copy-followup">📋 Copy</button>
          <button class="ai-t-btn ai-t-teal" id="ai-t-mailto-followup">📧 Open in Mail</button>
        </div>`;
      body.style.display = '';

      body.querySelector('#ai-t-copy-followup')?.addEventListener('click', async () => {
        try { await navigator.clipboard.writeText(email); } catch (_) {}
        body.querySelector('#ai-t-copy-followup').textContent = '✅ Copied!';
      });
      body.querySelector('#ai-t-mailto-followup')?.addEventListener('click', () => {
        const lines = email.split('\n');
        const subjectLine = lines.find(l => /^subject/i.test(l)) || 'Meeting Follow-Up';
        const subject = encodeURIComponent(subjectLine.replace(/^subject[:\s]*/i, ''));
        const bodyText = encodeURIComponent(email);
        const to = encodeURIComponent(state.summaryEmail || '');
        window.open(`mailto:${to}?subject=${subject}&body=${bodyText}`);
      });

      btn.textContent = '✅ Email Drafted';
    } catch (err) {
      setError(err.message);
      btn.textContent = '✉️ Draft Follow-Up Email';
      btn.disabled = false;
    }
  }

  // ── Meeting Cost Calculator ────────────────────────────────────────────────
  function calculateMeetingCost() {
    const speakers = Math.max(Object.keys(state.speakerStats).length, 1);
    const durationHours = state.startTime ? (Date.now() - state.startTime) / 3600000 : 0;
    const hourlyRate = 75; // Default $75/hr per person
    return Math.round(speakers * durationHours * hourlyRate);
  }

  // ── Background message listener ───────────────────────────────────────────────
  try {
  chrome.runtime.onMessage.addListener((msg) => {
    if (!isContextValid()) return;
    switch (msg.type) {
      case 'MEETING_DETECTED':
        ensurePanel();
        state.platform = msg.platform || '';
        const p = document.getElementById('ai-transcriber-panel');
        if (p) p.style.display = '';
        updateAutoStartBadge();
        // Auto-start recording if enabled and not already recording
        if (state.autoStart && !state.isRecording) {
          setHint('⚡ Auto-starting in 4s — click Record now to start immediately, or wait…');
          setTimeout(() => {
            if (!state.isRecording && state.autoStart) {
              setHint('⚡ Auto-starting recording…');
              onStartClick();
            }
          }, 4000);
        } else {
          setHint('Meeting detected — click the <strong>🧩 extension icon</strong> in your toolbar or press <strong>● Record</strong> to start.');
        }
        break;
      case 'TRANSCRIPT_UPDATE':
        onTranscriptResult(msg.data);
        break;
      case 'TRANSCRIPTION_ERROR':
        setError(msg.error);
        break;
      case 'CAPTURE_STATUS':
        setHint(`[${msg.status}] ${msg.detail || ''}`);
        break;
      case 'CAPTURE_STOPPED':
        state.isRecording = false;
        stopTimer();
        updatePanelUI();
        break;

      // ── Extension icon triggered recording (from background.js onClicked) ────
      case 'RECORDING_STARTED':
        ensurePanel();
        beginRecordingUI(msg.provider, msg.startTime);
        break;
      case 'RECORDING_ERROR':
        ensurePanel();
        setError(msg.error);
        state.isRecording = false;
        updatePanelUI();
        break;

      case 'SHOW_PANEL':
        ensurePanel();
        const panelEl = document.getElementById('ai-transcriber-panel');
        if (panelEl) {
          panelEl.style.display = '';
          panelEl.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
        }
        break;
      case 'STATE_UPDATE':
        if (msg.state) {
          state.isRecording = msg.state.isRecording;
          state.isPaused    = msg.state.isPaused;
          updatePanelUI();
        }
        break;
    }
  });
  } catch (err) {
    if (err?.message?.includes('Extension context invalidated')) {
      _contextInvalidated = true; showRefreshBanner();
    } else {
      console.error('[Zappy AI Scribe] Failed to register message listener:', err);
    }
  }

  // ── SPA survival — MutationObserver + history API patch ───────────────────────
  function startPanelGuard() {
    const observer = new MutationObserver(() => {
      if (!document.getElementById('ai-transcriber-panel')) {
        createPanel();
      }
    });
    observer.observe(document.body, { childList: true, subtree: false });
  }

  function patchHistory() {
    const orig_push    = history.pushState.bind(history);
    const orig_replace = history.replaceState.bind(history);
    history.pushState    = (...a) => { orig_push(...a);    setTimeout(ensurePanel, 900); };
    history.replaceState = (...a) => { orig_replace(...a); setTimeout(ensurePanel, 900); };
    window.addEventListener('popstate', () => setTimeout(ensurePanel, 900));
  }

  // ── Boot ──────────────────────────────────────────────────────────────────────
  async function boot() {
    createPanel();
    startPanelGuard();
    patchHistory();

    // Load persisted settings
    try {
      if (isContextValid()) {
        const stored = await chrome.storage.local.get([
          'autoStart', 'summaryEmail', 'slackWebhook',
          'llmProvider', 'llmModel', 'llmApiKey', 'llmBaseUrl',
          'userDisplayName'
        ]);
        state.autoStart       = !!stored.autoStart;
        state.summaryEmail    = stored.summaryEmail || '';
        state.slackWebhook    = stored.slackWebhook || '';
        state.llmProvider     = stored.llmProvider  || 'openai';
        state.llmModel        = stored.llmModel     || '';
        state.llmApiKey       = stored.llmApiKey    || '';
        state.llmBaseUrl      = stored.llmBaseUrl   || '';
        state.userDisplayName = stored.userDisplayName || '';
      }
    } catch (err) {
      if (err?.message?.includes('Extension context invalidated')) {
        _contextInvalidated = true; showRefreshBanner();
      }
    }

    updateAutoStartBadge();

    // Live-update user display name when settings change
    try {
      if (isContextValid() && chrome.storage?.onChanged) {
        chrome.storage.onChanged.addListener((changes, area) => {
          if (area !== 'local') return;
          if (changes.userDisplayName) {
            const newName = changes.userDisplayName.newValue || '';
            const oldLocal = speakerNameMap['me'];
            state.userDisplayName = newName;
            const updatedLocal = (newName && newName.trim()) || 'You';
            speakerNameMap['me'] = updatedLocal;
            // Rename existing transcript entries that were labeled with the old local name
            if (oldLocal && oldLocal !== updatedLocal) {
              state.transcriptEntries.forEach(e => {
                if (e.speaker === oldLocal) e.speaker = updatedLocal;
              });
              state.liveActionItems.forEach(item => {
                if (item.speaker === oldLocal) item.speaker = updatedLocal;
              });
              recalculateSpeakerStats?.();
              renderTranscript();
              renderSpeakerParticipation?.();
            }
          }
        });
      }
    } catch (_) {}

    // Expose loadMeetingFromHistory globally for search results
    window.aiTranscriberLoadMeeting = async (meetingId) => {
      await loadMeetingFromHistory(meetingId);
      switchTab('transcript');
    };

    console.log('[Zappy AI Scribe] Panel ready on', location.hostname);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }

})();
