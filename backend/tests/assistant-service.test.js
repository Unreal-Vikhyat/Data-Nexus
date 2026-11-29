/**
 * assistant-service.test.js
 *
 * Unit tests for the AI Data Assistant prompt builder, domain-agnostic fallback
 * NLP parser, structured query plan validator, and safe SQL plan pipeline.
 */

import { jest } from "@jest/globals";
import {
  buildSystemPrompt,
  fallbackParser,
  interpretQuestion,
  validateQueryPlan,
} from "../src/services/assistant.service.js";
import { buildQueryFromPlan } from "../src/services/query-builder.service.js";

// Arbitrary non-sales dataset schemas to prove domain independence
const telemetryColumns = [
  { column_name: "sensor_id", display_name: "Sensor ID", data_type: "text", is_aggregatable: false, is_groupable: true, is_filterable: true },
  { column_name: "zone", display_name: "Zone", data_type: "text", is_aggregatable: false, is_groupable: true, is_filterable: true },
  { column_name: "temperature_c", display_name: "Temperature C", data_type: "numeric", is_aggregatable: true, is_groupable: false, is_filterable: true },
  { column_name: "humidity_pct", display_name: "Humidity %", data_type: "integer", is_aggregatable: true, is_groupable: false, is_filterable: true },
  { column_name: "recorded_at", display_name: "Recorded At", data_type: "timestamp", is_aggregatable: false, is_groupable: true, is_filterable: true },
  { column_name: "is_faulty", display_name: "Is Faulty", data_type: "boolean", is_aggregatable: false, is_groupable: true, is_filterable: true },
];

const tableName = "ds_0123456789abcdef0123456789abcdef";

describe("buildSystemPrompt", () => {
  test("embeds schema columns and enforces JSON-only safe query planning", () => {
    const prompt = buildSystemPrompt(telemetryColumns);
    expect(prompt).toContain('"temperature_c" (numeric)');
    expect(prompt).toContain("[aggregatable");
    expect(prompt).toContain("COUNT_DISTINCT");
    expect(prompt).toContain("between");
    expect(prompt).toContain('"having"');
    expect(prompt).toContain("Never produce SQL");
  });
});

describe("fallbackParser (domain-agnostic NLP)", () => {
  test("parses AVG grouped by category column", () => {
    const plan = fallbackParser("What is the average temperature_c by zone?", telemetryColumns);
    expect(plan.intent).toBe("aggregate");
    expect(plan.aggregations).toEqual([
      { column: "temperature_c", function: "AVG", alias: "avg_temperature_c" },
    ]);
    expect(plan.groupBy).toEqual(["zone"]);
  });

  test("parses SUM, MIN, MAX, COUNT, and COUNT_DISTINCT", () => {
    const sumPlan = fallbackParser("total humidity_pct", telemetryColumns);
    expect(sumPlan.aggregations[0].function).toBe("SUM");
    expect(sumPlan.aggregations[0].column).toBe("humidity_pct");

    const minPlan = fallbackParser("lowest temperature_c by zone", telemetryColumns);
    expect(minPlan.aggregations[0].function).toBe("MIN");

    const maxPlan = fallbackParser("highest temperature_c by zone", telemetryColumns);
    expect(maxPlan.aggregations[0].function).toBe("MAX");

    const countPlan = fallbackParser("how many sensor_id per zone", telemetryColumns);
    expect(countPlan.aggregations[0].function).toBe("COUNT");

    const distinctPlan = fallbackParser("how many unique sensor_id per zone?", telemetryColumns);
    expect(distinctPlan.aggregations[0].function).toBe("COUNT_DISTINCT");
    expect(distinctPlan.aggregations[0].column).toBe("sensor_id");
    expect(distinctPlan.groupBy).toEqual(["zone"]);
  });

  test("parses top N and bottom N ranking queries", () => {
    const topPlan = fallbackParser("top 5 zones by temperature_c", telemetryColumns);
    expect(topPlan.intent).toBe("aggregate");
    expect(topPlan.limit).toBe(5);
    expect(topPlan.groupBy).toEqual(["zone"]);
    expect(topPlan.orderBy).toEqual([{ column: "sum_temperature_c", direction: "DESC" }]);

    const bottomPlan = fallbackParser("bottom 3 zone by average humidity_pct", telemetryColumns);
    expect(bottomPlan.limit).toBe(3);
    expect(bottomPlan.aggregations[0].function).toBe("AVG");
    expect(bottomPlan.orderBy).toEqual([{ column: "avg_humidity_pct", direction: "ASC" }]);
  });

  test("parses compare and trend intents dynamically", () => {
    const comparePlan = fallbackParser("compare humidity_pct across zone", telemetryColumns);
    expect(comparePlan.intent).toBe("compare");
    expect(comparePlan.groupBy).toEqual(["zone"]);

    const trendPlan = fallbackParser("trend of temperature_c over time", telemetryColumns);
    expect(trendPlan.intent).toBe("aggregate");
    expect(trendPlan.groupBy).toEqual(["recorded_at"]);
    expect(trendPlan.orderBy).toEqual([{ column: "recorded_at", direction: "ASC" }]);
  });

  test("extracts natural-language BETWEEN, comparison, equality, and NULL filters", () => {
    const betweenPlan = fallbackParser(
      "average humidity_pct where temperature_c between 20 and 35",
      telemetryColumns,
    );
    expect(betweenPlan.filters).toContainEqual({
      column: "temperature_c",
      operator: "between",
      value: [20, 35],
    });

    const cmpPlan = fallbackParser(
      "show sensor_id where humidity_pct > 75 and zone = 'north' and is_faulty is true",
      telemetryColumns,
    );
    expect(cmpPlan.intent).toBe("filter");
    expect(cmpPlan.filters).toEqual(
      expect.arrayContaining([
        { column: "humidity_pct", operator: "gt", value: 75 },
        { column: "zone", operator: "eq", value: "north" },
        { column: "is_faulty", operator: "eq", value: true },
      ]),
    );

    const nullPlan = fallbackParser("list records where zone is null", telemetryColumns);
    expect(nullPlan.filters).toContainEqual({ column: "zone", operator: "is_null" });
  });

  test("fallback parser output passes validateQueryPlan and builds safe SQL", () => {
    const questions = [
      "What is the average temperature_c by zone?",
      "top 5 zone by humidity_pct where temperature_c between 15 and 40",
      "how many unique sensor_id",
      "trend of temperature_c over time",
      "summarize the dataset",
    ];

    for (const q of questions) {
      const plan = fallbackParser(q, telemetryColumns);
      const validated = validateQueryPlan(plan, telemetryColumns);
      const built = buildQueryFromPlan(tableName, validated, telemetryColumns);
      expect(built.sql).toContain(`FROM "${tableName}"`);
      expect(Array.isArray(built.params)).toBe(true);
    }
  });
});

describe("validateQueryPlan", () => {
  test("accepts valid structured plan with COUNT_DISTINCT, between, and having", () => {
    const plan = {
      intent: "aggregate",
      aggregations: [{ column: "sensor_id", function: "COUNT_DISTINCT", alias: "active_sensors" }],
      filters: [{ column: "temperature_c", operator: "between", value: [10, 50] }],
      groupBy: ["zone"],
      having: [{ column: "temperature_c", aggregation: "AVG", operator: "gt", value: 25 }],
      orderBy: [{ column: "active_sensors", direction: "DESC" }],
      limit: 50000, // should be capped at 10000
      offset: -5,   // should be clamped to 0
    };

    const validated = validateQueryPlan(plan, telemetryColumns);
    expect(validated.limit).toBe(10000);
    expect(validated.offset).toBe(0);
  });

  test("allows orderBy on implicit aggregation alias", () => {
    const plan = {
      intent: "aggregate",
      aggregations: [{ column: "temperature_c", function: "AVG" }],
      groupBy: ["zone"],
      orderBy: [{ column: "avg_temperature_c", direction: "DESC" }],
    };
    expect(() => validateQueryPlan(plan, telemetryColumns)).not.toThrow();
  });

  test("rejects SQL injection and unknown columns", () => {
    expect(() =>
      validateQueryPlan({ fields: ["zone; DROP TABLE users--"] }, telemetryColumns),
    ).toThrow("Unknown column in fields");

    expect(() =>
      validateQueryPlan({ groupBy: ["nonexistent_col"] }, telemetryColumns),
    ).toThrow("Unknown column in groupBy");

    expect(() =>
      validateQueryPlan({ orderBy: [{ column: "bad_col", direction: "ASC" }] }, telemetryColumns),
    ).toThrow("Unknown column in orderBy");
  });

  test("rejects non-aggregatable columns for SUM/AVG/MIN/MAX in aggregations and having", () => {
    expect(() =>
      validateQueryPlan({
        aggregations: [{ column: "zone", function: "SUM" }],
      }, telemetryColumns),
    ).toThrow('Column "zone" is not aggregatable for SUM');

    expect(() =>
      validateQueryPlan({
        aggregations: [{ column: "sensor_id", function: "COUNT" }],
        groupBy: ["zone"],
        having: [{ column: "zone", aggregation: "AVG", operator: "gt", value: 1 }],
      }, telemetryColumns),
    ).toThrow('Column "zone" is not aggregatable in having');
  });

  test("rejects invalid filter operators, invalid between values, and non-object plans", () => {
    expect(() => validateQueryPlan(null, telemetryColumns)).toThrow("Query plan must be a JSON object");
    expect(() => validateQueryPlan(["bad"], telemetryColumns)).toThrow("Query plan must be a JSON object");

    expect(() =>
      validateQueryPlan({
        filters: [{ column: "zone", operator: "regex", value: ".*" }],
      }, telemetryColumns),
    ).toThrow('Invalid operator in filter: "regex"');

    expect(() =>
      validateQueryPlan({
        filters: [{ column: "temperature_c", operator: "between", value: [10] }],
      }, telemetryColumns),
    ).toThrow('Operator "between" in filter requires a 2-element');
  });
});

describe("interpretQuestion (LLM integration & key detection)", () => {
  const originalEnv = { ...process.env };
  const originalFetch = global.fetch;

  beforeEach(() => {
    delete process.env.LLM_PROVIDER;
    delete process.env.LLM_API_KEY;
    delete process.env.LLM_BASE_URL;
    delete process.env.LLM_MODEL;
    delete process.env.OPENAI_API_KEY;
    delete process.env.GEMINI_API_KEY;
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    global.fetch = originalFetch;
  });

  test("auto-detects Gemini provider for AQ. keys and calls Gemini 2.5 Flash endpoint", async () => {
    process.env.LLM_API_KEY = "AQ.test-key-value";
    process.env.LLM_MODEL = "gpt-4o-mini"; // ensures stale default falls back to gemini-2.5-flash

    const mockPlan = {
      intent: "aggregate",
      aggregations: [{ column: "temperature_c", function: "AVG", alias: "avg_temp" }],
      groupBy: ["zone"],
      filters: [],
      orderBy: [],
      limit: 50,
      explanation: "Average temperature by zone",
    };

    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        candidates: [{ content: { parts: [{ text: JSON.stringify(mockPlan) }] } }],
      }),
    });
    global.fetch = fetchMock;

    const history = [
      { role: "assistant", content: "Previous summary" },
      { role: "user", content: "What is average temperature_c by zone?" },
    ];

    const plan = await interpretQuestion("What is average temperature_c by zone?", telemetryColumns, history);
    expect(plan).toEqual(mockPlan);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent");
    expect(init.headers["x-goog-api-key"]).toBe("AQ.test-key-value");

    const parsedBody = JSON.parse(init.body);
    expect(parsedBody.generationConfig.responseMimeType).toBe("application/json");
    // Leading assistant message trimmed and trailing duplicate question removed
    expect(parsedBody.contents).toEqual([
      { role: "user", parts: [{ text: "What is average temperature_c by zone?" }] },
    ]);
  });

  test("supports local OpenAI-compatible Ollama endpoint without a real API key", async () => {
    process.env.LLM_PROVIDER = "openai";
    process.env.LLM_BASE_URL = "http://localhost:11434/v1/chat/completions";
    process.env.LLM_MODEL = "qwen2.5:3b";

    const mockPlan = {
      intent: "aggregate",
      aggregations: [{ column: "humidity_pct", function: "AVG", alias: "avg_humidity" }],
      groupBy: ["zone"],
      filters: [],
      orderBy: [],
      limit: 50,
      explanation: "Average humidity by zone",
    };

    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        choices: [{ message: { content: JSON.stringify(mockPlan) } }],
      }),
    });
    global.fetch = fetchMock;

    const plan = await interpretQuestion("Average humidity_pct by zone?", telemetryColumns, []);
    expect(plan).toEqual(mockPlan);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("http://localhost:11434/v1/chat/completions");
    expect(JSON.parse(init.body).model).toBe("qwen2.5:3b");
  });
});
