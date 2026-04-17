/**
 * analysisService.js - AI-Powered Meeting Analysis Service
 *
 * Takes a complete meeting transcript and uses an LLM (OpenAI GPT-4 / GPT-3.5)
 * to generate:
 *  1. Meeting Summary (overview, key decisions, action items)
 *  2. Structured Requirement Extraction (business, functional, non-functional, etc.)
 *
 * The OpenAI API key is shared with the Whisper client (if configured),
 * or can be set independently in extension settings.
 */

class AnalysisService {
  /**
   * @param {string|Object} apiKeyOrConfig - Either a plain OpenAI API key string
   *   (for backward compatibility) OR a llmConfig object with:
   *   { provider, model, apiKey, baseUrl, openaiCompatibleKey }
   */
  constructor(apiKeyOrConfig) {
    if (!apiKeyOrConfig) throw new Error('API key or LLM config is required for analysis.');

    if (typeof apiKeyOrConfig === 'string') {
      // Backwards-compatible: treat as OpenAI key
      this.provider = 'openai';
      this.apiKey   = apiKeyOrConfig;
      this.model    = 'gpt-4o';
      this.baseUrl  = 'https://api.openai.com/v1';
    } else {
      this.provider = apiKeyOrConfig.provider || 'openai';
      this.apiKey   = apiKeyOrConfig.apiKey   || '';
      this.model    = apiKeyOrConfig.model    || '';
      this.baseUrl  = apiKeyOrConfig.baseUrl  || '';
    }

    if (!this.apiKey) throw new Error('No API key provided for the selected LLM provider.');
  }

  /**
   * Generate a structured meeting summary from the transcript.
   * @param {string} transcript - The full meeting transcript
   * @returns {Object} { summary, keyDecisions, actionItems }
   */
  async generateMeetingSummary(transcript) {
    const systemPrompt = `You are an expert meeting analyst. Analyze the following meeting transcript and produce a structured summary.

Your output MUST be valid JSON with this exact structure:
{
  "summary": "A concise 2-4 paragraph summary of the meeting",
  "keyDecisions": ["Decision 1", "Decision 2", ...],
  "actionItems": [
    {
      "action": "Description of the action item",
      "owner": "Person responsible (from transcript) or 'Unassigned'",
      "deadline": "Mentioned deadline or 'TBD'"
    }
  ],
  "participants": ["Speaker 1 role/name if identifiable", ...],
  "meetingTopic": "Main topic of the meeting",
  "duration": "Approximate duration based on timestamps"
}

Be thorough but concise. Extract every actionable decision and item discussed.`;

    const result = await this._callLLM(systemPrompt, transcript);
    return this._parseJSON(result);
  }

  /**
   * Extract structured requirements from the transcript.
   * @param {string} transcript - The full meeting transcript
   * @returns {Object} Categorized requirements
   */
  async extractRequirements(transcript) {
    const systemPrompt = `You are a senior business analyst and requirements engineer. Analyze the following meeting transcript and extract ALL requirements discussed.

Your output MUST be valid JSON with this exact structure:
{
  "businessRequirements": [
    {
      "id": "BR-001",
      "description": "Requirement description",
      "priority": "High/Medium/Low",
      "source": "Quote or reference from transcript"
    }
  ],
  "functionalRequirements": [
    {
      "id": "FR-001",
      "description": "Requirement description",
      "priority": "High/Medium/Low",
      "source": "Quote or reference from transcript"
    }
  ],
  "nonFunctionalRequirements": [
    {
      "id": "NFR-001",
      "description": "Requirement description",
      "category": "Performance/Security/Scalability/Usability/Reliability",
      "priority": "High/Medium/Low"
    }
  ],
  "integrationRequirements": [
    {
      "id": "IR-001",
      "description": "Requirement description",
      "systems": ["System A", "System B"],
      "priority": "High/Medium/Low"
    }
  ],
  "automationOpportunities": [
    {
      "id": "AO-001",
      "description": "Automation opportunity",
      "benefit": "Expected benefit",
      "complexity": "Low/Medium/High"
    }
  ],
  "risks": [
    {
      "id": "RISK-001",
      "description": "Risk description",
      "impact": "High/Medium/Low",
      "mitigation": "Suggested mitigation"
    }
  ],
  "dependencies": [
    {
      "id": "DEP-001",
      "description": "Dependency description",
      "type": "Technical/Business/External"
    }
  ],
  "openQuestions": [
    {
      "id": "OQ-001",
      "question": "The open question",
      "context": "Why this needs answering",
      "suggestedOwner": "Who should answer this"
    }
  ]
}

Be exhaustive. Capture every requirement, risk, and question mentioned or implied in the meeting.
Assign sensible IDs and priorities based on the discussion context.`;

    const result = await this._callLLM(systemPrompt, transcript);
    return this._parseJSON(result);
  }

  /**
   * Combined analysis: summary + requirements in one call (more efficient).
   * @param {string} transcript
   * @returns {Object} { summary, requirements }
   */
  async fullAnalysis(transcript) {
    const systemPrompt = `You are an expert meeting analyst, business analyst, and requirements engineer. Analyze the following meeting transcript comprehensively and produce an enterprise-grade structured report.

Your output MUST be valid JSON with this exact structure:
{
  "meetingSummary": {
    "summary": "Concise 2-4 paragraph executive summary covering the meeting purpose, what was discussed, what was decided, and the overall outcome",
    "keyDecisions": ["Specific decision 1 with context", "Specific decision 2 with context"],
    "discussionHighlights": ["Important point or insight raised", "Another notable discussion point"],
    "actionPlan": [
      {
        "task": "Clear, specific description of what must be done",
        "owner": "Name of the person responsible (use exact participant name from transcript) or 'Unassigned'",
        "deadline": "Mentioned deadline (e.g. 'Friday', 'next sprint', '2026-04-15') or 'TBD'",
        "priority": "High | Medium | Low",
        "status": "Not Started",
        "dependencies": "Any blockers or prerequisites, or 'None'",
        "context": "One sentence explaining WHY this action was assigned, quoting or paraphrasing the transcript"
      }
    ],
    "actionItems": [
      { "action": "Description", "owner": "Person or Unassigned", "deadline": "Date or TBD" }
    ],
    "nextSteps": ["What happens next after this meeting"],
    "openQuestions": ["Question raised that wasn't resolved"],
    "participants": ["Identified participants"],
    "meetingTopic": "Main topic",
    "sentiment": "positive | neutral | negative | mixed",
    "headline": "A single-sentence newspaper-style headline capturing the meeting's key outcome",
    "sections": [
      {
        "heading": "Section heading in plain language (e.g. 'Project Status', 'Budget Concerns')",
        "bullets": ["Bullet point 1", "Bullet point 2", "Bullet point 3"]
      }
    ],
    "todoList": [
      {
        "item": "Short, imperative description of a concrete to-do (e.g. 'Send the revised contract to legal')",
        "owner": "Person responsible or 'Unassigned'",
        "due": "Deadline in plain language or 'TBD'",
        "done": false
      }
    ],
    "risksAndBlockers": ["Risk or blocker mentioned in the meeting"],
    "quotesOfNote": ["A verbatim or near-verbatim quote worth preserving, with speaker name in parentheses"]
  },
  "requirements": {
    "businessRequirements": [
      { "id": "BR-001", "description": "...", "priority": "High/Medium/Low", "source": "..." }
    ],
    "functionalRequirements": [
      { "id": "FR-001", "description": "...", "priority": "High/Medium/Low", "source": "..." }
    ],
    "nonFunctionalRequirements": [
      { "id": "NFR-001", "description": "...", "category": "Performance/Security/etc", "priority": "High/Medium/Low" }
    ],
    "integrationRequirements": [
      { "id": "IR-001", "description": "...", "systems": ["System A"], "priority": "High/Medium/Low" }
    ],
    "automationOpportunities": [
      { "id": "AO-001", "description": "...", "benefit": "...", "complexity": "Low/Medium/High" }
    ],
    "risks": [
      { "id": "RISK-001", "description": "...", "impact": "High/Medium/Low", "mitigation": "..." }
    ],
    "dependencies": [
      { "id": "DEP-001", "description": "...", "type": "Technical/Business/External" }
    ],
    "openQuestions": [
      { "id": "OQ-001", "question": "...", "context": "...", "suggestedOwner": "..." }
    ]
  }
}

CRITICAL RULES FOR THE SUMMARY STRUCTURE:
A. "headline" must be present — a punchy one-sentence takeaway.
B. "sections" must contain AT LEAST 3 and up to 8 entries. Each section covers a distinct discussion theme with its own heading and 3-6 bullet points. Bullets must be substantive, not one-word placeholders.
C. "todoList" must be comprehensive — every concrete commitment becomes a todo item with "done": false. This is separate from "actionPlan" (which is the richer tracked version).
D. "risksAndBlockers" captures anything that might stop progress.
E. "quotesOfNote" preserves 1-3 memorable phrasings with the speaker name in parentheses.

CRITICAL RULES FOR THE ACTION PLAN:
1. EVERY action item must have a clear OWNER. Use the actual person's name from the transcript (e.g. "Dilkash", "Sarah") whenever possible. Only use "Unassigned" if absolutely no owner can be inferred.
2. The action plan is the MOST IMPORTANT part of the report — be exhaustive. If three people each took on a task, that's three separate entries.
3. Set the priority based on urgency cues in the conversation: explicit deadlines, escalation language, or executive emphasis = High; routine tasks = Medium; nice-to-haves = Low.
4. Capture short-term commitments ("I'll send it by EOD") AND long-term ones ("we need to migrate by Q3").
5. Both "actionPlan" and "actionItems" must be returned. "actionItems" is a flat compatibility view; "actionPlan" is the rich version.

Be thorough and precise. Extract every detail from the transcript.`;

    const result = await this._callLLM(systemPrompt, transcript);
    return this._parseJSON(result);
  }

  async _callLLM(systemPrompt, userContent) {
    const messages = [
      { role: 'system', content: systemPrompt },
      { role: 'user',   content: `Meeting Transcript:\n\n${userContent}` }
    ];

    return new Promise((resolve, reject) => {
      chrome.runtime.sendMessage({
        type: 'CALL_LLM',
        llmConfig: {
          provider: this.provider,
          model: this.model,
          apiKey: this.apiKey,
          baseUrl: this.baseUrl
        },
        messages,
        maxTokens: 4096,
        temperature: 0.3,
        jsonMode: true
      }, (response) => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
        } else if (!response || !response.success) {
          reject(new Error(response?.error || 'Unknown LLM Error'));
        } else {
          resolve(response.data);
        }
      });
    });
  }

  /**
   * Safely parse JSON from LLM output, handling markdown code blocks.
   */
  _parseJSON(text) {
    // Strip markdown code fences if present
    let cleaned = text.trim();
    if (cleaned.startsWith('```json')) {
      cleaned = cleaned.slice(7);
    } else if (cleaned.startsWith('```')) {
      cleaned = cleaned.slice(3);
    }
    if (cleaned.endsWith('```')) {
      cleaned = cleaned.slice(0, -3);
    }
    cleaned = cleaned.trim();

    try {
      return JSON.parse(cleaned);
    } catch (error) {
      console.error('[Analysis] JSON parse error:', error);
      console.error('[Analysis] Raw output:', text);
      return { error: 'Failed to parse AI response', rawOutput: text };
    }
  }
}

if (typeof window !== 'undefined') {
  window.AnalysisService = AnalysisService;
}
