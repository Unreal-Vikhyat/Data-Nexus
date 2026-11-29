/**
 * query-builder.service.js
 *
 * Safe, parameterized SQL query builder for dynamic dataset analytics.
 * Never interpolates user input into SQL — uses parameterized values
 * and whitelist-validated identifiers only.
 *
 * Supports: SELECT, WHERE, GROUP BY, HAVING, ORDER BY, LIMIT/OFFSET.
 * Aggregations: COUNT, COUNT_DISTINCT (COUNT(DISTINCT ...)), SUM, AVG, MIN, MAX.
 * Filters: eq, neq, gt, gte, lt, lte, in, not_in, like, between, is_null, is_not_null.
 */

import { logger } from "../config/logger.js";

// ─── Identifier & Schema Validation ──────────────

/** Allowed identifier pattern: letters, digits, underscores. Must start with letter/underscore. */
const SAFE_IDENTIFIER = /^[a-z_][a-z0-9_]{0,127}$/i;

/**
 * Validate and quote a SQL identifier. Rejects anything that doesn't
 * match strict alphanumeric + underscore pattern.
 */
export function safeIdentifier(name) {
  if (!SAFE_IDENTIFIER.test(name)) {
    throw Object.assign(
      new Error(`Invalid identifier: ${name}`),
      { status: 400, code: "INVALID_IDENTIFIER" },
    );
  }
  return `"${name}"`;
}

/**
 * Validate a column name against the actual dataset schema.
 * Returns the column metadata object if valid.
 */
export function validateColumn(columnName, schemaColumns) {
  const col = schemaColumns.find((c) => c.column_name === columnName);
  if (!col) {
    throw Object.assign(
      new Error(`Column "${columnName}" does not exist in this dataset`),
      { status: 400, code: "INVALID_COLUMN" },
    );
  }
  return col;
}

// ─── Allowed Aggregations & Filter Operators ─────

export const ALLOWED_AGGREGATIONS = new Set([
  "COUNT",
  "COUNT_DISTINCT",
  "SUM",
  "AVG",
  "MIN",
  "MAX",
]);

/**
 * Normalize aggregation names (e.g. "COUNT(DISTINCT)", "COUNT DISTINCT", "count_distinct")
 * into canonical form.
 */
export function normalizeAggregation(agg) {
  if (typeof agg !== "string") return agg;
  const cleaned = agg.trim().toUpperCase().replace(/[\s()]+/g, "_").replace(/_+$/, "");
  return cleaned;
}

function validateAggregation(agg) {
  if (!ALLOWED_AGGREGATIONS.has(agg)) {
    throw Object.assign(
      new Error(`Unsupported aggregation: ${agg}`),
      { status: 400, code: "INVALID_AGGREGATION" },
    );
  }
}

/**
 * Validate a column + aggregation pair and return the safe SQL expression.
 * COUNT and COUNT_DISTINCT are valid for any column data type.
 */
function buildAggExpression(columnName, aggregation, schemaColumns) {
  const col = validateColumn(columnName, schemaColumns);
  validateAggregation(aggregation);

  if (aggregation !== "COUNT" && aggregation !== "COUNT_DISTINCT" && !col.is_aggregatable) {
    throw Object.assign(
      new Error(`Column "${columnName}" is not aggregatable for ${aggregation}`),
      { status: 400, code: "COLUMN_NOT_AGGREGATABLE" },
    );
  }

  const quotedCol = safeIdentifier(columnName);
  const expr = aggregation === "COUNT_DISTINCT"
    ? `COUNT(DISTINCT ${quotedCol})`
    : `${aggregation}(${quotedCol})`;

  return {
    col,
    quotedCol,
    expr,
    defaultAlias: `${aggregation.toLowerCase()}_${columnName}`,
  };
}

export const FILTER_OPS = {
  eq:          (col, paramIdx) => ({ sql: `${col} = $${paramIdx}`, count: 1 }),
  neq:         (col, paramIdx) => ({ sql: `${col} != $${paramIdx}`, count: 1 }),
  gt:          (col, paramIdx) => ({ sql: `${col} > $${paramIdx}`, count: 1 }),
  gte:         (col, paramIdx) => ({ sql: `${col} >= $${paramIdx}`, count: 1 }),
  lt:          (col, paramIdx) => ({ sql: `${col} < $${paramIdx}`, count: 1 }),
  lte:         (col, paramIdx) => ({ sql: `${col} <= $${paramIdx}`, count: 1 }),
  like:        (col, paramIdx) => ({ sql: `${col} ILIKE $${paramIdx}`, count: 1 }),
  is_null:     (col) =>          ({ sql: `${col} IS NULL`, count: 0 }),
  is_not_null: (col) =>          ({ sql: `${col} IS NOT NULL`, count: 0 }),
  between:     (col, paramIdx) => ({
    sql: `${col} BETWEEN $${paramIdx} AND $${paramIdx + 1}`,
    count: 2,
  }),
  in:          (col, paramIdx, values) => {
    const placeholders = values.map((_, i) => `$${paramIdx + i}`).join(", ");
    return { sql: `${col} IN (${placeholders})`, count: values.length };
  },
  not_in:      (col, paramIdx, values) => {
    const placeholders = values.map((_, i) => `$${paramIdx + i}`).join(", ");
    return { sql: `${col} NOT IN (${placeholders})`, count: values.length };
  },
};

// ─── Shared Condition Builder (WHERE & HAVING) ───

function applyCondition(targetExpr, operator, value, paramIdx) {
  const opBuilder = FILTER_OPS[operator];
  if (!opBuilder) {
    throw Object.assign(
      new Error(`Unknown filter operator: ${operator}`),
      { status: 400, code: "INVALID_FILTER_OPERATOR" },
    );
  }

  if (operator === "is_null" || operator === "is_not_null") {
    const result = opBuilder(targetExpr);
    return { sql: result.sql, params: [], nextParamIdx: paramIdx };
  }

  if (operator === "in" || operator === "not_in") {
    const values = Array.isArray(value) ? value : [value];
    if (values.length === 0 || value === undefined || value === null) {
      throw Object.assign(
        new Error(`Operator "${operator}" requires a non-empty array of values`),
        { status: 400, code: "INVALID_FILTER_VALUE" },
      );
    }
    const result = opBuilder(targetExpr, paramIdx, values);
    return { sql: result.sql, params: values, nextParamIdx: paramIdx + result.count };
  }

  if (operator === "between") {
    if (
      !Array.isArray(value) ||
      value.length !== 2 ||
      value[0] === undefined ||
      value[0] === null ||
      value[1] === undefined ||
      value[1] === null
    ) {
      throw Object.assign(
        new Error(`Operator "between" requires an array of exactly two [min, max] values`),
        { status: 400, code: "INVALID_FILTER_VALUE" },
      );
    }
    const result = opBuilder(targetExpr, paramIdx);
    return { sql: result.sql, params: [value[0], value[1]], nextParamIdx: paramIdx + result.count };
  }

  if (value === undefined || value === null) {
    throw Object.assign(
      new Error(`Operator "${operator}" requires a filter value`),
      { status: 400, code: "INVALID_FILTER_VALUE" },
    );
  }

  const result = opBuilder(targetExpr, paramIdx);
  const boundValue = operator === "like" ? `%${value}%` : value;
  return { sql: result.sql, params: [boundValue], nextParamIdx: paramIdx + result.count };
}

function buildWhereClause(filters, schemaColumns, startParamIdx) {
  const conditions = [];
  const params = [];
  let paramIdx = startParamIdx;

  for (const filter of filters) {
    validateColumn(filter.column, schemaColumns);
    const quotedCol = safeIdentifier(filter.column);
    const applied = applyCondition(quotedCol, filter.operator, filter.value, paramIdx);
    conditions.push(applied.sql);
    params.push(...applied.params);
    paramIdx = applied.nextParamIdx;
  }

  return {
    clause: conditions.length ? `WHERE ${conditions.join(" AND ")}` : "",
    params,
    nextParamIdx: paramIdx,
  };
}

function buildHavingClause(havingFilters, schemaColumns, startParamIdx) {
  const conditions = [];
  const params = [];
  let paramIdx = startParamIdx;

  for (const h of havingFilters) {
    const { expr } = buildAggExpression(h.column, h.aggregation, schemaColumns);
    const applied = applyCondition(expr, h.operator, h.value, paramIdx);
    conditions.push(applied.sql);
    params.push(...applied.params);
    paramIdx = applied.nextParamIdx;
  }

  return {
    clause: conditions.length ? `HAVING ${conditions.join(" AND ")}` : "",
    params,
    nextParamIdx: paramIdx,
  };
}

// ─── Generic analytics query builder ─────────────

/**
 * Build a safe, parameterized SELECT query for analytics.
 *
 * @param {string} tableName - The validated storage table name (e.g., "ds_abc123...")
 * @param {object} query - Validated query object from schema
 * @param {Array} schemaColumns - Column metadata from dataset_columns table
 * @returns {{ sql: string, params: Array, countSql: string, countParams: Array }}
 */
export function buildAnalyticsQuery(tableName, query, schemaColumns) {
  const safeTable = safeIdentifier(tableName);
  const filters = query.filters || [];
  const groupBy = query.groupBy || [];
  const havingFilters = query.having || [];
  const orderBy = query.orderBy || [];
  const limit = query.limit ?? 500;
  const offset = query.offset ?? 0;

  let paramIdx = 1;

  // Validate HAVING compatibility with non-aggregated selections
  if (havingFilters.length > 0 && groupBy.length === 0 && query.select.some((s) => !s.aggregation)) {
    throw Object.assign(
      new Error("HAVING clause requires groupBy columns when non-aggregated columns are selected"),
      { status: 400, code: "HAVING_REQUIRES_GROUP_BY" },
    );
  }

  // SELECT clause
  const selectParts = [];
  for (const sel of query.select) {
    if (sel.aggregation) {
      const { expr, defaultAlias } = buildAggExpression(sel.column, sel.aggregation, schemaColumns);
      const alias = sel.alias ? safeIdentifier(sel.alias) : safeIdentifier(defaultAlias);
      selectParts.push(`${expr} AS ${alias}`);
    } else {
      validateColumn(sel.column, schemaColumns);
      const quotedCol = safeIdentifier(sel.column);
      const alias = sel.alias ? safeIdentifier(sel.alias) : quotedCol;
      selectParts.push(sel.alias ? `${quotedCol} AS ${alias}` : quotedCol);
    }
  }

  // WHERE clause
  const where = buildWhereClause(filters, schemaColumns, paramIdx);
  paramIdx = where.nextParamIdx;
  const allParams = [...where.params];

  // GROUP BY clause
  let groupByClause = "";
  if (groupBy.length > 0) {
    const groupCols = groupBy.map((col) => {
      validateColumn(col, schemaColumns);
      return safeIdentifier(col);
    });
    groupByClause = `GROUP BY ${groupCols.join(", ")}`;
  }

  // HAVING clause (post-aggregation filtering)
  const having = buildHavingClause(havingFilters, schemaColumns, paramIdx);
  paramIdx = having.nextParamIdx;
  allParams.push(...having.params);

  // ORDER BY clause
  let orderByClause = "";
  if (orderBy.length > 0) {
    const orderParts = orderBy.map((o) => {
      // Allow ordering by explicit alias, implicit aggregation alias, or valid schema column
      const isAlias = query.select.some(
        (s) =>
          s.alias === o.column ||
          (s.aggregation && `${s.aggregation.toLowerCase()}_${s.column}` === o.column),
      );
      if (!isAlias) {
        validateColumn(o.column, schemaColumns);
      }
      const dir = o.direction === "DESC" ? "DESC" : "ASC";
      return `${safeIdentifier(o.column)} ${dir}`;
    });
    orderByClause = `ORDER BY ${orderParts.join(", ")}`;
  }

  // LIMIT/OFFSET
  const limitClause = `LIMIT $${paramIdx}`;
  allParams.push(limit);
  paramIdx += 1;
  const offsetClause = `OFFSET $${paramIdx}`;
  allParams.push(offset);
  paramIdx += 1;

  const sql = [
    `SELECT ${selectParts.join(", ")}`,
    `FROM ${safeTable}`,
    where.clause,
    groupByClause,
    having.clause,
    orderByClause,
    limitClause,
    offsetClause,
  ].filter(Boolean).join("\n");

  // Count query for pagination (respects both WHERE and GROUP BY + HAVING)
  const hasGroupOrHaving = Boolean(groupByClause || having.clause);
  const countSql = hasGroupOrHaving
    ? [
      `SELECT COUNT(*) AS total`,
      `FROM (${["SELECT 1", `FROM ${safeTable}`, where.clause, groupByClause, having.clause].filter(Boolean).join(" ")}) AS sub`,
    ].join("\n")
    : [
      `SELECT COUNT(*) AS total`,
      `FROM ${safeTable}`,
      where.clause,
    ].filter(Boolean).join("\n");

  const countParams = having.params.length > 0
    ? [...where.params, ...having.params]
    : where.params;

  logger.debug({ sql, paramCount: allParams.length }, "Built analytics query");

  return { sql, params: allParams, countSql, countParams };
}

// ─── KPI query builder ──────────────────────────

/**
 * Build a KPI aggregation query.
 */
export function buildKpiQuery(tableName, query, schemaColumns) {
  const safeTable = safeIdentifier(tableName);
  const filters = query.filters || [];

  const selectParts = query.metrics.map((m) => {
    const { expr, defaultAlias } = buildAggExpression(m.column, m.aggregation, schemaColumns);
    const alias = m.alias ? safeIdentifier(m.alias) : safeIdentifier(defaultAlias);
    return `${expr} AS ${alias}`;
  });

  const where = buildWhereClause(filters, schemaColumns, 1);

  const sql = [
    `SELECT ${selectParts.join(", ")}`,
    `FROM ${safeTable}`,
    where.clause,
  ].filter(Boolean).join("\n");

  return { sql, params: where.params };
}

// ─── Chart query builder ─────────────────────────

/**
 * Build a chart-data query grouped by a category column.
 */
export function buildChartQuery(tableName, query, schemaColumns) {
  const safeTable = safeIdentifier(tableName);
  const filters = query.filters || [];
  const orderBy = query.orderBy || [];
  const limit = query.limit ?? 50;

  let paramIdx = 1;

  validateColumn(query.categoryColumn, schemaColumns);
  const categoryCol = safeIdentifier(query.categoryColumn);

  const valueParts = query.valueColumns.map((v) => {
    const { expr, defaultAlias } = buildAggExpression(v.column, v.aggregation, schemaColumns);
    const alias = v.alias ? safeIdentifier(v.alias) : safeIdentifier(defaultAlias);
    return `${expr} AS ${alias}`;
  });

  const where = buildWhereClause(filters, schemaColumns, paramIdx);
  paramIdx = where.nextParamIdx;
  const allParams = [...where.params];

  // ORDER BY
  let orderByClause = "";
  if (orderBy.length > 0) {
    const orderParts = orderBy.map((o) => {
      // Allow ordering by explicit alias, implicit aggregation alias, or the category column
      const isValueAlias = query.valueColumns.some(
        (v) =>
          v.alias === o.column ||
          `${v.aggregation.toLowerCase()}_${v.column}` === o.column,
      );
      if (!isValueAlias && o.column !== query.categoryColumn) {
        validateColumn(o.column, schemaColumns);
      }
      return `${safeIdentifier(o.column)} ${o.direction === "DESC" ? "DESC" : "ASC"}`;
    });
    orderByClause = `ORDER BY ${orderParts.join(", ")}`;
  }

  // LIMIT
  const limitClause = `LIMIT $${paramIdx}`;
  allParams.push(limit);

  const sql = [
    `SELECT ${categoryCol}, ${valueParts.join(", ")}`,
    `FROM ${safeTable}`,
    where.clause,
    `GROUP BY ${categoryCol}`,
    orderByClause,
    limitClause,
  ].filter(Boolean).join("\n");

  return { sql, params: allParams };
}

// ─── Summary query builder ──────────────────────

/**
 * Build summary statistics for a dataset.
 */
export function buildSummaryQuery(tableName, schemaColumns) {
  const safeTable = safeIdentifier(tableName);
  const parts = [];

  // Row count
  parts.push(`COUNT(*) AS "totalRows"`);

  // Per-column stats
  for (const col of schemaColumns) {
    const qCol = safeIdentifier(col.column_name);
    const prefix = col.column_name;

    parts.push(`COUNT(${qCol}) AS "${prefix}_non_null"`);
    parts.push(`COUNT(DISTINCT ${qCol}) AS "${prefix}_distinct"`);

    if (col.is_aggregatable) {
      parts.push(`MIN(${qCol}) AS "${prefix}_min"`);
      parts.push(`MAX(${qCol}) AS "${prefix}_max"`);
      parts.push(`AVG(${qCol}::numeric) AS "${prefix}_avg"`);
      parts.push(`SUM(${qCol}::numeric) AS "${prefix}_sum"`);
    }
  }

  const sql = `SELECT ${parts.join(",\n  ")} FROM ${safeTable}`;
  return { sql, params: [] };
}

// ─── Query plan → SQL (for AI assistant) ─────────

/**
 * Validate and convert an AI-generated query plan into safe SQL.
 * The plan is a structured JSON — never raw SQL.
 *
 * @param {string} tableName
 * @param {object} plan - Structured query plan from LLM
 * @param {Array} schemaColumns
 * @returns {{ sql: string, params: Array, countSql: string, countParams: Array }}
 */
export function buildQueryFromPlan(tableName, plan, schemaColumns) {
  // Normalize the plan into our analytics query format
  const query = {
    select: [],
    filters: plan.filters || [],
    having: (plan.having || []).map((h) => ({
      ...h,
      aggregation: normalizeAggregation(h.aggregation || h.function),
    })),
    groupBy: plan.groupBy || [],
    orderBy: plan.orderBy || [],
    limit: Math.min(plan.limit || 500, 10000),
    offset: plan.offset || 0,
  };

  // Handle fields/aggregations from the plan
  if (plan.aggregations && plan.aggregations.length > 0) {
    for (const agg of plan.aggregations) {
      query.select.push({
        column: agg.column,
        aggregation: normalizeAggregation(agg.function),
        alias: agg.alias,
      });
    }
    // Add groupBy columns to select if not already there
    for (const groupCol of query.groupBy) {
      if (!query.select.some((s) => s.column === groupCol && !s.aggregation)) {
        query.select.push({ column: groupCol });
      }
    }
  } else if (plan.fields && plan.fields.length > 0) {
    for (const field of plan.fields) {
      query.select.push({ column: field });
    }
  } else {
    // Default: select all columns
    for (const col of schemaColumns) {
      query.select.push({ column: col.column_name });
    }
    query.limit = Math.min(query.limit, 100);
  }

  if (query.select.length === 0) {
    throw Object.assign(
      new Error("Query plan must specify at least one field or aggregation"),
      { status: 400, code: "EMPTY_QUERY_PLAN" },
    );
  }

  return buildAnalyticsQuery(tableName, query, schemaColumns);
}
