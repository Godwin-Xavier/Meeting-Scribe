/**
 * tour.js — Side-Panel Guide Rail Tour
 *
 * Completely redesigned interactive tutorial for the settings page.
 * Instead of a dark overlay that blocks the UI, this tour:
 *   1. Slides in a 360px guide panel from the right edge
 *   2. Adds body padding so the page content stays fully visible
 *   3. Highlights the target element with a pulsing glow ring
 *   4. Shows a pointing arrow from panel to target
 *   5. Rich step cards with icon, description, feature bullets, and pro tips
 *
 * CSP requirement: script-src 'self'
 * This file is loaded via <script src="tour.js"></script> in settings.html
 */

'use strict';

// ─── Tour step definitions ────────────────────────────────────────────────────

const tourSteps = [
  {
    icon: '🚀',
    title: 'Welcome to Zappy AI Scribe!',
    description:
      'Your enterprise-grade meeting assistant that transcribes, analyses, and automates — in real time.',
    bullets: [
      'Works with Zoho Meeting, Zoom, Teams & Google Meet',
      'Real-time AI transcription with speaker identification',
      'One-click meeting summaries, requirements & action plans',
      'Export anywhere: Notion, Confluence, Jira, Slack & more'
    ],
    tip: 'This 7-step guide will walk you through every setting. The page stays fully visible so you can follow along!',
    targetSelector: '.settings-header'
  },
  {
    icon: '🎙️',
    title: 'Transcription Provider',
    description:
      'Choose the speech-to-text engine that powers your transcriptions.',
    bullets: [
      'Deepgram Nova-2: Real-time WebSocket streaming, lowest latency, built-in speaker diarization',
      'OpenAI Whisper: Chunk-based (5-10s delay), no native speaker separation',
      'Deepgram is recommended for live meetings — Whisper is better for post-meeting batch processing'
    ],
    tip: 'Deepgram\'s dual-stream mode separates your mic from meeting audio on two independent connections — making speaker attribution bulletproof.',
    targetSelector: '.settings-card:nth-of-type(1)'
  },
  {
    icon: '🔑',
    title: 'API Keys',
    description:
      'Enter your API keys here. They are stored locally on your device and never leave your browser.',
    bullets: [
      'Deepgram key: Required for real-time transcription',
      'OpenAI key: Needed for Whisper transcription OR GPT-based analysis',
      'Click "Test" next to each key to verify it works before starting a meeting'
    ],
    tip: 'Get a free Deepgram API key at console.deepgram.com — it includes $200 in free credits, enough for ~80 hours of transcription.',
    targetSelector: '.settings-card:nth-of-type(2)'
  },
  {
    icon: '🤖',
    title: 'AI Analysis Engine',
    description:
      'Pick which large language model powers your meeting intelligence — summaries, requirements, speaker ID, and Q&A.',
    bullets: [
      'OpenAI GPT-4o: Best overall quality',
      'Anthropic Claude: Excellent for long meetings (200K context)',
      'Google Gemini: Good balance of speed and cost',
      'Custom/Self-hosted: Use Ollama, LMStudio, vLLM, or any OpenAI-compatible server'
    ],
    tip: 'The analysis provider is independent from your transcription choice — you can use Deepgram for transcription + Claude for analysis, for example.',
    targetSelector: '.settings-card:nth-of-type(3)'
  },
  {
    icon: '⚡',
    title: 'Smart Automation',
    description:
      'Set up automatic recording and post-meeting delivery — just like Otter.ai and Tactiq.',
    bullets: [
      'Auto-Start: Begin recording the moment you join a meeting',
      'Email Delivery: Auto-send summaries to your inbox after analysis',
      'Slack Integration: Push meeting notes to any Slack channel via webhook'
    ],
    tip: 'Auto-start is the #1 feature for people who forget to hit Record. Turn it on and never miss a meeting again!',
    targetSelector: '.settings-card:nth-of-type(4)'
  },
  {
    icon: '👤',
    title: 'Your Identity',
    description:
      'Enter your display name so the transcript labels your speech correctly.',
    bullets: [
      'In dual-stream mode, your mic runs on a dedicated audio channel',
      'Every word you speak is tagged with this name — zero confusion',
      'Other participants are identified via AI + Deepgram diarization'
    ],
    tip: 'Leaving this blank defaults to "You". Set your real name for clearer transcripts, especially when sharing with the team.',
    targetSelector: '.settings-card:nth-of-type(5)'
  },
  {
    icon: '🎤',
    title: 'Microphone Access',
    description:
      'Grant mic access so Zappy can capture your voice on a separate audio channel — this is what enables bulletproof speaker separation.',
    bullets: [
      'Without mic: Only other participants\' audio is transcribed (tab capture)',
      'With mic: Dual-stream mode activates — your voice is on its own Deepgram connection',
      'Wear headphones to prevent speaker bleed from your computer speakers'
    ],
    tip: 'The echo suppression gate automatically silences your mic when it detects speaker bleed, but headphones make the gate unnecessary and your transcript cleaner.',
    targetSelector: '.settings-card:nth-of-type(6)'
  }
];

// ─── Tour state ───────────────────────────────────────────────────────────────

let currentStep = 0;
let tourActive = false;
let _prevTargetEl = null;

// ─── Core tour functions ──────────────────────────────────────────────────────

function startTour() {
  if (tourActive) return;
  tourActive = true;
  currentStep = 0;

  // Add body class for padding transition
  document.body.classList.add('tour-active');

  // ── Guide panel ─────────────────────────────────────────
  const panel = document.createElement('div');
  panel.className = 'tour-guide-panel';
  panel.id = 'tour-guide-panel';

  // Build header with step dots
  const dotsHtml = tourSteps.map((_, i) =>
    `<span class="tour-step-dot${i === 0 ? ' active' : ''}" data-step="${i}"></span>`
  ).join('');

  panel.innerHTML = `
    <div class="tour-panel-header">
      <div class="tour-panel-brand">
        <span class="tour-panel-brand-title">Setup Guide</span>
        <button class="tour-panel-close" id="tour-panel-close" aria-label="Close tour">×</button>
      </div>
      <div class="tour-step-dots" id="tour-step-dots">${dotsHtml}</div>
      <div class="tour-panel-step-text" id="tour-step-text">Step 1 of ${tourSteps.length}</div>
    </div>
    <div class="tour-panel-body" id="tour-panel-body"></div>
    <div class="tour-panel-footer">
      <button class="tour-btn tour-btn-prev" id="tour-prev-btn" disabled>← Back</button>
      <button class="tour-btn tour-btn-next" id="tour-next-btn">Next →</button>
    </div>
  `;
  document.body.appendChild(panel);

  // ── Pointing arrow ─────────────────────────────────────
  const arrow = document.createElement('div');
  arrow.className = 'tour-arrow';
  arrow.id = 'tour-arrow';
  arrow.innerHTML = '<div class="tour-arrow-shape"></div>';
  document.body.appendChild(arrow);

  // Wire events
  document.getElementById('tour-panel-close').addEventListener('click', endTour);
  document.getElementById('tour-prev-btn').addEventListener('click', prevStep);
  document.getElementById('tour-next-btn').addEventListener('click', nextStep);

  // Animate panel in
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      panel.classList.add('tour-panel-visible');
    });
  });

  // Show first step
  showStep(0);

  // Persist "tour seen" flag
  try { localStorage.setItem('zappy-tour-seen', 'true'); } catch (_) {}
}

function showStep(stepIndex) {
  if (stepIndex < 0 || stepIndex >= tourSteps.length) return;
  currentStep = stepIndex;
  const step = tourSteps[stepIndex];

  // ── Update step dots ──────────────────────────────────
  const dots = document.querySelectorAll('.tour-step-dot');
  dots.forEach((dot, i) => {
    dot.className = 'tour-step-dot';
    if (i < stepIndex) dot.classList.add('completed');
    if (i === stepIndex) dot.classList.add('active');
  });

  // ── Update step counter text ──────────────────────────
  const stepText = document.getElementById('tour-step-text');
  if (stepText) stepText.textContent = `Step ${stepIndex + 1} of ${tourSteps.length}`;

  // ── Update navigation buttons ────────────────────────
  const prevBtn = document.getElementById('tour-prev-btn');
  const nextBtn = document.getElementById('tour-next-btn');
  if (prevBtn) prevBtn.disabled = stepIndex === 0;

  if (nextBtn) {
    const isLast = stepIndex === tourSteps.length - 1;
    nextBtn.textContent = isLast ? 'Get Started! 🚀' : 'Next →';
    nextBtn.className = isLast ? 'tour-btn tour-btn-finish' : 'tour-btn tour-btn-next';

    // Re-wire click since we wiped the event target reference via className change
    const newBtn = nextBtn.cloneNode(true);
    nextBtn.parentNode.replaceChild(newBtn, nextBtn);
    newBtn.addEventListener('click', isLast ? endTour : nextStep);
  }

  // ── Remove old highlight ──────────────────────────────
  if (_prevTargetEl) {
    _prevTargetEl.classList.remove('tour-target-active');
    _prevTargetEl = null;
  }

  // ── Find and highlight target element ─────────────────
  const targetEl = document.querySelector(step.targetSelector);
  if (targetEl) {
    targetEl.classList.add('tour-target-active');
    _prevTargetEl = targetEl;

    // Scroll the target into view with some breathing room
    targetEl.scrollIntoView({ behavior: 'smooth', block: 'center' });

    // Position the arrow
    setTimeout(() => positionArrow(targetEl), 400);
  }

  // ── Render step content ───────────────────────────────
  const body = document.getElementById('tour-panel-body');
  if (!body) return;

  const bulletsHtml = (step.bullets || [])
    .map(b => `<li>${escapeHtml(b)}</li>`)
    .join('');

  body.innerHTML = `
    <div class="tour-step-icon">${step.icon}</div>
    <h2 class="tour-step-title">${escapeHtml(step.title)}</h2>
    <p class="tour-step-desc">${escapeHtml(step.description)}</p>
    ${bulletsHtml ? `<ul class="tour-step-bullets">${bulletsHtml}</ul>` : ''}
    ${step.tip ? `<div class="tour-step-tip">${escapeHtml(step.tip)}</div>` : ''}
  `;

  // Scroll the panel body to top for long content
  body.scrollTop = 0;
}

function positionArrow(targetEl) {
  const arrow = document.getElementById('tour-arrow');
  if (!arrow || !targetEl) { if (arrow) arrow.classList.remove('tour-arrow-visible'); return; }

  const rect = targetEl.getBoundingClientRect();
  const panelLeft = window.innerWidth - 360;

  // Position arrow at the right edge of the card, pointing toward the panel
  const arrowTop = rect.top + rect.height / 2 - 10; // center vertically on the card

  // Only show arrow if the card is visible on screen
  if (arrowTop < 0 || arrowTop > window.innerHeight) {
    arrow.classList.remove('tour-arrow-visible');
    return;
  }

  arrow.style.top = arrowTop + 'px';
  arrow.style.left = (panelLeft - 18) + 'px';
  arrow.classList.add('tour-arrow-visible');
}

function nextStep() {
  if (currentStep < tourSteps.length - 1) showStep(currentStep + 1);
}

function prevStep() {
  if (currentStep > 0) showStep(currentStep - 1);
}

function endTour() {
  tourActive = false;

  // Remove highlight
  if (_prevTargetEl) {
    _prevTargetEl.classList.remove('tour-target-active');
    _prevTargetEl = null;
  }

  // Remove body padding
  document.body.classList.remove('tour-active');

  // Remove DOM elements
  ['tour-guide-panel', 'tour-arrow'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.remove();
  });
}

// ─── Reposition arrow on scroll (keep it tracked to the card) ──────────────────
let _scrollRafId = null;
function _onScroll() {
  if (!tourActive || !_prevTargetEl) return;
  if (_scrollRafId) return; // debounce via rAF
  _scrollRafId = requestAnimationFrame(() => {
    _scrollRafId = null;
    positionArrow(_prevTargetEl);
  });
}
window.addEventListener('scroll', _onScroll, { passive: true });
window.addEventListener('resize', _onScroll, { passive: true });

// ─── Utility ──────────────────────────────────────────────────────────────────

/** Escape special HTML chars to prevent XSS inside innerHTML template */
function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ─── Initialisation ───────────────────────────────────────────────────────────

function initTour() {
  const btnTour = document.getElementById('btn-tour');
  if (btnTour) btnTour.addEventListener('click', startTour);

  // Auto-show on first visit
  let tourSeen = false;
  try { tourSeen = localStorage.getItem('zappy-tour-seen') === 'true'; } catch (_) {}
  if (!tourSeen) setTimeout(startTour, 600);
}

// This script is loaded at the end of <body> so the DOM is already ready.
// Checking readyState guards against edge cases (e.g. extensions reloading).
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initTour);
} else {
  initTour();
}
