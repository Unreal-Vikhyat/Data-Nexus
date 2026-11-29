/**
 * assistant.service.js
 *
 * AI Data Assistant — interprets natural-language questions about datasets.
 *
 * Flow:
 * 1. User asks a question about a specific dataset.
 * 2. LLM receives the dataset schema and produces a STRICT structured JSON query plan.
 * 3. The plan is validated against the real schema, permissions, and allowed operations.
 * 4. Safe, parameterized SQL is built from the validated plan (never raw LLM SQL).
 * 5. PostgreSQL executes the query; the result is returned with a natural-language summary.
 *
 * The LLM never sees raw data rows unless explicitly approved.
 * The LLM never produces SQL — only a structured plan.
 */

import { withTenantTransaction } from "../database/transaction.js";
import { logger } from "../config/logger.js";
import {
  ALLOWED_AGGREGATIONS,
  FILTER_OPS,
  buildQueryFromPlan,
  normalizeAggregation,
} from "./query-builder.service.js";
import { newId } from "../utils/crypto.js";

function httpError(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}

// ─── LLM Integration Layer ──────────────────────
// Uses the configured LLM provider through the backend service layer.
// Defaults to a structured prompt that returns JSON only.

/**
 * Get the LLM client configuration from environment variables.
 * Falls back to the rule-based parser when no API key is configured.
 */
function getLLMClient() {
  const apiKey = process.env.LLM_API_KEY || process.env.OPENAI_API_KEY || process.env.GEMINI_API_KEY;
  const baseUrl = process.env.LLM_BASE_URL;
  const configuredProvider = process.env.LLM_PROVIDER?.toLowerCase();

  // Allow local OpenAI-compatible endpoints (e.g., Ollama on localhost) without requiring a real API key
  if (!apiKey) {
    const isLocalBaseUrl = Boolean(baseUrl && /^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?\b/i.test(baseUrl));
    if (isLocalBaseUrl || configuredProvider === "ollama") {
      return { apiKey: "ollama", provider: configuredProvider || "openai" };
    }
    logger.warn("No LLM API key configured — using rule-based query plan parser");
    return null;
  }

  let provider = configuredProvider;
  if (!provider) {
    if (
      (!process.env.LLM_API_KEY && !process.env.OPENAI_API_KEY && process.env.GEMINI_API_KEY) ||
      apiKey.startsWith("AIza") ||
      apiKey.startsWith("AQ.")
    ) {
      provider = "gemini";
    } else {
      provider = "openai";
    }
  } else if (provider === "openai" && !process.env.OPENAI_API_KEY && (apiKey.startsWith("AIza") || apiKey.startsWith("AQ."))) {
    // Prevent accidental routing of Google Gemini keys to api.openai.com if default LLM_PROVIDER=openai was left in .env
    provider = "gemini";
  }

  return { apiKey, provider };
}

/**
 * Build the system prompt for the LLM.
 * Includes dataset schema so the LLM knows what columns exist.
 */
export function buildSystemPrompt(columns) {
  const columnDescriptions = columns.map((c) => {
    const flags = [
      c.is_aggregatable ? "aggregatable" : null,
      c.is_groupable ? "groupable" : null,
      c.is_filterable ? "filterable" : null,
    ].filter(Boolean);
    const label = c.display_name && c.display_name !== c.column_name
      ? ` — display name "${c.display_name}"`
      : "";
    return `  - "${c.column_name}" (${c.data_type})${label}${flags.length ? ` [${flags.join(", ")}]` : ""}`;
  }).join("\n");

  return `You are a domain-agnostic data analytics assistant. The user will ask questions about an arbitrary dataset.
Your job is to interpret the question and return a STRICT JSON query plan.

DATASET SCHEMA:
${columnDescriptions}

RULES:
- Return ONLY valid JSON. No markdown fences, no prose outside JSON, no SQL.
- The JSON must follow this exact structure:
{
  "intent": "aggregate" | "list" | "filter" | "compare" | "summary",
  "fields": ["column_name"],
  "aggregations": [{ "column": "col", "function": "COUNT|COUNT_DISTINCT|SUM|AVG|MIN|MAX", "alias": "label" }],
  "filters": [{ "column": "col", "operator": "eq|neq|gt|gte|lt|lte|in|not_in|like|between|is_null|is_not_null", "value": ... }],
  "groupBy": ["column_name"],
  "having": [{ "column": "col", "aggregation": "COUNT|COUNT_DISTINCT|SUM|AVG|MIN|MAX", "operator": "eq|neq|gt|gte|lt|lte|between", "value": ... }],
  "orderBy": [{ "column": "col_or_alias", "direction": "ASC|DESC" }],
  "limit": 100,
  "explanation": "Brief natural-language explanation of what this query does"
}
- Only use column names that exist in the schema above.
- Only use aggregation functions: COUNT, COUNT_DISTINCT, SUM, AVG, MIN, MAX.
- Use SUM, AVG, MIN, MAX only on [aggregatable] columns; COUNT and COUNT_DISTINCT may be used on any column.
- For "between" filters, "value" must be a 2-element array [min, max].
- For "in" / "not_in" filters, "value" must be a non-empty array.
- If the question cannot be answered from the schema or is ambiguous, set "clarification_needed": true and "clarification_message": "your question".
- Never produce SQL. Only produce the JSON query plan.`;
}

/**
 * Prepare deduplicated recent conversation history (up to 6 prior turns).
 */
function normalizeConversationHistory(question, conversationHistory) {
  const history = [...(conversationHistory || [])];
  // askQuestion inserts the current user prompt before calling interpretQuestion; avoid sending it twice
  const last = history.at(-1);
  if (last && last.role === "user" && last.content === question) {
    history.pop();
  }
  return history.slice(-6).filter((m) => m && (m.role === "user" || m.role === "assistant"));
}

/**
 * Call the LLM to interpret a question into a query plan.
 * If no LLM is configured, falls back to rule-based parsing.
 */
export async function interpretQuestion(question, columns, conversationHistory) {
  const llmClient = getLLMClient();

  if (!llmClient) {
    return fallbackParser(question, columns);
  }

  const systemPrompt = buildSystemPrompt(columns);
  const recentHistory = normalizeConversationHistory(question, conversationHistory);

  try {
    let rawContent;

    if (llmClient.provider === "gemini") {
      // Google Gemini generateContent REST API
      const configuredModel = process.env.LLM_MODEL;
      const model = configuredModel && !configuredModel.startsWith("gpt-")
        ? configuredModel
        : "gemini-2.5-flash";
      const baseUrl = process.env.LLM_BASE_URL ||
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;

      // Gemini expects leading "user" role and alternating turns
      const priorContents = recentHistory.map((m) => ({
        role: m.role === "assistant" ? "model" : "user",
        parts: [{ text: m.content }],
      }));
      while (priorContents.length > 0 && priorContents[0].role === "model") {
        priorContents.shift();
      }
      const contents = [
        ...priorContents,
        { role: "user", parts: [{ text: question }] },
      ];

      const res = await fetch(baseUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": llmClient.apiKey,
        },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemPrompt }] },
          contents,
          generationConfig: {
            temperature: 0.1,
            maxOutputTokens: 1000,
            responseMimeType: "application/json",
          },
        }),
        signal: AbortSignal.timeout(15000),
      });

      if (!res.ok) {
        const errBody = await res.text();
        logger.error({ status: res.status, body: errBody }, "Gemini API error");
        throw httpError(502, "LLM_ERROR", "Failed to get response from AI service");
      }

      const data = await res.json();
      rawContent = data.candidates?.[0]?.content?.parts?.[0]?.text;
    } else {
      // OpenAI-compatible API (also used by local Ollama)
      const defaultUrl = llmClient.provider === "ollama"
        ? "http://localhost:11434/v1/chat/completions"
        : "https://api.openai.com/v1/chat/completions";
      const url = process.env.LLM_BASE_URL || defaultUrl;
      const defaultModel = llmClient.provider === "ollama" ? "qwen2.5:3b" : "gpt-4o-mini";
      const model = process.env.LLM_MODEL || defaultModel;

      const messages = [
        { role: "system", content: systemPrompt },
        ...recentHistory.map((m) => ({ role: m.role, content: m.content })),
        { role: "user", content: question },
      ];

      const res = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${llmClient.apiKey}`,
        },
        body: JSON.stringify({
          model,
          messages,
          temperature: 0.1,
          max_tokens: 1000,
          response_format: { type: "json_object" },
        }),
        signal: AbortSignal.timeout(15000),
      });

      if (!res.ok) {
        const errBody = await res.text();
        logger.error({ status: res.status, body: errBody }, "LLM API error");
        throw httpError(502, "LLM_ERROR", "Failed to get response from AI service");
      }

      const data = await res.json();
      rawContent = data.choices?.[0]?.message?.content;
    }

    if (!rawContent) {
      throw httpError(502, "LLM_EMPTY_RESPONSE", "AI service returned an empty response");
    }

    const cleaned = rawContent.replace(/```json\n?/gi, "").replace(/```\n?/g, "").trim();
    return JSON.parse(cleaned);
  } catch (error) {
    if (error.status) throw error;
    if (error instanceof SyntaxError) {
      logger.error({ err: error }, "LLM returned invalid JSON");
      throw httpError(502, "LLM_INVALID_RESPONSE", "AI service returned an unparseable response");
    }
    logger.error({ err: error }, "LLM call failed");
    throw httpError(502, "LLM_ERROR", "Failed to communicate with AI service");
  }
}

// ─── Rule-based fallback parser ──────────────────
// Domain-agnostic NLP-to-query-plan fallback when no LLM API key is configured.

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function getColumnTerms(col) {
  const terms = new Set([col.column_name.toLowerCase()]);
  if (col.column_name.includes("_")) {
    terms.add(col.column_name.replace(/_/g, " ").toLowerCase());
  }
  if (col.display_name) {
    terms.add(col.display_name.toLowerCase());
  }
  return [...terms].filter(Boolean).sort((a, b) => b.length - a.length);
}

function buildColumnMentionRegex(term) {
  if (term.length > 2 && term.endsWith("y") && !/[aeiou]y$/i.test(term)) {
    return new RegExp(`\\b${escapeRegex(term.slice(0, -1))}(?:y|ies)\\b`, "i");
  }
  return new RegExp(`\\b${escapeRegex(term)}s?\\b`, "i");
}

function findColumnMentions(questionLower, columns) {
  const matches = [];
  for (const col of columns) {
    const terms = getColumnTerms(col);
    let bestIdx = -1;
    for (const term of terms) {
      const m = questionLower.match(buildColumnMentionRegex(term));
      if (m && (bestIdx === -1 || m.index < bestIdx)) {
        bestIdx = m.index;
      }
    }
    if (bestIdx !== -1) {
      matches.push({ col, index: bestIdx });
    }
  }
  return matches.sort((a, b) => a.index - b.index).map((m) => m.col);
}

function parseScalarValue(raw, col) {
  const cleaned = raw.trim().replace(/^['"]|['"]$/g, "");
  if (col.data_type === "integer" || col.data_type === "numeric") {
    const num = Number(cleaned);
    if (!Number.isNaN(num)) return num;
  }
  if (col.data_type === "boolean") {
    if (cleaned.toLowerCase() === "true") return true;
    if (cleaned.toLowerCase() === "false") return false;
  }
  return cleaned;
}

function extractFilters(question, columns) {
  const filters = [];
  const filterCols = new Set();

  for (const col of columns) {
    for (const term of getColumnTerms(col)) {
      const termRe = escapeRegex(term);

      // 1. BETWEEN: "<col> between <num1> and <num2>"
      const betweenMatch = question.match(
        new RegExp(`\\b${termRe}\\s+(?:is\\s+)?between\\s+(-?\\d+(?:\\.\\d+)?)\\s+and\\s+(-?\\d+(?:\\.\\d+)?)\\b`, "i"),
      );
      if (betweenMatch) {
        filters.push({
          column: col.column_name,
          operator: "between",
          value: [Number(betweenMatch[1]), Number(betweenMatch[2])],
        });
        filterCols.add(col.column_name);
        break;
      }

      // 2. IS NOT NULL / IS NULL
      if (new RegExp(`\\b${termRe}\\s+(?:is\\s+not\\s+(?:null|empty)|not\\s+null)\\b`, "i").test(question)) {
        filters.push({ column: col.column_name, operator: "is_not_null" });
        filterCols.add(col.column_name);
        break;
      }
      if (new RegExp(`\\b${termRe}\\s+is\\s+(?:null|empty|missing)\\b`, "i").test(question)) {
        filters.push({ column: col.column_name, operator: "is_null" });
        filterCols.add(col.column_name);
        break;
      }

      // 3. Numeric/symbolic comparisons: ">=", "<=", "!=", ">", "<", "=" and phrases
      const cmpPatterns = [
        { re: `\\b${termRe}\\s*(?:>=|is\\s+at\\s+least|at\\s+least)\\s*(-?\\d+(?:\\.\\d+)?)`, op: "gte" },
        { re: `\\b${termRe}\\s*(?:<=|is\\s+at\\s+most|at\\s+most)\\s*(-?\\d+(?:\\.\\d+)?)`, op: "lte" },
        { re: `\\b${termRe}\\s*(?:!=|<>|is\\s+not|not\\s+equal(?:\\s+to)?)\\s*(-?\\d+(?:\\.\\d+)?)`, op: "neq" },
        { re: `\\b${termRe}\\s*(?:>|is\\s+greater\\s+than|greater\\s+than|above|more\\s+than|over)\\s*(-?\\d+(?:\\.\\d+)?)`, op: "gt" },
        { re: `\\b${termRe}\\s*(?:<|is\\s+less\\s+than|less\\s+than|below|under)\\s*(-?\\d+(?:\\.\\d+)?)`, op: "lt" },
        { re: `\\b${termRe}\\s*(?:contains|like)\\s+['"]([^'"]+)['"]`, op: "like" },
        { re: `\\b${termRe}\\s*(?:=|is|equals)\\s*['"]([^'"]+)['"]`, op: "eq" },
        { re: `(?:where|when|with|and)\\s+${termRe}\\s*(?:=|is|equals)\\s*(?!(?:null|not|greater|less|above|below|between|at|more|under|over)\\b)([a-z0-9_.-]+)`, op: "eq" },
        { re: `\\b${termRe}\\s*=\\s*([a-z0-9_.-]+)`, op: "eq" },
      ];

      let matched = false;
      for (const { re, op } of cmpPatterns) {
        const m = question.match(new RegExp(re, "i"));
        if (m) {
          filters.push({
            column: col.column_name,
            operator: op,
            value: op === "like" ? m[1] : parseScalarValue(m[1], col),
          });
          filterCols.add(col.column_name);
          matched = true;
          break;
        }
      }
      if (matched) break;
    }
  }

  return { filters, filterCols };
}

function detectAggregation(questionLower) {
  const aggPatterns = [
    { re: /\b(?:count\s+distinct|distinct\s+count|unique\s+(?:count|number)|how\s+many\s+(?:unique|distinct))\b/, func: "COUNT_DISTINCT" },
    { re: /\b(?:unique|distinct)\b/, func: "COUNT_DISTINCT" },
    { re: /\b(?:average|avg|mean)\b/, func: "AVG" },
    { re: /\b(?:total|sum|combined)\b/, func: "SUM" },
    { re: /\b(?:how\s+many|count|number\s+of)\b/, func: "COUNT" },
    { re: /\b(?:minimum|min|lowest|smallest|least)\b/, func: "MIN" },
    { re: /\b(?:maximum|max|highest|largest|greatest|most)\b/, func: "MAX" },
  ];

  for (const { re, func } of aggPatterns) {
    if (re.test(questionLower)) return func;
  }
  return null;
}

/**
 * Domain-agnostic rule-based NLP query plan parser.
 * Used when no external LLM API key is configured.
 */
export function fallbackParser(question, columns) {
  const q = question.toLowerCase();
  const numericCols = columns.filter((c) => c.is_aggregatable);
  const groupableCols = columns.filter((c) => c.is_groupable && !c.is_aggregatable);
  const dateCols = columns.filter((c) => c.data_type === "date" || c.data_type === "timestamp");

  // Detect ranking patterns ("top 5 ...", "bottom 10 ...") before plain MAX/MIN keywords
  const topMatch = q.match(/\b(?:top|best|highest|largest)\s+(\d+)\b/);
  const bottomMatch = q.match(/\b(?:bottom|worst|lowest|smallest)\s+(\d+)\b/);
  const rankLimit = topMatch
    ? Math.min(parseInt(topMatch[1], 10), 1000)
    : bottomMatch
      ? Math.min(parseInt(bottomMatch[1], 10), 1000)
      : null;
  const rankDirection = topMatch ? "DESC" : bottomMatch ? "ASC" : null;

  // Strip ranking prefix when checking explicit MIN/MAX keywords so "top 5 X by Y" defaults cleanly to SUM/ranking
  const qForAgg = rankLimit
    ? q.replace(/\b(?:top|best|highest|largest|bottom|worst|lowest|smallest)\s+\d+\b/, "").trim()
    : q;

  const detectedAgg = detectAggregation(qForAgg);
  const { filters, filterCols } = extractFilters(question, columns);

  const mentionedCols = findColumnMentions(q, columns);
  // Prefer columns not solely referenced as filter targets when inferring fields/grouping
  const nonFilterMentions = mentionedCols.filter((c) => !filterCols.has(c.column_name));
  const candidateCols = nonFilterMentions.length > 0 ? nonFilterMentions : mentionedCols;

  const hasGrouping = /\b(by|per|each|group(?:ed)?\s+by|for\s+each|breakdown|across)\b/.test(q);
  const hasCompare = /\b(?:compare|comparison|versus|vs)(?:\b|\.)/.test(q);
  const hasTrend = /\b(trend|over\s+time|timeline|over\s+date)\b/.test(q);

  const plan = {
    intent: "list",
    fields: [],
    aggregations: [],
    filters,
    groupBy: [],
    orderBy: [],
    limit: rankLimit || 100,
    explanation: "",
  };

  // Grouping or aggregation trigger
  const effectiveAgg = detectedAgg || (hasCompare || hasTrend || (rankLimit && hasGrouping) ? "SUM" : null);

  if (effectiveAgg) {
    plan.intent = hasCompare ? "compare" : "aggregate";

    const aggCol = (effectiveAgg === "COUNT" || effectiveAgg === "COUNT_DISTINCT")
      ? (candidateCols[0] || numericCols[0] || columns[0])
      : (candidateCols.find((c) => c.is_aggregatable) || numericCols[0]);

    if (aggCol) {
      const alias = `${effectiveAgg.toLowerCase()}_${aggCol.column_name}`;
      plan.aggregations.push({
        column: aggCol.column_name,
        function: effectiveAgg,
        alias,
      });

      if (hasGrouping || hasCompare || hasTrend) {
        let groupCol = null;
        if (hasTrend) {
          groupCol = candidateCols.find((c) => c.data_type === "date" || c.data_type === "timestamp") || dateCols[0];
        }
        if (!groupCol) {
          // If a "by <col>" or "across <col>" clause explicitly names a column, prefer that column
          const bySegmentMatch = q.match(/\b(?:by|per|across|for\s+each)\s+(.+?)(?:\bwhere\b|$)/);
          if (bySegmentMatch) {
            const afterByCols = findColumnMentions(bySegmentMatch[1], columns)
              .filter((c) => c.column_name !== aggCol.column_name);
            groupCol = afterByCols[0] || null;
          }
        }
        if (!groupCol) {
          groupCol = candidateCols.find((c) => c.column_name !== aggCol.column_name && c.is_groupable)
            || groupableCols[0]
            || columns.find((c) => c.column_name !== aggCol.column_name && c.is_groupable);
        }

        if (groupCol) {
          plan.groupBy.push(groupCol.column_name);
          if (hasTrend) {
            plan.orderBy.push({ column: groupCol.column_name, direction: "ASC" });
          } else if (rankDirection) {
            plan.orderBy.push({ column: alias, direction: rankDirection });
          }
        }
      } else if (rankDirection) {
        plan.orderBy.push({ column: alias, direction: rankDirection });
      }

      plan.explanation = `${effectiveAgg} of ${aggCol.column_name}${plan.groupBy.length ? ` grouped by ${plan.groupBy.join(", ")}` : ""}`;
    } else if (filters.length > 0) {
      plan.intent = "filter";
      plan.fields = columns.slice(0, 5).map((c) => c.column_name);
      plan.explanation = `Filtered rows matching ${filters.length} condition(s)`;
    }
  } else if (filters.length > 0) {
    plan.intent = "filter";
    plan.fields = nonFilterMentions.length > 0
      ? nonFilterMentions.map((c) => c.column_name)
      : columns.slice(0, 5).map((c) => c.column_name);
    if (rankDirection && candidateCols.find((c) => c.is_aggregatable)) {
      const sortCol = candidateCols.find((c) => c.is_aggregatable);
      plan.orderBy.push({ column: sortCol.column_name, direction: rankDirection });
    }
    plan.explanation = `Filtering dataset on ${filters.map((f) => f.column).join(", ")}`;
  } else if (candidateCols.length > 0) {
    plan.intent = "list";
    plan.fields = candidateCols.map((c) => c.column_name);
    if (rankDirection) {
      const sortCol = candidateCols.find((c) => c.is_aggregatable) || candidateCols[0];
      plan.orderBy.push({ column: sortCol.column_name, direction: rankDirection });
    }
    plan.explanation = `Listing ${plan.fields.join(", ")}`;
  } else {
    plan.intent = "summary";
    plan.fields = columns.slice(0, 5).map((c) => c.column_name);
    if (rankDirection && numericCols[0]) {
      plan.orderBy.push({ column: numericCols[0].column_name, direction: rankDirection });
    } else {
      plan.limit = Math.min(plan.limit, 20);
    }
    plan.explanation = "Showing a sample of the dataset";
  }

  return plan;
}

// ─── Query plan validation ──────────────────────

function validatePlanFilterClause(clause, columnMap, contextName, errors) {
  if (!clause || typeof clause !== "object") {
    errors.push(`Invalid clause in ${contextName}`);
    return;
  }
  if (!columnMap.has(clause.column)) {
    errors.push(`Unknown column in ${contextName}: "${clause.column}"`);
  }
  if (!FILTER_OPS[clause.operator]) {
    errors.push(`Invalid operator in ${contextName}: "${clause.operator}"`);
    return;
  }
  if (clause.operator === "between") {
    if (!Array.isArray(clause.value) || clause.value.length !== 2) {
      errors.push(`Operator "between" in ${contextName} requires a 2-element [min, max] array`);
    }
  } else if (clause.operator === "in" || clause.operator === "not_in") {
    if (!Array.isArray(clause.value) || clause.value.length === 0) {
      errors.push(`Operator "${clause.operator}" in ${contextName} requires a non-empty array`);
    }
  } else if (clause.operator !== "is_null" && clause.operator !== "is_not_null") {
    if (clause.value === undefined || clause.value === null) {
      errors.push(`Operator "${clause.operator}" in ${contextName} requires a value`);
    }
  }
}

/**
 * Validate a query plan against the real dataset schema.
 * Ensures no column injection, invalid aggregations, or disallowed operations.
 */
export function validateQueryPlan(plan, columns) {
  if (!plan || typeof plan !== "object" || Array.isArray(plan)) {
    throw httpError(400, "INVALID_QUERY_PLAN", "Query plan must be a JSON object");
  }

  const columnMap = new Map(columns.map((c) => [c.column_name, c]));
  const errors = [];

  // Validate fields
  if (plan.fields) {
    for (const f of plan.fields) {
      if (!columnMap.has(f)) {
        errors.push(`Unknown column in fields: "${f}"`);
      }
    }
  }

  // Validate aggregations
  const validAggAliases = new Set();
  if (plan.aggregations) {
    for (const agg of plan.aggregations) {
      const col = columnMap.get(agg.column);
      const fn = normalizeAggregation(agg.function);
      if (!col) {
        errors.push(`Unknown column in aggregation: "${agg.column}"`);
      } else if (!ALLOWED_AGGREGATIONS.has(fn)) {
        errors.push(`Invalid aggregation function: "${agg.function}"`);
      } else {
        if (fn !== "COUNT" && fn !== "COUNT_DISTINCT" && !col.is_aggregatable) {
          errors.push(`Column "${agg.column}" is not aggregatable for ${fn}`);
        }
        if (agg.alias) validAggAliases.add(agg.alias);
        validAggAliases.add(`${fn.toLowerCase()}_${agg.column}`);
      }
    }
  }

  // Validate filters
  if (plan.filters) {
    for (const f of plan.filters) {
      validatePlanFilterClause(f, columnMap, "filter", errors);
    }
  }

  // Validate groupBy
  if (plan.groupBy) {
    for (const g of plan.groupBy) {
      if (!columnMap.has(g)) {
        errors.push(`Unknown column in groupBy: "${g}"`);
      }
    }
  }

  // Validate having
  if (plan.having && plan.having.length > 0) {
    for (const h of plan.having) {
      const col = columnMap.get(h.column);
      const fn = normalizeAggregation(h.aggregation || h.function);
      if (col && !ALLOWED_AGGREGATIONS.has(fn)) {
        errors.push(`Invalid aggregation function in having: "${h.aggregation || h.function}"`);
      } else if (col && fn !== "COUNT" && fn !== "COUNT_DISTINCT" && !col.is_aggregatable) {
        errors.push(`Column "${h.column}" is not aggregatable in having for ${fn}`);
      }
      validatePlanFilterClause(h, columnMap, "having", errors);
    }
  }

  // Validate orderBy
  if (plan.orderBy) {
    for (const o of plan.orderBy) {
      if (!validAggAliases.has(o.column) && !columnMap.has(o.column)) {
        errors.push(`Unknown column in orderBy: "${o.column}"`);
      }
    }
  }

  // Enforce safe bounds on limit and offset
  if (plan.limit !== undefined) {
    const numLimit = Number(plan.limit);
    if (!Number.isFinite(numLimit) || numLimit < 1) {
      plan.limit = 100;
    } else if (numLimit > 10000) {
      plan.limit = 10000;
    } else {
      plan.limit = Math.floor(numLimit);
    }
  }
  if (plan.offset !== undefined) {
    const numOffset = Number(plan.offset);
    plan.offset = Number.isFinite(numOffset) && numOffset >= 0 ? Math.floor(numOffset) : 0;
  }

  if (errors.length > 0) {
    logger.warn({ errors, plan }, "Query plan validation failed");
    throw httpError(400, "INVALID_QUERY_PLAN", `Query plan validation failed: ${errors.join("; ")}`);
  }

  return plan;
}

// ─── Public API ──────────────────────────────────

/**
 * Process a natural-language question about a dataset.
 */
export async function askQuestion(userId, organizationId, datasetId, question, sessionId) {
  return withTenantTransaction(userId, organizationId, async (client) => {
    // 1. Get dataset schema
    const dsResult = await client.query(
      `SELECT d.id, d.name, d.storage_table, d.status
       FROM datasets d WHERE d.id = $1`,
      [datasetId],
    );

    if (!dsResult.rowCount) throw httpError(404, "DATASET_NOT_FOUND", "Dataset not found");
    const dataset = dsResult.rows[0];
    if (dataset.status !== "ready") {
      throw httpError(409, "DATASET_NOT_READY", `Dataset is "${dataset.status}" and not available for queries`);
    }

    const colResult = await client.query(
      `SELECT column_name, display_name, data_type, is_aggregatable, is_groupable, is_filterable
       FROM dataset_columns WHERE dataset_id = $1 ORDER BY ordinal`,
      [datasetId],
    );
    const columns = colResult.rows;

    if (!columns.length) {
      throw httpError(409, "DATASET_NO_COLUMNS", "Dataset has no column metadata");
    }

    // 2. Get or create conversation session
    let activeSessionId = sessionId;
    if (!activeSessionId) {
      activeSessionId = newId();
      await client.query(
        `INSERT INTO assistant_sessions (id, organization_id, dataset_id, user_id, title)
         VALUES ($1, $2, $3, $4, $5)`,
        [activeSessionId, organizationId, datasetId, userId, question.substring(0, 100)],
      );
    } else {
      const sessResult = await client.query(
        `SELECT id FROM assistant_sessions WHERE id = $1 AND user_id = $2`,
        [activeSessionId, userId],
      );
      if (!sessResult.rowCount) {
        throw httpError(404, "SESSION_NOT_FOUND", "Conversation session not found");
      }
    }

    // 3. Save user message
    const userMsgId = newId();
    await client.query(
      `INSERT INTO assistant_messages (id, session_id, role, content) VALUES ($1, $2, 'user', $3)`,
      [userMsgId, activeSessionId, question],
    );

    // 4. Get conversation history for context
    const historyResult = await client.query(
      `SELECT role, content FROM assistant_messages
       WHERE session_id = $1 ORDER BY created_at DESC LIMIT 10`,
      [activeSessionId],
    );
    const conversationHistory = historyResult.rows.reverse();

    // 5. Interpret question → structured query plan
    let plan;
    try {
      plan = await interpretQuestion(question, columns, conversationHistory);
    } catch (error) {
      const errMsgId = newId();
      const errContent = error.status === 502
        ? "I'm having trouble connecting to the AI service. Please try again later."
        : `I couldn't understand that question: ${error.message}`;
      await client.query(
        `INSERT INTO assistant_messages (id, session_id, role, content) VALUES ($1, $2, 'assistant', $3)`,
        [errMsgId, activeSessionId, errContent],
      );
      throw error;
    }

    // 6. Check if clarification is needed
    if (plan.clarification_needed) {
      const clarifyMsgId = newId();
      const clarifyContent = plan.clarification_message || "Could you be more specific about what you'd like to know?";
      await client.query(
        `INSERT INTO assistant_messages (id, session_id, role, content, query_plan)
         VALUES ($1, $2, 'assistant', $3, $4)`,
        [clarifyMsgId, activeSessionId, clarifyContent, JSON.stringify(plan)],
      );

      return {
        sessionId: activeSessionId,
        answer: clarifyContent,
        clarificationNeeded: true,
        queryPlan: plan,
      };
    }

    // 7. Validate the plan against real schema
    const validatedPlan = validateQueryPlan(plan, columns);

    // 8. Build safe SQL from the validated plan
    const { sql, params } = buildQueryFromPlan(
      dataset.storage_table,
      validatedPlan,
      columns,
    );

    // 9. Execute the safe query (read-only with timeout)
    await client.query("SET LOCAL statement_timeout = 8000");
    await client.query("SET LOCAL default_transaction_read_only = ON");

    const queryResult = await client.query(sql, params);

    // 10. Build the answer
    const explanation = validatedPlan.explanation || "Here are the results";
    const resultSummary = {
      rowCount: queryResult.rows.length,
      columns: queryResult.fields?.map((f) => f.name) || Object.keys(queryResult.rows[0] || {}),
    };

    // 11. Save assistant response
    const assistantMsgId = newId();
    await client.query(
      `INSERT INTO assistant_messages (id, session_id, role, content, query_plan, result_summary)
       VALUES ($1, $2, 'assistant', $3, $4, $5)`,
      [
        assistantMsgId,
        activeSessionId,
        explanation,
        JSON.stringify(validatedPlan),
        JSON.stringify(resultSummary),
      ],
    );

    // 12. Update session timestamp
    await client.query(
      `UPDATE assistant_sessions SET updated_at = now() WHERE id = $1`,
      [activeSessionId],
    );

    return {
      sessionId: activeSessionId,
      answer: explanation,
      queryPlan: validatedPlan,
      data: queryResult.rows,
      resultSummary,
    };
  });
}
