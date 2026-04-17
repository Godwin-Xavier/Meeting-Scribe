/**
 * zohoBlueprintService.js - Zoho Implementation Blueprint Generator
 *
 * Takes extracted requirements (from analysisService.js) and generates
 * a comprehensive Zoho implementation plan including:
 *  - Recommended Zoho products (CRM, Creator, Flow, Analytics, Desk)
 *  - Module/form definitions with fields
 *  - Workflow rules and automation
 *  - Blueprint stages (state machine)
 *  - Deluge script outlines
 *  - API integration specifications
 *  - Reporting requirements
 *
 * Supports multiple LLM providers (OpenAI, Anthropic, etc.) via config object,
 * with backward compatibility for string API keys (assumes OpenAI).
 */

class ZohoBlueprintService {
  constructor(apiKeyOrConfig) {
    if (!apiKeyOrConfig) throw new Error('API key or LLM config is required for blueprint generation.');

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
   * Generate a full Zoho implementation blueprint from requirements.
   * @param {Object} requirements - Structured requirements from AnalysisService
   * @param {Object} meetingSummary - Meeting summary for additional context
   * @returns {Object} Zoho implementation blueprint
   */
  async generateBlueprint(requirements, meetingSummary) {
    const systemPrompt = `You are a senior Zoho implementation consultant and solutions architect with deep expertise in the entire Zoho ecosystem. Based on the provided requirements, generate a comprehensive Zoho implementation blueprint.

Your output MUST be valid JSON with this structure:
{
  "projectOverview": {
    "title": "Project title",
    "description": "Brief project description",
    "estimatedTimeline": "e.g., 4-6 weeks",
    "complexity": "Low/Medium/High"
  },
  "recommendedProducts": [
    {
      "product": "Zoho CRM / Zoho Creator / Zoho Flow / Zoho Analytics / Zoho Desk / etc.",
      "purpose": "Why this product is recommended",
      "isPrimary": true/false,
      "licenseTier": "Free / Standard / Professional / Enterprise"
    }
  ],
  "modules": [
    {
      "product": "Zoho CRM",
      "moduleName": "Module Name",
      "description": "Purpose of this module",
      "fields": [
        {
          "fieldName": "Field Name",
          "fieldType": "Single Line / Multi Line / Email / Phone / Number / Currency / Date / DateTime / Lookup / Picklist / Multi-Select / Checkbox / URL / File Upload",
          "required": true/false,
          "description": "Field purpose"
        }
      ],
      "layouts": ["Layout names if multiple"]
    }
  ],
  "workflows": [
    {
      "name": "Workflow Name",
      "product": "Zoho CRM",
      "module": "Module Name",
      "trigger": "Record creation / Edit / Field update / Date-based / etc.",
      "conditions": "When conditions",
      "actions": [
        {
          "type": "Email notification / Task / Field update / Webhook / Custom function",
          "description": "What this action does"
        }
      ]
    }
  ],
  "blueprintStages": [
    {
      "name": "Blueprint Name",
      "product": "Zoho CRM",
      "module": "Module Name",
      "stages": [
        {
          "stageName": "Stage Name",
          "transitions": [
            {
              "to": "Next Stage Name",
              "criteria": "Transition criteria",
              "actions": ["Actions on transition"]
            }
          ]
        }
      ]
    }
  ],
  "delugeScripts": [
    {
      "name": "Script Name",
      "product": "Zoho CRM / Creator / etc.",
      "trigger": "Workflow rule / Button / Scheduled / API",
      "purpose": "What the script does",
      "pseudocode": "// High-level Deluge pseudocode\\nrecord = zoho.crm.getRecordById(...)\\nif (record.get('Status') == 'Active')\\n{\\n  // Process logic\\n  zoho.crm.updateRecord(...)\\n}",
      "apiCalls": ["External APIs called"]
    }
  ],
  "apiIntegrations": [
    {
      "name": "Integration Name",
      "externalSystem": "System name",
      "direction": "Inbound / Outbound / Bidirectional",
      "method": "REST API / Webhook / Zoho Flow / Deluge",
      "dataFlow": "Description of data exchanged",
      "authentication": "API Key / OAuth2 / Basic Auth",
      "frequency": "Real-time / Scheduled / On-demand"
    }
  ],
  "reports": [
    {
      "name": "Report Name",
      "product": "Zoho CRM / Analytics",
      "type": "Tabular / Summary / Matrix / Chart",
      "module": "Source module",
      "metrics": ["Metric 1", "Metric 2"],
      "filters": ["Filter criteria"],
      "schedule": "Daily / Weekly / Monthly / On-demand"
    }
  ],
  "automationFlows": [
    {
      "name": "Flow Name",
      "product": "Zoho Flow",
      "trigger": "Trigger description",
      "steps": ["Step 1 description", "Step 2 description"],
      "connectedApps": ["App 1", "App 2"]
    }
  ],
  "implementationPhases": [
    {
      "phase": 1,
      "name": "Phase Name",
      "duration": "1-2 weeks",
      "tasks": ["Task 1", "Task 2"],
      "deliverables": ["Deliverable 1"]
    }
  ],
  "securityConsiderations": [
    {
      "area": "Data Access / API Security / User Roles",
      "recommendation": "Security recommendation"
    }
  ]
}

Be specific and actionable. Every recommendation should be implementable directly in Zoho.
Include realistic Deluge pseudocode. Map requirements to specific Zoho features.`;

    const userContent = `
Meeting Summary:
${JSON.stringify(meetingSummary, null, 2)}

Extracted Requirements:
${JSON.stringify(requirements, null, 2)}

Generate a comprehensive Zoho implementation blueprint that addresses ALL of these requirements.
Map each requirement to specific Zoho products, modules, workflows, and automations.`;

    const result = await this._callLLM(systemPrompt, userContent);
    return this._parseJSON(result);
  }

  /**
   * Generate only Deluge script code for a specific requirement.
   * @param {string} requirement - Specific requirement description
   * @param {string} context - Additional context
   * @returns {Object} Deluge script with explanation
   */
  async generateDelugeScript(requirement, context) {
    const systemPrompt = `You are a Zoho Deluge scripting expert. Generate a production-ready Deluge script for the given requirement.

Output valid JSON:
{
  "scriptName": "Script name",
  "description": "What it does",
  "trigger": "How it's triggered",
  "script": "// Full Deluge script code here",
  "testingNotes": "How to test this script",
  "dependencies": ["Required setup/config"]
}`;

    const userContent = `Requirement: ${requirement}\nContext: ${context}`;
    const result = await this._callLLM(systemPrompt, userContent);
    return this._parseJSON(result);
  }

  async _callLLM(systemPrompt, userContent) {
    const messages = [
      { role: 'system', content: systemPrompt },
      { role: 'user',   content: userContent }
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
   * Safely parse JSON from LLM output.
   */
  _parseJSON(text) {
    let cleaned = text.trim();
    if (cleaned.startsWith('```json')) cleaned = cleaned.slice(7);
    else if (cleaned.startsWith('```')) cleaned = cleaned.slice(3);
    if (cleaned.endsWith('```')) cleaned = cleaned.slice(0, -3);
    cleaned = cleaned.trim();

    try {
      return JSON.parse(cleaned);
    } catch (error) {
      console.error('[ZohoBlueprint] JSON parse error:', error);
      return { error: 'Failed to parse blueprint', rawOutput: text };
    }
  }
}

if (typeof window !== 'undefined') {
  window.ZohoBlueprintService = ZohoBlueprintService;
}
