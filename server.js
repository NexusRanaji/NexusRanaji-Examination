// server.ts
import express from "express";
import cors from "cors";
import path4 from "path";
import fs4 from "fs";
import crypto4 from "crypto";
import bcrypt2 from "bcryptjs";
import jwt from "jsonwebtoken";
import { createServer as createViteServer, build as viteBuild } from "vite";
import { GoogleGenAI } from "@google/genai";

// src/lib/questionTypes.ts
var NUMERICAL_ANSWER_TOLERANCE = 0.01;
var QUESTION_TYPE_LABELS = {
  single: "Single Choice MCQ",
  true_false: "True / False",
  multi: "Multiple Choice (Multi-Select)",
  short: "Short Answer",
  numerical: "Numerical / Integer",
  fill_blank: "Fill in the Blank",
  subjective: "Subjective (Manual Evaluation)"
};
var TYPE_ALIAS_MAP = {
  single: "single",
  "single-choice": "single",
  single_choice: "single",
  singlechoice: "single",
  mcq: "single",
  true_false: "true_false",
  "true-false": "true_false",
  truefalse: "true_false",
  tf: "true_false",
  boolean: "true_false",
  multi: "multi",
  multiple: "multi",
  "multiple-choice": "multi",
  multiple_choice: "multi",
  multiplechoice: "multi",
  "multi-select": "multi",
  multi_select: "multi",
  multiselect: "multi",
  short: "short",
  "short-answer": "short",
  short_answer: "short",
  shortanswer: "short",
  text: "short",
  numerical: "numerical",
  numeric: "numerical",
  integer: "numerical",
  number: "numerical",
  fill_blank: "fill_blank",
  "fill-blank": "fill_blank",
  fillblank: "fill_blank",
  fill_in_blank: "fill_blank",
  "fill-in-blank": "fill_blank",
  fill_in_the_blank: "fill_blank",
  "fill-in-the-blank": "fill_blank",
  blank: "fill_blank",
  subjective: "subjective",
  manual: "subjective",
  essay: "subjective",
  descriptive: "subjective",
  long: "subjective",
  long_answer: "subjective",
  "long-answer": "subjective"
};
function normalizeQuestionType(rawType, defaultWhenEmpty = null) {
  if (rawType === void 0 || rawType === null) {
    return defaultWhenEmpty;
  }
  if (typeof rawType !== "string") {
    return null;
  }
  const cleaned = rawType.trim().toLowerCase().replace(/\s+/g, "_");
  if (!cleaned) {
    return defaultWhenEmpty;
  }
  return TYPE_ALIAS_MAP[cleaned] ?? null;
}
function normalizeQuestionPoints(q, fallback = 10) {
  const raw = q?.points !== void 0 && q?.points !== null && q?.points !== "" ? q.points : q?.marks;
  if (raw === void 0 || raw === null || raw === "") return fallback;
  const num = Number(raw);
  return Number.isFinite(num) && num >= 0 ? num : fallback;
}
function safeOptionsArray(rawOptions) {
  if (!Array.isArray(rawOptions)) return [];
  const normalized = [];
  rawOptions.forEach((opt, idx) => {
    if (typeof opt === "string") {
      const trimmed = opt.trim();
      if (trimmed) {
        normalized.push({ id: trimmed, text: trimmed });
      }
    } else if (opt && typeof opt === "object" && !Array.isArray(opt)) {
      const textVal = opt.text !== void 0 && opt.text !== null ? String(opt.text).trim() : "";
      const idVal = opt.id !== void 0 && opt.id !== null && String(opt.id).trim() !== "" ? String(opt.id).trim() : `opt-${idx + 1}`;
      if (textVal) {
        normalized.push({ id: idVal, text: textVal });
      }
    }
  });
  return normalized;
}
function parseFiniteNumericAnswer(value) {
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (!/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/.test(trimmed)) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}
function resolveOptionMatches(rawValue, options) {
  const rawList = Array.isArray(rawValue) ? rawValue : typeof rawValue === "string" ? [rawValue] : rawValue !== void 0 && rawValue !== null ? [String(rawValue)] : [];
  const resolved = [];
  rawList.forEach((item) => {
    const token = String(item ?? "").trim();
    if (!token) return;
    const byId = options.find((o) => o.id.toLowerCase() === token.toLowerCase());
    if (byId) {
      resolved.push(byId.id);
      return;
    }
    const byText = options.find((o) => o.text.trim().toLowerCase() === token.toLowerCase());
    if (byText) {
      resolved.push(byText.id);
    }
  });
  return Array.from(new Set(resolved));
}
function normalizeTrueFalseValue(value) {
  if (typeof value === "boolean") return value ? "opt-true" : "opt-false";
  if (typeof value !== "string") return null;
  const low = value.trim().toLowerCase();
  if (low === "opt-true" || low === "true" || low === "t") return "opt-true";
  if (low === "opt-false" || low === "false" || low === "f") return "opt-false";
  return null;
}
function validateAndNormalizeQuestionInput(rawQ, opts = {}) {
  if (!rawQ || typeof rawQ !== "object" || Array.isArray(rawQ)) {
    return { ok: false, error: "Question must be a JSON object." };
  }
  const textVal = String(rawQ.text ?? rawQ.title ?? "").trim();
  if (!textVal) {
    return { ok: false, error: "Question text is required." };
  }
  const hasExplicitType = rawQ.type !== void 0 && rawQ.type !== null && String(rawQ.type).trim() !== "";
  const canonicalType = normalizeQuestionType(rawQ.type, "single");
  if (!canonicalType) {
    return {
      ok: false,
      error: `Unsupported question type "${String(hasExplicitType ? rawQ.type : "")}".`
    };
  }
  const rawPoints = rawQ.points !== void 0 && rawQ.points !== null && rawQ.points !== "" ? rawQ.points : rawQ.marks !== void 0 && rawQ.marks !== null && rawQ.marks !== "" ? rawQ.marks : opts.defaultPoints ?? 10;
  if (typeof rawPoints === "boolean" || rawPoints === "" || !Number.isFinite(Number(rawPoints)) || Number(rawPoints) < 0) {
    return { ok: false, error: "Question points/marks must be a finite number >= 0." };
  }
  const points = Math.round(Number(rawPoints) * 100) / 100;
  if (rawQ.options !== void 0 && rawQ.options !== null && !Array.isArray(rawQ.options)) {
    return { ok: false, error: "Question options must be provided as an array." };
  }
  let normalizedOptions = safeOptionsArray(rawQ.options);
  let normalizedCorrect = rawQ.correctAnswer;
  let tolerance = NUMERICAL_ANSWER_TOLERANCE;
  if (canonicalType === "single" || canonicalType === "multi") {
    if (!Array.isArray(rawQ.options) || normalizedOptions.length < 2) {
      return {
        ok: false,
        error: `Question type "${canonicalType}" requires an options array with at least 2 non-empty choices.`
      };
    }
    if (rawQ.options.length !== normalizedOptions.length) {
      return {
        ok: false,
        error: "All options for objective questions must be non-empty strings or { id, text } objects."
      };
    }
    if (canonicalType === "single") {
      if (normalizedCorrect === void 0 || normalizedCorrect === null || Array.isArray(normalizedCorrect)) {
        return { ok: false, error: "Single-choice questions require a single correctAnswer matching an option." };
      }
      const matched = resolveOptionMatches(normalizedCorrect, normalizedOptions);
      if (matched.length !== 1) {
        return { ok: false, error: `Single-choice correctAnswer "${String(normalizedCorrect)}" does not match any provided option.` };
      }
      normalizedCorrect = matched[0];
    } else {
      const rawArr = Array.isArray(normalizedCorrect) ? normalizedCorrect : typeof normalizedCorrect === "string" && normalizedCorrect.includes(",") ? normalizedCorrect.split(",").map((s) => s.trim()) : normalizedCorrect !== void 0 && normalizedCorrect !== null ? [normalizedCorrect] : [];
      const matched = resolveOptionMatches(rawArr, normalizedOptions);
      if (matched.length === 0) {
        return { ok: false, error: "Multiple-choice questions require at least one valid correctAnswer option." };
      }
      normalizedCorrect = matched;
    }
  } else if (canonicalType === "true_false") {
    if (normalizedOptions.length === 0) {
      normalizedOptions = [
        { id: "opt-true", text: "True" },
        { id: "opt-false", text: "False" }
      ];
    } else if (normalizedOptions.length !== 2) {
      return { ok: false, error: "True/False questions must have exactly 2 options." };
    }
    if (normalizedCorrect === void 0 || normalizedCorrect === null || Array.isArray(normalizedCorrect)) {
      return { ok: false, error: "True/False questions require a valid correctAnswer." };
    }
    const directMatched = resolveOptionMatches(normalizedCorrect, normalizedOptions);
    if (directMatched.length === 1) {
      normalizedCorrect = directMatched[0];
    } else {
      const tfToken = normalizeTrueFalseValue(normalizedCorrect);
      const tfOpt = tfToken ? normalizedOptions.find(
        (o) => normalizeTrueFalseValue(o.id) === tfToken || normalizeTrueFalseValue(o.text) === tfToken
      ) : void 0;
      if (!tfOpt) {
        return { ok: false, error: `Invalid True/False correctAnswer "${String(normalizedCorrect)}".` };
      }
      normalizedCorrect = tfOpt.id;
    }
  } else if (canonicalType === "numerical") {
    normalizedOptions = [];
    const numericKey = parseFiniteNumericAnswer(normalizedCorrect);
    if (numericKey === null) {
      return { ok: false, error: "Numerical questions require a finite numeric correctAnswer." };
    }
    normalizedCorrect = numericKey;
    if (rawQ.tolerance !== void 0 && rawQ.tolerance !== null && rawQ.tolerance !== "") {
      if (typeof rawQ.tolerance === "boolean" || !Number.isFinite(Number(rawQ.tolerance)) || Number(rawQ.tolerance) < 0) {
        return { ok: false, error: "Numerical tolerance must be a non-negative finite number." };
      }
      tolerance = Number(rawQ.tolerance);
    }
  } else if (canonicalType === "short" || canonicalType === "fill_blank") {
    normalizedOptions = [];
    const expectedText = normalizedCorrect !== void 0 && normalizedCorrect !== null ? String(normalizedCorrect).trim() : "";
    if (!expectedText) {
      return { ok: false, error: `${QUESTION_TYPE_LABELS[canonicalType]} questions require a non-empty correctAnswer.` };
    }
    normalizedCorrect = expectedText;
  } else if (canonicalType === "subjective") {
    normalizedOptions = [];
    normalizedCorrect = normalizedCorrect !== void 0 && normalizedCorrect !== null ? String(normalizedCorrect).trim() : "";
  }
  return {
    ok: true,
    question: {
      ...rawQ,
      text: textVal,
      type: canonicalType,
      options: normalizedOptions,
      correctAnswer: normalizedCorrect,
      points,
      marks: points,
      explanation: typeof rawQ.explanation === "string" ? rawQ.explanation : "",
      imageUrl: typeof rawQ.imageUrl === "string" ? rawQ.imageUrl : "",
      ...canonicalType === "numerical" ? { tolerance } : {}
    }
  };
}
function normalizeTextAnswer(val) {
  return String(val ?? "").trim().replace(/\s+/g, " ").toLowerCase();
}
function gradeQuestionResponse(q, studentAns, manualGrade) {
  const canonicalType = normalizeQuestionType(q?.type, "single");
  const maxPoints = normalizeQuestionPoints(q, 1);
  if (canonicalType === "subjective") {
    if (typeof manualGrade === "number" && Number.isFinite(manualGrade) && manualGrade >= 0) {
      const clamped = Math.min(maxPoints, Math.max(0, Math.round(manualGrade * 100) / 100));
      return {
        canonicalType,
        maxPoints,
        awardedPoints: clamped,
        isCorrect: maxPoints > 0 ? clamped > 0 : true,
        pendingManual: false
      };
    }
    return {
      canonicalType,
      maxPoints,
      awardedPoints: 0,
      isCorrect: null,
      pendingManual: true
    };
  }
  if (studentAns === void 0 || studentAns === null || studentAns === "") {
    return {
      canonicalType,
      maxPoints,
      awardedPoints: 0,
      isCorrect: false,
      pendingManual: false
    };
  }
  if (canonicalType === "single") {
    const match = String(studentAns).trim().toLowerCase() === String(q?.correctAnswer ?? "").trim().toLowerCase();
    return {
      canonicalType,
      maxPoints,
      awardedPoints: match ? maxPoints : 0,
      isCorrect: match,
      pendingManual: false
    };
  }
  if (canonicalType === "true_false") {
    const directMatch = String(studentAns).trim().toLowerCase() === String(q?.correctAnswer ?? "").trim().toLowerCase();
    const tfStudent = normalizeTrueFalseValue(studentAns);
    const tfKey = normalizeTrueFalseValue(q?.correctAnswer);
    const match = directMatch || tfStudent !== null && tfKey !== null && tfStudent === tfKey;
    return {
      canonicalType,
      maxPoints,
      awardedPoints: match ? maxPoints : 0,
      isCorrect: match,
      pendingManual: false
    };
  }
  if (canonicalType === "multi") {
    const correctList = Array.from(
      new Set(
        (Array.isArray(q?.correctAnswer) ? q.correctAnswer : [q?.correctAnswer]).map((v) => String(v ?? "").trim().toLowerCase()).filter(Boolean)
      )
    ).sort();
    const studentList = Array.from(
      new Set(
        (Array.isArray(studentAns) ? studentAns : [studentAns]).map((v) => String(v ?? "").trim().toLowerCase()).filter(Boolean)
      )
    ).sort();
    const isExactMatch = correctList.length > 0 && correctList.length === studentList.length && correctList.every((val, idx) => val === studentList[idx]);
    return {
      canonicalType,
      maxPoints,
      awardedPoints: isExactMatch ? maxPoints : 0,
      isCorrect: isExactMatch,
      pendingManual: false
    };
  }
  if (canonicalType === "short" || canonicalType === "fill_blank") {
    const match = q?.correctAnswer != null && normalizeTextAnswer(studentAns) === normalizeTextAnswer(q.correctAnswer);
    return {
      canonicalType,
      maxPoints,
      awardedPoints: match ? maxPoints : 0,
      isCorrect: match,
      pendingManual: false
    };
  }
  if (canonicalType === "numerical") {
    const expectedNum = parseFiniteNumericAnswer(q?.correctAnswer);
    const studentNum = parseFiniteNumericAnswer(studentAns);
    const tol = typeof q?.tolerance === "number" && Number.isFinite(q.tolerance) && q.tolerance >= 0 ? q.tolerance : NUMERICAL_ANSWER_TOLERANCE;
    const match = expectedNum !== null && studentNum !== null && Math.abs(studentNum - expectedNum) <= tol;
    return {
      canonicalType,
      maxPoints,
      awardedPoints: match ? maxPoints : 0,
      isCorrect: match,
      pendingManual: false
    };
  }
  return {
    canonicalType: null,
    maxPoints,
    awardedPoints: 0,
    isCorrect: false,
    pendingManual: false
  };
}

// server/db.ts
import pg from "pg";
import fs from "fs";
import path from "path";
var { Pool } = pg;
function loadEnvFile() {
  try {
    const envPath = path.resolve(process.cwd(), ".env");
    if (fs.existsSync(envPath)) {
      const content = fs.readFileSync(envPath, "utf8");
      const lines = content.split("\n");
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        const eqIdx = trimmed.indexOf("=");
        if (eqIdx > 0) {
          const key = trimmed.substring(0, eqIdx).trim();
          const val = trimmed.substring(eqIdx + 1).trim().replace(/^["']|["']$/g, "");
          if (!process.env[key]) {
            process.env[key] = val;
          }
        }
      }
    }
    const configPath = path.resolve(process.cwd(), "data/supabase_config.json");
    if (!process.env.DATABASE_URL && fs.existsSync(configPath)) {
      try {
        const conf = JSON.parse(fs.readFileSync(configPath, "utf8"));
        if (conf.databaseUrl) {
          process.env.DATABASE_URL = conf.databaseUrl;
          console.log("[DB] Loaded database URL from data/supabase_config.json");
        }
      } catch {
      }
    }
  } catch (err) {
    console.warn("[DB] Could not load .env file:", err.message);
  }
}
loadEnvFile();
var connectionString = process.env.DATABASE_URL || "";
function createPool(connStr) {
  const isLocal = !connStr || connStr.includes("localhost") || connStr.includes("127.0.0.1");
  return new Pool({
    connectionString: connStr || void 0,
    max: 8,
    idleTimeoutMillis: 3e4,
    connectionTimeoutMillis: 12e3,
    // Enable SSL for any cloud/remote database (Supabase, Neon, Render, etc.)
    ssl: isLocal ? void 0 : { rejectUnauthorized: false }
  });
}
var pool = global._nexusPgPool || createPool(connectionString);
if (process.env.NODE_ENV !== "production") {
  global._nexusPgPool = pool;
}
pool.on("error", (err) => {
  console.error("[DB] Unexpected error on idle PostgreSQL client:", err.message);
});
function isDatabaseConfigured() {
  return Boolean(connectionString && connectionString.trim().length > 0);
}
function getDatabaseHost() {
  if (!connectionString) return null;
  try {
    const parsed = new URL(connectionString);
    return parsed.host;
  } catch {
    const match = connectionString.match(/@([^:/]+)/);
    return match ? match[1] : "External PostgreSQL";
  }
}
var _dbSyncDisabledDueToAuth = false;
async function saveStateToPostgres(payload) {
  if (!connectionString || _dbSyncDisabledDueToAuth) return false;
  try {
    await pool.query(`
      INSERT INTO nexus_system_state (id, payload, updated_at)
      VALUES ('active_state', $1, now())
      ON CONFLICT (id) DO UPDATE 
      SET payload = EXCLUDED.payload, updated_at = now();
    `, [payload]);
    return true;
  } catch (err) {
    if (err.message && (err.message.includes("authentication failed") || err.message.includes("password authentication"))) {
      _dbSyncDisabledDueToAuth = true;
      console.warn("[DB] Supabase authentication failed. Paused remote database sync. Active state preserved in local JSON storage.");
    } else {
      console.warn("[DB] Notice: Could not sync state to Supabase PostgreSQL:", err.message);
    }
    return false;
  }
}
async function runAllMigrations() {
  if (!connectionString) {
    throw new Error("Cannot run migrations: DATABASE_URL is not configured");
  }
  const logs = [];
  const client = await pool.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      );
    `);
    const res = await client.query("SELECT version FROM schema_migrations ORDER BY version ASC;");
    const appliedVersions = new Set(res.rows.map((r) => r.version));
    const migrationsDir = path.resolve(process.cwd(), "db/migrations");
    if (!fs.existsSync(migrationsDir)) {
      return { success: true, appliedCount: 0, logs: ["No db/migrations directory found."] };
    }
    const files = fs.readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort();
    let count = 0;
    for (const file of files) {
      if (appliedVersions.has(file)) {
        logs.push(`Skipping already applied migration: ${file}`);
        continue;
      }
      const filePath = path.join(migrationsDir, file);
      const sqlContent = fs.readFileSync(filePath, "utf8");
      logs.push(`Applying migration: ${file}...`);
      await client.query("BEGIN");
      try {
        await client.query(sqlContent);
        await client.query("INSERT INTO schema_migrations (version) VALUES ($1)", [file]);
        await client.query("COMMIT");
        logs.push(`Successfully applied: ${file}`);
        count++;
      } catch (err) {
        await client.query("ROLLBACK");
        logs.push(`Failed executing ${file}: ${err.message}`);
        throw err;
      }
    }
    return { success: true, appliedCount: count, logs };
  } finally {
    client.release();
  }
}

// server/postgres/config.ts
function parseBoundedInt(raw, fallback, min, max, fieldName) {
  if (raw === void 0 || raw.trim() === "") {
    return { ok: true, value: fallback };
  }
  const num = Number(raw.trim());
  if (!Number.isInteger(num) || num < min || num > max) {
    return { ok: false, error: `${fieldName} must be an integer between ${min} and ${max}.` };
  }
  return { ok: true, value: num };
}
function validatePostgresConfig(env = process.env) {
  const rawUrl = (env.DATABASE_URL || "").trim();
  if (!rawUrl) {
    return { ok: false, error: "DATABASE_URL is required and cannot be empty." };
  }
  if (/\[YOUR-PASSWORD\]|\[YOUR_PASSWORD\]|<YOUR-PASSWORD>|<password>|\[password\]/i.test(rawUrl)) {
    return { ok: false, error: "DATABASE_URL contains an unreplaced password placeholder." };
  }
  let normalizedUrl = rawUrl;
  if (normalizedUrl.startsWith("postgres://")) {
    normalizedUrl = "postgresql://" + normalizedUrl.substring("postgres://".length);
  }
  if (!normalizedUrl.startsWith("postgresql://")) {
    return { ok: false, error: "DATABASE_URL must begin with postgresql:// or postgres://." };
  }
  let hostLabel = "unknown-host";
  try {
    const parsed = new URL(normalizedUrl);
    if (!parsed.hostname) {
      return { ok: false, error: "DATABASE_URL must include a valid database hostname." };
    }
    const dbName = parsed.pathname.replace(/^\//, "").trim();
    if (!dbName) {
      return { ok: false, error: "DATABASE_URL must specify a target database name." };
    }
    hostLabel = parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
  } catch {
    return { ok: false, error: "DATABASE_URL is not a valid PostgreSQL connection URI." };
  }
  const maxRes = parseBoundedInt(env.PG_POOL_MAX, 20, 1, 100, "PG_POOL_MAX");
  if (!maxRes.ok) return { ok: false, error: maxRes.error };
  const connTimeoutRes = parseBoundedInt(env.PG_CONNECTION_TIMEOUT_MS, 12e3, 500, 6e4, "PG_CONNECTION_TIMEOUT_MS");
  if (!connTimeoutRes.ok) return { ok: false, error: connTimeoutRes.error };
  const idleTimeoutRes = parseBoundedInt(env.PG_IDLE_TIMEOUT_MS, 3e4, 1e3, 3e5, "PG_IDLE_TIMEOUT_MS");
  if (!idleTimeoutRes.ok) return { ok: false, error: idleTimeoutRes.error };
  const isLocal = hostLabel.startsWith("localhost") || hostLabel.startsWith("127.0.0.1");
  const sslMode = (env.PG_SSL || "").trim().toLowerCase();
  const ssl = sslMode === "false" || sslMode === "disable" ? false : sslMode === "true" || !isLocal ? { rejectUnauthorized: env.PG_SSL_REJECT_UNAUTHORIZED !== "false" } : false;
  return {
    ok: true,
    config: {
      connectionString: normalizedUrl,
      hostLabel,
      max: maxRes.value,
      connectionTimeoutMillis: connTimeoutRes.value,
      idleTimeoutMillis: idleTimeoutRes.value,
      ssl
    }
  };
}

// server/storage/config.ts
function resolveStorageConfig(env = process.env) {
  const rawMode = (env.STORAGE_MODE ?? env.PERSISTENCE_MODE ?? "").trim().toLowerCase();
  if (env.NODE_ENV === "production" && env.DATABASE_URL?.trim() && (!rawMode || rawMode === "json")) {
    return {
      ok: false,
      error: "STORAGE_MODE=postgres is required in production when DATABASE_URL is configured; refusing silent JSON fallback."
    };
  }
  if (!rawMode || rawMode === "json") {
    return { ok: true, mode: "json" };
  }
  if (rawMode !== "postgres") {
    return {
      ok: false,
      error: `Invalid STORAGE_MODE "${rawMode}". Expected "json" or "postgres".`
    };
  }
  const pgValidation = validatePostgresConfig(env);
  if (!pgValidation.ok) {
    return {
      ok: false,
      error: `Invalid PostgreSQL configuration for STORAGE_MODE=postgres: ${pgValidation.error}`
    };
  }
  return {
    ok: true,
    mode: "postgres",
    postgres: pgValidation.config
  };
}

// server/storage/json-adapter.ts
import fs2 from "node:fs";
import path2 from "node:path";
var JsonStorageAdapter = class {
  constructor(stateFilePath, hooks) {
    this.stateFilePath = stateFilePath;
    this.hooks = hooks;
    this.mode = "json";
    this.initialized = false;
    this.repositoriesStub = new Proxy({}, {
      get(_target, prop) {
        throw new Error(
          `Direct PostgreSQL repository "${String(prop)}" is unavailable in json storage mode.`
        );
      }
    });
  }
  get repositories() {
    if (!this.initialized) {
      throw new Error("JSON storage adapter is not initialized.");
    }
    return this.repositoriesStub;
  }
  async initialize() {
    const dir = path2.dirname(this.stateFilePath);
    if (!fs2.existsSync(dir)) {
      fs2.mkdirSync(dir, { recursive: true });
    }
    this.initialized = true;
  }
  async healthCheck() {
    if (!this.initialized) {
      return { ok: false, host: this.stateFilePath, latencyMs: 0, error: "JSON adapter not initialized" };
    }
    const start = Date.now();
    try {
      const dir = path2.dirname(this.stateFilePath);
      fs2.accessSync(dir, fs2.constants.R_OK | fs2.constants.W_OK);
      return { ok: true, host: this.stateFilePath, latencyMs: Date.now() - start };
    } catch {
      return { ok: false, host: this.stateFilePath, latencyMs: Date.now() - start, error: "JSON_FS_UNAVAILABLE" };
    }
  }
  async shutdown() {
    if (this.initialized && this.hooks) {
      this.hooks.persistToDisk();
    }
    this.initialized = false;
  }
  async withTransaction(fn, _options) {
    if (!this.initialized) {
      throw new Error("JSON storage adapter is not initialized.");
    }
    const snapshot = this.hooks ? structuredClone(this.hooks.getSnapshot()) : null;
    try {
      const result = await fn(void 0);
      if (this.hooks) {
        this.hooks.persistToDisk();
      }
      return result;
    } catch (err) {
      if (this.hooks && snapshot) {
        this.hooks.restoreSnapshot(snapshot);
      }
      throw err;
    }
  }
};

// server/postgres/errors.ts
var AppDatabaseError = class extends Error {
  constructor(options) {
    super(options.message);
    this.name = "AppDatabaseError";
    this.code = options.code;
    this.httpStatus = options.httpStatus;
    this.pgCode = options.pgCode;
    this.retryable = Boolean(options.retryable);
    this.cause = options.cause;
  }
};
var CONNECTION_ERROR_CODES = /* @__PURE__ */ new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOTFOUND",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "57P01",
  // admin_shutdown
  "57P02",
  // crash_shutdown
  "57P03",
  // cannot_connect_now
  "08000",
  // connection_exception
  "08001",
  // sqlclient_unable_to_establish_sqlconnection
  "08003",
  // connection_does_not_exist
  "08006"
  // connection_failure
]);
function isRetryableTransactionError(err) {
  const code = err?.code || err?.pgCode;
  return code === "40001" || code === "40P01";
}
function mapPostgresError(err) {
  if (err instanceof AppDatabaseError) {
    return err;
  }
  const rawCode = String(err?.code || "");
  switch (rawCode) {
    case "23505":
      return new AppDatabaseError({
        code: "DB_UNIQUE_VIOLATION",
        httpStatus: 409,
        message: "A conflicting record already exists.",
        pgCode: rawCode,
        retryable: false,
        cause: err
      });
    case "23503":
      return new AppDatabaseError({
        code: "DB_FOREIGN_KEY_VIOLATION",
        httpStatus: 400,
        message: "Referenced academic or user record does not exist.",
        pgCode: rawCode,
        retryable: false,
        cause: err
      });
    case "23514":
      return new AppDatabaseError({
        code: "DB_CHECK_VIOLATION",
        httpStatus: 400,
        message: "Submitted values violate database integrity rules.",
        pgCode: rawCode,
        retryable: false,
        cause: err
      });
    case "22P02":
      return new AppDatabaseError({
        code: "DB_INVALID_INPUT_SYNTAX",
        httpStatus: 400,
        message: "Invalid data format for database field.",
        pgCode: rawCode,
        retryable: false,
        cause: err
      });
    case "40001":
      return new AppDatabaseError({
        code: "DB_SERIALIZATION_CONFLICT",
        httpStatus: 409,
        message: "Concurrent transaction conflict occurred. Please retry.",
        pgCode: rawCode,
        retryable: true,
        cause: err
      });
    case "40P01":
      return new AppDatabaseError({
        code: "DB_DEADLOCK_DETECTED",
        httpStatus: 409,
        message: "Concurrent lock conflict occurred. Please retry.",
        pgCode: rawCode,
        retryable: true,
        cause: err
      });
    default:
      if (CONNECTION_ERROR_CODES.has(rawCode)) {
        return new AppDatabaseError({
          code: "DB_CONNECTION_UNAVAILABLE",
          httpStatus: 503,
          message: "Database service is temporarily unavailable.",
          pgCode: rawCode,
          retryable: false,
          cause: err
        });
      }
      return new AppDatabaseError({
        code: "DB_INTERNAL_ERROR",
        httpStatus: 500,
        message: "An unexpected database error occurred.",
        pgCode: rawCode || void 0,
        retryable: false,
        cause: err
      });
  }
}

// server/postgres/transaction.ts
async function withTransaction(pool3, fn, options = {}) {
  const allowRetry = options.retryOnSerializationFailure === true;
  const maxRetries = allowRetry ? Math.min(3, Math.max(0, options.maxRetries ?? 2)) : 0;
  const beginSql = options.isolationLevel === "SERIALIZABLE" ? "BEGIN ISOLATION LEVEL SERIALIZABLE" : "BEGIN";
  let attempt = 0;
  while (true) {
    let client = null;
    let commitAttempted = false;
    try {
      client = await pool3.connect();
      await client.query(beginSql);
      const result = await fn(client);
      commitAttempted = true;
      await client.query("COMMIT");
      return result;
    } catch (err) {
      if (client) {
        try {
          await client.query("ROLLBACK");
        } catch {
        }
      }
      if (allowRetry && !commitAttempted && attempt < maxRetries && isRetryableTransactionError(err)) {
        attempt++;
        continue;
      }
      throw err;
    } finally {
      if (client) {
        client.release();
      }
    }
  }
}

// server/postgres/academic-structure.repository.ts
function mapAcademicYearRow(row) {
  return {
    id: String(row.id),
    name: String(row.name),
    isCurrent: Boolean(row.is_current)
  };
}
function mapClassRow(row) {
  return {
    id: String(row.id),
    name: String(row.name),
    level: Number(row.level),
    archived: Boolean(row.archived)
  };
}
function mapDivisionRow(row) {
  return {
    id: String(row.id),
    classId: String(row.class_id),
    name: String(row.name),
    roomNumber: row.room_number !== void 0 ? row.room_number : null,
    archived: Boolean(row.archived)
  };
}
function mapSubjectRow(row) {
  return {
    id: String(row.id),
    name: String(row.name),
    code: row.code !== void 0 ? row.code : null,
    icon: row.icon !== void 0 ? row.icon : null
  };
}
function assertNonEmptyString(val, fieldName) {
  const s = typeof val === "string" ? val.trim() : "";
  if (!s) {
    throw new AppDatabaseError({
      code: "VALIDATION_ERROR",
      httpStatus: 400,
      message: `${fieldName} is required and cannot be empty.`
    });
  }
  return s;
}
var PostgresAcademicStructureRepository = class {
  constructor(pool3) {
    this.pool = pool3;
  }
  query(tx, sql, params) {
    return tx ? tx.query(sql, params) : this.pool.query(sql, params);
  }
  async runInTx(tx, fn, retryable = false) {
    if (tx) {
      return fn(tx);
    }
    return withTransaction(this.pool, fn, {
      isolationLevel: retryable ? "SERIALIZABLE" : "READ COMMITTED",
      retryOnSerializationFailure: retryable,
      maxRetries: retryable ? 2 : 0
    });
  }
  // ---------------------------------------------------------------------------
  // Academic Years
  // ---------------------------------------------------------------------------
  async listAcademicYears(tx) {
    try {
      const res = await this.query(
        tx,
        "SELECT id, name, is_current FROM academic_years ORDER BY is_current DESC, name DESC, id ASC"
      );
      return res.rows.map(mapAcademicYearRow);
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async getAcademicYearById(id, tx) {
    const cleanId = assertNonEmptyString(id, "Academic year id");
    try {
      const res = await this.query(
        tx,
        "SELECT id, name, is_current FROM academic_years WHERE id = $1",
        [cleanId]
      );
      return res.rows[0] ? mapAcademicYearRow(res.rows[0]) : null;
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async createAcademicYear(input, tx) {
    const id = assertNonEmptyString(input?.id, "Academic year id");
    const name = assertNonEmptyString(input?.name, "Academic year name");
    const isCurrent = Boolean(input?.isCurrent);
    try {
      return await this.runInTx(
        tx,
        async (client) => {
          if (isCurrent) {
            await client.query("UPDATE academic_years SET is_current = FALSE WHERE is_current = TRUE");
          }
          const res = await client.query(
            "INSERT INTO academic_years (id, name, is_current) VALUES ($1, $2, $3) RETURNING id, name, is_current",
            [id, name, isCurrent]
          );
          return mapAcademicYearRow(res.rows[0]);
        },
        isCurrent
      );
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async updateAcademicYear(id, patch, tx) {
    const cleanId = assertNonEmptyString(id, "Academic year id");
    if (patch.name !== void 0) {
      assertNonEmptyString(patch.name, "Academic year name");
    }
    try {
      return await this.runInTx(
        tx,
        async (client) => {
          const existingRes = await client.query(
            "SELECT id, name, is_current FROM academic_years WHERE id = $1 FOR UPDATE",
            [cleanId]
          );
          if (existingRes.rows.length === 0) return null;
          const existing = mapAcademicYearRow(existingRes.rows[0]);
          const nextName = patch.name !== void 0 ? patch.name.trim() : existing.name;
          const nextCurrent = patch.isCurrent !== void 0 ? Boolean(patch.isCurrent) : existing.isCurrent;
          if (nextCurrent && !existing.isCurrent) {
            await client.query("UPDATE academic_years SET is_current = FALSE WHERE is_current = TRUE AND id <> $1", [
              cleanId
            ]);
          }
          const updated = await client.query(
            "UPDATE academic_years SET name = $1, is_current = $2 WHERE id = $3 RETURNING id, name, is_current",
            [nextName, nextCurrent, cleanId]
          );
          return mapAcademicYearRow(updated.rows[0]);
        },
        patch.isCurrent === true
      );
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async setCurrentAcademicYear(id, tx) {
    const cleanId = assertNonEmptyString(id, "Academic year id");
    try {
      return await this.runInTx(
        tx,
        async (client) => {
          const target = await client.query(
            "SELECT id, name, is_current FROM academic_years WHERE id = $1 FOR UPDATE",
            [cleanId]
          );
          if (target.rows.length === 0) {
            throw new AppDatabaseError({
              code: "NOT_FOUND",
              httpStatus: 404,
              message: `Academic year "${cleanId}" not found.`
            });
          }
          await client.query("UPDATE academic_years SET is_current = FALSE WHERE is_current = TRUE AND id <> $1", [
            cleanId
          ]);
          const res = await client.query(
            "UPDATE academic_years SET is_current = TRUE WHERE id = $1 RETURNING id, name, is_current",
            [cleanId]
          );
          return mapAcademicYearRow(res.rows[0]);
        },
        true
      );
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  // ---------------------------------------------------------------------------
  // Classes
  // ---------------------------------------------------------------------------
  async listClasses(includeArchived = false, tx) {
    try {
      const sql = includeArchived ? "SELECT id, name, level, archived FROM classes ORDER BY level DESC, name ASC, id ASC" : "SELECT id, name, level, archived FROM classes WHERE archived = FALSE ORDER BY level DESC, name ASC, id ASC";
      const res = await this.query(tx, sql);
      return res.rows.map(mapClassRow);
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async getClassById(id, tx) {
    const cleanId = assertNonEmptyString(id, "Class id");
    try {
      const res = await this.query(
        tx,
        "SELECT id, name, level, archived FROM classes WHERE id = $1",
        [cleanId]
      );
      return res.rows[0] ? mapClassRow(res.rows[0]) : null;
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async createClass(input, tx) {
    const id = assertNonEmptyString(input?.id, "Class id");
    const name = assertNonEmptyString(input?.name, "Class name");
    const level = Number(input?.level);
    if (!Number.isInteger(level) || level < 1 || level > 12) {
      throw new AppDatabaseError({
        code: "VALIDATION_ERROR",
        httpStatus: 400,
        message: "Class level must be an integer between 1 and 12."
      });
    }
    const archived = Boolean(input?.archived);
    try {
      const res = await this.query(
        tx,
        "INSERT INTO classes (id, name, level, archived) VALUES ($1, $2, $3, $4) RETURNING id, name, level, archived",
        [id, name, level, archived]
      );
      return mapClassRow(res.rows[0]);
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async updateClass(id, patch, tx) {
    const cleanId = assertNonEmptyString(id, "Class id");
    if (patch.name !== void 0) assertNonEmptyString(patch.name, "Class name");
    if (patch.level !== void 0) {
      const lvl = Number(patch.level);
      if (!Number.isInteger(lvl) || lvl < 1 || lvl > 12) {
        throw new AppDatabaseError({
          code: "VALIDATION_ERROR",
          httpStatus: 400,
          message: "Class level must be an integer between 1 and 12."
        });
      }
    }
    try {
      return await this.runInTx(tx, async (client) => {
        const curRes = await client.query(
          "SELECT id, name, level, archived FROM classes WHERE id = $1 FOR UPDATE",
          [cleanId]
        );
        if (curRes.rows.length === 0) return null;
        const cur = mapClassRow(curRes.rows[0]);
        const nextName = patch.name !== void 0 ? patch.name.trim() : cur.name;
        const nextLevel = patch.level !== void 0 ? Number(patch.level) : cur.level;
        const nextArchived = patch.archived !== void 0 ? Boolean(patch.archived) : cur.archived;
        const upd = await client.query(
          "UPDATE classes SET name = $1, level = $2, archived = $3 WHERE id = $4 RETURNING id, name, level, archived",
          [nextName, nextLevel, nextArchived, cleanId]
        );
        return mapClassRow(upd.rows[0]);
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async deleteClass(id, tx) {
    const cleanId = assertNonEmptyString(id, "Class id");
    try {
      const res = await this.query(tx, "DELETE FROM classes WHERE id = $1", [cleanId]);
      return (res.rowCount ?? 0) > 0;
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  // ---------------------------------------------------------------------------
  // Divisions
  // ---------------------------------------------------------------------------
  async listDivisions(classId, includeArchived = false, tx) {
    try {
      const clauses = [];
      const params = [];
      if (classId !== void 0 && classId.trim() !== "") {
        params.push(classId.trim());
        clauses.push(`class_id = $${params.length}`);
      }
      if (!includeArchived) {
        clauses.push("archived = FALSE");
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const res = await this.query(
        tx,
        `SELECT id, class_id, name, room_number, archived FROM divisions ${where} ORDER BY class_id ASC, name ASC, id ASC`,
        params
      );
      return res.rows.map(mapDivisionRow);
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async getDivisionById(id, tx) {
    const cleanId = assertNonEmptyString(id, "Division id");
    try {
      const res = await this.query(
        tx,
        "SELECT id, class_id, name, room_number, archived FROM divisions WHERE id = $1",
        [cleanId]
      );
      return res.rows[0] ? mapDivisionRow(res.rows[0]) : null;
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async createDivision(input, tx) {
    const id = assertNonEmptyString(input?.id, "Division id");
    const classId = assertNonEmptyString(input?.classId, "Class id");
    const name = assertNonEmptyString(input?.name, "Division name");
    const roomNumber = input?.roomNumber !== void 0 && input.roomNumber !== null ? String(input.roomNumber).trim() : null;
    const archived = Boolean(input?.archived);
    try {
      const res = await this.query(
        tx,
        "INSERT INTO divisions (id, class_id, name, room_number, archived) VALUES ($1, $2, $3, $4, $5) RETURNING id, class_id, name, room_number, archived",
        [id, classId, name, roomNumber, archived]
      );
      return mapDivisionRow(res.rows[0]);
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async updateDivision(id, patch, tx) {
    const cleanId = assertNonEmptyString(id, "Division id");
    if (patch.classId !== void 0) assertNonEmptyString(patch.classId, "Class id");
    if (patch.name !== void 0) assertNonEmptyString(patch.name, "Division name");
    try {
      return await this.runInTx(tx, async (client) => {
        const curRes = await client.query(
          "SELECT id, class_id, name, room_number, archived FROM divisions WHERE id = $1 FOR UPDATE",
          [cleanId]
        );
        if (curRes.rows.length === 0) return null;
        const cur = mapDivisionRow(curRes.rows[0]);
        const nextClassId = patch.classId !== void 0 ? patch.classId.trim() : cur.classId;
        const nextName = patch.name !== void 0 ? patch.name.trim() : cur.name;
        const nextRoom = patch.roomNumber !== void 0 ? patch.roomNumber === null ? null : String(patch.roomNumber).trim() : cur.roomNumber ?? null;
        const nextArchived = patch.archived !== void 0 ? Boolean(patch.archived) : cur.archived;
        const upd = await client.query(
          "UPDATE divisions SET class_id = $1, name = $2, room_number = $3, archived = $4 WHERE id = $5 RETURNING id, class_id, name, room_number, archived",
          [nextClassId, nextName, nextRoom, nextArchived, cleanId]
        );
        return mapDivisionRow(upd.rows[0]);
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async deleteDivision(id, tx) {
    const cleanId = assertNonEmptyString(id, "Division id");
    try {
      const res = await this.query(tx, "DELETE FROM divisions WHERE id = $1", [cleanId]);
      return (res.rowCount ?? 0) > 0;
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  // ---------------------------------------------------------------------------
  // Subjects
  // ---------------------------------------------------------------------------
  async listSubjects(tx) {
    try {
      const res = await this.query(tx, "SELECT id, name, code, icon FROM subjects ORDER BY name ASC, id ASC");
      return res.rows.map(mapSubjectRow);
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async getSubjectById(id, tx) {
    const cleanId = assertNonEmptyString(id, "Subject id");
    try {
      const res = await this.query(tx, "SELECT id, name, code, icon FROM subjects WHERE id = $1", [cleanId]);
      return res.rows[0] ? mapSubjectRow(res.rows[0]) : null;
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async createSubject(input, tx) {
    const id = assertNonEmptyString(input?.id, "Subject id");
    const name = assertNonEmptyString(input?.name, "Subject name");
    const code = input?.code !== void 0 && input.code !== null ? String(input.code).trim() : null;
    const icon = input?.icon !== void 0 && input.icon !== null ? String(input.icon).trim() : null;
    try {
      const res = await this.query(
        tx,
        "INSERT INTO subjects (id, name, code, icon) VALUES ($1, $2, $3, $4) RETURNING id, name, code, icon",
        [id, name, code, icon]
      );
      return mapSubjectRow(res.rows[0]);
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async updateSubject(id, patch, tx) {
    const cleanId = assertNonEmptyString(id, "Subject id");
    if (patch.name !== void 0) assertNonEmptyString(patch.name, "Subject name");
    try {
      return await this.runInTx(tx, async (client) => {
        const curRes = await client.query("SELECT id, name, code, icon FROM subjects WHERE id = $1 FOR UPDATE", [
          cleanId
        ]);
        if (curRes.rows.length === 0) return null;
        const cur = mapSubjectRow(curRes.rows[0]);
        const nextName = patch.name !== void 0 ? patch.name.trim() : cur.name;
        const nextCode = patch.code !== void 0 ? patch.code === null ? null : String(patch.code).trim() : cur.code ?? null;
        const nextIcon = patch.icon !== void 0 ? patch.icon === null ? null : String(patch.icon).trim() : cur.icon ?? null;
        const upd = await client.query(
          "UPDATE subjects SET name = $1, code = $2, icon = $3 WHERE id = $4 RETURNING id, name, code, icon",
          [nextName, nextCode, nextIcon, cleanId]
        );
        return mapSubjectRow(upd.rows[0]);
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async deleteSubject(id, tx) {
    const cleanId = assertNonEmptyString(id, "Subject id");
    try {
      const res = await this.query(tx, "DELETE FROM subjects WHERE id = $1", [cleanId]);
      return (res.rowCount ?? 0) > 0;
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  // ---------------------------------------------------------------------------
  // Class-Subject Offerings
  // ---------------------------------------------------------------------------
  async listClassSubjects(classId, tx) {
    try {
      const hasClass = classId !== void 0 && classId.trim() !== "";
      const res = hasClass ? await this.query(
        tx,
        "SELECT class_id, subject_id FROM class_subjects WHERE class_id = $1 ORDER BY class_id ASC, subject_id ASC",
        [classId.trim()]
      ) : await this.query(
        tx,
        "SELECT class_id, subject_id FROM class_subjects ORDER BY class_id ASC, subject_id ASC"
      );
      return res.rows.map((r) => ({ classId: String(r.class_id), subjectId: String(r.subject_id) }));
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async addClassSubject(classId, subjectId, tx) {
    const cleanClassId = assertNonEmptyString(classId, "Class id");
    const cleanSubjectId = assertNonEmptyString(subjectId, "Subject id");
    try {
      const res = await this.query(
        tx,
        "INSERT INTO class_subjects (class_id, subject_id) VALUES ($1, $2) RETURNING class_id, subject_id",
        [cleanClassId, cleanSubjectId]
      );
      return { classId: String(res.rows[0].class_id), subjectId: String(res.rows[0].subject_id) };
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async removeClassSubject(classId, subjectId, tx) {
    const cleanClassId = assertNonEmptyString(classId, "Class id");
    const cleanSubjectId = assertNonEmptyString(subjectId, "Subject id");
    try {
      const res = await this.query(
        tx,
        "DELETE FROM class_subjects WHERE class_id = $1 AND subject_id = $2",
        [cleanClassId, cleanSubjectId]
      );
      return (res.rowCount ?? 0) > 0;
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async replaceClassSubjects(classId, subjectIds, tx) {
    const cleanClassId = assertNonEmptyString(classId, "Class id");
    const uniqueSubjectIds = [...new Set((subjectIds || []).map((s) => assertNonEmptyString(s, "Subject id")))];
    try {
      return await this.runInTx(tx, async (client) => {
        const clsRes = await client.query("SELECT id FROM classes WHERE id = $1 FOR UPDATE", [cleanClassId]);
        if (clsRes.rows.length === 0) {
          throw new AppDatabaseError({
            code: "NOT_FOUND",
            httpStatus: 404,
            message: `Class "${cleanClassId}" not found.`
          });
        }
        await client.query("DELETE FROM class_subjects WHERE class_id = $1", [cleanClassId]);
        for (const subId of uniqueSubjectIds) {
          await client.query("INSERT INTO class_subjects (class_id, subject_id) VALUES ($1, $2)", [
            cleanClassId,
            subId
          ]);
        }
        return uniqueSubjectIds.sort().map((subjectId) => ({ classId: cleanClassId, subjectId }));
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  // ---------------------------------------------------------------------------
  // Academic Configuration (Singleton)
  // ---------------------------------------------------------------------------
  async getAcademicConfig(tx) {
    try {
      const res = await this.query(
        tx,
        "SELECT test_badges, overall_badges, standing_tiers FROM academic_config WHERE id = 'default'"
      );
      if (res.rows.length === 0) {
        return { testBadges: [], overallBadges: [], standingTiers: [] };
      }
      const row = res.rows[0];
      return {
        testBadges: Array.isArray(row.test_badges) ? row.test_badges : [],
        overallBadges: Array.isArray(row.overall_badges) ? row.overall_badges : [],
        standingTiers: Array.isArray(row.standing_tiers) ? row.standing_tiers : []
      };
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async updateAcademicConfig(config, tx) {
    const testBadges = Array.isArray(config?.testBadges) ? config.testBadges : [];
    const overallBadges = Array.isArray(config?.overallBadges) ? config.overallBadges : [];
    const standingTiers = Array.isArray(config?.standingTiers) ? config.standingTiers : [];
    try {
      await this.query(
        tx,
        `INSERT INTO academic_config (id, test_badges, overall_badges, standing_tiers, updated_at)
         VALUES ('default', $1::jsonb, $2::jsonb, $3::jsonb, NOW())
         ON CONFLICT (id) DO UPDATE
           SET test_badges = EXCLUDED.test_badges,
               overall_badges = EXCLUDED.overall_badges,
               standing_tiers = EXCLUDED.standing_tiers,
               updated_at = NOW()`,
        [JSON.stringify(testBadges), JSON.stringify(overallBadges), JSON.stringify(standingTiers)]
      );
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
};

// server/postgres/attempt-submission.repository.ts
var EXAM_SUBMIT_GRACE_MS = 60 * 1e3;
var ATTEMPT_COLUMNS = `
  id, exam_id, student_id, started_at, completed_at, saved_answers,
  server_violation_count, processed_event_ids, status, rescheduled
`;
var SUBMISSION_COLUMNS = `
  id, exam_id, student_id, class_id, division_id, answers, manual_grades,
  feedback, question_evaluations, score, total_marks, percentage, passed,
  evaluation_status, status, bonus_points_awarded, bonus_points_reversed,
  cheating_flagged, cheating_details, rescheduled, rescheduled_at,
  rescheduled_by, deleted, idempotency_key, submitted_at, evaluated_by, evaluated_at
`;
function assertNonEmpty(val, field) {
  const s = typeof val === "string" ? val.trim() : "";
  if (!s) {
    throw new AppDatabaseError({
      code: "VALIDATION_ERROR",
      httpStatus: 400,
      message: `${field} is required and cannot be empty.`
    });
  }
  return s;
}
function normalizePagination(pagination) {
  const page = Math.max(1, Math.floor(Number(pagination?.page ?? 1) || 1));
  const limit = Math.min(5e3, Math.max(1, Math.floor(Number(pagination?.limit ?? 50) || 50)));
  return { page, limit, offset: (page - 1) * limit };
}
function toIso(val) {
  return val instanceof Date ? val.toISOString() : String(val);
}
function mapAttemptRow(row) {
  return {
    id: String(row.id),
    examId: String(row.exam_id),
    studentId: String(row.student_id),
    startedAt: toIso(row.started_at),
    completedAt: row.completed_at ? toIso(row.completed_at) : null,
    savedAnswers: row.saved_answers && typeof row.saved_answers === "object" && !Array.isArray(row.saved_answers) ? row.saved_answers : {},
    serverViolationCount: Number(row.server_violation_count ?? 0),
    processedEventIds: Array.isArray(row.processed_event_ids) ? row.processed_event_ids.map(String) : [],
    status: row.status,
    rescheduled: Boolean(row.rescheduled)
  };
}
function mapSubmissionRow(row) {
  return {
    id: String(row.id),
    examId: String(row.exam_id),
    studentId: String(row.student_id),
    classId: String(row.class_id),
    divisionId: row.division_id ?? null,
    answers: row.answers && typeof row.answers === "object" ? row.answers : {},
    manualGrades: row.manual_grades && typeof row.manual_grades === "object" ? row.manual_grades : {},
    feedback: row.feedback && typeof row.feedback === "object" ? row.feedback : {},
    questionEvaluations: row.question_evaluations && typeof row.question_evaluations === "object" ? row.question_evaluations : {},
    score: Number(row.score),
    totalMarks: Number(row.total_marks),
    percentage: Number(row.percentage),
    passed: row.passed === null || row.passed === void 0 ? null : Boolean(row.passed),
    evaluationStatus: row.evaluation_status,
    status: String(row.status),
    bonusPointsAwarded: Number(row.bonus_points_awarded ?? 0),
    bonusPointsReversed: Boolean(row.bonus_points_reversed),
    cheatingFlagged: Boolean(row.cheating_flagged),
    cheatingDetails: row.cheating_details && typeof row.cheating_details === "object" ? row.cheating_details : {},
    rescheduled: Boolean(row.rescheduled),
    rescheduledAt: row.rescheduled_at ? toIso(row.rescheduled_at) : null,
    rescheduledBy: row.rescheduled_by ?? null,
    deleted: Boolean(row.deleted),
    idempotencyKey: row.idempotency_key ?? null,
    submittedAt: toIso(row.submitted_at),
    evaluatedBy: row.evaluated_by ?? null,
    evaluatedAt: row.evaluated_at ? toIso(row.evaluated_at) : null
  };
}
function computeServerAttemptTiming(exam, attempt, nowMs) {
  const durationMin = Number(exam.duration_minutes);
  const totalDurationMs = (Number.isFinite(durationMin) && durationMin > 0 ? durationMin : 30) * 60 * 1e3;
  const windowEndMs = new Date(exam.end_time).getTime();
  const hasWindowEnd = Number.isFinite(windowEndMs);
  let personalDeadlineMs = hasWindowEnd ? windowEndMs : nowMs + totalDurationMs;
  if (attempt?.started_at) {
    const startedMs = new Date(attempt.started_at).getTime();
    if (Number.isFinite(startedMs)) {
      const personalOnlyMs = startedMs + totalDurationMs;
      personalDeadlineMs = hasWindowEnd ? Math.min(personalOnlyMs, windowEndMs) : personalOnlyMs;
    }
  }
  return {
    personalDeadlineMs,
    remainingSeconds: Math.max(0, Math.floor((personalDeadlineMs - nowMs) / 1e3)),
    isExpired: nowMs > personalDeadlineMs,
    isBeyondGrace: nowMs > personalDeadlineMs + EXAM_SUBMIT_GRACE_MS
  };
}
var PostgresAttemptSubmissionRepository = class {
  constructor(pool3) {
    this.pool = pool3;
  }
  query(tx, sql, params) {
    return tx ? tx.query(sql, params) : this.pool.query(sql, params);
  }
  async runInTx(tx, fn) {
    if (tx) return fn(tx);
    return withTransaction(this.pool, fn);
  }
  enforceActorReadAccess(actor, studentId) {
    if (!actor) return;
    if (actor.role === "student" && actor.id !== studentId) {
      throw new AppDatabaseError({
        code: "FORBIDDEN_ACCESS",
        httpStatus: 403,
        message: "Students can only access their own attempts and submissions."
      });
    }
    if (actor.role === "parent") {
      const children = actor.linkedChildIds ?? [];
      if (!children.includes(studentId)) {
        throw new AppDatabaseError({
          code: "FORBIDDEN_ACCESS",
          httpStatus: 403,
          message: "Parents can only access linked children records."
        });
      }
    }
  }
  // ---------------------------------------------------------------------------
  // Attempts & Answer Saving
  // ---------------------------------------------------------------------------
  async findAttemptById(attemptId, tx, actor) {
    const cleanId = assertNonEmpty(attemptId, "Attempt id");
    try {
      const res = await this.query(
        tx,
        `SELECT ${ATTEMPT_COLUMNS} FROM exam_attempts WHERE id = $1`,
        [cleanId]
      );
      if (res.rows.length === 0) return null;
      const attempt = mapAttemptRow(res.rows[0]);
      this.enforceActorReadAccess(actor, attempt.studentId);
      return attempt;
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async getActiveAttempt(examId, studentId, forUpdate = false, tx) {
    const cleanExamId = assertNonEmpty(examId, "Exam id");
    const cleanStudentId = assertNonEmpty(studentId, "Student id");
    try {
      const lock = forUpdate ? "FOR UPDATE" : "";
      const res = await this.query(
        tx,
        `SELECT ${ATTEMPT_COLUMNS}
         FROM exam_attempts
         WHERE exam_id = $1 AND student_id = $2 AND rescheduled = FALSE
         LIMIT 1 ${lock}`,
        [cleanExamId, cleanStudentId]
      );
      return res.rows[0] ? mapAttemptRow(res.rows[0]) : null;
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async listAttempts(filters = {}, pagination, tx) {
    const { page, limit, offset } = normalizePagination(pagination);
    const clauses = [];
    const params = [];
    if (filters.examId) {
      params.push(filters.examId.trim());
      clauses.push(`exam_id = $${params.length}`);
    }
    if (filters.studentId) {
      params.push(filters.studentId.trim());
      clauses.push(`student_id = $${params.length}`);
    }
    if (filters.status) {
      params.push(filters.status);
      clauses.push(`status = $${params.length}`);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    try {
      const countRes = await this.query(tx, `SELECT COUNT(*)::int AS total FROM exam_attempts ${where}`, params);
      const total = Number(countRes.rows[0]?.total ?? 0);
      const listParams = [...params, limit, offset];
      const listRes = await this.query(
        tx,
        `SELECT ${ATTEMPT_COLUMNS}
         FROM exam_attempts ${where}
         ORDER BY started_at DESC, id ASC
         LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
        listParams
      );
      return {
        items: listRes.rows.map(mapAttemptRow),
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit))
      };
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async createOrGetAttempt(attempt, tx) {
    const id = assertNonEmpty(attempt.id, "Attempt id");
    const examId = assertNonEmpty(attempt.examId, "Exam id");
    const studentId = assertNonEmpty(attempt.studentId, "Student id");
    try {
      return await this.runInTx(tx, async (client) => {
        const existing = await this.getActiveAttempt(examId, studentId, true, client);
        if (existing) return existing;
        const examRes = await client.query("SELECT id, status FROM exams WHERE id = $1", [examId]);
        if (examRes.rows.length === 0) {
          throw new AppDatabaseError({ code: "NOT_FOUND", httpStatus: 404, message: `Exam "${examId}" not found.` });
        }
        if (examRes.rows[0].status !== "published") {
          throw new AppDatabaseError({
            code: "EXAM_NOT_PUBLISHED",
            httpStatus: 400,
            message: "Exam is not published for student attempts."
          });
        }
        const res = await client.query(
          `INSERT INTO exam_attempts (
             id, exam_id, student_id, started_at, completed_at, saved_answers,
             server_violation_count, processed_event_ids, status, rescheduled
           ) VALUES ($1, $2, $3, $4, NULL, $5::jsonb, 0, '[]'::jsonb, 'in_progress', FALSE)
           RETURNING ${ATTEMPT_COLUMNS}`,
          [
            id,
            examId,
            studentId,
            attempt.startedAt || (/* @__PURE__ */ new Date()).toISOString(),
            JSON.stringify(attempt.savedAnswers ?? {})
          ]
        );
        return mapAttemptRow(res.rows[0]);
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async saveAttemptAnswers(attemptId, answersPatch, tx, opts) {
    const cleanId = assertNonEmpty(attemptId, "Attempt id");
    if (!answersPatch || typeof answersPatch !== "object" || Array.isArray(answersPatch)) {
      throw new AppDatabaseError({
        code: "VALIDATION_ERROR",
        httpStatus: 400,
        message: "answersPatch must be a non-null JSON object."
      });
    }
    try {
      return await this.runInTx(tx, async (client) => {
        const curRes = await client.query(
          `SELECT ${ATTEMPT_COLUMNS} FROM exam_attempts WHERE id = $1 FOR UPDATE`,
          [cleanId]
        );
        if (curRes.rows.length === 0) return null;
        const attempt = mapAttemptRow(curRes.rows[0]);
        if (opts?.studentId && attempt.studentId !== opts.studentId) {
          throw new AppDatabaseError({
            code: "FORBIDDEN_OWNERSHIP",
            httpStatus: 403,
            message: "Cannot save answers to another student attempt."
          });
        }
        if (attempt.status === "completed" || attempt.status === "rescheduled" || attempt.rescheduled) {
          throw new AppDatabaseError({
            code: "ATTEMPT_CLOSED",
            httpStatus: 400,
            message: `Attempt "${cleanId}" is ${attempt.status} and cannot be modified.`
          });
        }
        const examRes = await client.query(
          "SELECT id, duration_minutes, end_time FROM exams WHERE id = $1",
          [attempt.examId]
        );
        if (examRes.rows.length === 0) {
          throw new AppDatabaseError({ code: "NOT_FOUND", httpStatus: 404, message: "Linked exam not found." });
        }
        const nowMs = (opts?.now ?? /* @__PURE__ */ new Date()).getTime();
        const timing = computeServerAttemptTiming(
          examRes.rows[0],
          { started_at: attempt.startedAt },
          nowMs
        );
        if (attempt.status === "expired" || timing.isExpired) {
          if (attempt.status !== "expired" && !tx) {
            await this.pool.query(`UPDATE exam_attempts SET status = 'expired' WHERE id = $1`, [cleanId]);
          }
          throw new AppDatabaseError({
            code: "ATTEMPT_EXPIRED",
            httpStatus: 403,
            message: "Examination timer has expired. Further answer updates are not permitted."
          });
        }
        const qRes = await client.query("SELECT id FROM exam_questions WHERE exam_id = $1", [attempt.examId]);
        const validQIds = new Set(qRes.rows.map((r) => String(r.id)));
        for (const qId of Object.keys(answersPatch)) {
          if (!validQIds.has(qId)) {
            throw new AppDatabaseError({
              code: "INVALID_QUESTION_ID",
              httpStatus: 400,
              message: `Question "${qId}" does not belong to exam "${attempt.examId}".`
            });
          }
        }
        const merged = { ...attempt.savedAnswers, ...answersPatch };
        const updRes = await client.query(
          `UPDATE exam_attempts SET saved_answers = $1::jsonb WHERE id = $2 RETURNING ${ATTEMPT_COLUMNS}`,
          [JSON.stringify(merged), cleanId]
        );
        return mapAttemptRow(updRes.rows[0]);
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async markAttemptExpired(attemptId, tx) {
    const cleanId = assertNonEmpty(attemptId, "Attempt id");
    try {
      return await this.runInTx(tx, async (client) => {
        const curRes = await client.query(
          `SELECT ${ATTEMPT_COLUMNS} FROM exam_attempts WHERE id = $1 FOR UPDATE`,
          [cleanId]
        );
        if (curRes.rows.length === 0) return null;
        const cur = mapAttemptRow(curRes.rows[0]);
        if (cur.status === "completed" || cur.status === "rescheduled") {
          throw new AppDatabaseError({
            code: "ATTEMPT_CLOSED",
            httpStatus: 400,
            message: `Cannot expire attempt in "${cur.status}" state.`
          });
        }
        const updRes = await client.query(
          `UPDATE exam_attempts SET status = 'expired' WHERE id = $1 RETURNING ${ATTEMPT_COLUMNS}`,
          [cleanId]
        );
        return mapAttemptRow(updRes.rows[0]);
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  // ---------------------------------------------------------------------------
  // Submissions, Grading & Idempotency
  // ---------------------------------------------------------------------------
  async findActiveSubmission(examId, studentId, tx) {
    const cleanExamId = assertNonEmpty(examId, "Exam id");
    const cleanStudentId = assertNonEmpty(studentId, "Student id");
    try {
      const res = await this.query(
        tx,
        `SELECT ${SUBMISSION_COLUMNS}
         FROM submissions
         WHERE exam_id = $1 AND student_id = $2 AND rescheduled = FALSE AND deleted = FALSE
         LIMIT 1`,
        [cleanExamId, cleanStudentId]
      );
      return res.rows[0] ? mapSubmissionRow(res.rows[0]) : null;
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async findByIdempotencyKey(examId, studentId, key, tx) {
    const cleanExamId = assertNonEmpty(examId, "Exam id");
    const cleanStudentId = assertNonEmpty(studentId, "Student id");
    const cleanKey = assertNonEmpty(key, "Idempotency key");
    try {
      const res = await this.query(
        tx,
        `SELECT ${SUBMISSION_COLUMNS}
         FROM submissions
         WHERE exam_id = $1 AND student_id = $2 AND idempotency_key = $3 AND rescheduled = FALSE AND deleted = FALSE
         LIMIT 1`,
        [cleanExamId, cleanStudentId, cleanKey]
      );
      return res.rows[0] ? mapSubmissionRow(res.rows[0]) : null;
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async findSubmissionById(submissionId, forUpdate = false, tx, actor) {
    const cleanId = assertNonEmpty(submissionId, "Submission id");
    try {
      const lock = forUpdate ? "FOR UPDATE" : "";
      const res = await this.query(
        tx,
        `SELECT ${SUBMISSION_COLUMNS} FROM submissions WHERE id = $1 ${lock}`,
        [cleanId]
      );
      if (res.rows.length === 0) return null;
      const sub = mapSubmissionRow(res.rows[0]);
      this.enforceActorReadAccess(actor, sub.studentId);
      return sub;
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async listSubmissions(filters = {}, pagination, tx) {
    const { page, limit, offset } = normalizePagination(pagination);
    const clauses = ["rescheduled = FALSE", "deleted = FALSE"];
    const params = [];
    if (filters.examId) {
      params.push(filters.examId.trim());
      clauses.push(`exam_id = $${params.length}`);
    }
    if (filters.studentId) {
      params.push(filters.studentId.trim());
      clauses.push(`student_id = $${params.length}`);
    }
    if (filters.classId) {
      params.push(filters.classId.trim());
      clauses.push(`class_id = $${params.length}`);
    }
    if (filters.evaluationStatus) {
      params.push(filters.evaluationStatus);
      clauses.push(`evaluation_status = $${params.length}`);
    }
    const where = `WHERE ${clauses.join(" AND ")}`;
    try {
      const countRes = await this.query(tx, `SELECT COUNT(*)::int AS total FROM submissions ${where}`, params);
      const total = Number(countRes.rows[0]?.total ?? 0);
      const listParams = [...params, limit, offset];
      const listRes = await this.query(
        tx,
        `SELECT ${SUBMISSION_COLUMNS}
         FROM submissions ${where}
         ORDER BY submitted_at DESC, id ASC
         LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
        listParams
      );
      return {
        items: listRes.rows.map(mapSubmissionRow),
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit))
      };
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async createSubmission(submission, tx, opts) {
    const id = assertNonEmpty(submission.id, "Submission id");
    const examId = assertNonEmpty(submission.examId, "Exam id");
    const studentId = assertNonEmpty(submission.studentId, "Student id");
    try {
      return await this.runInTx(tx, async (client) => {
        if (submission.idempotencyKey) {
          const replay = await this.findByIdempotencyKey(examId, studentId, submission.idempotencyKey, client);
          if (replay) return replay;
        }
        const existingActive = await this.findActiveSubmission(examId, studentId, client);
        if (existingActive) {
          throw new AppDatabaseError({
            code: "DUPLICATE_SUBMISSION",
            httpStatus: 409,
            message: "An active submission already exists for this student and exam."
          });
        }
        const examRes = await client.query(
          `SELECT id, class_id, division_id, status, start_time, end_time, duration_minutes, passing_score, total_marks
           FROM exams WHERE id = $1`,
          [examId]
        );
        if (examRes.rows.length === 0) {
          throw new AppDatabaseError({ code: "NOT_FOUND", httpStatus: 404, message: `Exam "${examId}" not found.` });
        }
        const exam = examRes.rows[0];
        if (exam.status !== "published") {
          throw new AppDatabaseError({
            code: "EXAM_NOT_PUBLISHED",
            httpStatus: 400,
            message: "Cannot submit to an unpublished exam."
          });
        }
        const activeAttempt = await this.getActiveAttempt(examId, studentId, true, client);
        if (activeAttempt && (activeAttempt.status === "completed" || activeAttempt.status === "expired")) {
          throw new AppDatabaseError({
            code: "ATTEMPT_CLOSED",
            httpStatus: 400,
            message: `Attempt is already ${activeAttempt.status}.`
          });
        }
        const nowMs = (opts?.now ?? /* @__PURE__ */ new Date()).getTime();
        if (opts?.enforceDeadline !== false) {
          const timing = computeServerAttemptTiming(
            exam,
            activeAttempt ? { started_at: activeAttempt.startedAt } : null,
            nowMs
          );
          if (timing.isBeyondGrace) {
            if (activeAttempt && !tx) {
              await this.pool.query(`UPDATE exam_attempts SET status = 'expired' WHERE id = $1`, [activeAttempt.id]);
            }
            throw new AppDatabaseError({
              code: "SUBMISSION_EXPIRED",
              httpStatus: 403,
              message: "Submission rejected: examination deadline and grace window have expired."
            });
          }
        }
        const qRes = await client.query(
          `SELECT id, type, options, correct_answer, tolerance, points
           FROM exam_questions WHERE exam_id = $1 ORDER BY position ASC, id ASC`,
          [examId]
        );
        const questions = qRes.rows.map((r) => ({
          id: String(r.id),
          type: r.type,
          options: Array.isArray(r.options) ? r.options : [],
          correctAnswer: r.correct_answer,
          tolerance: r.tolerance !== null && r.tolerance !== void 0 ? Number(r.tolerance) : void 0,
          points: Number(r.points)
        }));
        const effectiveAnswers = submission.answers && Object.keys(submission.answers).length > 0 ? submission.answers : activeAttempt?.savedAnswers ?? {};
        let score = 0;
        let computedTotal = 0;
        let hasSubjective = false;
        const questionEvaluations = {};
        for (const q of questions) {
          const evalRes = gradeQuestionResponse(q, effectiveAnswers[q.id]);
          computedTotal += evalRes.maxPoints;
          if (evalRes.pendingManual) {
            hasSubjective = true;
          } else {
            score += evalRes.awardedPoints;
          }
          questionEvaluations[q.id] = {
            canonicalType: evalRes.canonicalType,
            maxPoints: evalRes.maxPoints,
            awardedPoints: evalRes.awardedPoints,
            isCorrect: evalRes.isCorrect,
            pendingManual: evalRes.pendingManual
          };
        }
        const totalMarks = questions.length > 0 ? Math.round(computedTotal * 100) / 100 : Number(exam.total_marks ?? 0);
        const clampedScore = totalMarks > 0 ? Math.max(0, Math.min(totalMarks, Math.round(score * 100) / 100)) : 0;
        const percentage = totalMarks > 0 ? Math.max(0, Math.min(100, Math.round(clampedScore / totalMarks * 100))) : 0;
        const passingScore = Number(exam.passing_score ?? 40);
        const evaluationStatus = hasSubjective ? "pending_manual" : "evaluated";
        const passed = hasSubjective ? null : percentage >= passingScore;
        const bonusAwarded = hasSubjective ? 0 : percentage;
        const submittedIso = submission.submittedAt || new Date(nowMs).toISOString();
        const insRes = await client.query(
          `INSERT INTO submissions (
             id, exam_id, student_id, class_id, division_id, answers, manual_grades,
             feedback, question_evaluations, score, total_marks, percentage, passed,
             evaluation_status, status, bonus_points_awarded, bonus_points_reversed,
             cheating_flagged, cheating_details, rescheduled, deleted, idempotency_key, submitted_at
           ) VALUES (
             $1, $2, $3, $4, $5, $6::jsonb, '{}'::jsonb,
             '{}'::jsonb, $7::jsonb, $8, $9, $10, $11,
             $12, $13, $14, FALSE,
             $15, $16::jsonb, FALSE, FALSE, $17, $18
           )
           RETURNING ${SUBMISSION_COLUMNS}`,
          [
            id,
            examId,
            studentId,
            String(exam.class_id),
            exam.division_id ?? submission.divisionId ?? null,
            JSON.stringify(effectiveAnswers),
            JSON.stringify(questionEvaluations),
            clampedScore,
            totalMarks,
            percentage,
            passed,
            evaluationStatus,
            hasSubjective ? "pending_evaluation" : "evaluated",
            bonusAwarded,
            Boolean(submission.cheatingFlagged),
            JSON.stringify(submission.cheatingDetails ?? {}),
            submission.idempotencyKey ?? null,
            submittedIso
          ]
        );
        if (activeAttempt) {
          await client.query(
            `UPDATE exam_attempts SET status = 'completed', completed_at = $1 WHERE id = $2`,
            [submittedIso, activeAttempt.id]
          );
        }
        if (bonusAwarded > 0) {
          await client.query(
            `UPDATE users SET bonus_points = GREATEST(0, bonus_points + $1), updated_at = NOW() WHERE id = $2`,
            [bonusAwarded, studentId]
          );
        }
        return mapSubmissionRow(insRes.rows[0]);
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async updateSubmissionEvaluation(submissionId, patch, tx, actor) {
    const cleanId = assertNonEmpty(submissionId, "Submission id");
    try {
      return await this.runInTx(tx, async (client) => {
        const curRes = await client.query(
          `SELECT ${SUBMISSION_COLUMNS} FROM submissions WHERE id = $1 FOR UPDATE`,
          [cleanId]
        );
        if (curRes.rows.length === 0) return null;
        const current = mapSubmissionRow(curRes.rows[0]);
        if (current.deleted || current.rescheduled) return null;
        const examRes = await client.query(
          "SELECT id, class_id, teacher_id, passing_score FROM exams WHERE id = $1",
          [current.examId]
        );
        if (examRes.rows.length === 0) {
          throw new AppDatabaseError({ code: "NOT_FOUND", httpStatus: 404, message: "Linked exam not found." });
        }
        const exam = examRes.rows[0];
        if (actor?.role === "teacher") {
          if (exam.teacher_id && exam.teacher_id !== actor.id) {
            throw new AppDatabaseError({
              code: "FORBIDDEN_OWNERSHIP",
              httpStatus: 403,
              message: "Teachers can only evaluate submissions for their own exams."
            });
          }
          const taRes = await client.query(
            "SELECT 1 FROM teacher_assignments WHERE teacher_id = $1 AND class_id = $2 LIMIT 1",
            [actor.id, current.classId]
          );
          if (taRes.rows.length === 0) {
            throw new AppDatabaseError({
              code: "FORBIDDEN_SCOPE",
              httpStatus: 403,
              message: "Teacher is not assigned to this submission class."
            });
          }
        }
        const qRes = await client.query(
          `SELECT id, type, options, correct_answer, tolerance, points
           FROM exam_questions WHERE exam_id = $1 ORDER BY position ASC, id ASC`,
          [current.examId]
        );
        const questions = qRes.rows.map((r) => ({
          id: String(r.id),
          type: r.type,
          options: Array.isArray(r.options) ? r.options : [],
          correctAnswer: r.correct_answer,
          tolerance: r.tolerance !== null && r.tolerance !== void 0 ? Number(r.tolerance) : void 0,
          points: Number(r.points)
        }));
        const subjectiveQuestions = questions.filter((q) => normalizeQuestionType(q.type, "single") === "subjective");
        const nextManualGrades = { ...current.manualGrades };
        if (patch.manualGrades) {
          for (const [qId, rawScore] of Object.entries(patch.manualGrades)) {
            const qObj = subjectiveQuestions.find((q) => q.id === qId);
            if (!qObj) {
              throw new AppDatabaseError({
                code: "VALIDATION_ERROR",
                httpStatus: 400,
                message: `Question "${qId}" is not a subjective question in this exam.`
              });
            }
            const maxPts = Number(qObj.points);
            if (rawScore === null || rawScore === void 0 || typeof rawScore === "boolean" || !Number.isFinite(Number(rawScore))) {
              throw new AppDatabaseError({
                code: "VALIDATION_ERROR",
                httpStatus: 400,
                message: `Invalid mark value for question "${qId}".`
              });
            }
            const numScore = Number(rawScore);
            if (numScore < 0 || numScore > maxPts) {
              throw new AppDatabaseError({
                code: "VALIDATION_ERROR",
                httpStatus: 400,
                message: `Awarded marks (${numScore}) for question "${qId}" must be between 0 and ${maxPts}.`
              });
            }
            nextManualGrades[qId] = Math.round(numScore * 100) / 100;
          }
        }
        const missingSubjective = subjectiveQuestions.filter(
          (q) => typeof nextManualGrades[q.id] !== "number" || !Number.isFinite(nextManualGrades[q.id])
        );
        let totalScore = 0;
        let totalMarks = 0;
        const questionEvaluations = {};
        for (const q of questions) {
          const isSubj = normalizeQuestionType(q.type, "single") === "subjective";
          const evalRes = gradeQuestionResponse(
            q,
            current.answers[q.id],
            isSubj ? nextManualGrades[q.id] : void 0
          );
          totalMarks += evalRes.maxPoints;
          totalScore += evalRes.awardedPoints;
          questionEvaluations[q.id] = {
            canonicalType: evalRes.canonicalType,
            maxPoints: evalRes.maxPoints,
            awardedPoints: evalRes.awardedPoints,
            isCorrect: evalRes.isCorrect,
            pendingManual: evalRes.pendingManual
          };
        }
        const clampedScore = totalMarks > 0 ? Math.max(0, Math.min(totalMarks, Math.round(totalScore * 100) / 100)) : 0;
        const percentage = totalMarks > 0 ? Math.max(0, Math.min(100, Math.round(clampedScore / totalMarks * 100))) : 0;
        const allGraded = missingSubjective.length === 0;
        const passingScore = Number(exam.passing_score ?? 40);
        const passed = allGraded ? percentage >= passingScore : null;
        const evaluationStatus = allGraded ? "evaluated" : "pending_manual";
        const prevBonus = Math.max(0, current.bonusPointsAwarded);
        const nextBonus = allGraded ? percentage : 0;
        if (!current.bonusPointsReversed && prevBonus !== nextBonus) {
          const delta = nextBonus - prevBonus;
          await client.query(
            `UPDATE users SET bonus_points = GREATEST(0, bonus_points + $1), updated_at = NOW() WHERE id = $2`,
            [delta, current.studentId]
          );
        }
        const nextFeedback = patch.feedback ? { ...current.feedback, ...patch.feedback } : current.feedback;
        const evaluatedBy = patch.evaluatedBy ?? actor?.id ?? current.evaluatedBy ?? null;
        const evaluatedAt = patch.evaluatedAt ?? (/* @__PURE__ */ new Date()).toISOString();
        const updRes = await client.query(
          `UPDATE submissions
           SET manual_grades = $1::jsonb,
               feedback = $2::jsonb,
               question_evaluations = $3::jsonb,
               score = $4,
               total_marks = $5,
               percentage = $6,
               passed = $7,
               evaluation_status = $8,
               status = $9,
               bonus_points_awarded = $10,
               evaluated_by = $11,
               evaluated_at = $12
           WHERE id = $13
           RETURNING ${SUBMISSION_COLUMNS}`,
          [
            JSON.stringify(nextManualGrades),
            JSON.stringify(nextFeedback),
            JSON.stringify(questionEvaluations),
            clampedScore,
            totalMarks,
            percentage,
            passed,
            evaluationStatus,
            allGraded ? "evaluated" : "pending_evaluation",
            nextBonus,
            evaluatedBy,
            evaluatedAt,
            cleanId
          ]
        );
        return mapSubmissionRow(updRes.rows[0]);
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async reverseBonusPointsOnce(submissionId, tx) {
    const cleanId = assertNonEmpty(submissionId, "Submission id");
    try {
      return await this.runInTx(tx, async (client) => {
        const res = await client.query(
          `SELECT id, student_id, bonus_points_awarded, bonus_points_reversed
           FROM submissions WHERE id = $1 FOR UPDATE`,
          [cleanId]
        );
        if (res.rows.length === 0) return 0;
        const row = res.rows[0];
        const awarded = Math.max(0, Number(row.bonus_points_awarded ?? 0));
        if (row.bonus_points_reversed || awarded <= 0) {
          return 0;
        }
        await client.query(`UPDATE submissions SET bonus_points_reversed = TRUE WHERE id = $1`, [cleanId]);
        await client.query(
          `UPDATE users SET bonus_points = GREATEST(0, bonus_points - $1), updated_at = NOW() WHERE id = $2`,
          [awarded, String(row.student_id)]
        );
        return awarded;
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async markSubmissionRescheduled(submissionId, archivedBy, tx) {
    const cleanId = assertNonEmpty(submissionId, "Submission id");
    const cleanBy = assertNonEmpty(archivedBy, "ArchivedBy user id");
    try {
      await this.runInTx(tx, async (client) => {
        const sub = await this.findSubmissionById(cleanId, true, client);
        if (!sub) {
          throw new AppDatabaseError({ code: "NOT_FOUND", httpStatus: 404, message: `Submission "${cleanId}" not found.` });
        }
        await this.reverseBonusPointsOnce(cleanId, client);
        await client.query(
          `UPDATE submissions
           SET rescheduled = TRUE, rescheduled_at = NOW(), rescheduled_by = $1
           WHERE id = $2`,
          [cleanBy, cleanId]
        );
        await client.query(
          `UPDATE exam_attempts
           SET status = 'rescheduled', rescheduled = TRUE
           WHERE exam_id = $1 AND student_id = $2 AND rescheduled = FALSE`,
          [sub.examId, sub.studentId]
        );
        await client.query(
          `INSERT INTO submission_audits (submission_id, exam_id, student_id, snapshot_payload, archived_reason, archived_by)
           VALUES ($1, $2, $3, $4::jsonb, 'rescheduled', $5)`,
          [cleanId, sub.examId, sub.studentId, JSON.stringify(sub), cleanBy]
        );
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async deleteSubmissionAndArchive(submissionId, deletedBy, tx) {
    const cleanId = assertNonEmpty(submissionId, "Submission id");
    const cleanBy = assertNonEmpty(deletedBy, "DeletedBy user id");
    try {
      return await this.runInTx(tx, async (client) => {
        const sub = await this.findSubmissionById(cleanId, true, client);
        if (!sub || sub.deleted) {
          throw new AppDatabaseError({ code: "NOT_FOUND", httpStatus: 404, message: "Submission record not found" });
        }
        await this.reverseBonusPointsOnce(cleanId, client);
        await client.query(
          `INSERT INTO submission_audits (submission_id, exam_id, student_id, snapshot_payload, archived_reason, archived_by)
           VALUES ($1, $2, $3, $4::jsonb, 'deleted', $5)`,
          [cleanId, sub.examId, sub.studentId, JSON.stringify(sub), cleanBy]
        );
        await client.query(`DELETE FROM submissions WHERE id = $1`, [cleanId]);
        const otherActive = await client.query(
          `SELECT 1 FROM submissions
           WHERE exam_id = $1 AND student_id = $2 AND rescheduled = FALSE AND deleted = FALSE
           LIMIT 1`,
          [sub.examId, sub.studentId]
        );
        if (otherActive.rows.length === 0) {
          await client.query(
            `DELETE FROM exam_attempts WHERE exam_id = $1 AND student_id = $2`,
            [sub.examId, sub.studentId]
          );
          await client.query(
            `UPDATE cheating_audits
             SET superseded = TRUE
             WHERE student_id = $1 AND exam_id = $2 AND superseded = FALSE`,
            [sub.studentId, sub.examId]
          );
        }
        return sub;
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  // ---------------------------------------------------------------------------
  // Proctoring & Cheating Audits
  // ---------------------------------------------------------------------------
  async recordCheatingAudit(audit, tx) {
    const id = assertNonEmpty(audit?.id, "Cheating audit id");
    const actionTaken = assertNonEmpty(audit?.actionTaken, "Action taken");
    try {
      await this.query(
        tx,
        `INSERT INTO cheating_audits (
           id, occurred_at, student_id, student_name, student_roll_no,
           exam_id, exam_title, violation_count, action_taken, details
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
          id,
          audit.occurredAt || (/* @__PURE__ */ new Date()).toISOString(),
          audit.studentId ?? null,
          audit.studentName ?? null,
          audit.studentRollNo ?? null,
          audit.examId ?? null,
          audit.examTitle ?? null,
          Math.max(0, Number(audit.violationCount ?? 1) || 0),
          actionTaken,
          audit.details ?? null
        ]
      );
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async recordProctoringEvent(input, tx) {
    const auditId = assertNonEmpty(input.auditId, "Audit id");
    const examId = assertNonEmpty(input.examId, "Exam id");
    const studentId = assertNonEmpty(input.studentId, "Student id");
    try {
      return await this.runInTx(tx, async (client) => {
        const attempt = await this.getActiveAttempt(examId, studentId, true, client);
        if (!attempt) {
          throw new AppDatabaseError({
            code: "NOT_FOUND",
            httpStatus: 404,
            message: "Active exam attempt not found for proctoring event."
          });
        }
        if (attempt.status === "completed" || attempt.status === "expired" || attempt.status === "rescheduled") {
          throw new AppDatabaseError({
            code: "ATTEMPT_CLOSED",
            httpStatus: 403,
            message: `Cannot log proctoring event on ${attempt.status} attempt.`
          });
        }
        const cleanEventId = input.eventId ? String(input.eventId).trim() : "";
        if (cleanEventId && attempt.processedEventIds.includes(cleanEventId)) {
          const currentCount = attempt.serverViolationCount;
          const actionTaken2 = currentCount >= 3 ? "Flagged & Force-Submitted" : currentCount === 2 ? "Warning 2" : "Warning 1";
          return { duplicate: true, violationCount: currentCount, actionTaken: actionTaken2, attemptId: attempt.id };
        }
        const nextCount = Math.max(
          attempt.serverViolationCount + 1,
          Number.isFinite(Number(input.violationCount)) ? Math.floor(Number(input.violationCount)) : 1
        );
        const nextEventIds = cleanEventId ? [...attempt.processedEventIds, cleanEventId].slice(-100) : attempt.processedEventIds;
        await client.query(
          `UPDATE exam_attempts
           SET server_violation_count = $1, processed_event_ids = $2::jsonb
           WHERE id = $3`,
          [nextCount, JSON.stringify(nextEventIds), attempt.id]
        );
        const actionTaken = nextCount >= 3 ? "Flagged & Force-Submitted" : nextCount === 2 ? "Warning 2" : "Warning 1";
        await this.recordCheatingAudit(
          {
            id: auditId,
            occurredAt: (input.now ?? /* @__PURE__ */ new Date()).toISOString(),
            studentId,
            studentName: input.studentName ?? null,
            studentRollNo: input.studentRollNo ?? null,
            examId,
            examTitle: input.examTitle ?? null,
            violationCount: nextCount,
            actionTaken,
            details: input.reason ?? `Window blur focus switch detected (#${nextCount})`
          },
          client
        );
        return { duplicate: false, violationCount: nextCount, actionTaken, attemptId: attempt.id };
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
};

// server/postgres/audit.repository.ts
function normalizePagination2(pagination) {
  const page = Math.max(1, Math.floor(Number(pagination?.page ?? 1) || 1));
  const limit = Math.min(200, Math.max(1, Math.floor(Number(pagination?.limit ?? 50) || 50)));
  return { page, limit, offset: (page - 1) * limit };
}
function toIso2(val) {
  return val instanceof Date ? val.toISOString() : String(val);
}
function sanitizeAuditPayload(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return {};
  const clone = { ...payload };
  delete clone.password;
  delete clone.passwordHash;
  delete clone.password_hash;
  delete clone.token;
  delete clone.jwt;
  return clone;
}
var PostgresAuditRepository = class {
  constructor(pool3) {
    this.pool = pool3;
  }
  query(tx, sql, params) {
    return tx ? tx.query(sql, params) : this.pool.query(sql, params);
  }
  assertAuditReadAccess(actor, scopedStudentId) {
    if (!actor) return;
    if (actor.role === "superadmin") return;
    if (actor.role === "student" && scopedStudentId && actor.id === scopedStudentId) return;
    throw new AppDatabaseError({
      code: "FORBIDDEN_ACCESS",
      httpStatus: 403,
      message: "Not authorized to access institutional audit records."
    });
  }
  async listLoginAudits(filters = {}, pagination, actor, tx) {
    this.assertAuditReadAccess(actor);
    const { page, limit, offset } = normalizePagination2(pagination);
    const clauses = [];
    const params = [];
    if (filters.userId) {
      params.push(filters.userId.trim());
      clauses.push(`user_id = $${params.length}`);
    }
    if (filters.status) {
      params.push(filters.status);
      clauses.push(`status = $${params.length}`);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    try {
      const countRes = await this.query(tx, `SELECT COUNT(*)::int AS total FROM login_audits ${where}`, params);
      const total = Number(countRes.rows[0]?.total ?? 0);
      const listParams = [...params, limit, offset];
      const listRes = await this.query(
        tx,
        `SELECT id, occurred_at, user_id, user_name, role, identifier, ip_address, user_agent, status, failure_reason
         FROM login_audits ${where}
         ORDER BY occurred_at DESC, id ASC
         LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
        listParams
      );
      return {
        items: listRes.rows.map((r) => ({
          id: String(r.id),
          occurredAt: toIso2(r.occurred_at),
          userId: r.user_id ?? null,
          userName: r.user_name ?? null,
          role: String(r.role),
          identifier: String(r.identifier),
          ipAddress: r.ip_address ?? null,
          userAgent: r.user_agent ?? null,
          status: r.status,
          failureReason: r.failure_reason ?? null
        })),
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit))
      };
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async listCheatingAudits(filters = {}, pagination, actor, tx) {
    this.assertAuditReadAccess(actor, filters.studentId);
    const { page, limit, offset } = normalizePagination2(pagination);
    const clauses = [];
    const params = [];
    if (!filters.includeSuperseded) {
      clauses.push("superseded = FALSE");
    }
    if (filters.examId) {
      params.push(filters.examId.trim());
      clauses.push(`exam_id = $${params.length}`);
    }
    if (filters.studentId) {
      params.push(filters.studentId.trim());
      clauses.push(`student_id = $${params.length}`);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    try {
      const countRes = await this.query(tx, `SELECT COUNT(*)::int AS total FROM cheating_audits ${where}`, params);
      const total = Number(countRes.rows[0]?.total ?? 0);
      const listParams = [...params, limit, offset];
      const listRes = await this.query(
        tx,
        `SELECT id, occurred_at, student_id, student_name, student_roll_no, exam_id, exam_title,
                violation_count, action_taken, details, superseded, superseded_at, superseded_reason, exam_deleted
         FROM cheating_audits ${where}
         ORDER BY occurred_at DESC, id ASC
         LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
        listParams
      );
      return {
        items: listRes.rows.map((r) => ({
          id: String(r.id),
          occurredAt: toIso2(r.occurred_at),
          studentId: r.student_id ?? null,
          studentName: r.student_name ?? null,
          studentRollNo: r.student_roll_no ?? null,
          examId: r.exam_id ?? null,
          examTitle: r.exam_title ?? null,
          violationCount: Number(r.violation_count ?? 0),
          actionTaken: String(r.action_taken),
          details: r.details ?? null,
          superseded: Boolean(r.superseded),
          supersededAt: r.superseded_at ? toIso2(r.superseded_at) : null,
          supersededReason: r.superseded_reason ?? null,
          examDeleted: Boolean(r.exam_deleted)
        })),
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit))
      };
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async listSubmissionAudits(filters = {}, pagination, actor, tx) {
    this.assertAuditReadAccess(actor);
    const { page, limit, offset } = normalizePagination2(pagination);
    const clauses = [];
    const params = [];
    if (filters.examId) {
      params.push(filters.examId.trim());
      clauses.push(`exam_id = $${params.length}`);
    }
    if (filters.studentId) {
      params.push(filters.studentId.trim());
      clauses.push(`student_id = $${params.length}`);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    try {
      const countRes = await this.query(tx, `SELECT COUNT(*)::int AS total FROM submission_audits ${where}`, params);
      const total = Number(countRes.rows[0]?.total ?? 0);
      const listParams = [...params, limit, offset];
      const listRes = await this.query(
        tx,
        `SELECT audit_id, submission_id, exam_id, student_id, snapshot_payload, archived_reason, archived_at, archived_by
         FROM submission_audits ${where}
         ORDER BY archived_at DESC, audit_id ASC
         LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
        listParams
      );
      return {
        items: listRes.rows.map((r) => ({
          auditId: Number(r.audit_id),
          submissionId: String(r.submission_id),
          examId: r.exam_id ?? null,
          studentId: r.student_id ?? null,
          snapshotPayload: sanitizeAuditPayload(r.snapshot_payload),
          archivedReason: String(r.archived_reason),
          archivedAt: toIso2(r.archived_at),
          archivedBy: r.archived_by ?? null
        })),
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit))
      };
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async listDeletedCredentialAudits(filters = {}, pagination, actor, tx) {
    this.assertAuditReadAccess(actor);
    const { page, limit, offset } = normalizePagination2(pagination);
    const clauses = [];
    const params = [];
    if (filters.deletedBy) {
      params.push(filters.deletedBy.trim());
      clauses.push(`deleted_by = $${params.length}`);
    }
    if (filters.role) {
      params.push(filters.role);
      clauses.push(`role = $${params.length}`);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    try {
      const countRes = await this.query(
        tx,
        `SELECT COUNT(*)::int AS total FROM deleted_credential_audits ${where}`,
        params
      );
      const total = Number(countRes.rows[0]?.total ?? 0);
      const listParams = [...params, limit, offset];
      const listRes = await this.query(
        tx,
        `SELECT id, deleted_at, deleted_user_id, deleted_user_name, role, identifier, deleted_by, reason
         FROM deleted_credential_audits ${where}
         ORDER BY deleted_at DESC, id ASC
         LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
        listParams
      );
      return {
        items: listRes.rows.map((r) => ({
          id: String(r.id),
          deletedAt: toIso2(r.deleted_at),
          deletedUserName: String(r.deleted_user_name),
          role: r.role,
          identifier: String(r.identifier),
          deletedBy: String(r.deleted_by),
          reason: r.reason ?? null
        })),
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit))
      };
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
};

// server/postgres/school-notice.repository.ts
var NOTICE_COLUMNS = `
  id, title, content, category, target_audience,
  COALESCE(status, 'approved') AS status,
  COALESCE(priority, 'normal') AS priority,
  COALESCE(is_pinned, FALSE) AS is_pinned,
  class_id, division_id, subject_id, expires_at,
  attachment_name, attachment_url, reviewed_by, review_note,
  author_id, author_name, author_role, created_at, updated_at
`;
function assertNonEmpty2(val, field) {
  const s = typeof val === "string" ? val.trim() : "";
  if (!s) {
    throw new AppDatabaseError({
      code: "VALIDATION_ERROR",
      httpStatus: 400,
      message: `${field} is required and cannot be empty.`
    });
  }
  return s;
}
function normalizePagination3(pagination) {
  const page = Math.max(1, Math.floor(Number(pagination?.page ?? 1) || 1));
  const limit = Math.min(200, Math.max(1, Math.floor(Number(pagination?.limit ?? 50) || 50)));
  return { page, limit, offset: (page - 1) * limit };
}
function mapNoticeRow(row) {
  return {
    id: String(row.id),
    title: String(row.title),
    content: String(row.content),
    category: String(row.category),
    targetAudience: String(row.target_audience ?? "All"),
    status: row.status || "approved",
    priority: row.priority || "normal",
    isPinned: Boolean(row.is_pinned),
    classId: row.class_id ?? null,
    divisionId: row.division_id ?? null,
    subjectId: row.subject_id ?? null,
    expiresAt: row.expires_at instanceof Date ? row.expires_at.toISOString() : row.expires_at ?? null,
    attachmentName: row.attachment_name ?? null,
    attachmentUrl: row.attachment_url ?? null,
    reviewedBy: row.reviewed_by ?? null,
    reviewNote: row.review_note ?? null,
    authorId: row.author_id ?? null,
    authorName: String(row.author_name),
    authorRole: String(row.author_role),
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at ?? null
  };
}
function isNoticeVisibleToActor(actor, notice) {
  if (!actor) return true;
  if (actor.role === "superadmin") return true;
  const rawAud = String(notice.targetAudience || "All").trim().toLowerCase();
  if (!rawAud || rawAud === "all") return true;
  if (actor.role === "teacher") {
    if (notice.authorId && notice.authorId === actor.id) return true;
    return rawAud.includes("faculty") || rawAud.includes("teacher") || rawAud.includes("staff");
  }
  if (actor.role === "student") {
    return rawAud.includes("student");
  }
  if (actor.role === "parent") {
    return rawAud.includes("parent");
  }
  return false;
}
var PostgresSchoolNoticeRepository = class {
  constructor(pool3) {
    this.pool = pool3;
  }
  query(tx, sql, params) {
    return tx ? tx.query(sql, params) : this.pool.query(sql, params);
  }
  async runInTx(tx, fn) {
    if (tx) return fn(tx);
    return withTransaction(this.pool, fn);
  }
  async findById(noticeId, tx, actor) {
    const cleanId = assertNonEmpty2(noticeId, "Notice id");
    try {
      const res = await this.query(tx, `SELECT ${NOTICE_COLUMNS} FROM school_notices WHERE id = $1`, [cleanId]);
      if (res.rows.length === 0) return null;
      const notice = mapNoticeRow(res.rows[0]);
      if (!isNoticeVisibleToActor(actor, notice)) {
        throw new AppDatabaseError({
          code: "FORBIDDEN_ACCESS",
          httpStatus: 403,
          message: "Access denied: notice is not visible to your role."
        });
      }
      return notice;
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async listNotices(audience, tx, actor, pagination) {
    const { page, limit, offset } = normalizePagination3(pagination);
    const clauses = [];
    const params = [];
    if (actor && actor.role !== "superadmin") {
      if (actor.role === "teacher") {
        params.push(actor.id);
        clauses.push(
          `(LOWER(target_audience) = 'all' OR author_id = $${params.length} OR LOWER(target_audience) LIKE '%faculty%' OR LOWER(target_audience) LIKE '%teacher%' OR LOWER(target_audience) LIKE '%staff%')`
        );
      } else if (actor.role === "student") {
        clauses.push(`(LOWER(target_audience) = 'all' OR LOWER(target_audience) LIKE '%student%')`);
      } else if (actor.role === "parent") {
        clauses.push(`(LOWER(target_audience) = 'all' OR LOWER(target_audience) LIKE '%parent%')`);
      }
    }
    if (audience && audience.trim()) {
      params.push(`%${audience.trim().toLowerCase()}%`);
      clauses.push(`(LOWER(target_audience) = 'all' OR LOWER(target_audience) LIKE $${params.length})`);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    try {
      const countRes = await this.query(tx, `SELECT COUNT(*)::int AS total FROM school_notices ${where}`, params);
      const total = Number(countRes.rows[0]?.total ?? 0);
      const listParams = [...params, limit, offset];
      const listRes = await this.query(
        tx,
        `SELECT ${NOTICE_COLUMNS}
         FROM school_notices ${where}
         ORDER BY created_at DESC, id ASC
         LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
        listParams
      );
      return {
        items: listRes.rows.map(mapNoticeRow),
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit))
      };
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async createNotice(notice, tx, actor) {
    if (actor && actor.role !== "teacher" && actor.role !== "superadmin") {
      throw new AppDatabaseError({
        code: "FORBIDDEN_ACCESS",
        httpStatus: 403,
        message: "Only teachers and superadmin may publish notices."
      });
    }
    if (actor?.role === "teacher" && notice.authorId && notice.authorId !== actor.id) {
      throw new AppDatabaseError({
        code: "FORBIDDEN_OWNERSHIP",
        httpStatus: 403,
        message: "Cannot publish a notice under another author identifier."
      });
    }
    const id = assertNonEmpty2(notice.id, "Notice id");
    const title = assertNonEmpty2(notice.title, "Notice title");
    const content = assertNonEmpty2(notice.content, "Notice content");
    const category = assertNonEmpty2(notice.category || "General Announcement", "Notice category");
    const targetAudience = assertNonEmpty2(notice.targetAudience || "All", "Target audience");
    const authorName = assertNonEmpty2(notice.authorName, "Author name");
    const authorRole = assertNonEmpty2(notice.authorRole, "Author role");
    const authorId = actor?.role === "teacher" ? actor.id : notice.authorId ?? null;
    try {
      const res = await this.query(
        tx,
        `INSERT INTO school_notices (
           id, title, content, category, target_audience,
           status, priority, is_pinned, class_id, division_id, subject_id,
           expires_at, attachment_name, attachment_url, reviewed_by, review_note,
           author_id, author_name, author_role, created_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21)
         RETURNING ${NOTICE_COLUMNS}`,
        [
          id,
          title,
          content,
          category,
          targetAudience,
          notice.status || "approved",
          notice.priority || "normal",
          Boolean(notice.isPinned),
          notice.classId ?? null,
          notice.divisionId ?? null,
          notice.subjectId ?? null,
          notice.expiresAt ?? null,
          notice.attachmentName ?? null,
          notice.attachmentUrl ?? null,
          notice.reviewedBy ?? null,
          notice.reviewNote ?? null,
          authorId,
          authorName,
          authorRole,
          notice.createdAt || (/* @__PURE__ */ new Date()).toISOString(),
          notice.updatedAt ?? null
        ]
      );
      return mapNoticeRow(res.rows[0]);
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async updateNotice(noticeId, patch, tx) {
    const cleanId = assertNonEmpty2(noticeId, "Notice id");
    const sets = [];
    const params = [];
    const add = (col, val) => {
      params.push(val);
      sets.push(`${col} = $${params.length}`);
    };
    if (patch.title !== void 0) add("title", String(patch.title).trim());
    if (patch.content !== void 0) add("content", String(patch.content).trim());
    if (patch.category !== void 0) add("category", String(patch.category).trim());
    if (patch.targetAudience !== void 0) add("target_audience", String(patch.targetAudience).trim());
    if (patch.status !== void 0) add("status", patch.status);
    if (patch.priority !== void 0) add("priority", patch.priority);
    if (patch.isPinned !== void 0) add("is_pinned", Boolean(patch.isPinned));
    if (patch.classId !== void 0) add("class_id", patch.classId ?? null);
    if (patch.divisionId !== void 0) add("division_id", patch.divisionId ?? null);
    if (patch.subjectId !== void 0) add("subject_id", patch.subjectId ?? null);
    if (patch.expiresAt !== void 0) add("expires_at", patch.expiresAt ?? null);
    if (patch.attachmentName !== void 0) add("attachment_name", patch.attachmentName ?? null);
    if (patch.attachmentUrl !== void 0) add("attachment_url", patch.attachmentUrl ?? null);
    if (patch.reviewedBy !== void 0) add("reviewed_by", patch.reviewedBy ?? null);
    if (patch.reviewNote !== void 0) add("review_note", patch.reviewNote ?? null);
    add("updated_at", patch.updatedAt || (/* @__PURE__ */ new Date()).toISOString());
    params.push(cleanId);
    try {
      const res = await this.query(
        tx,
        `UPDATE school_notices SET ${sets.join(", ")} WHERE id = $${params.length} RETURNING ${NOTICE_COLUMNS}`,
        params
      );
      return res.rows.length > 0 ? mapNoticeRow(res.rows[0]) : null;
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async deleteNotice(noticeId, tx, actor) {
    const cleanId = assertNonEmpty2(noticeId, "Notice id");
    if (actor && actor.role !== "teacher" && actor.role !== "superadmin") {
      throw new AppDatabaseError({
        code: "FORBIDDEN_ACCESS",
        httpStatus: 403,
        message: "Only teachers and superadmin may delete notices."
      });
    }
    try {
      return await this.runInTx(tx, async (client) => {
        if (actor?.role === "teacher") {
          const curRes = await client.query(
            `SELECT ${NOTICE_COLUMNS} FROM school_notices WHERE id = $1 FOR UPDATE`,
            [cleanId]
          );
          if (curRes.rows.length === 0) return false;
          const cur = mapNoticeRow(curRes.rows[0]);
          if (cur.authorId !== actor.id) {
            throw new AppDatabaseError({
              code: "FORBIDDEN_OWNERSHIP",
              httpStatus: 403,
              message: "Unauthorized: teachers can only delete notices they authored."
            });
          }
        }
        const delRes = await client.query("DELETE FROM school_notices WHERE id = $1", [cleanId]);
        return (delRes.rowCount ?? 0) > 0;
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
};

// server/postgres/study-material.repository.ts
var MATERIAL_COLUMNS = `
  id, title, description, subject_id, class_id, division_id,
  teacher_id, type, url, file_name, file_size, created_at
`;
function assertNonEmpty3(val, field) {
  const s = typeof val === "string" ? val.trim() : "";
  if (!s) {
    throw new AppDatabaseError({
      code: "VALIDATION_ERROR",
      httpStatus: 400,
      message: `${field} is required and cannot be empty.`
    });
  }
  return s;
}
function normalizePagination4(pagination) {
  const page = Math.max(1, Math.floor(Number(pagination?.page ?? 1) || 1));
  const limit = Math.min(200, Math.max(1, Math.floor(Number(pagination?.limit ?? 50) || 50)));
  return { page, limit, offset: (page - 1) * limit };
}
function mapMaterialRow(row) {
  return {
    id: String(row.id),
    title: String(row.title),
    description: row.description ?? null,
    subjectId: String(row.subject_id),
    classId: String(row.class_id),
    divisionId: row.division_id ?? null,
    teacherId: row.teacher_id ?? null,
    type: row.type,
    url: String(row.url),
    fileName: row.file_name ?? null,
    fileSize: row.file_size ?? null,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at)
  };
}
var PostgresStudyMaterialRepository = class {
  constructor(pool3) {
    this.pool = pool3;
  }
  query(tx, sql, params) {
    return tx ? tx.query(sql, params) : this.pool.query(sql, params);
  }
  async runInTx(tx, fn) {
    if (tx) return fn(tx);
    return withTransaction(this.pool, fn);
  }
  async verifyTeacherClassAccess(client, teacherId, classId, subjectId) {
    const params = [teacherId, classId];
    let subjClause = "";
    if (subjectId) {
      params.push(subjectId);
      subjClause = "AND subject_id = $3";
    }
    const res = await client.query(
      `SELECT 1 FROM teacher_assignments WHERE teacher_id = $1 AND class_id = $2 ${subjClause} LIMIT 1`,
      params
    );
    if (res.rows.length === 0) {
      throw new AppDatabaseError({
        code: "FORBIDDEN_SCOPE",
        httpStatus: 403,
        message: `Teacher "${teacherId}" is not assigned to class "${classId}".`
      });
    }
  }
  async findById(materialId, tx) {
    const cleanId = assertNonEmpty3(materialId, "Material id");
    try {
      const res = await this.query(tx, `SELECT ${MATERIAL_COLUMNS} FROM study_materials WHERE id = $1`, [cleanId]);
      return res.rows[0] ? mapMaterialRow(res.rows[0]) : null;
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async listStudyMaterials(filters = {}, tx, actor, pagination) {
    const { page, limit, offset } = normalizePagination4(pagination);
    const clauses = [];
    const params = [];
    if (actor?.role === "teacher") {
      params.push(actor.id);
      clauses.push(
        `EXISTS (SELECT 1 FROM teacher_assignments ta WHERE ta.teacher_id = $${params.length} AND ta.class_id = study_materials.class_id)`
      );
    }
    if (filters.classId) {
      params.push(filters.classId.trim());
      clauses.push(`class_id = $${params.length}`);
    }
    if (filters.subjectId) {
      params.push(filters.subjectId.trim());
      clauses.push(`subject_id = $${params.length}`);
    }
    if (filters.divisionId) {
      const div = filters.divisionId.trim();
      if (div.toLowerCase() === "all") {
        clauses.push("division_id IS NULL");
      } else {
        params.push(div);
        clauses.push(`(division_id IS NULL OR division_id = $${params.length})`);
      }
    }
    if (filters.teacherId) {
      params.push(filters.teacherId.trim());
      clauses.push(`teacher_id = $${params.length}`);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    try {
      const countRes = await this.query(tx, `SELECT COUNT(*)::int AS total FROM study_materials ${where}`, params);
      const total = Number(countRes.rows[0]?.total ?? 0);
      const listParams = [...params, limit, offset];
      const listRes = await this.query(
        tx,
        `SELECT ${MATERIAL_COLUMNS}
         FROM study_materials ${where}
         ORDER BY created_at DESC, id ASC
         LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
        listParams
      );
      return {
        items: listRes.rows.map(mapMaterialRow),
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit))
      };
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async createStudyMaterial(material, tx, actor) {
    const id = assertNonEmpty3(material.id, "Material id");
    const title = assertNonEmpty3(material.title, "Material title");
    const subjectId = assertNonEmpty3(material.subjectId, "Subject id");
    const classId = assertNonEmpty3(material.classId, "Class id");
    const url = assertNonEmpty3(material.url, "Material URL");
    if (material.type !== "file" && material.type !== "link") {
      throw new AppDatabaseError({
        code: "VALIDATION_ERROR",
        httpStatus: 400,
        message: 'Study material type must be "file" or "link".'
      });
    }
    if (url.startsWith("data:")) {
      throw new AppDatabaseError({
        code: "VALIDATION_ERROR",
        httpStatus: 400,
        message: "Inline binary data URIs are not permitted; store file references only."
      });
    }
    if (actor?.role === "teacher" && material.teacherId && material.teacherId !== actor.id) {
      throw new AppDatabaseError({
        code: "FORBIDDEN_OWNERSHIP",
        httpStatus: 403,
        message: "Cannot create study material under another teacher identifier."
      });
    }
    const divisionId = material.divisionId && material.divisionId.trim() !== "" && material.divisionId.trim().toLowerCase() !== "all" ? material.divisionId.trim() : null;
    const effectiveTeacherId = actor?.role === "teacher" ? actor.id : material.teacherId ?? null;
    try {
      return await this.runInTx(tx, async (client) => {
        const clsRes = await client.query("SELECT id, archived FROM classes WHERE id = $1", [classId]);
        if (clsRes.rows.length === 0 || clsRes.rows[0].archived) {
          throw new AppDatabaseError({ code: "INVALID_REFERENCE", httpStatus: 400, message: `Invalid class "${classId}".` });
        }
        const subjRes = await client.query("SELECT id FROM subjects WHERE id = $1", [subjectId]);
        if (subjRes.rows.length === 0) {
          throw new AppDatabaseError({ code: "INVALID_REFERENCE", httpStatus: 400, message: `Invalid subject "${subjectId}".` });
        }
        if (divisionId) {
          const divRes = await client.query("SELECT id, class_id, archived FROM divisions WHERE id = $1", [divisionId]);
          if (divRes.rows.length === 0 || divRes.rows[0].archived || divRes.rows[0].class_id !== classId) {
            throw new AppDatabaseError({
              code: "INVALID_REFERENCE",
              httpStatus: 400,
              message: `Invalid division "${divisionId}" for class "${classId}".`
            });
          }
        }
        if (actor?.role === "teacher") {
          await this.verifyTeacherClassAccess(client, actor.id, classId, subjectId);
        }
        const res = await client.query(
          `INSERT INTO study_materials (
             id, title, description, subject_id, class_id, division_id,
             teacher_id, type, url, file_name, file_size, created_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
           RETURNING ${MATERIAL_COLUMNS}`,
          [
            id,
            title,
            material.description ?? null,
            subjectId,
            classId,
            divisionId,
            effectiveTeacherId,
            material.type,
            url,
            material.fileName ?? null,
            material.fileSize ?? null,
            material.createdAt || (/* @__PURE__ */ new Date()).toISOString()
          ]
        );
        return mapMaterialRow(res.rows[0]);
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async deleteStudyMaterial(materialId, tx, actor) {
    const cleanId = assertNonEmpty3(materialId, "Material id");
    try {
      return await this.runInTx(tx, async (client) => {
        if (actor?.role === "teacher") {
          const curRes = await client.query(
            `SELECT ${MATERIAL_COLUMNS} FROM study_materials WHERE id = $1 FOR UPDATE`,
            [cleanId]
          );
          if (curRes.rows.length === 0) return false;
          const cur = mapMaterialRow(curRes.rows[0]);
          if (cur.teacherId !== actor.id) {
            throw new AppDatabaseError({
              code: "FORBIDDEN_OWNERSHIP",
              httpStatus: 403,
              message: "You can only delete your own study materials."
            });
          }
          await this.verifyTeacherClassAccess(client, actor.id, cur.classId);
        }
        const delRes = await client.query("DELETE FROM study_materials WHERE id = $1", [cleanId]);
        return (delRes.rowCount ?? 0) > 0;
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
};

// server/postgres/support-ticket.repository.ts
var TICKET_COLUMNS = `
  id, parent_id, student_id, recipient_id, subject, category,
  message, status, priority, created_at, updated_at
`;
var REPLY_COLUMNS = `
  id, ticket_id, sender_id, sender_name, sender_role, message, created_at
`;
var VALID_TICKET_STATUSES = ["Open", "In Progress", "Resolved"];
function assertNonEmpty4(val, field) {
  const s = typeof val === "string" ? val.trim() : "";
  if (!s) {
    throw new AppDatabaseError({
      code: "VALIDATION_ERROR",
      httpStatus: 400,
      message: `${field} is required and cannot be empty.`
    });
  }
  return s;
}
function normalizePagination5(pagination) {
  const page = Math.max(1, Math.floor(Number(pagination?.page ?? 1) || 1));
  const limit = Math.min(200, Math.max(1, Math.floor(Number(pagination?.limit ?? 50) || 50)));
  return { page, limit, offset: (page - 1) * limit };
}
function toIso3(val) {
  return val instanceof Date ? val.toISOString() : String(val);
}
function mapTicketRow(row) {
  return {
    id: String(row.id),
    parentId: String(row.parent_id),
    studentId: String(row.student_id),
    recipientId: row.recipient_id ?? null,
    subject: String(row.subject),
    category: String(row.category),
    message: String(row.message),
    status: row.status,
    priority: String(row.priority ?? "medium"),
    createdAt: toIso3(row.created_at),
    updatedAt: toIso3(row.updated_at)
  };
}
var PostgresSupportTicketRepository = class {
  constructor(pool3) {
    this.pool = pool3;
  }
  query(tx, sql, params) {
    return tx ? tx.query(sql, params) : this.pool.query(sql, params);
  }
  async runInTx(tx, fn) {
    if (tx) return fn(tx);
    return withTransaction(this.pool, fn);
  }
  enforceTicketAccess(actor, ticket) {
    if (!actor) return;
    if (actor.role === "superadmin") return;
    if (actor.role === "parent" && ticket.parentId === actor.id) return;
    if (actor.role === "teacher" && ticket.recipientId === actor.id) return;
    throw new AppDatabaseError({
      code: "FORBIDDEN_ACCESS",
      httpStatus: 403,
      message: "Not authorized to access or modify this support ticket."
    });
  }
  async findById(ticketId, tx, actor) {
    const cleanId = assertNonEmpty4(ticketId, "Ticket id");
    try {
      const res = await this.query(tx, `SELECT ${TICKET_COLUMNS} FROM support_tickets WHERE id = $1`, [cleanId]);
      if (res.rows.length === 0) return null;
      const ticket = mapTicketRow(res.rows[0]);
      this.enforceTicketAccess(actor, ticket);
      return ticket;
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async listSupportTickets(filters = {}, tx, actor, pagination) {
    const { page, limit, offset } = normalizePagination5(pagination);
    const clauses = [];
    const params = [];
    if (actor) {
      if (actor.role === "student") {
        throw new AppDatabaseError({
          code: "FORBIDDEN_ACCESS",
          httpStatus: 403,
          message: "Students are not authorized to view support tickets."
        });
      }
      if (actor.role === "parent") {
        params.push(actor.id);
        clauses.push(`parent_id = $${params.length}`);
      } else if (actor.role === "teacher") {
        params.push(actor.id);
        clauses.push(`recipient_id = $${params.length}`);
      }
    }
    if (filters.parentId && actor?.role !== "parent") {
      params.push(filters.parentId.trim());
      clauses.push(`parent_id = $${params.length}`);
    }
    if (filters.recipientId && actor?.role !== "teacher") {
      params.push(filters.recipientId.trim());
      clauses.push(`recipient_id = $${params.length}`);
    }
    if (filters.status) {
      if (!VALID_TICKET_STATUSES.includes(filters.status)) {
        throw new AppDatabaseError({
          code: "VALIDATION_ERROR",
          httpStatus: 400,
          message: "Invalid ticket status."
        });
      }
      params.push(filters.status);
      clauses.push(`status = $${params.length}`);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    try {
      const countRes = await this.query(tx, `SELECT COUNT(*)::int AS total FROM support_tickets ${where}`, params);
      const total = Number(countRes.rows[0]?.total ?? 0);
      const listParams = [...params, limit, offset];
      const listRes = await this.query(
        tx,
        `SELECT ${TICKET_COLUMNS}
         FROM support_tickets ${where}
         ORDER BY created_at DESC, id ASC
         LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
        listParams
      );
      return {
        items: listRes.rows.map(mapTicketRow),
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit))
      };
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async createSupportTicket(ticket, tx, actor) {
    const id = assertNonEmpty4(ticket.id, "Ticket id");
    const parentId = actor?.role === "parent" ? actor.id : assertNonEmpty4(ticket.parentId, "Parent id");
    const studentId = assertNonEmpty4(ticket.studentId, "Student id");
    const recipientId = assertNonEmpty4(ticket.recipientId, "Recipient teacher id");
    const subject = assertNonEmpty4(ticket.subject, "Ticket subject");
    const message = assertNonEmpty4(ticket.message, "Ticket message");
    if (actor?.role === "parent" && ticket.parentId && ticket.parentId !== actor.id) {
      throw new AppDatabaseError({
        code: "FORBIDDEN_OWNERSHIP",
        httpStatus: 403,
        message: "Cannot open a ticket under another parent identifier."
      });
    }
    try {
      return await this.runInTx(tx, async (client) => {
        const pcRes = await client.query(
          "SELECT 1 FROM parent_children WHERE parent_id = $1 AND student_id = $2 LIMIT 1",
          [parentId, studentId]
        );
        if (pcRes.rows.length === 0) {
          throw new AppDatabaseError({
            code: "FORBIDDEN_SCOPE",
            httpStatus: 403,
            message: "Parent may only open tickets for linked children."
          });
        }
        const recRes = await client.query("SELECT id, role FROM users WHERE id = $1", [recipientId]);
        if (recRes.rows.length === 0 || recRes.rows[0].role !== "teacher") {
          throw new AppDatabaseError({
            code: "INVALID_REFERENCE",
            httpStatus: 400,
            message: "Ticket recipient must be a valid teacher."
          });
        }
        const dupRes = await client.query(
          `SELECT id FROM support_tickets
           WHERE parent_id = $1 AND student_id = $2
             AND LOWER(TRIM(subject)) = LOWER($3)
             AND LOWER(TRIM(message)) = LOWER($4)
             AND status = 'Open'
           LIMIT 1`,
          [parentId, studentId, subject, message]
        );
        if (dupRes.rows.length > 0) {
          throw new AppDatabaseError({
            code: "DUPLICATE_OPEN_TICKET",
            httpStatus: 409,
            message: "An identical open support ticket already exists."
          });
        }
        const res = await client.query(
          `INSERT INTO support_tickets (
             id, parent_id, student_id, recipient_id, subject, category,
             message, status, priority, created_at, updated_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'Open', $8, $9, $10)
           RETURNING ${TICKET_COLUMNS}`,
          [
            id,
            parentId,
            studentId,
            recipientId,
            subject,
            ticket.category || "Subject Academic Query",
            message,
            ticket.priority || "medium",
            ticket.createdAt || (/* @__PURE__ */ new Date()).toISOString(),
            ticket.updatedAt || ticket.createdAt || (/* @__PURE__ */ new Date()).toISOString()
          ]
        );
        return mapTicketRow(res.rows[0]);
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async addTicketReply(ticketId, reply, tx, actor) {
    const cleanTicketId = assertNonEmpty4(ticketId, "Ticket id");
    const replyId = assertNonEmpty4(reply?.id, "Reply id");
    const senderName = assertNonEmpty4(reply?.senderName, "Sender name");
    const senderRole = assertNonEmpty4(reply?.senderRole, "Sender role");
    const message = assertNonEmpty4(reply?.message, "Reply message");
    try {
      await this.runInTx(tx, async (client) => {
        const tRes = await client.query(
          `SELECT ${TICKET_COLUMNS} FROM support_tickets WHERE id = $1 FOR UPDATE`,
          [cleanTicketId]
        );
        if (tRes.rows.length === 0) {
          throw new AppDatabaseError({ code: "NOT_FOUND", httpStatus: 404, message: `Ticket "${cleanTicketId}" not found.` });
        }
        const ticket = mapTicketRow(tRes.rows[0]);
        this.enforceTicketAccess(actor, ticket);
        await client.query(
          `INSERT INTO ticket_replies (id, ticket_id, sender_id, sender_name, sender_role, message, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [
            replyId,
            cleanTicketId,
            actor?.id ?? reply.senderId ?? null,
            senderName,
            senderRole,
            message,
            reply.createdAt || (/* @__PURE__ */ new Date()).toISOString()
          ]
        );
        const nextStatus = (senderRole === "teacher" || senderRole === "superadmin") && ticket.status === "Open" ? "In Progress" : ticket.status;
        await client.query(
          `UPDATE support_tickets SET status = $1, updated_at = NOW() WHERE id = $2`,
          [nextStatus, cleanTicketId]
        );
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async listTicketReplies(ticketId, tx, actor) {
    const cleanTicketId = assertNonEmpty4(ticketId, "Ticket id");
    try {
      const ticket = await this.findById(cleanTicketId, tx, actor);
      if (!ticket) {
        throw new AppDatabaseError({ code: "NOT_FOUND", httpStatus: 404, message: `Ticket "${cleanTicketId}" not found.` });
      }
      const res = await this.query(
        tx,
        `SELECT ${REPLY_COLUMNS} FROM ticket_replies WHERE ticket_id = $1 ORDER BY created_at ASC, id ASC`,
        [cleanTicketId]
      );
      return res.rows.map((r) => ({
        id: String(r.id),
        ticketId: String(r.ticket_id),
        senderId: r.sender_id ?? null,
        senderName: String(r.sender_name),
        senderRole: String(r.sender_role),
        message: String(r.message),
        createdAt: toIso3(r.created_at)
      }));
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async updateTicketStatus(ticketId, status, tx, actor) {
    const cleanId = assertNonEmpty4(ticketId, "Ticket id");
    if (!VALID_TICKET_STATUSES.includes(status)) {
      throw new AppDatabaseError({
        code: "VALIDATION_ERROR",
        httpStatus: 400,
        message: "Invalid ticket status. Must be Open, In Progress, or Resolved."
      });
    }
    try {
      return await this.runInTx(tx, async (client) => {
        const curRes = await client.query(
          `SELECT ${TICKET_COLUMNS} FROM support_tickets WHERE id = $1 FOR UPDATE`,
          [cleanId]
        );
        if (curRes.rows.length === 0) return null;
        const ticket = mapTicketRow(curRes.rows[0]);
        if (actor && actor.role !== "superadmin") {
          if (actor.role !== "teacher" || ticket.recipientId !== actor.id) {
            throw new AppDatabaseError({
              code: "FORBIDDEN_ACCESS",
              httpStatus: 403,
              message: "Only the assigned teacher or superadmin can update ticket status."
            });
          }
        }
        const updRes = await client.query(
          `UPDATE support_tickets SET status = $1, updated_at = NOW() WHERE id = $2 RETURNING ${TICKET_COLUMNS}`,
          [status, cleanId]
        );
        return mapTicketRow(updRes.rows[0]);
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async deleteSupportTicket(ticketId, tx, actor) {
    const cleanId = assertNonEmpty4(ticketId, "Ticket id");
    try {
      return await this.runInTx(tx, async (client) => {
        const curRes = await client.query(
          `SELECT ${TICKET_COLUMNS} FROM support_tickets WHERE id = $1 FOR UPDATE`,
          [cleanId]
        );
        if (curRes.rows.length === 0) return false;
        const ticket = mapTicketRow(curRes.rows[0]);
        if (actor && actor.role !== "superadmin") {
          if (actor.role !== "parent" || ticket.parentId !== actor.id) {
            throw new AppDatabaseError({
              code: "FORBIDDEN_ACCESS",
              httpStatus: 403,
              message: "Not authorized to delete this support ticket."
            });
          }
        }
        const delRes = await client.query(`DELETE FROM support_tickets WHERE id = $1`, [cleanId]);
        return (delRes.rowCount ?? 0) > 0;
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
};

// server/postgres/communication.repository.ts
var PostgresCommunicationRepository = class {
  constructor(pool3) {
    this.notices = new PostgresSchoolNoticeRepository(pool3);
    this.studyMaterials = new PostgresStudyMaterialRepository(pool3);
    this.supportTickets = new PostgresSupportTicketRepository(pool3);
  }
  async listNotices(audience, tx) {
    const res = await this.notices.listNotices(audience, tx);
    return res.items;
  }
  async createNotice(notice, tx) {
    const created = await this.notices.createNotice(notice, tx);
    return created;
  }
  async listStudyMaterials(filters, tx, actor) {
    const res = await this.studyMaterials.listStudyMaterials(filters, tx, actor);
    return res.items;
  }
  async createStudyMaterial(material, tx, actor) {
    return this.studyMaterials.createStudyMaterial(material, tx, actor);
  }
  async deleteStudyMaterial(materialId, tx, actor) {
    return this.studyMaterials.deleteStudyMaterial(materialId, tx, actor);
  }
  async listSupportTickets(filters, tx, actor) {
    const res = await this.supportTickets.listSupportTickets(filters, tx, actor);
    return res.items;
  }
  async createSupportTicket(ticket, tx, actor) {
    return this.supportTickets.createSupportTicket(ticket, tx, actor);
  }
  async addTicketReply(ticketId, reply, tx, actor) {
    return this.supportTickets.addTicketReply(ticketId, reply, tx, actor);
  }
};

// server/postgres/exam.repository.ts
var EXAM_COLUMNS = `
  id, title, description, subject_id, class_id, division_id, is_all_divisions,
  teacher_id, status, start_time, end_time, duration_minutes, passing_score,
  total_marks, created_at, updated_at
`;
var EXAM_QUESTION_COLUMNS = `
  id, exam_id, position, text, type, options, correct_answer,
  tolerance, explanation, points, image_url
`;
var VALID_STATUSES = ["draft", "published", "completed", "cancelled"];
function assertNonEmpty5(val, field) {
  const s = typeof val === "string" ? val.trim() : "";
  if (!s) {
    throw new AppDatabaseError({
      code: "VALIDATION_ERROR",
      httpStatus: 400,
      message: `${field} is required and cannot be empty.`
    });
  }
  return s;
}
function normalizePagination6(pagination) {
  const page = Math.max(1, Math.floor(Number(pagination?.page ?? 1) || 1));
  const limit = Math.min(5e3, Math.max(1, Math.floor(Number(pagination?.limit ?? 50) || 50)));
  return { page, limit, offset: (page - 1) * limit };
}
function parseIsoTimestamp(val, field) {
  const raw = typeof val === "string" ? val.trim() : "";
  const d = new Date(raw);
  if (!raw || Number.isNaN(d.getTime())) {
    throw new AppDatabaseError({
      code: "VALIDATION_ERROR",
      httpStatus: 400,
      message: `${field} must be a valid ISO timestamp.`
    });
  }
  return d.toISOString();
}
function mapExamQuestionRow(row) {
  const canonicalType = normalizeQuestionType(row.type, null);
  if (!canonicalType) {
    throw new AppDatabaseError({
      code: "CORRUPT_DATA",
      httpStatus: 500,
      message: `Stored exam question type "${String(row.type)}" is unsupported.`
    });
  }
  if (!Array.isArray(row.options)) {
    throw new AppDatabaseError({
      code: "CORRUPT_JSONB_DATA",
      httpStatus: 500,
      message: "Stored exam question options JSONB is malformed."
    });
  }
  return {
    id: String(row.id),
    examId: String(row.exam_id),
    position: Number(row.position),
    text: String(row.text),
    type: canonicalType,
    options: row.options.map((o) => ({ id: String(o.id), text: String(o.text) })),
    correctAnswer: row.correct_answer ?? null,
    tolerance: row.tolerance === null || row.tolerance === void 0 ? null : Number(row.tolerance),
    explanation: row.explanation ?? null,
    points: Number(row.points),
    imageUrl: row.image_url ?? null
  };
}
function mapExamRow(row, questions) {
  const isAll = Boolean(row.is_all_divisions);
  return {
    id: String(row.id),
    title: String(row.title),
    description: String(row.description ?? ""),
    subjectId: String(row.subject_id),
    classId: String(row.class_id),
    divisionId: isAll ? null : row.division_id ?? null,
    isAllDivisions: isAll,
    teacherId: row.teacher_id ?? null,
    status: row.status,
    startTime: row.start_time instanceof Date ? row.start_time.toISOString() : String(row.start_time),
    endTime: row.end_time instanceof Date ? row.end_time.toISOString() : String(row.end_time),
    durationMinutes: Number(row.duration_minutes),
    passingScore: Number(row.passing_score),
    totalMarks: Number(row.total_marks),
    questions,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    updatedAt: row.updated_at ? row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at) : null
  };
}
var PostgresExamRepository = class {
  constructor(pool3) {
    this.pool = pool3;
  }
  query(tx, sql, params) {
    return tx ? tx.query(sql, params) : this.pool.query(sql, params);
  }
  async runInTx(tx, fn) {
    if (tx) return fn(tx);
    return withTransaction(this.pool, fn);
  }
  async validateAcademicReferences(client, classId, subjectId, divisionId, isAllDivisions) {
    const clsRes = await client.query("SELECT id, archived FROM classes WHERE id = $1", [classId]);
    if (clsRes.rows.length === 0 || clsRes.rows[0].archived) {
      throw new AppDatabaseError({
        code: "INVALID_REFERENCE",
        httpStatus: 400,
        message: `Invalid or archived class "${classId}".`
      });
    }
    const subjRes = await client.query("SELECT id FROM subjects WHERE id = $1", [subjectId]);
    if (subjRes.rows.length === 0) {
      throw new AppDatabaseError({
        code: "INVALID_REFERENCE",
        httpStatus: 400,
        message: `Invalid or nonexistent subject "${subjectId}".`
      });
    }
    const csRes = await client.query("SELECT subject_id FROM class_subjects WHERE class_id = $1", [classId]);
    if (csRes.rows.length > 0 && !csRes.rows.some((r) => r.subject_id === subjectId)) {
      throw new AppDatabaseError({
        code: "INVALID_REFERENCE",
        httpStatus: 400,
        message: `Subject "${subjectId}" is not offered for class "${classId}".`
      });
    }
    if (!isAllDivisions) {
      if (!divisionId) {
        throw new AppDatabaseError({
          code: "VALIDATION_ERROR",
          httpStatus: 400,
          message: "divisionId is required when isAllDivisions is false."
        });
      }
      const divRes = await client.query(
        "SELECT id, class_id, archived FROM divisions WHERE id = $1",
        [divisionId]
      );
      if (divRes.rows.length === 0 || divRes.rows[0].archived || divRes.rows[0].class_id !== classId) {
        throw new AppDatabaseError({
          code: "INVALID_REFERENCE",
          httpStatus: 400,
          message: `Invalid division "${divisionId}" for class "${classId}".`
        });
      }
    }
  }
  async verifyTeacherScope(client, teacherId, classId, subjectId, divisionId) {
    const params = [teacherId, classId, subjectId];
    let divClause = "";
    if (divisionId !== null) {
      params.push(divisionId);
      divClause = `AND (division_id IS NULL OR division_id = $4)`;
    }
    const res = await client.query(
      `SELECT 1 FROM teacher_assignments
       WHERE teacher_id = $1 AND class_id = $2 AND subject_id = $3 ${divClause}
       LIMIT 1`,
      params
    );
    if (res.rows.length === 0) {
      throw new AppDatabaseError({
        code: "FORBIDDEN_SCOPE",
        httpStatus: 403,
        message: `Teacher "${teacherId}" is not assigned to class "${classId}" / subject "${subjectId}".`
      });
    }
  }
  prepareNormalizedExam(raw, actor, options = { validateQuestions: true }) {
    const id = assertNonEmpty5(raw.id, "Exam id");
    const title = assertNonEmpty5(raw.title, "Exam title");
    const classId = assertNonEmpty5(raw.classId, "Class id");
    const subjectId = assertNonEmpty5(raw.subjectId, "Subject id");
    if (actor?.role === "teacher" && raw.teacherId !== void 0 && raw.teacherId !== null && raw.teacherId !== actor.id) {
      throw new AppDatabaseError({
        code: "FORBIDDEN_OWNERSHIP",
        httpStatus: 403,
        message: "Cannot create or assign an exam under another teacher identifier."
      });
    }
    const rawDiv = raw.divisionId;
    const isAllDivisions = Boolean(raw.isAllDivisions) || rawDiv === null || rawDiv === void 0 || String(rawDiv).trim() === "" || String(rawDiv).trim().toLowerCase() === "all";
    const divisionId = isAllDivisions ? null : String(rawDiv).trim();
    if (!VALID_STATUSES.includes(raw.status)) {
      throw new AppDatabaseError({
        code: "VALIDATION_ERROR",
        httpStatus: 400,
        message: "Invalid exam status. Must be draft, published, completed, or cancelled."
      });
    }
    if (raw.durationMinutes === null || raw.durationMinutes === void 0 || typeof raw.durationMinutes === "boolean" || !Number.isFinite(Number(raw.durationMinutes)) || !Number.isInteger(Number(raw.durationMinutes)) || Number(raw.durationMinutes) <= 0) {
      throw new AppDatabaseError({
        code: "VALIDATION_ERROR",
        httpStatus: 400,
        message: "durationMinutes must be a positive integer greater than 0."
      });
    }
    const durationMinutes = Number(raw.durationMinutes);
    if (raw.passingScore === null || raw.passingScore === void 0 || typeof raw.passingScore === "boolean" || !Number.isFinite(Number(raw.passingScore)) || Number(raw.passingScore) < 0 || Number(raw.passingScore) > 100) {
      throw new AppDatabaseError({
        code: "VALIDATION_ERROR",
        httpStatus: 400,
        message: "passingScore must be a number between 0 and 100."
      });
    }
    const passingScore = Math.round(Number(raw.passingScore) * 100) / 100;
    const startTime = parseIsoTimestamp(raw.startTime, "startTime");
    const endTime = parseIsoTimestamp(raw.endTime, "endTime");
    if (new Date(startTime).getTime() >= new Date(endTime).getTime()) {
      throw new AppDatabaseError({
        code: "VALIDATION_ERROR",
        httpStatus: 400,
        message: "startTime must be strictly earlier than endTime."
      });
    }
    let normalizedQuestions = [];
    let totalMarks = options.fallbackTotalMarks ?? 0;
    if (options.validateQuestions) {
      if (!Array.isArray(raw.questions)) {
        throw new AppDatabaseError({
          code: "VALIDATION_ERROR",
          httpStatus: 400,
          message: "questions must be an array."
        });
      }
      const seenIds = /* @__PURE__ */ new Set();
      normalizedQuestions = raw.questions.map((item, idx) => {
        const qId = assertNonEmpty5(item?.id, `Question[${idx}].id`);
        if (seenIds.has(qId)) {
          throw new AppDatabaseError({
            code: "DUPLICATE_EXAM_QUESTION",
            httpStatus: 409,
            message: `Duplicate question id "${qId}" within exam "${id}".`
          });
        }
        seenIds.add(qId);
        const canonicalType = normalizeQuestionType(item?.type, null);
        if (!canonicalType) {
          throw new AppDatabaseError({
            code: "VALIDATION_ERROR",
            httpStatus: 400,
            message: `Unsupported question type "${String(item?.type)}" at index ${idx}.`
          });
        }
        const validatedQ = validateAndNormalizeQuestionInput(
          {
            text: item?.text,
            type: canonicalType,
            options: item?.options,
            correctAnswer: item?.correctAnswer,
            explanation: item?.explanation ?? "",
            points: item?.points,
            tolerance: item?.tolerance,
            imageUrl: item?.imageUrl ?? ""
          },
          { defaultPoints: 10 }
        );
        if (!("question" in validatedQ)) {
          throw new AppDatabaseError({
            code: "VALIDATION_ERROR",
            httpStatus: 400,
            message: `Question[${idx}]: ${validatedQ.error}`
          });
        }
        const q = validatedQ.question;
        const pos = item.position !== void 0 && item.position !== null ? Number(item.position) : idx;
        if (!Number.isInteger(pos) || pos < 0) {
          throw new AppDatabaseError({
            code: "VALIDATION_ERROR",
            httpStatus: 400,
            message: `Question[${idx}].position must be a non-negative integer.`
          });
        }
        return {
          id: qId,
          examId: id,
          position: pos,
          text: q.text,
          type: canonicalType,
          options: q.options,
          correctAnswer: canonicalType === "subjective" && !q.correctAnswer ? null : q.correctAnswer,
          tolerance: canonicalType === "numerical" ? q.tolerance : null,
          explanation: q.explanation ? String(q.explanation) : null,
          points: q.points,
          imageUrl: q.imageUrl ? String(q.imageUrl) : null
        };
      });
      totalMarks = Math.round(normalizedQuestions.reduce((sum, q) => sum + q.points, 0) * 100) / 100;
    }
    const teacherId = actor?.role === "teacher" ? actor.id : raw.teacherId ?? null;
    return {
      id,
      title,
      description: typeof raw.description === "string" ? raw.description : "",
      subjectId,
      classId,
      divisionId,
      isAllDivisions,
      teacherId,
      status: raw.status,
      startTime,
      endTime,
      durationMinutes,
      passingScore,
      totalMarks,
      questions: normalizedQuestions,
      createdAt: raw.createdAt || (/* @__PURE__ */ new Date()).toISOString(),
      updatedAt: raw.updatedAt ?? null
    };
  }
  async fetchQuestionsForExams(clientOrPool, examIds) {
    const map = /* @__PURE__ */ new Map();
    if (examIds.length === 0) return map;
    const res = await this.query(
      clientOrPool,
      `SELECT ${EXAM_QUESTION_COLUMNS}
       FROM exam_questions
       WHERE exam_id = ANY($1::text[])
       ORDER BY exam_id ASC, position ASC, id ASC`,
      [examIds]
    );
    for (const row of res.rows) {
      const mapped = mapExamQuestionRow(row);
      const list = map.get(mapped.examId) ?? [];
      list.push(mapped);
      map.set(mapped.examId, list);
    }
    return map;
  }
  async insertExamQuestions(client, examId, questions) {
    const inserted = [];
    for (const q of questions) {
      const correctAnswerParam = q.correctAnswer === null || q.correctAnswer === void 0 ? null : JSON.stringify(q.correctAnswer);
      const res = await client.query(
        `INSERT INTO exam_questions (
           id, exam_id, position, text, type, options, correct_answer,
           tolerance, explanation, points, image_url
         ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9, $10, $11)
         RETURNING ${EXAM_QUESTION_COLUMNS}`,
        [
          q.id,
          examId,
          q.position,
          q.text,
          q.type,
          JSON.stringify(q.options),
          correctAnswerParam,
          q.tolerance ?? null,
          q.explanation ?? null,
          q.points,
          q.imageUrl ?? null
        ]
      );
      inserted.push(mapExamQuestionRow(res.rows[0]));
    }
    return inserted.sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));
  }
  async listExams(filters = {}, pagination, tx) {
    const { page, limit, offset } = normalizePagination6(pagination);
    const clauses = [];
    const params = [];
    if (filters.classId) {
      params.push(filters.classId.trim());
      clauses.push(`class_id = $${params.length}`);
    }
    if (filters.divisionId) {
      const cleanDiv = filters.divisionId.trim();
      if (cleanDiv.toLowerCase() === "all") {
        clauses.push("is_all_divisions = TRUE");
      } else {
        params.push(cleanDiv);
        clauses.push(`(is_all_divisions = TRUE OR division_id = $${params.length})`);
      }
    }
    if (filters.subjectId) {
      params.push(filters.subjectId.trim());
      clauses.push(`subject_id = $${params.length}`);
    }
    if (filters.status) {
      if (!VALID_STATUSES.includes(filters.status)) {
        throw new AppDatabaseError({
          code: "VALIDATION_ERROR",
          httpStatus: 400,
          message: `Invalid exam status filter "${String(filters.status)}".`
        });
      }
      params.push(filters.status);
      clauses.push(`status = $${params.length}`);
    }
    if (filters.teacherId) {
      params.push(filters.teacherId.trim());
      clauses.push(`teacher_id = $${params.length}`);
    }
    if (filters.scheduledAfter) {
      const iso = parseIsoTimestamp(filters.scheduledAfter, "scheduledAfter");
      params.push(iso);
      clauses.push(`start_time >= $${params.length}`);
    }
    if (filters.scheduledBefore) {
      const iso = parseIsoTimestamp(filters.scheduledBefore, "scheduledBefore");
      params.push(iso);
      clauses.push(`end_time <= $${params.length}`);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    try {
      const countRes = await this.query(tx, `SELECT COUNT(*)::int AS total FROM exams ${where}`, params);
      const total = Number(countRes.rows[0]?.total ?? 0);
      const listParams = [...params, limit, offset];
      const listRes = await this.query(
        tx,
        `SELECT ${EXAM_COLUMNS}
         FROM exams ${where}
         ORDER BY created_at DESC, id ASC
         LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
        listParams
      );
      const examIds = listRes.rows.map((r) => String(r.id));
      const questionsByExam = await this.fetchQuestionsForExams(tx, examIds);
      return {
        items: listRes.rows.map((r) => mapExamRow(r, questionsByExam.get(String(r.id)) ?? [])),
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit))
      };
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async findById(examId, tx) {
    const cleanId = assertNonEmpty5(examId, "Exam id");
    try {
      const res = await this.query(tx, `SELECT ${EXAM_COLUMNS} FROM exams WHERE id = $1`, [cleanId]);
      if (res.rows.length === 0) return null;
      const questionsMap = await this.fetchQuestionsForExams(tx, [cleanId]);
      return mapExamRow(res.rows[0], questionsMap.get(cleanId) ?? []);
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async createExamWithQuestions(exam, tx, actor) {
    const normalized = this.prepareNormalizedExam(exam, actor, { validateQuestions: true });
    try {
      return await this.runInTx(tx, async (client) => {
        await this.validateAcademicReferences(
          client,
          normalized.classId,
          normalized.subjectId,
          normalized.divisionId,
          normalized.isAllDivisions
        );
        if (actor?.role === "teacher") {
          await this.verifyTeacherScope(
            client,
            actor.id,
            normalized.classId,
            normalized.subjectId,
            normalized.divisionId
          );
        }
        const examRes = await client.query(
          `INSERT INTO exams (
             id, title, description, subject_id, class_id, division_id, is_all_divisions,
             teacher_id, status, start_time, end_time, duration_minutes, passing_score,
             total_marks, created_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
           RETURNING ${EXAM_COLUMNS}`,
          [
            normalized.id,
            normalized.title,
            normalized.description,
            normalized.subjectId,
            normalized.classId,
            normalized.divisionId,
            normalized.isAllDivisions,
            normalized.teacherId ?? null,
            normalized.status,
            normalized.startTime,
            normalized.endTime,
            normalized.durationMinutes,
            normalized.passingScore,
            normalized.totalMarks,
            normalized.createdAt
          ]
        );
        const insertedQuestions = await this.insertExamQuestions(
          client,
          normalized.id,
          normalized.questions
        );
        return mapExamRow(examRes.rows[0], insertedQuestions);
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async updateExamWithQuestions(examId, exam, replaceQuestions, tx, actor) {
    const cleanId = assertNonEmpty5(examId, "Exam id");
    try {
      return await this.runInTx(tx, async (client) => {
        const curRes = await client.query(`SELECT ${EXAM_COLUMNS} FROM exams WHERE id = $1 FOR UPDATE`, [cleanId]);
        if (curRes.rows.length === 0) return null;
        const curRow = curRes.rows[0];
        if (exam.id !== void 0 && exam.id !== curRow.id || exam.teacherId !== void 0 && exam.teacherId !== curRow.teacher_id || exam.createdAt !== void 0 && exam.createdAt !== (curRow.created_at instanceof Date ? curRow.created_at.toISOString() : String(curRow.created_at))) {
          throw new AppDatabaseError({
            code: "FORBIDDEN_FIELD_UPDATE",
            httpStatus: 403,
            message: "Exam identifier, teacherId, and createdAt are immutable."
          });
        }
        if (actor?.role === "teacher") {
          if (curRow.teacher_id !== actor.id) {
            throw new AppDatabaseError({
              code: "FORBIDDEN_OWNERSHIP",
              httpStatus: 403,
              message: "You can only modify exams authored by you."
            });
          }
          await this.verifyTeacherScope(
            client,
            actor.id,
            String(curRow.class_id),
            String(curRow.subject_id),
            curRow.is_all_divisions ? null : curRow.division_id ?? null
          );
        }
        const normalized = this.prepareNormalizedExam(
          {
            ...exam,
            id: cleanId,
            teacherId: curRow.teacher_id ?? null,
            createdAt: curRow.created_at instanceof Date ? curRow.created_at.toISOString() : String(curRow.created_at)
          },
          actor,
          {
            validateQuestions: replaceQuestions,
            fallbackTotalMarks: Number(curRow.total_marks)
          }
        );
        await this.validateAcademicReferences(
          client,
          normalized.classId,
          normalized.subjectId,
          normalized.divisionId,
          normalized.isAllDivisions
        );
        if (actor?.role === "teacher") {
          await this.verifyTeacherScope(
            client,
            actor.id,
            normalized.classId,
            normalized.subjectId,
            normalized.divisionId
          );
        }
        const updRes = await client.query(
          `UPDATE exams
           SET title = $1,
               description = $2,
               subject_id = $3,
               class_id = $4,
               division_id = $5,
               is_all_divisions = $6,
               status = $7,
               start_time = $8,
               end_time = $9,
               duration_minutes = $10,
               passing_score = $11,
               total_marks = $12,
               updated_at = NOW()
           WHERE id = $13
           RETURNING ${EXAM_COLUMNS}`,
          [
            normalized.title,
            normalized.description,
            normalized.subjectId,
            normalized.classId,
            normalized.divisionId,
            normalized.isAllDivisions,
            normalized.status,
            normalized.startTime,
            normalized.endTime,
            normalized.durationMinutes,
            normalized.passingScore,
            normalized.totalMarks,
            cleanId
          ]
        );
        let finalQuestions;
        if (replaceQuestions) {
          await client.query("DELETE FROM exam_questions WHERE exam_id = $1", [cleanId]);
          finalQuestions = await this.insertExamQuestions(client, cleanId, normalized.questions);
        } else {
          const qMap = await this.fetchQuestionsForExams(client, [cleanId]);
          finalQuestions = qMap.get(cleanId) ?? [];
        }
        return mapExamRow(updRes.rows[0], finalQuestions);
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async updateExamStatus(examId, status, tx, actor) {
    const cleanId = assertNonEmpty5(examId, "Exam id");
    if (!VALID_STATUSES.includes(status)) {
      throw new AppDatabaseError({
        code: "VALIDATION_ERROR",
        httpStatus: 400,
        message: "Invalid exam status. Must be draft, published, completed, or cancelled."
      });
    }
    try {
      return await this.runInTx(tx, async (client) => {
        const curRes = await client.query(`SELECT ${EXAM_COLUMNS} FROM exams WHERE id = $1 FOR UPDATE`, [cleanId]);
        if (curRes.rows.length === 0) return null;
        const curRow = curRes.rows[0];
        if (actor?.role === "teacher") {
          if (curRow.teacher_id !== actor.id) {
            throw new AppDatabaseError({
              code: "FORBIDDEN_OWNERSHIP",
              httpStatus: 403,
              message: "You can only update status on exams authored by you."
            });
          }
          await this.verifyTeacherScope(
            client,
            actor.id,
            String(curRow.class_id),
            String(curRow.subject_id),
            curRow.is_all_divisions ? null : curRow.division_id ?? null
          );
        }
        const updRes = await client.query(
          `UPDATE exams SET status = $1, updated_at = NOW() WHERE id = $2 RETURNING ${EXAM_COLUMNS}`,
          [status, cleanId]
        );
        const qMap = await this.fetchQuestionsForExams(client, [cleanId]);
        return mapExamRow(updRes.rows[0], qMap.get(cleanId) ?? []);
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async deleteExam(examId, tx, actor) {
    const cleanId = assertNonEmpty5(examId, "Exam id");
    try {
      return await this.runInTx(tx, async (client) => {
        if (actor?.role === "teacher") {
          const curRes = await client.query(`SELECT ${EXAM_COLUMNS} FROM exams WHERE id = $1 FOR UPDATE`, [cleanId]);
          if (curRes.rows.length === 0) return false;
          const curRow = curRes.rows[0];
          if (curRow.teacher_id !== actor.id) {
            throw new AppDatabaseError({
              code: "FORBIDDEN_OWNERSHIP",
              httpStatus: 403,
              message: "You can only delete exams authored by you."
            });
          }
          await this.verifyTeacherScope(
            client,
            actor.id,
            String(curRow.class_id),
            String(curRow.subject_id),
            curRow.is_all_divisions ? null : curRow.division_id ?? null
          );
        }
        const delRes = await client.query("DELETE FROM exams WHERE id = $1", [cleanId]);
        return (delRes.rowCount ?? 0) > 0;
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
};

// server/postgres/migrations.ts
import crypto from "node:crypto";
var MIGRATION_LOCK_ID = 94820173;
function computeSqlChecksum(sql) {
  return crypto.createHash("sha256").update(sql.replace(/\r\n/g, "\n"), "utf8").digest("hex");
}
function planMigrations(available, applied) {
  const sortedAvailable = [...available].sort((a, b) => a.version.localeCompare(b.version));
  const appliedMap = new Map(applied.map((r) => [r.version, r]));
  const availableSet = new Set(sortedAvailable.map((m) => m.version));
  for (const rec of applied) {
    if (!availableSet.has(rec.version)) {
      throw new Error(`Unsafe migration state: applied version "${rec.version}" is missing from available migrations.`);
    }
  }
  const alreadyApplied = [];
  const pending = [];
  for (const mig of sortedAvailable) {
    const expectedChecksum = mig.checksum || computeSqlChecksum(mig.sql);
    const existing = appliedMap.get(mig.version);
    if (existing) {
      if (existing.checksum !== expectedChecksum) {
        throw new Error(
          `Migration checksum mismatch for version "${mig.version}" (${mig.name}). Refusing silent reapplication.`
        );
      }
      alreadyApplied.push({ ...mig, checksum: expectedChecksum });
    } else {
      pending.push({ ...mig, checksum: expectedChecksum });
    }
  }
  return { alreadyApplied, pending };
}
var MigrationTracker = class {
  async ensureTrackingTable(client) {
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version     TEXT PRIMARY KEY,
        name        TEXT NOT NULL,
        checksum    TEXT NOT NULL,
        applied_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
  }
  async getAppliedMigrations(client) {
    await this.ensureTrackingTable(client);
    const res = await client.query(
      "SELECT version, name, checksum, applied_at FROM schema_migrations ORDER BY version ASC"
    );
    return res.rows;
  }
  /**
   * Executes pending migrations inside an advisory-locked transaction.
   * Refuses checksum mismatches and unsafe downgrades.
   */
  async applyPendingMigrations(pool3, available) {
    return withTransaction(pool3, async (client) => {
      await client.query("SELECT pg_advisory_xact_lock($1)", [MIGRATION_LOCK_ID]);
      const applied = await this.getAppliedMigrations(client);
      const plan = planMigrations(available, applied);
      const appliedNow = [];
      for (const mig of plan.pending) {
        const checksum = mig.checksum || computeSqlChecksum(mig.sql);
        await client.query(mig.sql);
        await client.query(
          "INSERT INTO schema_migrations (version, name, checksum) VALUES ($1, $2, $3)",
          [mig.version, mig.name, checksum]
        );
        appliedNow.push(mig.version);
      }
      return {
        appliedNow,
        skipped: plan.alreadyApplied.map((m) => m.version)
      };
    });
  }
};

// server/postgres/notification.repository.ts
var NOTIFICATION_COLUMNS = `
  n.id, n.title, n.message, n.category, n.target_role, n.target_user_id,
  n.link_tab, n.link_id, n.metadata, n.event_key, n.legacy_read_all, n.created_at
`;
function assertNonEmpty6(val, field) {
  const s = typeof val === "string" ? val.trim() : "";
  if (!s) {
    throw new AppDatabaseError({
      code: "VALIDATION_ERROR",
      httpStatus: 400,
      message: `${field} is required and cannot be empty.`
    });
  }
  return s;
}
function normalizePagination7(pagination) {
  const page = Math.max(1, Math.floor(Number(pagination?.page ?? 1) || 1));
  const limit = Math.min(200, Math.max(1, Math.floor(Number(pagination?.limit ?? 50) || 50)));
  return { page, limit, offset: (page - 1) * limit };
}
function mapNotificationRow(row) {
  return {
    id: String(row.id),
    title: String(row.title),
    message: String(row.message),
    category: String(row.category ?? "announcement"),
    targetRole: String(row.target_role ?? "all"),
    targetUserId: row.target_user_id ?? null,
    linkTab: String(row.link_tab ?? "exams"),
    linkId: row.link_id ?? null,
    metadata: row.metadata && typeof row.metadata === "object" && !Array.isArray(row.metadata) ? row.metadata : {},
    eventKey: row.event_key ?? null,
    legacyReadAll: Boolean(row.legacy_read_all),
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at)
  };
}
function isNotificationVisibleToActor(actor, n) {
  const targetUid = typeof n.targetUserId === "string" ? n.targetUserId.trim() : "";
  const childSet = new Set(actor.linkedChildIds ?? []);
  if (targetUid) {
    if (n.targetRole === "parent") {
      return actor.role === "parent" && (targetUid === actor.userId || childSet.has(targetUid));
    }
    if (actor.role === "parent" && n.targetRole === "student" && childSet.has(targetUid)) {
      return true;
    }
    if (n.targetRole && n.targetRole !== "all" && n.targetRole !== actor.role) {
      return false;
    }
    return targetUid === actor.userId;
  }
  if (!n.targetRole || n.targetRole === "all") return true;
  if (n.targetRole === actor.role) return true;
  if (actor.role === "parent" && n.targetRole === "student") return true;
  return false;
}
var PostgresNotificationRepository = class {
  constructor(pool3) {
    this.pool = pool3;
  }
  query(tx, sql, params) {
    return tx ? tx.query(sql, params) : this.pool.query(sql, params);
  }
  async runInTx(tx, fn) {
    if (tx) return fn(tx);
    return withTransaction(this.pool, fn);
  }
  async listVisibleForUser(params, pagination, tx) {
    const userId = assertNonEmpty6(params.userId, "User id");
    const role = params.role;
    const childIds = Array.isArray(params.linkedChildIds) ? params.linkedChildIds : [];
    const { page, limit, offset } = normalizePagination7(pagination);
    const visibilityWhere = `
      (
        (n.target_user_id IS NOT NULL AND (
          ($2 = 'parent' AND n.target_role = 'parent' AND (n.target_user_id = $1 OR n.target_user_id = ANY($3::text[])))
          OR ($2 = 'parent' AND n.target_role = 'student' AND n.target_user_id = ANY($3::text[]))
          OR ((n.target_role = 'all' OR n.target_role = $2) AND n.target_user_id = $1)
        ))
        OR
        (n.target_user_id IS NULL AND (
          n.target_role = 'all' OR n.target_role = $2 OR ($2 = 'parent' AND n.target_role = 'student')
        ))
      )
    `;
    const readExpr = `(n.legacy_read_all OR nr.user_id IS NOT NULL)`;
    const unreadClause = params.unreadOnly ? `AND NOT ${readExpr}` : "";
    try {
      const countRes = await this.query(
        tx,
        `SELECT COUNT(*)::int AS total
         FROM notifications n
         LEFT JOIN notification_reads nr ON nr.notification_id = n.id AND nr.user_id = $1
         WHERE ${visibilityWhere} ${unreadClause}`,
        [userId, role, childIds]
      );
      const total = Number(countRes.rows[0]?.total ?? 0);
      const listRes = await this.query(
        tx,
        `SELECT ${NOTIFICATION_COLUMNS}, ${readExpr} AS is_read
         FROM notifications n
         LEFT JOIN notification_reads nr ON nr.notification_id = n.id AND nr.user_id = $1
         WHERE ${visibilityWhere} ${unreadClause}
         ORDER BY n.created_at DESC, n.id ASC
         LIMIT $4 OFFSET $5`,
        [userId, role, childIds, limit, offset]
      );
      return {
        items: listRes.rows.map((r) => ({
          ...mapNotificationRow(r),
          read: Boolean(r.is_read)
        })),
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit))
      };
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async findById(notificationId, tx, visibility) {
    const cleanId = assertNonEmpty6(notificationId, "Notification id");
    try {
      const res = await this.query(
        tx,
        `SELECT ${NOTIFICATION_COLUMNS} FROM notifications n WHERE n.id = $1`,
        [cleanId]
      );
      if (res.rows.length === 0) return null;
      const notif = mapNotificationRow(res.rows[0]);
      if (visibility && !isNotificationVisibleToActor(visibility, notif)) {
        throw new AppDatabaseError({
          code: "FORBIDDEN_ACCESS",
          httpStatus: 403,
          message: "Access denied: notification is not visible to this user."
        });
      }
      return notif;
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async createIfNotExists(notification, tx) {
    const id = assertNonEmpty6(notification.id, "Notification id");
    const title = assertNonEmpty6(notification.title, "Notification title");
    const message = assertNonEmpty6(notification.message, "Notification message");
    const targetRole = assertNonEmpty6(notification.targetRole || "all", "Target role");
    const eventKey = notification.eventKey ? String(notification.eventKey).trim() : null;
    try {
      const res = await this.query(
        tx,
        `INSERT INTO notifications (
           id, title, message, category, target_role, target_user_id,
           link_tab, link_id, metadata, event_key, legacy_read_all, created_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12)
         ON CONFLICT (event_key, target_role, COALESCE(target_user_id, ''))
         WHERE event_key IS NOT NULL
         DO NOTHING
         RETURNING id`,
        [
          id,
          title,
          message,
          notification.category || "announcement",
          targetRole,
          notification.targetUserId ?? null,
          notification.linkTab || "exams",
          notification.linkId ?? null,
          JSON.stringify(notification.metadata ?? {}),
          eventKey,
          Boolean(notification.legacyReadAll),
          notification.createdAt || (/* @__PURE__ */ new Date()).toISOString()
        ]
      );
      return res.rows.length > 0;
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async markReadForUser(notificationId, userId, tx, visibility) {
    const cleanNotifId = assertNonEmpty6(notificationId, "Notification id");
    const cleanUserId = assertNonEmpty6(userId, "User id");
    try {
      await this.runInTx(tx, async (client) => {
        const res = await client.query(
          `SELECT ${NOTIFICATION_COLUMNS} FROM notifications n WHERE n.id = $1`,
          [cleanNotifId]
        );
        if (res.rows.length === 0) {
          throw new AppDatabaseError({
            code: "NOT_FOUND",
            httpStatus: 404,
            message: `Notification "${cleanNotifId}" not found.`
          });
        }
        const notif = mapNotificationRow(res.rows[0]);
        if (visibility && !isNotificationVisibleToActor(
          { userId: cleanUserId, role: visibility.role, linkedChildIds: visibility.linkedChildIds },
          notif
        )) {
          throw new AppDatabaseError({
            code: "FORBIDDEN_ACCESS",
            httpStatus: 403,
            message: "Access denied: cannot mark another user notification as read."
          });
        }
        await client.query(
          `INSERT INTO notification_reads (notification_id, user_id)
           VALUES ($1, $2)
           ON CONFLICT (notification_id, user_id) DO NOTHING`,
          [cleanNotifId, cleanUserId]
        );
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async markAllReadForUser(userId, visibleIds, tx) {
    const cleanUserId = assertNonEmpty6(userId, "User id");
    const uniqueIds = [...new Set((visibleIds || []).map((id) => String(id).trim()).filter(Boolean))];
    if (uniqueIds.length === 0) return;
    try {
      await this.runInTx(tx, async (client) => {
        for (const nId of uniqueIds) {
          await client.query(
            `INSERT INTO notification_reads (notification_id, user_id)
             VALUES ($1, $2)
             ON CONFLICT (notification_id, user_id) DO NOTHING`,
            [nId, cleanUserId]
          );
        }
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
};

// server/postgres/pool.ts
import pg2 from "pg";
var { Pool: Pool2 } = pg2;
var PostgresPoolManager = class {
  constructor(poolFactory = defaultPoolFactory) {
    this.poolFactory = poolFactory;
    this.pool = null;
    this.config = null;
    this.shuttingDown = false;
    this.signalsRegistered = false;
  }
  isInitialized() {
    return this.pool !== null && !this.shuttingDown;
  }
  getPool() {
    if (!this.pool || this.shuttingDown) {
      throw new Error("PostgreSQL pool is not initialized.");
    }
    return this.pool;
  }
  getHostLabel() {
    return this.config?.hostLabel || null;
  }
  getPoolStats() {
    if (!this.pool || this.shuttingDown) {
      return null;
    }
    return {
      totalCount: typeof this.pool.totalCount === "number" ? this.pool.totalCount : 0,
      idleCount: typeof this.pool.idleCount === "number" ? this.pool.idleCount : 0,
      waitingCount: typeof this.pool.waitingCount === "number" ? this.pool.waitingCount : 0,
      max: this.config?.max ?? null
    };
  }
  async initialize(env = process.env) {
    if (this.pool && !this.shuttingDown) {
      return;
    }
    const validation = validatePostgresConfig(env);
    if ("error" in validation) {
      throw new Error(validation.error);
    }
    this.shuttingDown = false;
    const nextPool = this.poolFactory(validation.config);
    nextPool.on("error", (err) => {
      const mapped = mapPostgresError(err);
      console.error(JSON.stringify({ event: "PG_IDLE_CLIENT_ERROR", code: mapped.code, pgCode: mapped.pgCode }));
    });
    try {
      await nextPool.query("SELECT 1");
      this.pool = nextPool;
      this.config = validation.config;
    } catch (err) {
      await nextPool.end().catch(() => {
      });
      throw mapPostgresError(err);
    }
  }
  async healthCheck() {
    const start = Date.now();
    if (!this.pool || this.shuttingDown) {
      return { ok: false, host: this.getHostLabel(), latencyMs: 0, error: "Pool not initialized" };
    }
    try {
      await this.pool.query("SELECT 1");
      return { ok: true, host: this.getHostLabel(), latencyMs: Date.now() - start };
    } catch (err) {
      const mapped = mapPostgresError(err);
      return { ok: false, host: this.getHostLabel(), latencyMs: Date.now() - start, error: mapped.code };
    }
  }
  async shutdown() {
    if (!this.pool || this.shuttingDown) {
      return;
    }
    this.shuttingDown = true;
    const activePool = this.pool;
    this.pool = null;
    try {
      await activePool.end();
    } finally {
      this.shuttingDown = false;
    }
  }
  /**
   * Attaches non-intrusive SIGTERM/SIGINT listeners that drain the pool without calling process.exit().
   */
  registerSignalHandlers(targetProcess = process) {
    if (this.signalsRegistered) return;
    this.signalsRegistered = true;
    const drain = () => {
      this.shutdown().catch((err) => {
        console.error(JSON.stringify({ event: "PG_POOL_DRAIN_ERROR", message: err?.message }));
      });
    };
    targetProcess.once("SIGTERM", drain);
    targetProcess.once("SIGINT", drain);
  }
};
function defaultPoolFactory(config) {
  return new Pool2({
    connectionString: config.connectionString,
    max: config.max,
    connectionTimeoutMillis: config.connectionTimeoutMillis,
    idleTimeoutMillis: config.idleTimeoutMillis,
    ssl: config.ssl
  });
}

// server/postgres/question-bank.repository.ts
var QUESTION_BANK_COLUMNS = `
  id, text, type, options, correct_answer, tolerance, explanation,
  points, subject_id, class_id, chapter_name, difficulty, teacher_id,
  image_url, created_at, updated_at
`;
function assertNonEmpty7(val, field) {
  const s = typeof val === "string" ? val.trim() : "";
  if (!s) {
    throw new AppDatabaseError({
      code: "VALIDATION_ERROR",
      httpStatus: 400,
      message: `${field} is required and cannot be empty.`
    });
  }
  return s;
}
function normalizePagination8(pagination) {
  const page = Math.max(1, Math.floor(Number(pagination?.page ?? 1) || 1));
  const limit = Math.min(200, Math.max(1, Math.floor(Number(pagination?.limit ?? 50) || 50)));
  return { page, limit, offset: (page - 1) * limit };
}
function parseJsonbOptions(raw) {
  if (!Array.isArray(raw)) {
    throw new AppDatabaseError({
      code: "CORRUPT_JSONB_DATA",
      httpStatus: 500,
      message: "Stored question options JSONB is malformed (expected array)."
    });
  }
  return raw.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item) || typeof item.id !== "string" || typeof item.text !== "string" || !item.id.trim() || !item.text.trim()) {
      throw new AppDatabaseError({
        code: "CORRUPT_JSONB_DATA",
        httpStatus: 500,
        message: "Stored question options JSONB contains an invalid option item."
      });
    }
    return { id: item.id, text: item.text };
  });
}
function validateStoredCorrectAnswer(type, raw) {
  if (type === "subjective") {
    if (raw !== null && raw !== void 0 && typeof raw !== "string") {
      throw new AppDatabaseError({
        code: "CORRUPT_JSONB_DATA",
        httpStatus: 500,
        message: "Stored subjective correct_answer JSONB must be null or string."
      });
    }
    return raw ?? null;
  }
  if (type === "numerical") {
    if (typeof raw !== "number" || !Number.isFinite(raw)) {
      throw new AppDatabaseError({
        code: "CORRUPT_JSONB_DATA",
        httpStatus: 500,
        message: "Stored numerical correct_answer JSONB must be a finite number."
      });
    }
    return raw;
  }
  if (type === "multi") {
    if (!Array.isArray(raw) || raw.length === 0 || raw.some((v) => typeof v !== "string" || !v.trim())) {
      throw new AppDatabaseError({
        code: "CORRUPT_JSONB_DATA",
        httpStatus: 500,
        message: "Stored multi-select correct_answer JSONB must be a non-empty string array."
      });
    }
    return raw;
  }
  if (typeof raw !== "string" || !raw.trim()) {
    throw new AppDatabaseError({
      code: "CORRUPT_JSONB_DATA",
      httpStatus: 500,
      message: `Stored ${type} correct_answer JSONB must be a non-empty string.`
    });
  }
  return raw;
}
function mapQuestionBankRow(row) {
  const canonicalType = normalizeQuestionType(row.type, null);
  if (!canonicalType) {
    throw new AppDatabaseError({
      code: "CORRUPT_DATA",
      httpStatus: 500,
      message: `Stored question type "${String(row.type)}" is unsupported.`
    });
  }
  const points = Number(row.points);
  if (!Number.isFinite(points) || points < 0) {
    throw new AppDatabaseError({
      code: "CORRUPT_DATA",
      httpStatus: 500,
      message: "Stored question points value is invalid."
    });
  }
  const tolerance = row.tolerance === null || row.tolerance === void 0 ? null : Number(row.tolerance);
  if (tolerance !== null && (!Number.isFinite(tolerance) || tolerance < 0)) {
    throw new AppDatabaseError({
      code: "CORRUPT_DATA",
      httpStatus: 500,
      message: "Stored question tolerance value is invalid."
    });
  }
  const options = parseJsonbOptions(row.options);
  const correctAnswer = validateStoredCorrectAnswer(canonicalType, row.correct_answer);
  return {
    id: String(row.id),
    text: String(row.text),
    type: canonicalType,
    options,
    correctAnswer,
    tolerance,
    explanation: row.explanation ?? null,
    points,
    subjectId: String(row.subject_id),
    classId: String(row.class_id),
    chapterName: String(row.chapter_name ?? "General Chapter"),
    difficulty: String(row.difficulty ?? "medium"),
    teacherId: row.teacher_id ?? null,
    imageUrl: row.image_url ?? null,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    updatedAt: row.updated_at ? row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at) : null
  };
}
var PostgresQuestionBankRepository = class {
  constructor(pool3) {
    this.pool = pool3;
  }
  query(tx, sql, params) {
    return tx ? tx.query(sql, params) : this.pool.query(sql, params);
  }
  async runInTx(tx, fn) {
    if (tx) return fn(tx);
    return withTransaction(this.pool, fn);
  }
  async verifyClassAndSubject(client, classId, subjectId) {
    const clsRes = await client.query("SELECT id, archived FROM classes WHERE id = $1", [classId]);
    if (clsRes.rows.length === 0 || clsRes.rows[0].archived) {
      throw new AppDatabaseError({
        code: "INVALID_REFERENCE",
        httpStatus: 400,
        message: `Invalid or archived class "${classId}".`
      });
    }
    const subjRes = await client.query("SELECT id FROM subjects WHERE id = $1", [subjectId]);
    if (subjRes.rows.length === 0) {
      throw new AppDatabaseError({
        code: "INVALID_REFERENCE",
        httpStatus: 400,
        message: `Invalid or nonexistent subject "${subjectId}".`
      });
    }
    const csRes = await client.query("SELECT subject_id FROM class_subjects WHERE class_id = $1", [classId]);
    if (csRes.rows.length > 0 && !csRes.rows.some((r) => r.subject_id === subjectId)) {
      throw new AppDatabaseError({
        code: "INVALID_REFERENCE",
        httpStatus: 400,
        message: `Subject "${subjectId}" is not offered for class "${classId}".`
      });
    }
  }
  async verifyTeacherScope(client, teacherId, classId, subjectId) {
    const res = await client.query(
      `SELECT 1 FROM teacher_assignments
       WHERE teacher_id = $1 AND class_id = $2 AND subject_id = $3
       LIMIT 1`,
      [teacherId, classId, subjectId]
    );
    if (res.rows.length === 0) {
      throw new AppDatabaseError({
        code: "FORBIDDEN_SCOPE",
        httpStatus: 403,
        message: `Teacher "${teacherId}" is not assigned to class "${classId}" and subject "${subjectId}".`
      });
    }
  }
  prepareNormalizedQuestion(raw, actor) {
    const id = assertNonEmpty7(raw.id, "Question id");
    const classId = assertNonEmpty7(raw.classId, "Class id");
    const subjectId = assertNonEmpty7(raw.subjectId, "Subject id");
    if (actor?.role === "teacher") {
      if (raw.teacherId !== void 0 && raw.teacherId !== null && raw.teacherId !== actor.id) {
        throw new AppDatabaseError({
          code: "FORBIDDEN_OWNERSHIP",
          httpStatus: 403,
          message: "Cannot create or assign a question under another teacher identifier."
        });
      }
    }
    const hasExplicitType = raw.type !== void 0 && raw.type !== null && String(raw.type).trim() !== "";
    if (!hasExplicitType) {
      throw new AppDatabaseError({
        code: "VALIDATION_ERROR",
        httpStatus: 400,
        message: "Question type is required."
      });
    }
    const canonicalType = normalizeQuestionType(raw.type, null);
    if (!canonicalType) {
      throw new AppDatabaseError({
        code: "VALIDATION_ERROR",
        httpStatus: 400,
        message: `Unsupported question type "${String(raw.type)}".`
      });
    }
    const validated = validateAndNormalizeQuestionInput(
      {
        text: raw.text,
        type: canonicalType,
        options: raw.options,
        correctAnswer: raw.correctAnswer,
        explanation: raw.explanation ?? "",
        points: raw.points,
        marks: raw.marks,
        tolerance: raw.tolerance,
        imageUrl: raw.imageUrl ?? ""
      },
      { defaultPoints: 10 }
    );
    if (!("question" in validated)) {
      throw new AppDatabaseError({
        code: "VALIDATION_ERROR",
        httpStatus: 400,
        message: validated.error
      });
    }
    const q = validated.question;
    const chapterName = typeof raw.chapterName === "string" && raw.chapterName.trim() ? raw.chapterName.trim() : "General Chapter";
    const difficulty = typeof raw.difficulty === "string" && raw.difficulty.trim() ? raw.difficulty.trim() : "medium";
    const teacherId = actor?.role === "teacher" ? actor.id : raw.teacherId ?? null;
    return {
      id,
      text: q.text,
      type: canonicalType,
      options: q.options,
      correctAnswer: canonicalType === "subjective" && !q.correctAnswer ? null : q.correctAnswer,
      tolerance: canonicalType === "numerical" ? q.tolerance : null,
      explanation: q.explanation ? String(q.explanation) : null,
      points: q.points,
      subjectId,
      classId,
      chapterName,
      difficulty,
      teacherId,
      imageUrl: q.imageUrl ? String(q.imageUrl) : null,
      createdAt: raw.createdAt || (/* @__PURE__ */ new Date()).toISOString(),
      updatedAt: raw.updatedAt ?? null
    };
  }
  async listQuestions(filters = {}, pagination, tx) {
    const { page, limit, offset } = normalizePagination8(pagination);
    const clauses = [];
    const params = [];
    if (filters.classId) {
      params.push(filters.classId.trim());
      clauses.push(`class_id = $${params.length}`);
    }
    if (filters.subjectId) {
      params.push(filters.subjectId.trim());
      clauses.push(`subject_id = $${params.length}`);
    }
    if (filters.chapterName) {
      params.push(filters.chapterName.trim());
      clauses.push(`chapter_name = $${params.length}`);
    }
    if (filters.teacherId) {
      params.push(filters.teacherId.trim());
      clauses.push(`teacher_id = $${params.length}`);
    }
    if (filters.type !== void 0 && filters.type !== null && String(filters.type).trim() !== "") {
      const normalizedType = normalizeQuestionType(filters.type, null);
      if (!normalizedType) {
        throw new AppDatabaseError({
          code: "VALIDATION_ERROR",
          httpStatus: 400,
          message: `Unsupported question type filter "${String(filters.type)}".`
        });
      }
      params.push(normalizedType);
      clauses.push(`type = $${params.length}`);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    try {
      const countRes = await this.query(tx, `SELECT COUNT(*)::int AS total FROM question_bank ${where}`, params);
      const total = Number(countRes.rows[0]?.total ?? 0);
      const listParams = [...params, limit, offset];
      const listRes = await this.query(
        tx,
        `SELECT ${QUESTION_BANK_COLUMNS}
         FROM question_bank ${where}
         ORDER BY created_at DESC, id ASC
         LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
        listParams
      );
      return {
        items: listRes.rows.map(mapQuestionBankRow),
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit))
      };
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async findById(questionId, tx) {
    const cleanId = assertNonEmpty7(questionId, "Question id");
    try {
      const res = await this.query(
        tx,
        `SELECT ${QUESTION_BANK_COLUMNS} FROM question_bank WHERE id = $1`,
        [cleanId]
      );
      return res.rows[0] ? mapQuestionBankRow(res.rows[0]) : null;
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async insertQuestionRow(client, q) {
    const correctAnswerParam = q.correctAnswer === null || q.correctAnswer === void 0 ? null : JSON.stringify(q.correctAnswer);
    const res = await client.query(
      `INSERT INTO question_bank (
         id, text, type, options, correct_answer, tolerance, explanation,
         points, subject_id, class_id, chapter_name, difficulty, teacher_id,
         image_url, created_at
       ) VALUES (
         $1, $2, $3, $4::jsonb, $5::jsonb, $6, $7,
         $8, $9, $10, $11, $12, $13, $14, $15
       )
       RETURNING ${QUESTION_BANK_COLUMNS}`,
      [
        q.id,
        q.text,
        q.type,
        JSON.stringify(q.options),
        correctAnswerParam,
        q.tolerance ?? null,
        q.explanation ?? null,
        q.points,
        q.subjectId,
        q.classId,
        q.chapterName,
        q.difficulty,
        q.teacherId ?? null,
        q.imageUrl ?? null,
        q.createdAt
      ]
    );
    return mapQuestionBankRow(res.rows[0]);
  }
  async createQuestion(question, tx, actor) {
    const normalized = this.prepareNormalizedQuestion(question, actor);
    try {
      return await this.runInTx(tx, async (client) => {
        await this.verifyClassAndSubject(client, normalized.classId, normalized.subjectId);
        if (actor?.role === "teacher") {
          await this.verifyTeacherScope(client, actor.id, normalized.classId, normalized.subjectId);
        }
        return await this.insertQuestionRow(client, normalized);
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async createQuestionsBulk(questions, tx, actor) {
    if (!Array.isArray(questions) || questions.length === 0) {
      throw new AppDatabaseError({
        code: "VALIDATION_ERROR",
        httpStatus: 400,
        message: "Questions array is required and must not be empty."
      });
    }
    const normalizedList = questions.map((q) => this.prepareNormalizedQuestion(q, actor));
    try {
      return await this.runInTx(tx, async (client) => {
        for (const item of normalizedList) {
          await this.verifyClassAndSubject(client, item.classId, item.subjectId);
          if (actor?.role === "teacher") {
            await this.verifyTeacherScope(client, actor.id, item.classId, item.subjectId);
          }
        }
        const inserted = [];
        for (const item of normalizedList) {
          inserted.push(await this.insertQuestionRow(client, item));
        }
        return inserted;
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async updateQuestion(questionId, patch, tx, actor) {
    const cleanId = assertNonEmpty7(questionId, "Question id");
    try {
      return await this.runInTx(tx, async (client) => {
        const curRes = await client.query(
          `SELECT ${QUESTION_BANK_COLUMNS} FROM question_bank WHERE id = $1 FOR UPDATE`,
          [cleanId]
        );
        if (curRes.rows.length === 0) return null;
        const current = mapQuestionBankRow(curRes.rows[0]);
        if (patch.id !== void 0 && patch.id !== current.id || patch.teacherId !== void 0 && patch.teacherId !== current.teacherId || patch.createdAt !== void 0 && patch.createdAt !== current.createdAt) {
          throw new AppDatabaseError({
            code: "FORBIDDEN_FIELD_UPDATE",
            httpStatus: 403,
            message: "Question identifier, teacherId, and createdAt are immutable."
          });
        }
        if (actor?.role === "teacher") {
          if (current.teacherId && current.teacherId !== actor.id) {
            throw new AppDatabaseError({
              code: "FORBIDDEN_OWNERSHIP",
              httpStatus: 403,
              message: "You can only modify your own questions."
            });
          }
          await this.verifyTeacherScope(client, actor.id, current.classId, current.subjectId);
        }
        const nextClassId = patch.classId !== void 0 ? patch.classId : current.classId;
        const nextSubjectId = patch.subjectId !== void 0 ? patch.subjectId : current.subjectId;
        await this.verifyClassAndSubject(client, nextClassId, nextSubjectId);
        if (actor?.role === "teacher") {
          await this.verifyTeacherScope(client, actor.id, nextClassId, nextSubjectId);
        }
        const candidate = this.prepareNormalizedQuestion({
          id: current.id,
          text: patch.text !== void 0 ? patch.text : current.text,
          type: patch.type !== void 0 ? patch.type : current.type,
          options: patch.options !== void 0 ? patch.options : current.options,
          correctAnswer: patch.correctAnswer !== void 0 ? patch.correctAnswer : current.correctAnswer,
          tolerance: patch.tolerance !== void 0 ? patch.tolerance : current.tolerance,
          explanation: patch.explanation !== void 0 ? patch.explanation : current.explanation,
          points: patch.points !== void 0 ? patch.points : current.points,
          subjectId: nextSubjectId,
          classId: nextClassId,
          chapterName: patch.chapterName !== void 0 ? patch.chapterName : current.chapterName,
          difficulty: patch.difficulty !== void 0 ? patch.difficulty : current.difficulty,
          teacherId: current.teacherId ?? null,
          imageUrl: patch.imageUrl !== void 0 ? patch.imageUrl : current.imageUrl,
          createdAt: current.createdAt
        });
        const correctAnswerParam = candidate.correctAnswer === null || candidate.correctAnswer === void 0 ? null : JSON.stringify(candidate.correctAnswer);
        const updRes = await client.query(
          `UPDATE question_bank
           SET text = $1,
               type = $2,
               options = $3::jsonb,
               correct_answer = $4::jsonb,
               tolerance = $5,
               explanation = $6,
               points = $7,
               subject_id = $8,
               class_id = $9,
               chapter_name = $10,
               difficulty = $11,
               image_url = $12,
               updated_at = NOW()
           WHERE id = $13
           RETURNING ${QUESTION_BANK_COLUMNS}`,
          [
            candidate.text,
            candidate.type,
            JSON.stringify(candidate.options),
            correctAnswerParam,
            candidate.tolerance ?? null,
            candidate.explanation ?? null,
            candidate.points,
            candidate.subjectId,
            candidate.classId,
            candidate.chapterName,
            candidate.difficulty,
            candidate.imageUrl ?? null,
            cleanId
          ]
        );
        return mapQuestionBankRow(updRes.rows[0]);
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async deleteQuestion(questionId, tx, actor) {
    const cleanId = assertNonEmpty7(questionId, "Question id");
    try {
      return await this.runInTx(tx, async (client) => {
        if (actor?.role === "teacher") {
          const curRes = await client.query(
            `SELECT ${QUESTION_BANK_COLUMNS} FROM question_bank WHERE id = $1 FOR UPDATE`,
            [cleanId]
          );
          if (curRes.rows.length === 0) return false;
          const current = mapQuestionBankRow(curRes.rows[0]);
          if (current.teacherId && current.teacherId !== actor.id) {
            throw new AppDatabaseError({
              code: "FORBIDDEN_OWNERSHIP",
              httpStatus: 403,
              message: "You can only delete your own questions."
            });
          }
          await this.verifyTeacherScope(client, actor.id, current.classId, current.subjectId);
        }
        const delRes = await client.query("DELETE FROM question_bank WHERE id = $1", [cleanId]);
        return (delRes.rowCount ?? 0) > 0;
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
};

// server/postgres/storage-metadata.repository.ts
var FILE_META_COLUMNS = `filename, uploaded_by, uploader_role, is_private, created_at`;
function validateSafeFilename(filename) {
  const s = typeof filename === "string" ? filename.trim() : "";
  if (!s || s.includes("/") || s.includes("\\") || s.includes("..") || s.includes("\0")) {
    throw new AppDatabaseError({
      code: "VALIDATION_ERROR",
      httpStatus: 400,
      message: "Invalid storage filename."
    });
  }
  return s;
}
function assertNonEmpty8(val, field) {
  const s = typeof val === "string" ? val.trim() : "";
  if (!s) {
    throw new AppDatabaseError({
      code: "VALIDATION_ERROR",
      httpStatus: 400,
      message: `${field} is required and cannot be empty.`
    });
  }
  return s;
}
function normalizePagination9(pagination) {
  const page = Math.max(1, Math.floor(Number(pagination?.page ?? 1) || 1));
  const limit = Math.min(200, Math.max(1, Math.floor(Number(pagination?.limit ?? 50) || 50)));
  return { page, limit, offset: (page - 1) * limit };
}
function mapFileMetaRow(row) {
  return {
    filename: String(row.filename),
    uploadedBy: row.uploaded_by ?? null,
    uploaderRole: String(row.uploader_role),
    isPrivate: Boolean(row.is_private),
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at)
  };
}
function isPrivateFile(meta) {
  return meta.isPrivate || meta.filename.startsWith("private_") || meta.filename.startsWith("private-");
}
var PostgresStorageMetadataRepository = class {
  constructor(pool3) {
    this.pool = pool3;
  }
  query(tx, sql, params) {
    return tx ? tx.query(sql, params) : this.pool.query(sql, params);
  }
  async runInTx(tx, fn) {
    if (tx) return fn(tx);
    return withTransaction(this.pool, fn);
  }
  async findByFilename(filename, tx, actor) {
    const cleanName = validateSafeFilename(filename);
    try {
      const res = await this.query(
        tx,
        `SELECT ${FILE_META_COLUMNS} FROM uploaded_files WHERE filename = $1`,
        [cleanName]
      );
      if (res.rows.length === 0) return null;
      const meta = mapFileMetaRow(res.rows[0]);
      if (isPrivateFile(meta) && actor && actor.role !== "superadmin" && meta.uploadedBy !== actor.id) {
        throw new AppDatabaseError({
          code: "FORBIDDEN_ACCESS",
          httpStatus: 403,
          message: "Access denied: you are not authorized to access this private file metadata."
        });
      }
      return meta;
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async listFileMetadata(filters = {}, pagination, tx, actor) {
    const { page, limit, offset } = normalizePagination9(pagination);
    const clauses = [];
    const params = [];
    if (actor && actor.role !== "superadmin") {
      params.push(actor.id);
      clauses.push(`(is_private = FALSE OR uploaded_by = $${params.length})`);
    }
    if (filters.uploadedBy) {
      params.push(filters.uploadedBy.trim());
      clauses.push(`uploaded_by = $${params.length}`);
    }
    if (typeof filters.isPrivate === "boolean") {
      params.push(filters.isPrivate);
      clauses.push(`is_private = $${params.length}`);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    try {
      const countRes = await this.query(tx, `SELECT COUNT(*)::int AS total FROM uploaded_files ${where}`, params);
      const total = Number(countRes.rows[0]?.total ?? 0);
      const listParams = [...params, limit, offset];
      const listRes = await this.query(
        tx,
        `SELECT ${FILE_META_COLUMNS}
         FROM uploaded_files ${where}
         ORDER BY created_at DESC, filename ASC
         LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
        listParams
      );
      return {
        items: listRes.rows.map(mapFileMetaRow),
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit))
      };
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async upsertFileMetadata(meta, tx, actor) {
    const filename = validateSafeFilename(meta?.filename);
    const uploaderRole = assertNonEmpty8(meta?.uploaderRole, "Uploader role");
    if (actor && actor.role !== "superadmin") {
      if (meta.uploadedBy && meta.uploadedBy !== actor.id) {
        throw new AppDatabaseError({
          code: "FORBIDDEN_OWNERSHIP",
          httpStatus: 403,
          message: "Cannot claim another user ownership for uploaded file metadata."
        });
      }
    }
    const effectiveOwner = actor && actor.role !== "superadmin" ? actor.id : meta.uploadedBy ?? null;
    try {
      return await this.runInTx(tx, async (client) => {
        const existingRes = await client.query(
          `SELECT ${FILE_META_COLUMNS} FROM uploaded_files WHERE filename = $1 FOR UPDATE`,
          [filename]
        );
        if (existingRes.rows.length > 0 && actor && actor.role !== "superadmin") {
          const existing = mapFileMetaRow(existingRes.rows[0]);
          if (existing.uploadedBy !== actor.id) {
            throw new AppDatabaseError({
              code: "FORBIDDEN_OWNERSHIP",
              httpStatus: 403,
              message: "Cannot overwrite another user file metadata."
            });
          }
        }
        const res = await client.query(
          `INSERT INTO uploaded_files (filename, uploaded_by, uploader_role, is_private, created_at)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (filename) DO UPDATE
           SET uploaded_by = EXCLUDED.uploaded_by,
               uploader_role = EXCLUDED.uploader_role,
               is_private = EXCLUDED.is_private
           RETURNING ${FILE_META_COLUMNS}`,
          [
            filename,
            effectiveOwner,
            uploaderRole,
            Boolean(meta.isPrivate),
            meta.createdAt || (/* @__PURE__ */ new Date()).toISOString()
          ]
        );
        return mapFileMetaRow(res.rows[0]);
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  /**
   * Deletes metadata row only; physical file lifecycle is handled separately.
   */
  async deleteFileMetadata(filename, tx, actor) {
    const cleanName = validateSafeFilename(filename);
    if (actor && actor.role !== "superadmin" && actor.role !== "teacher") {
      throw new AppDatabaseError({
        code: "FORBIDDEN_ACCESS",
        httpStatus: 403,
        message: "Only teachers or superadmin may delete storage metadata."
      });
    }
    try {
      return await this.runInTx(tx, async (client) => {
        if (actor && actor.role !== "superadmin") {
          const curRes = await client.query(
            `SELECT ${FILE_META_COLUMNS} FROM uploaded_files WHERE filename = $1 FOR UPDATE`,
            [cleanName]
          );
          if (curRes.rows.length === 0) return false;
          const cur = mapFileMetaRow(curRes.rows[0]);
          if (cur.uploadedBy !== actor.id) {
            throw new AppDatabaseError({
              code: "FORBIDDEN_OWNERSHIP",
              httpStatus: 403,
              message: "Unauthorized: you can only delete metadata for files you uploaded."
            });
          }
        }
        const delRes = await client.query("DELETE FROM uploaded_files WHERE filename = $1", [cleanName]);
        return (delRes.rowCount ?? 0) > 0;
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
};

// server/postgres/user-auth.repository.ts
var PUBLIC_USER_COLUMNS = `
  id, name, username, email, phone, role, must_change_password,
  roll_no, employee_id, class_id, division_id, bonus_points, created_at, updated_at
`;
function mapPublicUserRow(row) {
  return {
    id: String(row.id),
    name: String(row.name),
    username: String(row.username),
    email: row.email ?? null,
    phone: row.phone ?? null,
    role: row.role,
    mustChangePassword: Boolean(row.must_change_password),
    rollNo: row.roll_no ?? null,
    employeeId: row.employee_id ?? null,
    classId: row.class_id ?? null,
    divisionId: row.division_id ?? null,
    bonusPoints: Number(row.bonus_points ?? 0),
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    updatedAt: row.updated_at ? row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at) : null
  };
}
function mapLoginAuditRow(row) {
  return {
    id: String(row.id),
    occurredAt: row.occurred_at instanceof Date ? row.occurred_at.toISOString() : String(row.occurred_at),
    userId: row.user_id ?? null,
    userName: row.user_name ?? null,
    role: String(row.role),
    identifier: String(row.identifier),
    ipAddress: row.ip_address ?? null,
    userAgent: row.user_agent ?? null,
    status: row.status,
    failureReason: row.failure_reason ?? null
  };
}
function assertNonEmpty9(val, field) {
  const s = typeof val === "string" ? val.trim() : "";
  if (!s) {
    throw new AppDatabaseError({
      code: "VALIDATION_ERROR",
      httpStatus: 400,
      message: `${field} is required and cannot be empty.`
    });
  }
  return s;
}
function normalizePagination10(pagination) {
  const page = Math.max(1, Math.floor(Number(pagination?.page ?? 1) || 1));
  const limit = Math.min(5e3, Math.max(1, Math.floor(Number(pagination?.limit ?? 50) || 50)));
  return { page, limit, offset: (page - 1) * limit };
}
var PostgresUserAuthRepository = class {
  constructor(pool3) {
    this.pool = pool3;
  }
  query(tx, sql, params) {
    return tx ? tx.query(sql, params) : this.pool.query(sql, params);
  }
  async runInTx(tx, fn) {
    if (tx) return fn(tx);
    return withTransaction(this.pool, fn);
  }
  // ---------------------------------------------------------------------------
  // User Queries & CRUD (Never returns password_hash)
  // ---------------------------------------------------------------------------
  async listUsers(filters = {}, pagination, tx) {
    const { page, limit, offset } = normalizePagination10(pagination);
    const clauses = [];
    const params = [];
    if (filters.role) {
      params.push(filters.role);
      clauses.push(`role = $${params.length}`);
    }
    if (filters.classId) {
      params.push(filters.classId.trim());
      clauses.push(`class_id = $${params.length}`);
    }
    if (filters.divisionId) {
      params.push(filters.divisionId.trim());
      clauses.push(`division_id = $${params.length}`);
    }
    if (filters.search && filters.search.trim()) {
      params.push(`%${filters.search.trim().toLowerCase()}%`);
      clauses.push(`(LOWER(name) LIKE $${params.length} OR LOWER(username) LIKE $${params.length})`);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    try {
      const countRes = await this.query(tx, `SELECT COUNT(*)::int AS total FROM users ${where}`, params);
      const total = Number(countRes.rows[0]?.total ?? 0);
      const listParams = [...params, limit, offset];
      const listRes = await this.query(
        tx,
        `SELECT ${PUBLIC_USER_COLUMNS} FROM users ${where} ORDER BY role ASC, name ASC, id ASC LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
        listParams
      );
      return {
        items: listRes.rows.map(mapPublicUserRow),
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit))
      };
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async findById(userId, tx) {
    const cleanId = assertNonEmpty9(userId, "User id");
    try {
      const res = await this.query(tx, `SELECT ${PUBLIC_USER_COLUMNS} FROM users WHERE id = $1`, [cleanId]);
      return res.rows[0] ? mapPublicUserRow(res.rows[0]) : null;
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async findByIdentifier(identifier, tx) {
    const clean = assertNonEmpty9(identifier, "Identifier").toLowerCase();
    try {
      const res = await this.query(
        tx,
        `SELECT ${PUBLIC_USER_COLUMNS} FROM users WHERE LOWER(username) = $1 OR LOWER(email) = $1 LIMIT 1`,
        [clean]
      );
      return res.rows[0] ? mapPublicUserRow(res.rows[0]) : null;
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  /**
   * Narrowly scoped credential lookup for authentication verification only.
   */
  async findAuthCredentialsByIdentifier(identifier, expectedRole, tx) {
    const clean = assertNonEmpty9(identifier, "Identifier").toLowerCase();
    try {
      const params = [clean];
      const roleClause = expectedRole ? `AND role = $2` : "";
      if (expectedRole) params.push(expectedRole);
      const res = await this.query(
        tx,
        `SELECT id, username, role, password_hash, must_change_password
         FROM users
         WHERE (LOWER(username) = $1 OR LOWER(email) = $1) ${roleClause}
         LIMIT 1`,
        params
      );
      if (!res.rows[0]) return null;
      const r = res.rows[0];
      return {
        id: String(r.id),
        username: String(r.username),
        role: r.role,
        passwordHash: String(r.password_hash),
        mustChangePassword: Boolean(r.must_change_password)
      };
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async createUser(user, tx) {
    const id = assertNonEmpty9(user?.id, "User id");
    const name = assertNonEmpty9(user?.name, "User name");
    const username = assertNonEmpty9(user?.username, "Username");
    const passwordHash = assertNonEmpty9(user?.passwordHash, "Password hash");
    const role = user?.role;
    if (!["superadmin", "teacher", "parent", "student"].includes(String(role))) {
      throw new AppDatabaseError({ code: "VALIDATION_ERROR", httpStatus: 400, message: "Invalid user role." });
    }
    const email = user.email ? String(user.email).trim() : null;
    const phone = user.phone ? String(user.phone).trim() : null;
    try {
      const res = await this.query(
        tx,
        `INSERT INTO users (
           id, name, username, email, phone, role, password_hash,
           must_change_password, roll_no, employee_id, class_id, division_id, bonus_points, created_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
         RETURNING ${PUBLIC_USER_COLUMNS}`,
        [
          id,
          name,
          username,
          email,
          phone,
          role,
          passwordHash,
          Boolean(user.mustChangePassword),
          user.rollNo ?? null,
          user.employeeId ?? null,
          user.classId ?? null,
          user.divisionId ?? null,
          Math.max(0, Number(user.bonusPoints ?? 0) || 0),
          user.createdAt || (/* @__PURE__ */ new Date()).toISOString()
        ]
      );
      return mapPublicUserRow(res.rows[0]);
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  /**
   * Profile-allowlisted update: never alters role, id, or password_hash.
   */
  async updateUser(userId, patch, tx) {
    const cleanId = assertNonEmpty9(userId, "User id");
    if (patch?.role !== void 0 || patch?.passwordHash !== void 0 || patch?.password !== void 0) {
      throw new AppDatabaseError({
        code: "FORBIDDEN_FIELD_UPDATE",
        httpStatus: 403,
        message: "Role and password fields cannot be modified via profile update."
      });
    }
    if (patch.name !== void 0) assertNonEmpty9(patch.name, "User name");
    try {
      return await this.runInTx(tx, async (client) => {
        const curRes = await client.query(`SELECT ${PUBLIC_USER_COLUMNS} FROM users WHERE id = $1 FOR UPDATE`, [
          cleanId
        ]);
        if (curRes.rows.length === 0) return null;
        const cur = mapPublicUserRow(curRes.rows[0]);
        const upd = await client.query(
          `UPDATE users
           SET name = $1,
               email = $2,
               phone = $3,
               roll_no = $4,
               employee_id = $5,
               class_id = $6,
               division_id = $7,
               must_change_password = $8,
               updated_at = NOW()
           WHERE id = $9
           RETURNING ${PUBLIC_USER_COLUMNS}`,
          [
            patch.name !== void 0 ? patch.name.trim() : cur.name,
            patch.email !== void 0 ? patch.email ? String(patch.email).trim() : null : cur.email,
            patch.phone !== void 0 ? patch.phone ? String(patch.phone).trim() : null : cur.phone,
            patch.rollNo !== void 0 ? patch.rollNo : cur.rollNo,
            patch.employeeId !== void 0 ? patch.employeeId : cur.employeeId,
            patch.classId !== void 0 ? patch.classId : cur.classId,
            patch.divisionId !== void 0 ? patch.divisionId : cur.divisionId,
            patch.mustChangePassword !== void 0 ? Boolean(patch.mustChangePassword) : cur.mustChangePassword,
            cleanId
          ]
        );
        return mapPublicUserRow(upd.rows[0]);
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async updatePasswordHash(userId, passwordHash, mustChangePassword, tx) {
    const cleanId = assertNonEmpty9(userId, "User id");
    const cleanHash = assertNonEmpty9(passwordHash, "Password hash");
    try {
      const res = await this.query(
        tx,
        "UPDATE users SET password_hash = $1, must_change_password = $2, updated_at = NOW() WHERE id = $3",
        [cleanHash, Boolean(mustChangePassword), cleanId]
      );
      return (res.rowCount ?? 0) > 0;
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async deleteUser(userId, audit, tx) {
    const cleanId = assertNonEmpty9(userId, "User id");
    const auditId = assertNonEmpty9(audit?.id, "Audit id");
    try {
      return await this.runInTx(tx, async (client) => {
        const delRes = await client.query("DELETE FROM users WHERE id = $1", [cleanId]);
        if ((delRes.rowCount ?? 0) === 0) return false;
        await client.query(
          `INSERT INTO deleted_credential_audits
             (id, deleted_user_id, deleted_user_name, role, identifier, deleted_by, reason)
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [
            auditId,
            cleanId,
            audit.deletedUserName,
            audit.role,
            audit.identifier,
            audit.deletedBy,
            audit.reason ?? null
          ]
        );
        return true;
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  // ---------------------------------------------------------------------------
  // Parent-Child Relationships
  // ---------------------------------------------------------------------------
  async verifyParentAndStudentRoles(client, parentId, studentId) {
    if (parentId === studentId) {
      throw new AppDatabaseError({
        code: "INVALID_RELATIONSHIP",
        httpStatus: 400,
        message: "A user cannot be linked to themselves."
      });
    }
    const res = await client.query("SELECT id, role FROM users WHERE id = ANY($1::text[])", [[parentId, studentId]]);
    const parent = res.rows.find((r) => r.id === parentId);
    const student = res.rows.find((r) => r.id === studentId);
    if (!parent) {
      throw new AppDatabaseError({ code: "NOT_FOUND", httpStatus: 404, message: `Parent "${parentId}" not found.` });
    }
    if (parent.role !== "parent") {
      throw new AppDatabaseError({
        code: "INVALID_ROLE",
        httpStatus: 400,
        message: `User "${parentId}" does not have parent role.`
      });
    }
    if (!student) {
      throw new AppDatabaseError({ code: "NOT_FOUND", httpStatus: 404, message: `Student "${studentId}" not found.` });
    }
    if (student.role !== "student") {
      throw new AppDatabaseError({
        code: "INVALID_ROLE",
        httpStatus: 400,
        message: `User "${studentId}" does not have student role.`
      });
    }
  }
  async getLinkedChildIds(parentId, tx) {
    const cleanId = assertNonEmpty9(parentId, "Parent id");
    try {
      const res = await this.query(
        tx,
        "SELECT student_id FROM parent_children WHERE parent_id = $1 ORDER BY student_id ASC",
        [cleanId]
      );
      return res.rows.map((r) => String(r.student_id));
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async getLinkedParentIds(studentId, tx) {
    const cleanId = assertNonEmpty9(studentId, "Student id");
    try {
      const res = await this.query(
        tx,
        "SELECT parent_id FROM parent_children WHERE student_id = $1 ORDER BY parent_id ASC",
        [cleanId]
      );
      return res.rows.map((r) => String(r.parent_id));
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async linkParentChild(parentId, studentId, tx) {
    const pId = assertNonEmpty9(parentId, "Parent id");
    const sId = assertNonEmpty9(studentId, "Student id");
    try {
      await this.runInTx(tx, async (client) => {
        await this.verifyParentAndStudentRoles(client, pId, sId);
        await client.query(
          "INSERT INTO parent_children (parent_id, student_id) VALUES ($1, $2)",
          [pId, sId]
        );
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async unlinkParentChild(parentId, studentId, tx) {
    const pId = assertNonEmpty9(parentId, "Parent id");
    const sId = assertNonEmpty9(studentId, "Student id");
    try {
      const res = await this.query(
        tx,
        "DELETE FROM parent_children WHERE parent_id = $1 AND student_id = $2",
        [pId, sId]
      );
      return (res.rowCount ?? 0) > 0;
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async replaceParentChildren(parentId, studentIds, tx) {
    const pId = assertNonEmpty9(parentId, "Parent id");
    const uniqueStudents = [...new Set((studentIds || []).map((s) => assertNonEmpty9(s, "Student id")))];
    try {
      await this.runInTx(tx, async (client) => {
        const pRes = await client.query("SELECT id, role FROM users WHERE id = $1 FOR UPDATE", [pId]);
        if (pRes.rows.length === 0) {
          throw new AppDatabaseError({ code: "NOT_FOUND", httpStatus: 404, message: `Parent "${pId}" not found.` });
        }
        if (pRes.rows[0].role !== "parent") {
          throw new AppDatabaseError({
            code: "INVALID_ROLE",
            httpStatus: 400,
            message: `User "${pId}" does not have parent role.`
          });
        }
        for (const sId of uniqueStudents) {
          await this.verifyParentAndStudentRoles(client, pId, sId);
        }
        await client.query("DELETE FROM parent_children WHERE parent_id = $1", [pId]);
        for (const sId of uniqueStudents) {
          await client.query("INSERT INTO parent_children (parent_id, student_id) VALUES ($1, $2)", [pId, sId]);
        }
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  // ---------------------------------------------------------------------------
  // Teacher Assignments
  // ---------------------------------------------------------------------------
  async validateTeacherAssignmentRefs(client, a) {
    const teacherId = assertNonEmpty9(a?.teacherId, "Teacher id");
    const classId = assertNonEmpty9(a?.classId, "Class id");
    const subjectId = assertNonEmpty9(a?.subjectId, "Subject id");
    const divisionId = a?.divisionId && String(a.divisionId).trim() !== "" && a.divisionId !== "all" ? String(a.divisionId).trim() : null;
    const tRes = await client.query("SELECT id, role FROM users WHERE id = $1", [teacherId]);
    if (tRes.rows.length === 0 || tRes.rows[0].role !== "teacher") {
      throw new AppDatabaseError({
        code: "INVALID_TEACHER",
        httpStatus: 400,
        message: `User "${teacherId}" is not a valid teacher.`
      });
    }
    const cRes = await client.query("SELECT id FROM classes WHERE id = $1", [classId]);
    if (cRes.rows.length === 0) {
      throw new AppDatabaseError({ code: "NOT_FOUND", httpStatus: 400, message: `Class "${classId}" not found.` });
    }
    const sRes = await client.query("SELECT id FROM subjects WHERE id = $1", [subjectId]);
    if (sRes.rows.length === 0) {
      throw new AppDatabaseError({ code: "NOT_FOUND", httpStatus: 400, message: `Subject "${subjectId}" not found.` });
    }
    if (divisionId !== null) {
      const dRes = await client.query("SELECT id, class_id FROM divisions WHERE id = $1", [divisionId]);
      if (dRes.rows.length === 0 || dRes.rows[0].class_id !== classId) {
        throw new AppDatabaseError({
          code: "INVALID_DIVISION_CLASS_MISMATCH",
          httpStatus: 400,
          message: `Division "${divisionId}" does not belong to class "${classId}".`
        });
      }
    }
    return { teacherId, classId, divisionId, subjectId };
  }
  async getTeacherAssignments(teacherId, tx) {
    const cleanId = assertNonEmpty9(teacherId, "Teacher id");
    try {
      const res = await this.query(
        tx,
        "SELECT teacher_id, class_id, division_id, subject_id FROM teacher_assignments WHERE teacher_id = $1 ORDER BY class_id ASC, subject_id ASC",
        [cleanId]
      );
      return res.rows.map((r) => ({
        teacherId: String(r.teacher_id),
        classId: String(r.class_id),
        divisionId: r.division_id ?? null,
        subjectId: String(r.subject_id)
      }));
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async listTeachersByClassOrSubject(filters, tx) {
    const classId = assertNonEmpty9(filters?.classId, "Class id");
    const params = [classId];
    const clauses = ["ta.class_id = $1", "u.role = 'teacher'"];
    if (filters.divisionId) {
      params.push(filters.divisionId.trim());
      clauses.push(`(ta.division_id IS NULL OR ta.division_id = $${params.length})`);
    }
    if (filters.subjectId) {
      params.push(filters.subjectId.trim());
      clauses.push(`ta.subject_id = $${params.length}`);
    }
    try {
      const res = await this.query(
        tx,
        `SELECT DISTINCT ${PUBLIC_USER_COLUMNS.split(",").map((c) => `u.${c.trim()}`).join(", ")}
         FROM users u
         INNER JOIN teacher_assignments ta ON ta.teacher_id = u.id
         WHERE ${clauses.join(" AND ")}
         ORDER BY u.name ASC, u.id ASC`,
        params
      );
      return res.rows.map(mapPublicUserRow);
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async addTeacherAssignment(assignment, tx) {
    try {
      return await this.runInTx(tx, async (client) => {
        const clean = await this.validateTeacherAssignmentRefs(client, assignment);
        const res = await client.query(
          `INSERT INTO teacher_assignments (teacher_id, class_id, division_id, subject_id)
           VALUES ($1, $2, $3, $4)
           RETURNING teacher_id, class_id, division_id, subject_id`,
          [clean.teacherId, clean.classId, clean.divisionId, clean.subjectId]
        );
        return {
          teacherId: String(res.rows[0].teacher_id),
          classId: String(res.rows[0].class_id),
          divisionId: res.rows[0].division_id ?? null,
          subjectId: String(res.rows[0].subject_id)
        };
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async removeTeacherAssignment(assignment, tx) {
    const teacherId = assertNonEmpty9(assignment?.teacherId, "Teacher id");
    const classId = assertNonEmpty9(assignment?.classId, "Class id");
    const subjectId = assertNonEmpty9(assignment?.subjectId, "Subject id");
    const divKey = assignment?.divisionId ? String(assignment.divisionId).trim() : "";
    try {
      const res = await this.query(
        tx,
        `DELETE FROM teacher_assignments
         WHERE teacher_id = $1 AND class_id = $2 AND subject_id = $3 AND COALESCE(division_id, '') = $4`,
        [teacherId, classId, subjectId, divKey]
      );
      return (res.rowCount ?? 0) > 0;
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async replaceTeacherAssignments(teacherId, assignments, tx) {
    const cleanTeacherId = assertNonEmpty9(teacherId, "Teacher id");
    try {
      await this.runInTx(tx, async (client) => {
        const tRes = await client.query("SELECT id, role FROM users WHERE id = $1 FOR UPDATE", [cleanTeacherId]);
        if (tRes.rows.length === 0 || tRes.rows[0].role !== "teacher") {
          throw new AppDatabaseError({
            code: "INVALID_TEACHER",
            httpStatus: 400,
            message: `User "${cleanTeacherId}" is not a valid teacher.`
          });
        }
        const validated = [];
        for (const item of assignments || []) {
          validated.push(
            await this.validateTeacherAssignmentRefs(client, { ...item, teacherId: cleanTeacherId })
          );
        }
        await client.query("DELETE FROM teacher_assignments WHERE teacher_id = $1", [cleanTeacherId]);
        for (const v of validated) {
          await client.query(
            "INSERT INTO teacher_assignments (teacher_id, class_id, division_id, subject_id) VALUES ($1, $2, $3, $4)",
            [v.teacherId, v.classId, v.divisionId, v.subjectId]
          );
        }
      });
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  // ---------------------------------------------------------------------------
  // Bonus Points & Login Audits
  // ---------------------------------------------------------------------------
  async adjustStudentBonusPoints(studentId, delta, tx) {
    const cleanId = assertNonEmpty9(studentId, "Student id");
    const numericDelta = Number(delta);
    if (!Number.isFinite(numericDelta)) {
      throw new AppDatabaseError({ code: "VALIDATION_ERROR", httpStatus: 400, message: "Invalid bonus delta." });
    }
    try {
      const res = await this.query(
        tx,
        `UPDATE users
         SET bonus_points = GREATEST(0, bonus_points + $1), updated_at = NOW()
         WHERE id = $2 AND role = 'student'
         RETURNING bonus_points`,
        [numericDelta, cleanId]
      );
      if (res.rows.length === 0) {
        throw new AppDatabaseError({ code: "NOT_FOUND", httpStatus: 404, message: `Student "${cleanId}" not found.` });
      }
      return Number(res.rows[0].bonus_points);
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async recordLoginAudit(audit, tx) {
    const id = assertNonEmpty9(audit?.id, "Audit id");
    const role = assertNonEmpty9(audit?.role, "Audit role");
    const identifier = assertNonEmpty9(audit?.identifier, "Audit identifier");
    if (audit?.status !== "Success" && audit?.status !== "Failed") {
      throw new AppDatabaseError({ code: "VALIDATION_ERROR", httpStatus: 400, message: "Invalid audit status." });
    }
    try {
      await this.query(
        tx,
        `INSERT INTO login_audits
           (id, occurred_at, user_id, user_name, role, identifier, ip_address, user_agent, status, failure_reason)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
          id,
          audit.occurredAt || (/* @__PURE__ */ new Date()).toISOString(),
          audit.userId ?? null,
          audit.userName ?? null,
          role,
          identifier,
          audit.ipAddress ?? null,
          audit.userAgent ?? null,
          audit.status,
          audit.failureReason ?? null
        ]
      );
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
  async listLoginAudits(filters = {}, pagination, tx) {
    const { page, limit, offset } = normalizePagination10(pagination);
    const clauses = [];
    const params = [];
    if (filters.userId) {
      params.push(filters.userId.trim());
      clauses.push(`user_id = $${params.length}`);
    }
    if (filters.status) {
      params.push(filters.status);
      clauses.push(`status = $${params.length}`);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    try {
      const countRes = await this.query(tx, `SELECT COUNT(*)::int AS total FROM login_audits ${where}`, params);
      const total = Number(countRes.rows[0]?.total ?? 0);
      const listParams = [...params, limit, offset];
      const listRes = await this.query(
        tx,
        `SELECT id, occurred_at, user_id, user_name, role, identifier, ip_address, user_agent, status, failure_reason
         FROM login_audits ${where}
         ORDER BY occurred_at DESC, id ASC
         LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
        listParams
      );
      return {
        items: listRes.rows.map(mapLoginAuditRow),
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit))
      };
    } catch (err) {
      throw mapPostgresError(err);
    }
  }
};

// server/postgres/adapter.ts
var PostgresAdapter = class _PostgresAdapter {
  constructor(poolManager = new PostgresPoolManager()) {
    this.poolManager = poolManager;
    this.mode = "postgres";
    this.bundle = null;
    this.tracker = null;
  }
  /**
   * Convenience factory for isolated testing with a pre-created PoolLike (e.g. stateful mock).
   */
  static fromPool(pool3) {
    const manager = new PostgresPoolManager(() => pool3);
    return new _PostgresAdapter(manager);
  }
  get repositories() {
    if (!this.bundle) {
      const pool3 = this.poolManager.getPool();
      this.bundle = {
        academicStructure: new PostgresAcademicStructureRepository(pool3),
        userAuth: new PostgresUserAuthRepository(pool3),
        questionBank: new PostgresQuestionBankRepository(pool3),
        exams: new PostgresExamRepository(pool3),
        attemptsAndSubmissions: new PostgresAttemptSubmissionRepository(pool3),
        notifications: new PostgresNotificationRepository(pool3),
        communications: new PostgresCommunicationRepository(pool3),
        storageMetadata: new PostgresStorageMetadataRepository(pool3),
        audits: new PostgresAuditRepository(pool3)
      };
    }
    return this.bundle;
  }
  getMigrationTracker() {
    if (!this.tracker) {
      this.poolManager.getPool();
      this.tracker = new MigrationTracker();
    }
    return this.tracker;
  }
  async initialize(env = process.env) {
    await this.poolManager.initialize(env);
    void this.repositories;
  }
  async healthCheck() {
    return this.poolManager.healthCheck();
  }
  getPoolStats() {
    return this.poolManager.getPoolStats();
  }
  async shutdown() {
    this.bundle = null;
    this.tracker = null;
    await this.poolManager.shutdown();
  }
  async withTransaction(fn, options) {
    return withTransaction(this.poolManager.getPool(), fn, options);
  }
};

// server/storage/runtime-storage.ts
var RuntimeStorageManager = class {
  constructor() {
    this.adapter = null;
    this.activeMode = null;
  }
  isInitialized() {
    return this.adapter !== null && this.activeMode !== null;
  }
  getMode() {
    if (!this.activeMode) {
      throw new Error("RuntimeStorageManager is not initialized.");
    }
    return this.activeMode;
  }
  getAdapter() {
    if (!this.adapter) {
      throw new Error("RuntimeStorageManager is not initialized.");
    }
    return this.adapter;
  }
  getRepositories() {
    return this.getAdapter().repositories;
  }
  async initialize(options) {
    if (this.adapter) {
      return this.adapter;
    }
    const env = options.env ?? process.env;
    const configResult = resolveStorageConfig(env);
    if (!configResult.ok) {
      throw new Error(configResult.error);
    }
    if (configResult.mode === "postgres") {
      const poolManager = options.postgresPoolFactory ? new PostgresPoolManager(options.postgresPoolFactory) : new PostgresPoolManager();
      const pgAdapter = new PostgresAdapter(poolManager);
      await pgAdapter.initialize(env);
      this.adapter = pgAdapter;
      this.activeMode = "postgres";
      return pgAdapter;
    }
    const jsonAdapter = new JsonStorageAdapter(options.stateFilePath, options.jsonHooks);
    await jsonAdapter.initialize();
    this.adapter = jsonAdapter;
    this.activeMode = "json";
    return jsonAdapter;
  }
  async healthCheck() {
    if (!this.adapter || !this.activeMode) {
      return { ok: false, mode: "uninitialized", host: null, latencyMs: 0, error: "Storage not initialized" };
    }
    const res = await this.adapter.healthCheck();
    return { ...res, mode: this.activeMode };
  }
  getPoolStats() {
    if (!this.adapter || typeof this.adapter.getPoolStats !== "function") {
      return null;
    }
    return this.adapter.getPoolStats();
  }
  async withTransaction(fn, options) {
    return this.getAdapter().withTransaction(fn, options);
  }
  async shutdown() {
    if (!this.adapter) return;
    const active = this.adapter;
    this.adapter = null;
    this.activeMode = null;
    await active.shutdown();
  }
};

// server/storage/pg-error-http.ts
function sendPgRouteError(res, err) {
  if (err instanceof AppDatabaseError) {
    return res.status(err.httpStatus).json({
      error: err.message,
      code: err.code
    });
  }
  return res.status(500).json({
    error: "Internal database error.",
    code: "DB_INTERNAL_ERROR"
  });
}

// server/ops/logger.ts
var SENSITIVE_KEY_PATTERN = /^(password|rawPassword|passwordHash|token|accessToken|refreshToken|jwt|jwtSecret|secret|authorization|cookie|connectionString|databaseUrl|pgPassword|apiKey)$/i;
function sanitizeLogText(input) {
  if (!input) return input;
  return input.replace(/postgres(?:ql)?:\/\/([^:\s/@]+):([^@\s/]+)@/gi, "postgresql://$1:***REDACTED***@").replace(/Bearer\s+[A-Za-z0-9\-_]+\.[A-Za-z0-9\-_]+\.[A-Za-z0-9\-_]+/gi, "Bearer ***REDACTED***").replace(/Bearer\s+[^\s"']+/gi, "Bearer ***REDACTED***").replace(/(PGPASSWORD|JWT_SECRET|DATABASE_URL|API_KEY)\s*=\s*[^\s"';]+/gi, "$1=***REDACTED***").replace(/(password|token|secret)\s*[:=]\s*["']?[^"'\s,}]+["']?/gi, "$1=***REDACTED***");
}
function sanitizeLogValue(value, depth = 0) {
  if (depth > 4) return "[TRUNCATED]";
  if (value === null || value === void 0) return value;
  if (typeof value === "string") return sanitizeLogText(value);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (value instanceof Error) {
    return sanitizeLogText(value.message);
  }
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => sanitizeLogValue(item, depth + 1));
  }
  if (typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SENSITIVE_KEY_PATTERN.test(k)) {
        out[k] = "***REDACTED***";
      } else {
        out[k] = sanitizeLogValue(v, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}
function formatStructuredLog(level, payload) {
  const safePayload = sanitizeLogValue(payload);
  const record = {
    timestamp: (/* @__PURE__ */ new Date()).toISOString(),
    level,
    service: "nexus-ranaji-exam-server",
    environment: process.env.NODE_ENV || "development",
    ...safePayload
  };
  return JSON.stringify(record);
}
var opsLogger = {
  info(payload) {
    try {
      console.log(formatStructuredLog("info", payload));
    } catch {
    }
  },
  warn(payload) {
    try {
      console.warn(formatStructuredLog("warn", payload));
    } catch {
    }
  },
  error(payload) {
    try {
      console.error(formatStructuredLog("error", payload));
    } catch {
    }
  },
  security(payload) {
    try {
      console.warn(formatStructuredLog("security", payload));
    } catch {
    }
  }
};

// server/ops/bcrypt-worker.ts
import os from "node:os";
import { Worker } from "node:worker_threads";
import { createRequire } from "node:module";
import bcrypt from "bcryptjs";
var MAX_WORKERS = Math.max(2, Math.min(8, os.cpus().length || 4));
var MAX_PENDING_TASKS = 2e3;
var TASK_TIMEOUT_MS = 6e4;
var WORKER_CODE = `
const { parentPort } = require('node:worker_threads');
const bcrypt = require('bcryptjs');

parentPort.on('message', (msg) => {
  const { id, op, a, b } = msg;
  try {
    const result = op === 'compare'
      ? bcrypt.compareSync(a, b)
      : bcrypt.hashSync(a, b);
    parentPort.postMessage({ id, ok: true, result });
  } catch (err) {
    parentPort.postMessage({ id, ok: false, error: err && err.message ? err.message : 'bcrypt error' });
  }
});
`;
var BcryptWorkerPool = class {
  constructor() {
    this.workers = [];
    this.nextWorkerIdx = 0;
    this.nextTaskId = 1;
    this.pending = /* @__PURE__ */ new Map();
    this.disabled = false;
  }
  failWorkerTasks(workerIdx, reason) {
    for (const [id, task] of this.pending.entries()) {
      if (task.workerIdx === workerIdx) {
        clearTimeout(task.timer);
        this.pending.delete(id);
        task.reject(new Error(reason));
      }
    }
  }
  ensureWorkers() {
    if (this.disabled) return false;
    if (this.workers.length > 0) return true;
    try {
      const req = createRequire(import.meta.url);
      req.resolve("bcryptjs");
      for (let i = 0; i < MAX_WORKERS; i++) {
        const workerIdx = i;
        const w = new Worker(WORKER_CODE, { eval: true });
        w.unref();
        w.on("message", (msg) => {
          const task = this.pending.get(msg.id);
          if (!task) return;
          clearTimeout(task.timer);
          this.pending.delete(msg.id);
          if (msg.ok) task.resolve(msg.result);
          else task.reject(new Error(msg.error || "bcrypt worker error"));
        });
        w.on("error", (err) => {
          this.disabled = true;
          this.failWorkerTasks(workerIdx, err?.message || "bcrypt worker error");
        });
        w.on("exit", (code) => {
          if (code !== 0) {
            this.disabled = true;
            this.failWorkerTasks(workerIdx, `bcrypt worker exited with code ${code}`);
          }
        });
        this.workers.push(w);
      }
      return true;
    } catch {
      this.disabled = true;
      return false;
    }
  }
  run(op, a, b) {
    if (this.pending.size >= MAX_PENDING_TASKS) {
      return Promise.reject(new Error("Password verification queue is busy; please retry."));
    }
    if (!this.ensureWorkers() || this.workers.length === 0) {
      return op === "compare" ? bcrypt.compare(a, String(b)) : bcrypt.hash(a, Number(b));
    }
    const id = this.nextTaskId++;
    const workerIdx = this.nextWorkerIdx % this.workers.length;
    const worker = this.workers[workerIdx];
    this.nextWorkerIdx = (this.nextWorkerIdx + 1) % this.workers.length;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          reject(new Error("Password verification timed out."));
        }
      }, TASK_TIMEOUT_MS);
      timer.unref();
      this.pending.set(id, { workerIdx, timer, resolve, reject });
      worker.postMessage({ id, op, a, b });
    });
  }
};
var pool2 = new BcryptWorkerPool();
function comparePasswordAsync(plain, hash) {
  return pool2.run("compare", plain, hash);
}
function hashPasswordAsync(plain, rounds = 12) {
  return pool2.run("hash", plain, rounds);
}

// server/ops/metrics.ts
var OpsMetricsCollector = class {
  constructor() {
    this.startedAt = (/* @__PURE__ */ new Date()).toISOString();
    this.totalRequests = 0;
    this.status2xx3xx = 0;
    this.status4xx = 0;
    this.status5xx = 0;
    this.totalLatencyMs = 0;
    this.maxLatencyMs = 0;
    this.authFailures401 = 0;
    this.forbidden403 = 0;
    this.rateLimited429 = 0;
    this.adminActions = 0;
    this.submissionsAttempted = 0;
    this.submissionsSucceeded = 0;
    this.submissionsFailed = 0;
  }
  recordRequest(statusCode, latencyMs) {
    this.totalRequests += 1;
    const safeLatency = Number.isFinite(latencyMs) && latencyMs >= 0 ? latencyMs : 0;
    this.totalLatencyMs += safeLatency;
    if (safeLatency > this.maxLatencyMs) {
      this.maxLatencyMs = safeLatency;
    }
    if (statusCode >= 500) {
      this.status5xx += 1;
    } else if (statusCode >= 400) {
      this.status4xx += 1;
    } else {
      this.status2xx3xx += 1;
    }
  }
  recordSecurityEvent(kind) {
    if (kind === "auth_401") this.authFailures401 += 1;
    else if (kind === "forbidden_403") this.forbidden403 += 1;
    else if (kind === "rate_limit_429") this.rateLimited429 += 1;
    else if (kind === "admin_action") this.adminActions += 1;
  }
  recordSubmission(statusCode) {
    this.submissionsAttempted += 1;
    if (statusCode >= 200 && statusCode < 400) {
      this.submissionsSucceeded += 1;
    } else if (statusCode >= 500 || statusCode === 400 || statusCode === 403 || statusCode === 404 || statusCode === 409) {
      this.submissionsFailed += 1;
    }
  }
  getSnapshot(storage, extras) {
    const avgLatencyMs = this.totalRequests > 0 ? Math.round(this.totalLatencyMs / this.totalRequests * 100) / 100 : 0;
    const mem = process.memoryUsage();
    const alerts = [];
    if (!storage.healthy) {
      alerts.push({
        code: "STORAGE_UNHEALTHY",
        severity: "SEV-1",
        message: `Storage health check failed in ${storage.mode} mode.`
      });
    }
    if (storage.pool && storage.pool.waitingCount > 0) {
      alerts.push({
        code: "PG_POOL_SATURATION",
        severity: "SEV-2",
        message: `PostgreSQL pool has ${storage.pool.waitingCount} waiting request(s).`
      });
    }
    if (this.status5xx > 0) {
      alerts.push({
        code: "HTTP_5XX_ERRORS",
        severity: "SEV-2",
        message: `Recorded ${this.status5xx} HTTP 5xx server error(s) since process start.`
      });
    }
    if (this.submissionsFailed > 0) {
      alerts.push({
        code: "SUBMISSION_FAILURES_DETECTED",
        severity: "SEV-2",
        message: `Recorded ${this.submissionsFailed} failed exam submission request(s) since process start.`
      });
    }
    if (this.rateLimited429 >= 5) {
      alerts.push({
        code: "LOGIN_RATE_LIMIT_SPIKE",
        severity: "SEV-2",
        message: `Recorded ${this.rateLimited429} rate-limited login attempt(s).`
      });
    }
    if (extras?.backupStatus?.status === "failed") {
      alerts.push({
        code: "BACKUP_FAILED",
        severity: "SEV-2",
        message: "Latest recorded database backup verification failed."
      });
    }
    return {
      note: "In-memory aggregate metrics; counters reset on process restart.",
      startedAt: this.startedAt,
      uptimeSeconds: Math.round(process.uptime()),
      requests: {
        total: this.totalRequests,
        status2xx3xx: this.status2xx3xx,
        status4xx: this.status4xx,
        status5xx: this.status5xx,
        avgLatencyMs,
        maxLatencyMs: this.maxLatencyMs
      },
      securityEvents: {
        authFailures401: this.authFailures401,
        forbidden403: this.forbidden403,
        rateLimited429: this.rateLimited429,
        adminActions: this.adminActions
      },
      submissions: {
        attempted: this.submissionsAttempted,
        succeeded: this.submissionsSucceeded,
        failed: this.submissionsFailed
      },
      storage,
      ...extras?.uploadStorage ? { uploadStorage: extras.uploadStorage } : {},
      ...extras?.backupStatus ? { backupStatus: extras.backupStatus } : {},
      processMemory: {
        rssMb: Math.round(mem.rss / (1024 * 1024) * 100) / 100,
        heapUsedMb: Math.round(mem.heapUsed / (1024 * 1024) * 100) / 100
      },
      alerts
    };
  }
};
var opsMetrics = new OpsMetricsCollector();

// server/services/pdf-extractor.ts
import zlib from "node:zlib";
function decodePdfLiteralString(raw) {
  return raw.replace(/\\n/g, "\n").replace(/\\r/g, "\r").replace(/\\t/g, "	").replace(/\\\(/g, "(").replace(/\\\)/g, ")").replace(/\\\\/g, "\\").replace(/\\([0-7]{1,3})/g, (_, oct) => String.fromCharCode(parseInt(oct, 8)));
}
function extractTextFromPdfStreamContent(content) {
  const chunks = [];
  const tjMatches = content.matchAll(/\((?:\\.|[^\\()])*\)\s*Tj/g);
  for (const m of tjMatches) {
    const inner = m[0].replace(/\)\s*Tj$/, "").slice(1);
    const decoded = decodePdfLiteralString(inner).trim();
    if (decoded) chunks.push(decoded);
  }
  const tjArrayMatches = content.matchAll(/\[((?:\\.|[^\]])*?)\]\s*TJ/g);
  for (const m of tjArrayMatches) {
    const inner = m[1];
    const parts = [];
    for (const strMatch of inner.matchAll(/\((?:\\.|[^\\()])*\)/g)) {
      parts.push(decodePdfLiteralString(strMatch[0].slice(1, -1)));
    }
    const joined = parts.join("").trim();
    if (joined) chunks.push(joined);
  }
  return chunks;
}
function extractTextFromPdfBuffer(pdfBuffer, maxChars = 24e3) {
  if (!Buffer.isBuffer(pdfBuffer) || pdfBuffer.length === 0) {
    throw new Error("Uploaded PDF buffer is empty.");
  }
  const header = pdfBuffer.subarray(0, 8).toString("latin1");
  if (!header.includes("%PDF-")) {
    throw new Error("Invalid PDF file: missing %PDF- header.");
  }
  const rawLatin1 = pdfBuffer.toString("latin1");
  const collected = [];
  const streamRegex = /<<([\s\S]*?)>>\s*stream\r?\n([\s\S]*?)\r?\nendstream/g;
  let match;
  while ((match = streamRegex.exec(rawLatin1)) !== null) {
    const dict = match[1] || "";
    const streamBody = match[2] || "";
    let decodedStream = streamBody;
    if (/\/FlateDecode\b/.test(dict)) {
      try {
        const compressed = Buffer.from(streamBody, "latin1");
        const inflated = zlib.inflateSync(compressed);
        decodedStream = inflated.toString("latin1");
      } catch {
        try {
          const compressed = Buffer.from(streamBody, "latin1");
          const inflated = zlib.inflateRawSync(compressed);
          decodedStream = inflated.toString("latin1");
        } catch {
          continue;
        }
      }
    }
    const extracted = extractTextFromPdfStreamContent(decodedStream);
    if (extracted.length > 0) {
      collected.push(...extracted);
    }
  }
  if (collected.length === 0) {
    collected.push(...extractTextFromPdfStreamContent(rawLatin1));
  }
  const combined = collected.join(" ").replace(/\s+/g, " ").replace(/[^\x20-\x7E\n]/g, " ").trim();
  if (combined.length < 20) {
    throw new Error(
      "Could not extract readable text from the uploaded PDF. Please upload a text-based PDF (not a scanned image-only PDF) or paste chapter notes."
    );
  }
  return combined.slice(0, maxChars);
}

// server/services/pdf-upload.ts
import crypto2 from "node:crypto";
import fs3 from "node:fs";
import path3 from "node:path";
var MAX_PDF_UPLOAD_BYTES = 524288e3;
var PdfUploadError = class extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
    this.name = "PdfUploadError";
  }
};
function sanitizeBaseName(rawName) {
  const base = path3.basename(rawName || "document.pdf", path3.extname(rawName || ""));
  return base.replace(/[^a-zA-Z0-9_-]/g, "_").replace(/^_+/, "").slice(0, 40) || "document";
}
async function streamPdfUploadToDisk(req, uploadDir, options) {
  const contentType = String(req.headers["content-type"] || "");
  const contentLengthHeader = req.headers["content-length"];
  if (contentLengthHeader) {
    const declaredLen = Number(contentLengthHeader);
    const overhead = contentType.includes("multipart/form-data") ? 65536 : 0;
    if (Number.isFinite(declaredLen) && declaredLen > MAX_PDF_UPLOAD_BYTES + overhead) {
      throw new PdfUploadError(
        413,
        `File exceeds maximum 500 MB PDF upload limit (${MAX_PDF_UPLOAD_BYTES.toLocaleString()} bytes).`
      );
    }
  }
  let visibility = options?.defaultVisibility || "private";
  let originalFilename = options?.headerFilename || "document.pdf";
  const boundaryMatch = contentType.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
  const isMultipart = contentType.toLowerCase().includes("multipart/form-data") && Boolean(boundaryMatch);
  const boundary = boundaryMatch ? boundaryMatch[1] || boundaryMatch[2] : "";
  const entropy = crypto2.randomBytes(12).toString("hex");
  const tempFileName = `.tmp-pdf-${Date.now()}-${entropy}.pdf`;
  const tempPath = path3.join(uploadDir, tempFileName);
  await fs3.promises.mkdir(uploadDir, { recursive: true });
  const writeStream = fs3.createWriteStream(tempPath, { flags: "wx", mode: 384 });
  let totalFileBytes = 0;
  let checkedMagicHeader = false;
  let headerTail = Buffer.alloc(0);
  const writeChunk = (chunk) => new Promise((resolve, reject) => {
    if (chunk.length === 0) return resolve();
    totalFileBytes += chunk.length;
    if (totalFileBytes > MAX_PDF_UPLOAD_BYTES) {
      return reject(
        new PdfUploadError(
          413,
          `File exceeds maximum 500 MB PDF upload limit (${MAX_PDF_UPLOAD_BYTES.toLocaleString()} bytes).`
        )
      );
    }
    if (!checkedMagicHeader) {
      headerTail = Buffer.concat([headerTail, chunk.subarray(0, 16)]);
      if (headerTail.length >= 5) {
        checkedMagicHeader = true;
        if (!headerTail.subarray(0, 5).toString("latin1").startsWith("%PDF-")) {
          return reject(new PdfUploadError(400, "Invalid file content: uploaded file must be a valid PDF (%PDF- header required)."));
        }
      }
    }
    if (!writeStream.write(chunk)) {
      writeStream.once("drain", resolve);
    } else {
      resolve();
    }
  });
  const cleanupTemp = async () => {
    try {
      writeStream.destroy();
    } catch {
    }
    try {
      if (fs3.existsSync(tempPath)) await fs3.promises.unlink(tempPath);
    } catch {
    }
  };
  try {
    if (!isMultipart) {
      for await (const rawChunk of req) {
        const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
        await writeChunk(buf);
      }
    } else {
      const boundaryBuf = Buffer.from(`--${boundary}`, "latin1");
      const endBoundaryBuf = Buffer.from(`\r
--${boundary}`, "latin1");
      let buffer = Buffer.alloc(0);
      let state = "preamble";
      let currentFieldName = "";
      let fieldValueChunks = [];
      let receivedFilePart = false;
      for await (const rawChunk of req) {
        const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
        buffer = Buffer.concat([buffer, chunk]);
        let progress = true;
        while (progress && state !== "done") {
          progress = false;
          if (state === "preamble") {
            const idx = buffer.indexOf(boundaryBuf);
            if (idx !== -1) {
              const afterBoundary = idx + boundaryBuf.length;
              if (buffer.length >= afterBoundary + 2) {
                const suffix = buffer.subarray(afterBoundary, afterBoundary + 2).toString("latin1");
                if (suffix === "--") {
                  state = "done";
                  break;
                }
                if (suffix === "\r\n") {
                  buffer = buffer.subarray(afterBoundary + 2);
                  state = "headers";
                  progress = true;
                }
              }
            } else if (buffer.length > boundaryBuf.length * 2) {
              buffer = buffer.subarray(buffer.length - boundaryBuf.length);
            }
          } else if (state === "headers") {
            const headerEnd = buffer.indexOf("\r\n\r\n");
            if (headerEnd !== -1) {
              const headerText = buffer.subarray(0, headerEnd).toString("utf8");
              buffer = buffer.subarray(headerEnd + 4);
              const nameMatch = headerText.match(/name="([^"]+)"/i);
              const fileMatch = headerText.match(/filename="([^"]*)"/i);
              currentFieldName = nameMatch ? nameMatch[1] : "";
              if (fileMatch) {
                if (receivedFilePart) {
                  throw new PdfUploadError(400, "Only one PDF file may be uploaded per request.");
                }
                receivedFilePart = true;
                originalFilename = fileMatch[1] || originalFilename;
                state = "file_body";
              } else {
                fieldValueChunks = [];
                state = "field_body";
              }
              progress = true;
            }
          } else if (state === "field_body") {
            const nextIdx = buffer.indexOf(endBoundaryBuf);
            if (nextIdx !== -1) {
              fieldValueChunks.push(buffer.subarray(0, nextIdx));
              const fieldVal = Buffer.concat(fieldValueChunks).toString("utf8").trim();
              if (currentFieldName === "visibility" && (fieldVal === "public" || fieldVal === "private")) {
                visibility = fieldVal;
              }
              buffer = buffer.subarray(nextIdx + 2);
              const afterBoundary = boundaryBuf.length;
              if (buffer.length >= afterBoundary + 2) {
                const suffix = buffer.subarray(afterBoundary, afterBoundary + 2).toString("latin1");
                if (suffix === "--") {
                  state = "done";
                } else if (suffix === "\r\n") {
                  buffer = buffer.subarray(afterBoundary + 2);
                  state = "headers";
                  progress = true;
                }
              }
            }
          } else if (state === "file_body") {
            const nextIdx = buffer.indexOf(endBoundaryBuf);
            if (nextIdx !== -1) {
              await writeChunk(buffer.subarray(0, nextIdx));
              buffer = buffer.subarray(nextIdx + 2);
              const afterBoundary = boundaryBuf.length;
              if (buffer.length >= afterBoundary + 2) {
                const suffix = buffer.subarray(afterBoundary, afterBoundary + 2).toString("latin1");
                if (suffix === "--") {
                  state = "done";
                } else if (suffix === "\r\n") {
                  buffer = buffer.subarray(afterBoundary + 2);
                  state = "headers";
                  progress = true;
                }
              } else {
                state = "preamble";
              }
            } else {
              const safeFlushLen = buffer.length - (endBoundaryBuf.length + 4);
              if (safeFlushLen > 0) {
                await writeChunk(buffer.subarray(0, safeFlushLen));
                buffer = buffer.subarray(safeFlushLen);
              }
            }
          }
        }
      }
      if (!receivedFilePart) {
        throw new PdfUploadError(400, "No PDF file part found in multipart upload.");
      }
    }
    if (totalFileBytes === 0 || !checkedMagicHeader) {
      throw new PdfUploadError(400, "Uploaded PDF file is empty or invalid.");
    }
    await new Promise((resolve, reject) => {
      writeStream.end(() => resolve());
      writeStream.on("error", reject);
    });
    const prefix = visibility === "private" ? "private-" : "";
    const finalFilename = `${prefix}${sanitizeBaseName(originalFilename)}-${entropy}.pdf`;
    const finalPath = path3.join(uploadDir, finalFilename);
    await fs3.promises.rename(tempPath, finalPath);
    return {
      filename: finalFilename,
      filePath: finalPath,
      size: totalFileBytes,
      visibility
    };
  } catch (err) {
    await cleanupTemp();
    throw err;
  }
}

// server/services/honors.ts
import crypto3 from "node:crypto";
var DEFAULT_COURSE_COMPLETION_CRITERIA = {
  minExamsPerSubject: 2,
  minAveragePercentage: 60,
  minPassRate: 100
};
function normalizeCourseCriteria(raw) {
  return {
    minExamsPerSubject: Math.max(2, Number(raw?.minExamsPerSubject ?? 2) || 2),
    minAveragePercentage: Math.min(100, Math.max(1, Number(raw?.minAveragePercentage ?? 60) || 60)),
    minPassRate: Math.min(100, Math.max(1, Number(raw?.minPassRate ?? 100) || 100))
  };
}
function resolveTierForPercentage(percentage, config) {
  const goldMin = Number(config?.goldMinPercentage ?? 90);
  const silverMin = Number(config?.silverMinPercentage ?? 75);
  const bronzeMin = Number(config?.bronzeMinPercentage ?? 60);
  if (percentage >= goldMin) return "Gold";
  if (percentage >= silverMin) return "Silver";
  if (percentage >= bronzeMin) return "Bronze";
  return null;
}
function evaluateStudentHonors(params) {
  const criteria = normalizeCourseCriteria(params.config?.courseCompletionCriteria);
  const validSubs = (params.submissions || []).filter(
    (s) => !s.rescheduled && !s.deleted && s.evaluationStatus !== "pending"
  );
  if (validSubs.length === 0) {
    return {
      earnedBadges: [],
      inProgressAchievements: [
        {
          code: "TIER-BRONZE",
          name: "Bronze Achievement (60\u201374%)",
          category: "Exam Excellence",
          description: "Score 60%+ on a published examination to earn your first Bronze badge.",
          progressLabel: "0 qualifying exams completed",
          progressPercentage: 0
        },
        {
          code: "TIER-SILVER",
          name: "Silver Achievement (75\u201389%)",
          category: "Exam Excellence",
          description: "Score 75%+ on a published examination.",
          progressLabel: "0 qualifying exams completed",
          progressPercentage: 0
        },
        {
          code: "TIER-GOLD",
          name: "Gold Achievement (90\u2013100%)",
          category: "Exam Excellence",
          description: "Score 90%+ on a published examination.",
          progressLabel: "0 qualifying exams completed",
          progressPercentage: 0
        },
        {
          code: "CONSISTENT-3",
          name: "Consistent Scholar (3 Passed Exams)",
          category: "Consistent Performance",
          description: "Pass at least 3 examinations.",
          progressLabel: "0 / 3 passed exams",
          progressPercentage: 0
        }
      ],
      subjectCompletion: [],
      newlyEligibleCertificates: [],
      issuedCertificates: params.existingCertificates,
      hasQualifyingActivity: false
    };
  }
  const badgeMap = /* @__PURE__ */ new Map();
  const subjectStats = /* @__PURE__ */ new Map();
  let totalPassed = 0;
  for (const sub of validSubs) {
    const exam = params.examsById.get(sub.examId);
    const subjectId = sub.subjectId || exam?.subjectId || "";
    const subjectName = params.subjectsById.get(subjectId)?.name || "Subject";
    const pct = Math.round(Number(sub.percentage || 0) * 100) / 100;
    const awardedAt = sub.submittedAt || (/* @__PURE__ */ new Date()).toISOString();
    if (sub.passed) totalPassed += 1;
    if (subjectId) {
      const prev = subjectStats.get(subjectId) || {
        totalPct: 0,
        count: 0,
        passedCount: 0,
        latestAt: awardedAt
      };
      prev.totalPct += pct;
      prev.count += 1;
      if (sub.passed) prev.passedCount += 1;
      if (awardedAt > prev.latestAt) prev.latestAt = awardedAt;
      subjectStats.set(subjectId, prev);
    }
    const tier = resolveTierForPercentage(pct, params.config);
    if (tier) {
      const key = `tier:${tier}:${sub.examId}`;
      badgeMap.set(key, {
        dedupeKey: key,
        badgeCode: `NRES-${tier.toUpperCase()}-${sub.examId.slice(-6)}`,
        badgeName: `${tier} Scholar \u2014 ${exam?.title || sub.examTitle || subjectName}`,
        tier,
        category: "Exam Excellence",
        description: `Verified ${pct}% score on ${exam?.title || sub.examTitle || subjectName}.`,
        examId: sub.examId,
        subjectId: subjectId || null,
        percentage: pct,
        awardedAt
      });
    }
    const chapterLabel = exam?.chapterName || sub.chapterName;
    if (sub.passed && chapterLabel) {
      const chKey = `chapter:${sub.examId}`;
      badgeMap.set(chKey, {
        dedupeKey: chKey,
        badgeCode: `NRES-CHAP-${sub.examId.slice(-6)}`,
        badgeName: `Chapter Completed: ${chapterLabel}`,
        tier: pct >= 90 ? "Gold" : pct >= 75 ? "Silver" : "Bronze",
        category: "Chapter Completion",
        description: `Passed chapter assessment "${chapterLabel}" (${subjectName}) with ${pct}%.`,
        examId: sub.examId,
        subjectId: subjectId || null,
        percentage: pct,
        awardedAt
      });
    }
  }
  if (totalPassed >= 3) {
    badgeMap.set("consistent:3", {
      dedupeKey: "consistent:3",
      badgeCode: "NRES-CONSISTENT-3",
      badgeName: "Consistent Academic Performer",
      tier: "Silver",
      category: "Consistent Performance",
      description: `Successfully passed ${totalPassed} verified examinations.`,
      examId: null,
      subjectId: null,
      percentage: null,
      awardedAt: validSubs[validSubs.length - 1]?.submittedAt || (/* @__PURE__ */ new Date()).toISOString()
    });
  }
  const existingCertBySubject = new Map(params.existingCertificates.map((c) => [c.subjectId, c]));
  const subjectCompletion = [];
  const newlyEligibleCertificates = [];
  for (const [subjectId, stats] of subjectStats.entries()) {
    const subjectName = params.subjectsById.get(subjectId)?.name || subjectId;
    const avgPct = Math.round(stats.totalPct / stats.count * 100) / 100;
    const passRate = Math.round(stats.passedCount / stats.count * 1e4) / 100;
    if (stats.count >= 2 && avgPct >= 80) {
      const mKey = `mastery:${subjectId}`;
      badgeMap.set(mKey, {
        dedupeKey: mKey,
        badgeCode: `NRES-MASTERY-${subjectId.toUpperCase().slice(0, 8)}`,
        badgeName: `${subjectName} Subject Mastery`,
        tier: avgPct >= 90 ? "Gold" : "Silver",
        category: "Subject Mastery",
        description: `Maintained ${avgPct}% average across ${stats.count} assessments in ${subjectName}.`,
        examId: null,
        subjectId,
        percentage: avgPct,
        awardedAt: stats.latestAt
      });
    }
    const remainingRequirements = [];
    if (stats.count < criteria.minExamsPerSubject) {
      remainingRequirements.push(
        `Complete ${criteria.minExamsPerSubject - stats.count} more exam(s) in ${subjectName} (${stats.count}/${criteria.minExamsPerSubject})`
      );
    }
    if (avgPct < criteria.minAveragePercentage) {
      remainingRequirements.push(
        `Reach ${criteria.minAveragePercentage}% subject average (currently ${avgPct}%)`
      );
    }
    if (passRate < criteria.minPassRate) {
      remainingRequirements.push(
        `Achieve ${criteria.minPassRate}% pass rate across subject exams (currently ${passRate}%)`
      );
    }
    const eligible = remainingRequirements.length === 0;
    const existingCert = existingCertBySubject.get(subjectId);
    let issuedCert = existingCert;
    if (eligible && !existingCert) {
      const certCode = `NRES-CERT-${(/* @__PURE__ */ new Date()).getFullYear()}-${subjectId.replace(/[^a-zA-Z0-9]/g, "").toUpperCase().slice(0, 6)}-${crypto3.randomBytes(3).toString("hex").toUpperCase()}`;
      issuedCert = {
        id: `cert-${crypto3.randomUUID()}`,
        certificateCode: certCode,
        studentId: params.studentId,
        subjectId,
        subjectName,
        classId: params.classId ?? null,
        completedExamsCount: stats.count,
        averagePercentage: avgPct,
        criteriaSnapshot: criteria,
        issuedAt: (/* @__PURE__ */ new Date()).toISOString()
      };
      newlyEligibleCertificates.push(issuedCert);
    }
    subjectCompletion.push({
      subjectId,
      subjectName,
      completedExams: stats.count,
      requiredExams: criteria.minExamsPerSubject,
      passedExams: stats.passedCount,
      averagePercentage: avgPct,
      passRate,
      eligibleForCertificate: eligible || Boolean(issuedCert),
      certificateIssued: Boolean(issuedCert),
      certificateCode: issuedCert?.certificateCode,
      issuedAt: issuedCert?.issuedAt,
      remainingRequirements: issuedCert ? [] : remainingRequirements
    });
  }
  const earnedBadges = Array.from(badgeMap.values());
  const inProgressAchievements = [];
  if (!earnedBadges.some((b) => b.tier === "Gold")) {
    inProgressAchievements.push({
      code: "TIER-GOLD",
      name: "Gold Achievement (90\u2013100%)",
      category: "Exam Excellence",
      description: "Score 90%+ on any published examination.",
      progressLabel: "Not yet earned",
      progressPercentage: 0
    });
  }
  if (totalPassed < 3) {
    inProgressAchievements.push({
      code: "CONSISTENT-3",
      name: "Consistent Scholar (3 Passed Exams)",
      category: "Consistent Performance",
      description: "Pass at least 3 verified examinations.",
      progressLabel: `${totalPassed} / 3 passed exams`,
      progressPercentage: Math.round(totalPassed / 3 * 100)
    });
  }
  const allIssuedCertificates = [
    ...params.existingCertificates.map((c) => ({
      ...c,
      subjectName: c.subjectName || params.subjectsById.get(c.subjectId)?.name || c.subjectId
    })),
    ...newlyEligibleCertificates
  ];
  return {
    earnedBadges,
    inProgressAchievements,
    subjectCompletion,
    newlyEligibleCertificates,
    issuedCertificates: allIssuedCertificates,
    hasQualifyingActivity: true
  };
}

// server.ts
var GeminiServicePool = class _GeminiServicePool {
  constructor() {
    this.keys = [];
    this.currentKeyIndex = 0;
    this.keyHealthLogs = [];
    this.modelCooldowns = /* @__PURE__ */ new Map();
    this.refreshKeyPool();
  }
  refreshKeyPool() {
    const rawPool = process.env.GEMINI_API_KEY_POOL || "";
    const singleKey = process.env.GEMINI_API_KEY || "";
    const extractedKeys = [];
    if (rawPool) {
      const parts = rawPool.split(",").map((k) => k.trim()).filter((k) => k.length > 5);
      extractedKeys.push(...parts);
    }
    if (singleKey && singleKey.trim().length > 5 && !extractedKeys.includes(singleKey.trim())) {
      extractedKeys.push(singleKey.trim());
    }
    this.keys = extractedKeys;
    if (this.currentKeyIndex >= this.keys.length) {
      this.currentKeyIndex = 0;
    }
    console.log(`[AI Key Pool] Initialized with ${this.keys.length} active API key(s).`);
  }
  /**
   * Tracks models that have reported 503 high demand so subsequent requests
   * automatically prioritize healthy fallback models without waiting.
   */
  markModelHighDemand(model, durationMs = 45e3) {
    this.modelCooldowns.set(model, Date.now() + durationMs);
    console.info(`[Gemini AI Service] Marked ${model} in temporary high-demand cooldown (${Math.round(durationMs / 1e3)}s).`);
  }
  isModelInCooldown(model) {
    const expiry = this.modelCooldowns.get(model);
    if (!expiry) return false;
    if (Date.now() > expiry) {
      this.modelCooldowns.delete(model);
      return false;
    }
    return true;
  }
  /**
   * Reorders candidate models so models not currently in cooldown are attempted first.
   */
  getCandidateModels(preferredList) {
    const available = [];
    const cooledDown = [];
    for (const m of preferredList) {
      if (this.isModelInCooldown(m)) {
        cooledDown.push(m);
      } else {
        available.push(m);
      }
    }
    return [...available, ...cooledDown];
  }
  getKeyHealthLogs() {
    return this.keyHealthLogs.slice(0, 50);
  }
  getPoolStatus() {
    return {
      totalKeys: this.keys.length,
      currentKeyIndex: this.currentKeyIndex,
      activeKeyMask: this.keys[this.currentKeyIndex] ? `${this.keys[this.currentKeyIndex].slice(0, 6)}...${this.keys[this.currentKeyIndex].slice(-4)}` : "None configured",
      logsCount: this.keyHealthLogs.length,
      modelsInCooldown: Array.from(this.modelCooldowns.entries()).filter(([_, exp]) => Date.now() < exp).map(([m]) => m)
    };
  }
  logKeyIssue(key, error, status) {
    const mask = key ? `${key.slice(0, 6)}...${key.slice(-4)}` : "UNKNOWN_KEY";
    const logEntry = {
      timestamp: (/* @__PURE__ */ new Date()).toISOString(),
      keyMask: mask,
      error: error?.message || String(error),
      status,
      details: `Failover triggered at index ${this.currentKeyIndex}. Retrying with next available pool key.`
    };
    this.keyHealthLogs.unshift(logEntry);
    if (this.keyHealthLogs.length > 50) this.keyHealthLogs.pop();
    console.warn(`[AI Key Pool] Warning: ${status} on key ${mask}.`, logEntry.details);
  }
  /**
   * Executes a prompt with automatic key failover across the key pool.
   * If retryOn503 is false, 503 high demand errors immediately fail fast so model fallback sequences
   * can switch to the next model without waiting.
   */
  async executeWithFailover(operation, options) {
    if (this.keys.length === 0) {
      this.refreshKeyPool();
    }
    if (this.keys.length === 0) {
      throw new Error("No Gemini API key available in GEMINI_API_KEY or GEMINI_API_KEY_POOL.");
    }
    const retryOn503 = options?.retryOn503 ?? true;
    const maxAttempts = Math.max(this.keys.length, 2);
    let lastError = null;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const activeKey = this.keys[this.currentKeyIndex % this.keys.length];
      const ai = new GoogleGenAI({
        apiKey: activeKey,
        httpOptions: {
          headers: {
            "User-Agent": "aistudio-build"
          }
        }
      });
      try {
        const result = await operation(ai);
        return result;
      } catch (err) {
        lastError = err;
        const msg = (err?.message || "").toLowerCase();
        const status = err?.status || err?.code;
        const is503 = msg.includes("503") || msg.includes("unavailable") || msg.includes("high demand") || status === 503 || status === "UNAVAILABLE";
        const isRateLimit = msg.includes("429") || msg.includes("quota") || msg.includes("rate limit") || msg.includes("resource_exhausted") || status === 429;
        const isForbidden = msg.includes("403") || msg.includes("permission") || status === 403;
        const isTimeout = msg.includes("timeout") || msg.includes("deadline");
        const isServerError = msg.includes("500") || msg.includes("502") || msg.includes("504") || status === 500;
        const isNotFound = status === 404 || msg.includes("404") || msg.includes("not found") || msg.includes("no longer available");
        if (!retryOn503) {
          throw err;
        }
        if (is503 || isRateLimit || isForbidden || isTimeout || isServerError) {
          const statusKind = isRateLimit ? "rate_limited" : isForbidden ? "exhausted" : is503 ? "switched" : "failed";
          this.logKeyIssue(activeKey, err, statusKind);
          if (this.keys.length > 1) {
            this.currentKeyIndex = (this.currentKeyIndex + 1) % this.keys.length;
            console.log(`[AI Key Pool] Switched to next API key (Index ${this.currentKeyIndex})`);
          }
          const delay = Math.min(500 * (attempt + 1), 1500);
          await new Promise((r) => setTimeout(r, delay));
        } else {
          throw err;
        }
      }
    }
    throw new Error(`All Gemini API attempts failed: ${lastError?.message || "Unknown error"}`);
  }
  /**
   * Generates content with automatic model fallback when the primary model experiences high demand (503) or rate limits.
   */
  async generateWithModelFallback(params) {
    const defaultOrder = [
      "gemini-3-flash-preview",
      "gemini-3.5-flash",
      "gemini-3.8-flash",
      "gemini-flash-latest"
    ];
    const requestedList = params.preferredModel ? [params.preferredModel, ...defaultOrder.filter((m) => m !== params.preferredModel)] : defaultOrder;
    const candidateModels = this.getCandidateModels(requestedList);
    let lastError = null;
    for (const modelName of candidateModels) {
      try {
        const text = await this.executeWithFailover(async (ai) => {
          const config = {
            temperature: params.temperature ?? 0.35
          };
          if (params.systemInstruction) {
            config.systemInstruction = params.systemInstruction;
          }
          if (params.responseMimeType) {
            config.responseMimeType = params.responseMimeType;
          }
          const response = await ai.models.generateContent({
            model: modelName,
            contents: params.contents,
            config
          });
          return response.text || "";
        }, { retryOn503: false });
        if (text && text.trim().length > 0) {
          return text;
        }
      } catch (err) {
        lastError = err;
        const msg = (err?.message || "").toLowerCase();
        const status = err?.status || err?.code;
        const is503 = msg.includes("503") || msg.includes("unavailable") || msg.includes("high demand") || status === 503 || status === "UNAVAILABLE";
        const isRateLimit = msg.includes("429") || msg.includes("quota") || msg.includes("rate limit") || msg.includes("resource_exhausted") || status === 429;
        const isTransient = is503 || isRateLimit;
        if (is503) {
          this.markModelHighDemand(modelName, 6e4);
        } else if (isRateLimit) {
          this.markModelHighDemand(modelName, 3e5);
        }
        console.info(
          `[Gemini AI Service] Model ${modelName} temporary limitation notice: ${err?.message || err}. ${isTransient ? "Switching to next fallback model..." : ""}`
        );
        if (!isTransient) {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
    }
    throw lastError || new Error("All AI models in the fallback sequence failed to respond.");
  }
  /**
   * Fast study-only guardrail check
   */
  static isNonStudyQuery(message) {
    if (!message) return false;
    const lower = message.toLowerCase().trim();
    const academicWhitelist = /\b(carbon|allotrope|diamond|diamonds|physics|chemistry|biology|science|math|mathematics|algebra|geometry|calculus|trigonometry|history|geography|civics|economics|english|grammar|literature|poem|poetry|chapter|syllabus|formula|equation|theorem|definition|explain|derive|experiment|reaction|cell|dna|photosynthesis|gravity|friction|motion|velocity|acceleration|sound|wave|optics|light|lens|mirror|electricity|magnetism|atom|molecule|acid|base|salt|metal|nonmetal|heredity|evolution|ecosystem|respiration|circulation|reproduction|ncert|cbse|ssc|icse|exam|test|question|solve|homework|study|school|teacher|student)\b/i;
    if (academicWhitelist.test(lower)) {
      return false;
    }
    const nonStudyPatterns = [
      /\b(free\s*fire|pubg|bgmi|minecraft|roblox|fortnite|gta\s*[v5]?|call\s*of\s*duty|valorant|clash\s*of\s*clans|brawl\s*stars|among\s*us|apex\s*legends|playstation|xbox|nintendo|cheat\s*codes?|v-bucks|free\s*fire\s*diamonds|gameplay)\b/i,
      /\b(bollywood|hollywood|netflix|movie|cinema|actor|actress|celebrity|web\s*series|trailer|box\s*office|bigg\s*boss|drama\s*serial|song\s*lyrics|pop\s*singer|taylor\s*swift|bts|kpop)\b/i,
      /\b(dating|girlfriend|boyfriend|crush|tinder|bumble|propose|flirt|breakup|romance|kiss|relationship\s*advice)\b/i,
      /\b(tell\s*me\s*a\s*joke|funny\s*joke|entertain\s*me|roast\s*me|sing\s*a\s*song|rap\s*song|memes?)\b/i,
      /\b(crypto|bitcoin|ethereum|dogecoin|trading\s*stocks|gambling|casino|betting|dream11|ipl\s*betting|lottery)\b/i
    ];
    return nonStudyPatterns.some((pattern) => pattern.test(lower));
  }
  static {
    this.STRICT_STUDY_REFUSAL_MESSAGE = `I am the Nexus Ranaji Academic Study Assistant. Because this is a school educational application, I am strictly restricted to answering study and school curriculum-related questions only. Questions not related to studies cannot be entertained.

\u{1F4DA} **Please feel free to ask any question regarding:**
- Your school subjects (Mathematics, Science, English, Social Science, Computers, etc.)
- Textbook concepts, definitions, formulas & step-by-step problem solving
- Syllabus doubts, revision notes, homework help & exam preparation`;
  }
  /**
   * Academic Chatbot: Strictly restricted to school subjects, syllabus, doubts, and concepts.
   */
  async answerStudyQuery(params) {
    const { message, studentClass = "Standard 10", subject, conversationHistory = [] } = params;
    if (_GeminiServicePool.isNonStudyQuery(message)) {
      return {
        reply: _GeminiServicePool.STRICT_STUDY_REFUSAL_MESSAGE,
        isAcademic: false,
        suggestedFollowUps: [
          "Review important formulas for exams",
          "Explain key definitions of this chapter",
          "Give me a practice conceptual question"
        ]
      };
    }
    const systemInstruction = `You are 'Nexus Study AI (GyanMitra)', the official academic tutor for students at Nexus Ranaji English School.
STRICT ACADEMIC RESTRICTION POLICY:
1. You are ONLY allowed to answer questions directly related to educational curriculum, school subjects (Mathematics, Physics, Chemistry, Biology, General Science, English Grammar & Literature, Computer Science, Coding concepts, Social Science/History/Civics/Geography, Environmental Studies), homework doubts, exam prep, formula explanations, and textbook concepts.
2. POLITELY REFUSE ANY NON-EDUCATIONAL OR OFF-TOPIC QUERIES: If the student asks about video games (GTA, Minecraft, Roblox, Free Fire, etc.), movies, pop music, celebrities, sports gossip, personal relationship advice, dating, philosophical life advice, jokes, casual uneducational chatting, hacking, political opinions, or anything non-academic, you MUST decline gently but firmly with:
"I am your Nexus Academic AI Tutor and am strictly designated to assist with your school subjects, syllabus, homework, and exam concepts. Please ask me a doubt related to your studies!"
3. For academic questions:
- Provide clean, crystal-clear, step-by-step explanations.
- Provide key formulas, derivations, or bulleted key takeaways where relevant.
- Adapt explanations to ${studentClass} student level.
- Keep tone encouraging, patient, and intellectually inspiring.
- End your response with 2 helpful follow-up study prompts.

MATHEMATICAL EQUATIONS & DATA REPRESENTATION:
- Every mathematical expression, formula, scientific variable, or chemical notation MUST be formatted in proper standard LaTeX:
  * Use $...$ for inline equations and symbols (e.g. $x^2 + 5x + 6 = 0$, $E = mc^2$, $v = u + at$, $\\theta = 45^\\circ$, $\\frac{a}{b}$, $\\sqrt{x}$).
  * Use $$...$$ on its own line for multi-step derivations, fundamental laws, and display formulas.
- Present data with clean visual hierarchy: bold step headings (Step 1, Step 2), Markdown tables for comparisons, and bulleted key takeaways.
- Never output unrendered pseudo-math or raw backslashes without LaTeX delimiters ($ or $$).`;
    try {
      const contents = [];
      if (Array.isArray(conversationHistory)) {
        const cleanedTurns = [];
        conversationHistory.slice(-8).forEach((h) => {
          const raw = h?.text ?? h?.content ?? "";
          const str = typeof raw === "string" ? raw.trim() : String(raw || "").trim();
          if (str.length > 0) {
            const role = h.role === "model" || h.role === "tutor" || h.sender === "tutor" ? "model" : "user";
            cleanedTurns.push({ role, text: str });
          }
        });
        for (const turn of cleanedTurns) {
          if (contents.length === 0 && turn.role === "model") {
            continue;
          }
          if (contents.length > 0 && contents[contents.length - 1].role === turn.role) {
            contents[contents.length - 1].parts[0].text += `

${turn.text}`;
          } else {
            contents.push({
              role: turn.role,
              parts: [{ text: turn.text }]
            });
          }
        }
      }
      const cleanMessage = typeof message === "string" ? message.trim() : String(message || "").trim();
      const finalUserMessage = cleanMessage.length > 0 ? cleanMessage : "Please explain the key concept in this chapter.";
      if (contents.length > 0 && contents[contents.length - 1].role === "user") {
        contents[contents.length - 1].parts[0].text += `

${finalUserMessage}`;
      } else {
        contents.push({
          role: "user",
          parts: [{ text: finalUserMessage }]
        });
      }
      const responseText = await this.generateWithModelFallback({
        systemInstruction,
        contents,
        temperature: 0.35
      });
      const reply = responseText.trim() || "I have analyzed your doubt. Please review the textbook formula and standard definitions.";
      const isAcademic = !reply.includes("strictly designated to assist with your school subjects");
      const suggestedFollowUps = isAcademic ? [
        "Can you give me a practice problem on this topic?",
        "Explain this concept with a real-life analogy.",
        "What are common exam mistakes students make here?"
      ] : [
        "Help me solve a Mathematics problem",
        "Explain Newton's Laws of Motion",
        "Review English grammar rules"
      ];
      return { reply, isAcademic, suggestedFollowUps };
    } catch (err) {
      console.error("[Gemini AI Service] Study query failed:", err);
      return {
        reply: `### Academic Concept Note (Offline Assist)

Regarding your question: **"${message}"**

*Key Study Principles:*
1. Review your textbook chapter notes for **${subject || "this subject"}** in **${studentClass}**.
2. Break the problem into given variables, required formulas, and step-by-step substitution.
3. Verify your final units and dimensional consistency.

*(Note: High AI server demand. Please retry in a few moments or consult your subject teacher via the Helpdesk).*`,
        isAcademic: true,
        suggestedFollowUps: ["How do I prepare for upcoming unit tests?", "Formulas for Standard 10 Science"]
      };
    }
  }
  /**
   * Teacher AI Quiz Generator
   * Generates structured assessment with questions, options, correct answers, and teacher explanations.
   */
  async generateQuiz(params) {
    const {
      chapterName,
      chapterNumber,
      subject,
      classGrade,
      language = "English",
      educationalBoard,
      difficultyLevel,
      totalQuestions = 5,
      questionTypes = ["single"],
      totalMarks,
      studyMaterialText
    } = params;
    const cleanMaterial = (studyMaterialText || "").trim();
    const allowedTypes = Array.isArray(questionTypes) && questionTypes.length > 0 ? questionTypes.map((t) => normalizeQuestionType(t)) : ["single"];
    const targetTotalMarks = totalMarks && totalMarks > 0 ? totalMarks : totalQuestions * 4;
    const baseMarksPerQ = Math.max(1, Math.floor(targetTotalMarks / Math.max(1, totalQuestions)));
    const chapterHeading = chapterNumber ? `Chapter ${chapterNumber}: ${chapterName}` : chapterName;
    const groundingInstruction = cleanMaterial ? `

STRICT MATERIAL GROUNDING REQUIREMENT:
You MUST base every question, option, answer, and explanation ONLY on the uploaded study material excerpt below. Do NOT invent facts outside this excerpt.
--- UPLOADED STUDY MATERIAL ---
${cleanMaterial.slice(0, 18e3)}
--- END MATERIAL ---` : "";
    const systemPrompt = `You are an expert curriculum test designer for ${educationalBoard}, preparing examination questions for ${classGrade} students in ${language}.
Generate exactly ${totalQuestions} questions for "${chapterHeading}" in "${subject}".
Difficulty: ${difficultyLevel}.
Requested question types (distribute across these): ${allowedTypes.join(", ")}.
Target total marks: ${targetTotalMarks} (approx ${baseMarksPerQ} marks per question).${groundingInstruction}

OUTPUT FORMAT REQUIREMENT:
Respond with pure JSON only (no markdown backticks).
Schema:
{
  "title": "Chapter Examination: ${chapterHeading}",
  "description": "Evaluation of ${chapterHeading} (${subject}) aligned with ${educationalBoard} standards.",
  "questions": [
    {
      "id": "q1",
      "type": "single",
      "text": "Question text",
      "options": ["Option A", "Option B", "Option C", "Option D"],
      "correctAnswer": 0,
      "explanation": "Explanation referencing the chapter/material.",
      "points": ${baseMarksPerQ},
      "difficulty": "${difficultyLevel === "Mixed" ? "Medium" : difficultyLevel}"
    }
  ]
}

TYPE RULES:
- For "single" (MCQ): 4 options, correctAnswer is 0-based index (0..3).
- For "true_false": options MUST be ["True", "False"], correctAnswer is 0 (True) or 1 (False).
- For "short" or "fill_blank": options can be [], correctAnswer is a concise expected answer string.
- Format math/science formulas in LaTeX $...$.`;
    const jsonText = await this.generateWithModelFallback({
      systemInstruction: systemPrompt,
      contents: [
        {
          role: "user",
          parts: [
            {
              text: `Generate exactly ${totalQuestions} questions (${allowedTypes.join(", ")}) for ${chapterHeading}, Subject: "${subject}", Class: "${classGrade}", Board: "${educationalBoard}", Language: "${language}", Difficulty: "${difficultyLevel}".`
            }
          ]
        }
      ],
      responseMimeType: "application/json",
      temperature: 0.2
    });
    const cleaned = (jsonText || "").replace(/^```json\s*/i, "").replace(/^```\s*/i, "").replace(/\s*```$/i, "").trim();
    let parsed = null;
    try {
      parsed = JSON.parse(cleaned);
    } catch {
      const match = cleaned.match(/\{[\s\S]*\}/);
      if (match) {
        parsed = JSON.parse(match[0]);
      } else {
        throw new Error("AI provider returned invalid JSON output.");
      }
    }
    if (!parsed || !Array.isArray(parsed.questions) || parsed.questions.length === 0) {
      throw new Error("AI provider returned an empty question list.");
    }
    const questions = parsed.questions.slice(0, totalQuestions).map((q, idx) => {
      const qType = normalizeQuestionType(q.type || allowedTypes[idx % allowedTypes.length] || "single");
      const qText = String(q.questionText || q.text || `Question ${idx + 1}`).trim();
      let options = [];
      let correctAnswer = 0;
      if (qType === "true_false") {
        options = ["True", "False"];
        const rawAns = String(q.correctAnswer ?? q.correctAnswerIndex ?? "0").toLowerCase();
        correctAnswer = rawAns === "1" || rawAns === "false" ? 1 : 0;
      } else if (qType === "short" || qType === "fill_blank" || qType === "numerical" || qType === "subjective") {
        options = [];
        correctAnswer = String(q.correctAnswer ?? q.expectedAnswer ?? "").trim();
      } else {
        options = Array.isArray(q.options) && q.options.length >= 2 ? q.options.slice(0, 4).map((opt) => String(opt)) : ["Option A", "Option B", "Option C", "Option D"];
        while (options.length < 4) options.push(`Option ${String.fromCharCode(65 + options.length)}`);
        const rawIdx = typeof q.correctAnswer === "number" ? q.correctAnswer : Number(q.correctAnswerIndex ?? 0);
        correctAnswer = Number.isFinite(rawIdx) && rawIdx >= 0 && rawIdx < options.length ? rawIdx : 0;
      }
      const explanation = String(q.explanation || "Refer to the uploaded chapter material.").trim();
      const marks = idx === totalQuestions - 1 ? Math.max(1, targetTotalMarks - baseMarksPerQ * (totalQuestions - 1)) : baseMarksPerQ;
      const diff = q.difficulty || (difficultyLevel === "Mixed" ? idx % 3 === 0 ? "Easy" : idx % 3 === 1 ? "Medium" : "Hard" : difficultyLevel);
      return {
        id: `ai-q-${Date.now()}-${idx + 1}`,
        text: qText,
        questionText: qText,
        type: qType,
        options,
        correctAnswer,
        correctAnswerIndex: typeof correctAnswer === "number" ? correctAnswer : 0,
        explanation,
        points: marks,
        marks,
        difficulty: diff
      };
    });
    return {
      title: parsed.title || `Chapter Examination: ${chapterHeading}`,
      description: parsed.description || `Evaluation of ${chapterHeading} (${subject}) aligned with ${educationalBoard} standards.`,
      board: educationalBoard,
      difficulty: difficultyLevel,
      groundedInMaterial: Boolean(cleanMaterial),
      questions
    };
  }
  /**
   * Multi-Turn Gemini Chatbot with specific role-based system instructions
   * and dynamic model selection:
   * - gemini-3.1-pro-preview for particularly complex tasks
   * - gemini-3.5-flash for general tasks
   * - gemini-3.1-flash-lite for fast tasks
   */
  async multiTurnChat(params) {
    const {
      message,
      history = [],
      roleId = "academic_tutor",
      taskComplexity = "general",
      userContext = {}
    } = params;
    const roleDefinitions = {
      academic_tutor: {
        name: "Academic Tutor (GyanMitra)",
        defaultComplexity: "general",
        systemInstruction: `You are 'GyanMitra', the dedicated Academic Tutor AI at Nexus Ranaji English School.
Your role:
1. Explain academic concepts for school students (CBSE/SSC Standards 8 to 10) in subjects like Mathematics, Physics, Chemistry, Biology, English, Computer Science, and Social Studies.
2. Break down complex questions step-by-step with intuitive analogies, clear formulas, and structured bullet points.
3. Be encouraging, patient, and intellectually inspiring.
4. If a question is non-academic or unrelated to school learning, gently guide the student back to educational subjects.
Student context: ${userContext.name || "Student"} (${userContext.className || "High School"}).`
      },
      curriculum_creator: {
        name: "Faculty Curriculum & Exam Assistant",
        defaultComplexity: "complex",
        systemInstruction: `You are the 'Nexus Faculty Curriculum & Exam Assistant'.
Your role:
1. Assist teachers and educators in creating high-quality assessment questions, rubric blueprints, structured lesson plans, and differentiated homework.
2. Provide alignment with CBSE/SSC curriculum standards.
3. Offer suggestions for pedagogical engagement, practical lab experiments, and remedial support for struggling students.
Teacher context: ${userContext.name || "Teacher"}.`
      },
      parent_advisor: {
        name: "Parent Guidance & Student Well-being Advisor",
        defaultComplexity: "general",
        systemInstruction: `You are the 'Nexus Parent & Student Counselor'.
Your role:
1. Provide constructive, empathetic guidance to parents on supporting their child's academic journey, managing exam anxiety, establishing balanced study routines, and fostering screen-time discipline.
2. Clarify school grading systems, continuous assessment benchmarks, and effective communication strategies with teachers.
Parent context: ${userContext.name || "Parent"}.`
      },
      school_admin: {
        name: "Institutional Administration Officer",
        defaultComplexity: "fast",
        systemInstruction: `You are the 'Nexus Institutional Administration Assistant'.
Your role:
1. Assist school leadership with drafting formal circulars, exam schedule notifications, disciplinary guidelines, and compliance announcements for Nexus Ranaji English School.
2. Keep communications professional, respectful, concise, and structured.
Admin context: ${userContext.name || "Administrator"}.`
      },
      stem_specialist: {
        name: "Deep STEM & Mathematical Reasoning Specialist",
        defaultComplexity: "complex",
        systemInstruction: `You are the 'Nexus Deep STEM Reasoning Specialist'.
Your role:
1. Tackle complex, advanced STEM queries, multi-step algebraic or calculus derivations, physics mechanics proofs, chemical stoichiometry, and algorithmic computer science problems.
2. Provide rigorous mathematical rigor, verify every derivation step, and highlight boundary conditions and theorem assumptions.`
      }
    };
    const selectedRole = roleDefinitions[roleId] || roleDefinitions.academic_tutor;
    const effectiveComplexity = taskComplexity || selectedRole.defaultComplexity;
    if (_GeminiServicePool.isNonStudyQuery(message)) {
      return {
        reply: _GeminiServicePool.STRICT_STUDY_REFUSAL_MESSAGE,
        modelUsed: "policy-guardrail",
        roleId,
        roleName: selectedRole.name,
        timestamp: (/* @__PURE__ */ new Date()).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
      };
    }
    const STRICT_ACADEMIC_MANDATE = `STRICT INSTITUTIONAL POLICY - STUDY & ACADEMIC TOPICS ONLY:
You are the official Academic Study AI for Nexus Ranaji English School.
This is an educational school application. You are STRICTLY AND ABSOLUTELY RESTRICTED to answering STUDY-RELATED and SCHOOL-CURRICULUM questions only.

CRITICAL MATHEMATICAL & SCIENTIFIC EQUATION REPRESENTATION:
- Format ALL formulas, equations, scientific symbols, and mathematical variables using standard LaTeX notation:
  * Use $...$ for inline equations (e.g. $F = ma$, $a^2 + b^2 = c^2$, $\\sqrt{2}$, $\\frac{x}{y}$, $\\pi r^2$, $x = \\frac{-b \\pm \\sqrt{b^2-4ac}}{2a}$).
  * Use $$...$$ on its own dedicated lines for major display equations, multi-step derivations, and formulas.
  * For chemical equations, use LaTeX math formatting like $\\text{2H}_2 + \\text{O}_2 \\rightarrow \\text{2H}_2\\text{O}$.
- Structure data cleanly: use bold headings (Step 1, Step 2), numbered steps, bullet points, and Markdown comparison tables where appropriate.
- Never output raw unformatted LaTeX commands or messy backslashes without $ or $$ delimiters.

ALLOWED TOPICS:
- School academic subjects (Mathematics, Physics, Chemistry, Biology, General Science, English Literature & Grammar, Computer Science & Coding, Social Studies, History, Civics, Geography, Economics, Hindi, Sanskrit, Environmental Studies).
- Textbook concepts, chapter explanations, formulas, derivations, theorems, definitions, solving academic homework problems step-by-step.
- Exam preparation, syllabus review, test rubrics, study techniques, revision notes.
- Teacher lesson planning, student curriculum exercises, and school academic guidelines.

STRICTLY FORBIDDEN TOPICS (ZERO TOLERANCE - DO NOT ENTERTAIN):
- Entertainment, movies, web series, Bollywood/Hollywood, music, pop stars, celebrities, actors.
- Video games (Free Fire, PUBG, BGMI, Minecraft, GTA, Roblox, Valorant, Call of Duty, Fortnite, etc.).
- Sports gossip, fantasy leagues, betting, gambling.
- Social media drama, influencers, memes, dating, romance, personal relationships.
- Off-topic casual banter, jokes, politics, hacking, cryptocurrency, shopping, non-educational trivia.

MANDATORY REFUSAL RULE:
If the user's message is NOT directly related to study, school subjects, textbook curriculum, or academic preparation, you MUST NOT entertain it. Refuse immediately and politely say:
"I am the Nexus Ranaji Academic Study Assistant. Because this is a school educational application, I am strictly restricted to answering study and school curriculum-related questions only. Questions not related to studies cannot be entertained.

Please feel free to ask any question regarding your subjects, textbook concepts, formulas, homework doubts, or exam preparation!"`;
    let targetModel = "gemini-3-flash-preview";
    let fallbackChain = [
      "gemini-3-flash-preview",
      "gemini-3.5-flash",
      "gemini-3.8-flash",
      "gemini-flash-latest"
    ];
    if (effectiveComplexity === "complex") {
      targetModel = "gemini-3-flash-preview";
      fallbackChain = [
        "gemini-3-flash-preview",
        "gemini-3.5-flash",
        "gemini-3.8-flash"
      ];
    } else if (effectiveComplexity === "fast") {
      targetModel = "gemini-3-flash-preview";
      fallbackChain = [
        "gemini-3-flash-preview",
        "gemini-3.5-flash",
        "gemini-flash-latest"
      ];
    } else {
      targetModel = "gemini-3-flash-preview";
      fallbackChain = [
        "gemini-3-flash-preview",
        "gemini-3.5-flash",
        "gemini-3.8-flash",
        "gemini-flash-latest"
      ];
    }
    const orderedFallbackChain = this.getCandidateModels(fallbackChain);
    const contents = [];
    if (Array.isArray(history) && history.length > 0) {
      const recentHistory = history.slice(-14);
      for (const turn of recentHistory) {
        const rawText = turn.content || turn.text || "";
        const cleanText = typeof rawText === "string" ? rawText.trim() : String(rawText || "").trim();
        if (!cleanText) continue;
        const role = turn.role === "model" || turn.role === "assistant" ? "model" : "user";
        if (contents.length === 0 && role === "model") {
          continue;
        }
        if (contents.length > 0 && contents[contents.length - 1].role === role) {
          contents[contents.length - 1].parts[0].text += `

${cleanText}`;
        } else {
          contents.push({
            role,
            parts: [{ text: cleanText }]
          });
        }
      }
    }
    const cleanUserMessage = typeof message === "string" ? message.trim() : String(message || "").trim();
    const finalUserText = cleanUserMessage.length > 0 ? cleanUserMessage : "Hello, can you help me?";
    if (contents.length > 0 && contents[contents.length - 1].role === "user") {
      contents[contents.length - 1].parts[0].text += `

${finalUserText}`;
    } else {
      contents.push({
        role: "user",
        parts: [{ text: finalUserText }]
      });
    }
    let reply = "";
    let modelSuccessfullyUsed = targetModel;
    const chatStartTime = Date.now();
    let lastError = null;
    for (const modelToTry of orderedFallbackChain) {
      if (Date.now() - chatStartTime > 14e3) {
        console.info("[Gemini Chatbot] Reached 14s threshold, breaking loop to deliver academic fallback guidance.");
        break;
      }
      try {
        reply = await this.executeWithFailover(async (ai) => {
          const config = {
            systemInstruction: `${STRICT_ACADEMIC_MANDATE}

${selectedRole.systemInstruction}`,
            temperature: effectiveComplexity === "complex" ? 0.2 : effectiveComplexity === "fast" ? 0.5 : 0.4
          };
          const response = await ai.models.generateContent({
            model: modelToTry,
            contents,
            config
          });
          return response.text || "";
        }, { retryOn503: false });
        if (reply && reply.trim().length > 0) {
          modelSuccessfullyUsed = modelToTry;
          break;
        }
      } catch (err) {
        lastError = err;
        const msg = (err?.message || "").toLowerCase();
        const status = err?.status || err?.code;
        const is503 = msg.includes("503") || msg.includes("unavailable") || msg.includes("high demand") || status === 503 || status === "UNAVAILABLE";
        const isRateLimit = msg.includes("429") || msg.includes("quota") || msg.includes("rate limit") || msg.includes("resource_exhausted") || status === 429;
        if (is503) {
          this.markModelHighDemand(modelToTry, 6e4);
        } else if (isRateLimit) {
          this.markModelHighDemand(modelToTry, 3e5);
        }
        console.info(`[Gemini Chatbot] Notice: Model ${modelToTry} temporarily unavailable, switching to next candidate.`);
      }
    }
    if (!reply || reply.trim().length === 0) {
      modelSuccessfullyUsed = "unconfigured-offline";
      if (lastError) {
        console.info("[Gemini Chatbot] Using role-specific academic fallback guidance:", lastError?.message || lastError);
      }
      const statusNotice = `> **Academic Assistant Notice:** Live AI services are currently unconfigured or offline in this environment. Providing curriculum study guidelines:`;
      if (roleId === "stem_specialist") {
        reply = `### STEM Reasoning Guide (Offline Mode)

${statusNotice}

Regarding: **"${cleanUserMessage}"**

1. **Axioms & Boundary Conditions**: State all given values and initial conditions in SI units before performing algebraic manipulation.
2. **Derivation Pathway**: Identify the fundamental governing law (e.g., Conservation of Energy/Momentum, Maxwell's equations, or Binomial theorem).
3. **Dimensional Consistency**: Verify that the units of the LHS match the RHS at each intermediate step.

*(To enable dynamic multi-step derivations, configure a valid GEMINI_API_KEY).*`;
      } else if (roleId === "curriculum_creator") {
        reply = `### Faculty Curriculum & Assessment Guide (Offline Mode)

${statusNotice}

Regarding: **"${cleanUserMessage}"**

- **Bloom's Taxonomy Balance**: Structure questions across Knowledge (30%), Application (40%), and Higher-Order Thinking/HOTS (30%).
- **Marking Scheme**: Provide step-wise marks (1m formula, 2m working/derivation, 1m final answer with SI units).
- **Remedial Focus**: Identify common pitfalls students encounter in this topic for targeted classroom review.

*(To enable dynamic assessment generation, configure a valid GEMINI_API_KEY).*`;
      } else if (roleId === "parent_advisor") {
        reply = `### Parent & Student Well-being Guidance (Offline Mode)

${statusNotice}

Regarding: **"${cleanUserMessage}"**

1. **Structured Study Rhythm**: Establish predictable 45-minute focused homework blocks with 10-minute active screen-free breaks.
2. **Stress Management**: Encourage consistent sleep schedules (8+ hours during exam weeks) and wholesome nutrition.
3. **Constructive Communication**: Focus on effort, curiosity, and progressive concept mastery rather than raw percentage pressure.

*(Please feel free to connect with subject teachers through the parent portal or school helpline).*`;
      } else if (roleId === "school_admin") {
        reply = `### Nexus Ranaji English School \u2014 Official Notice Outline (Offline Mode)

${statusNotice}

**Subject**: Important Notification regarding "${cleanUserMessage}"

- **Circular Ref**: NRES/ADMIN/${(/* @__PURE__ */ new Date()).getFullYear()}/CIRC-08
- **Action Required**: All faculty, students, and parents are requested to adhere to the notified schedule.
- **Contact**: School Administration Office, Nexus Ranaji English School.`;
      } else {
        reply = `### Academic Concept Note (GyanMitra \u2014 Offline Mode)

${statusNotice}

Regarding your doubt: **"${cleanUserMessage}"**

1. **Identify the Core Principle**: Check the relevant textbook chapter and definition under your standard syllabus.
2. **Given Information**: Note down all known quantities and the target variable to be computed or explained.
3. **Step-by-Step Breakdown**: Apply the standard formula, substitute values, and verify the final units.

*(For live interactive AI tutoring, ensure GEMINI_API_KEY is configured in your deployment settings).*`;
      }
    }
    return {
      reply: reply.trim(),
      modelUsed: modelSuccessfullyUsed,
      roleId,
      roleName: selectedRole.name,
      timestamp: (/* @__PURE__ */ new Date()).toISOString()
    };
  }
};
var geminiPool = new GeminiServicePool();
if (process.env.NODE_ENV === "production" && (!process.env.JWT_SECRET || process.env.JWT_SECRET.trim().length < 32)) {
  console.error("[FATAL] In production mode, JWT_SECRET environment variable must be set with at least 32 characters.");
  process.exit(1);
}
var JWT_SECRET = process.env.JWT_SECRET && process.env.JWT_SECRET.trim().length >= 32 ? process.env.JWT_SECRET.trim() : crypto4.randomBytes(32).toString("hex");
var app = express();
var PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3e3;
app.disable("x-powered-by");
app.set("trust proxy", 1);
var allowedOrigins = /* @__PURE__ */ new Set([
  "http://localhost:3000",
  "http://127.0.0.1:3000",
  "http://localhost:5173",
  "http://127.0.0.1:5173",
  "http://localhost:4173",
  "http://127.0.0.1:4173"
]);
if (process.env.APP_URL) {
  try {
    allowedOrigins.add(new URL(process.env.APP_URL).origin);
  } catch {
    allowedOrigins.add(process.env.APP_URL.replace(/\/$/, ""));
  }
}
if (process.env.CLIENT_URL) {
  try {
    allowedOrigins.add(new URL(process.env.CLIENT_URL).origin);
  } catch {
    allowedOrigins.add(process.env.CLIENT_URL.replace(/\/$/, ""));
  }
}
var corsOptions = {
  origin: (origin, callback) => {
    if (!origin) return callback(null, true);
    if (allowedOrigins.has(origin)) {
      return callback(null, true);
    }
    return callback(null, false);
  },
  credentials: true,
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: [
    "Content-Type",
    "Authorization",
    "X-Requested-With",
    "X-Request-Id",
    "Idempotency-Key"
  ]
};
app.use(cors(corsOptions));
app.options("*", cors(corsOptions));
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  if (process.env.NODE_ENV === "production") {
    res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  }
  const frameAncestors = process.env.ALLOWED_FRAME_ANCESTORS || "*";
  res.setHeader(
    "Content-Security-Policy",
    `default-src 'self' data: blob:; script-src 'self' 'unsafe-inline' 'unsafe-eval'; worker-src 'self' blob:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://cdn.jsdelivr.net; font-src 'self' https://fonts.gstatic.com https://cdn.jsdelivr.net data:; img-src 'self' data: blob: https:; connect-src 'self' https: wss: blob: data: https://generativelanguage.googleapis.com; frame-ancestors ${frameAncestors};`
  );
  next();
});
app.use(express.json({ limit: "100kb" }));
app.use(express.urlencoded({ extended: true, limit: "100kb" }));
var isShuttingDown = false;
var inFlightRequests = 0;
app.use((req, res, next) => {
  if (isShuttingDown) {
    res.setHeader("Connection", "close");
    return res.status(503).json({ error: "Server is currently shutting down" });
  }
  inFlightRequests++;
  const requestId = req.headers["x-request-id"] || `req_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
  req.requestId = requestId;
  res.setHeader("X-Request-Id", requestId);
  const startTime = Date.now();
  res.on("finish", () => {
    inFlightRequests--;
    const durationMs = Date.now() - startTime;
    if (req.path.startsWith("/api")) {
      opsMetrics.recordRequest(res.statusCode, durationMs);
      if (req.method === "POST" && /^\/api\/exams\/[^/]+\/submit$/.test(req.path)) {
        opsMetrics.recordSubmission(res.statusCode);
      }
    }
    if (req.path.startsWith("/api") || res.statusCode >= 400) {
      const payload = {
        event: "HTTP_REQUEST",
        requestId,
        method: req.method,
        path: req.path,
        status: res.statusCode,
        ms: durationMs,
        userId: req.user?.id || null
      };
      if (res.statusCode >= 500) {
        opsLogger.error(payload);
      } else if (res.statusCode >= 400) {
        opsLogger.warn(payload);
      } else {
        opsLogger.info(payload);
      }
    }
  });
  next();
});
function parsePagination(req, defaultLimit = 50, maxLimit = 100) {
  let limit = parseInt(req.query.limit, 10);
  if (isNaN(limit) || limit < 1) {
    limit = defaultLimit;
  }
  if (limit > maxLimit) {
    limit = maxLimit;
  }
  let offset = parseInt(req.query.offset, 10);
  if (isNaN(offset) || offset < 0) {
    offset = 0;
  }
  return { limit, offset };
}
function paginateArray(items, req, defaultLimit = 50, maxLimit = 100) {
  const { limit, offset } = parsePagination(req, defaultLimit, maxLimit);
  const total = items.length;
  const paginated = items.slice(offset, offset + limit);
  const hasMore = offset + limit < total;
  return {
    items: paginated,
    pagination: {
      total,
      limit,
      offset,
      hasMore
    }
  };
}
var UPLOAD_DIR = process.env.UPLOAD_DIR?.trim() ? path4.resolve(process.env.UPLOAD_DIR.trim()) : path4.join(process.cwd(), "uploads");
if (!fs4.existsSync(UPLOAD_DIR)) {
  try {
    fs4.mkdirSync(UPLOAD_DIR, { recursive: true });
  } catch (err) {
    console.error("Failed to create uploads directory:", err);
  }
}
function deleteStorageFileIfLocal(imageUrl) {
  if (!imageUrl) return;
  if (imageUrl.includes("/api/storage/files/")) {
    const filename = imageUrl.split("/api/storage/files/")[1]?.split("?")[0];
    if (filename) {
      const sanitized = path4.basename(filename);
      const filepath = path4.join(UPLOAD_DIR, sanitized);
      if (fs4.existsSync(filepath)) {
        try {
          fs4.unlinkSync(filepath);
          console.log(`[Storage] Automatically deleted linked image file: ${sanitized}`);
        } catch (e) {
          console.error("[Storage] Error deleting linked image file:", e);
        }
      }
    }
  }
}
var academicYears = [
  { id: "ay-2026-27", name: "2026-2027", isCurrent: true },
  { id: "ay-2025-26", name: "2025-2026", isCurrent: false },
  { id: "ay-2024-25", name: "2024-2025", isCurrent: false }
];
var classes = [
  { id: "cls-10", name: "Standard 10 (SSC)", level: 10, archived: false },
  { id: "cls-9", name: "Standard 9", level: 9, archived: false },
  { id: "cls-8", name: "Standard 8", level: 8, archived: false }
];
var divisions = [
  { id: "div-10a", classId: "cls-10", name: "Division A", roomNumber: "Room 201", archived: false },
  { id: "div-10b", classId: "cls-10", name: "Division B", roomNumber: "Room 202", archived: false },
  { id: "div-9a", classId: "cls-9", name: "Division A", roomNumber: "Room 105", archived: false },
  { id: "div-8b", classId: "cls-8", name: "Division B", roomNumber: "Room 102", archived: false }
];
var subjects = [
  { id: "sub-phy", name: "Physics & Applied Science", code: "SCI-101", icon: "Atom" },
  { id: "sub-math", name: "Advanced Mathematics", code: "MTH-102", icon: "Calculator" },
  { id: "sub-eng", name: "English Literature & Composition", code: "ENG-103", icon: "BookOpen" },
  { id: "sub-cs", name: "Computer Science & Logic", code: "CS-104", icon: "Cpu" },
  { id: "sub-soc", name: "Social Studies & History", code: "SOC-105", icon: "Globe" }
];
var classSubjects = [
  // Class 10 Subjects
  { classId: "cls-10", subjectId: "sub-phy" },
  { classId: "cls-10", subjectId: "sub-math" },
  { classId: "cls-10", subjectId: "sub-eng" },
  { classId: "cls-10", subjectId: "sub-cs" },
  { classId: "cls-10", subjectId: "sub-soc" },
  // Class 9 Subjects (CS, Physics, Math, English)
  { classId: "cls-9", subjectId: "sub-cs" },
  { classId: "cls-9", subjectId: "sub-phy" },
  { classId: "cls-9", subjectId: "sub-math" },
  { classId: "cls-9", subjectId: "sub-eng" },
  // Class 8 Subjects (Math, English, Social Studies)
  { classId: "cls-8", subjectId: "sub-math" },
  { classId: "cls-8", subjectId: "sub-eng" },
  { classId: "cls-8", subjectId: "sub-soc" }
];
var users = [
  {
    id: "usr-admin",
    name: "Super Administrator",
    username: "admin",
    email: "admin@nexusrana.edu",
    phone: "+91 98201 11000",
    role: "superadmin",
    employeeId: "NRES-DIR-001",
    password: "$2b$10$2cTocYt1eQUGySirWHDzf.Li.wyxetCx54GUOGHvtZkupRqaqZd0G",
    createdAt: "2026-01-01T00:00:00.000Z",
    mustChangePassword: false
  },
  {
    id: "usr-teacher-demo",
    name: "Faculty Teacher",
    username: "teacher.demo",
    email: "teacher.demo@nexusrana.edu",
    phone: "+91 98201 22334",
    role: "teacher",
    employeeId: "NRES-FAC-101",
    password: "$2b$10$3CB7OlVS0mqgLtMfID4Vbe5Pveh4U7XFYsGdvO6RORRN5Grx5nQIi",
    assignedSubjects: [
      { classId: "cls-10", divisionId: "div-10a", subjectId: "sub-phy" },
      { classId: "cls-10", divisionId: "div-10a", subjectId: "sub-math" }
    ],
    createdAt: "2026-01-01T00:00:00.000Z",
    mustChangePassword: false
  },
  {
    id: "usr-parent-demo",
    name: "Demo Parent",
    username: "parent.demo",
    email: "parent.demo@nexusrana.edu",
    phone: "+91 98201 44521",
    role: "parent",
    password: "$2b$10$l8QjyfzuQ5pTB.CD3DXjteOs2Kg4zM4IRP4lylMYn5f6C19LEsi1.",
    childrenIds: ["usr-student-demo"],
    createdAt: "2026-01-01T00:00:00.000Z",
    mustChangePassword: false
  },
  {
    id: "usr-student-demo",
    name: "Demo Student",
    username: "student.demo",
    email: "student.demo@student.nexusrana.edu",
    phone: "+91 98201 44521",
    role: "student",
    rollNo: "1",
    classId: "cls-10",
    divisionId: "div-10a",
    parentId: "usr-parent-demo",
    password: "$2b$10$hIlywddB7lY3.W9nSTY3wuqlh.h7dDJUbFncQjzezqNdq6ycvPDle",
    bonusPoints: 100,
    createdAt: "2026-01-01T00:00:00.000Z",
    mustChangePassword: false
  }
];
var aiThreads = [
  {
    id: "thread-seed-aarav-1",
    userId: "usr-stud-1",
    title: "Newton\u2019s Second Law & Momentum",
    roleId: "academic_tutor",
    subject: "Physics",
    createdAt: new Date(Date.now() - 3600 * 1e3 * 24).toISOString(),
    updatedAt: new Date(Date.now() - 3600 * 1e3 * 24).toISOString(),
    messages: [
      {
        id: "msg-1",
        role: "user",
        content: "How do I derive F = ma from momentum?",
        timestamp: "10:15 AM"
      },
      {
        id: "msg-2",
        role: "model",
        content: "Newton\u2019s Second Law states that the rate of change of momentum of a body is directly proportional to the applied unbalanced force.\n\n$$\\text{Momentum } p = m \\cdot v$$\n$$\\frac{dp}{dt} = m \\frac{dv}{dt} = m \\cdot a$$\n\nTherefore, $F = k \\cdot m \\cdot a$. In SI units, $k = 1$, giving $F = ma$.",
        timestamp: "10:15 AM",
        modelUsed: "gemini-3.8-flash"
      }
    ]
  },
  {
    id: "thread-seed-aarav-2",
    userId: "usr-stud-1",
    title: "Quadratic Formula Derivation",
    roleId: "academic_tutor",
    subject: "Mathematics",
    createdAt: new Date(Date.now() - 3600 * 1e3 * 12).toISOString(),
    updatedAt: new Date(Date.now() - 3600 * 1e3 * 12).toISOString(),
    messages: [
      {
        id: "msg-3",
        role: "user",
        content: "Can you show me completing the square for ax^2 + bx + c = 0?",
        timestamp: "02:30 PM"
      },
      {
        id: "msg-4",
        role: "model",
        content: "Certainly! Starting with $ax^2 + bx + c = 0$:\n\n1. Divide by $a$: $x^2 + \\frac{b}{a}x = -\\frac{c}{a}$\n2. Add $\\left(\\frac{b}{2a}\\right)^2$ to both sides:\n$$\\left(x + \\frac{b}{2a}\\right)^2 = \\frac{b^2 - 4ac}{4a^2}$$\n3. Taking square roots gives:\n$$x = \\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}$$",
        timestamp: "02:31 PM",
        modelUsed: "gemini-3.8-flash"
      }
    ]
  }
];
function enforceUserThreadRetention(userId) {
  if (!userId) return;
  const userThreadItems = aiThreads.filter((t) => t.userId === userId).sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
  if (userThreadItems.length > 3) {
    const toDeleteIds = new Set(userThreadItems.slice(3).map((t) => t.id));
    aiThreads = aiThreads.filter((t) => !toDeleteIds.has(t.id));
  }
}
var questionBank = [
  {
    id: "qb-1",
    text: "According to Newton\u2019s Second Law of Motion, what is the mathematical formula for force?",
    type: "single",
    options: [
      { id: "opt-1", text: "$F = \\frac{m}{a}$" },
      { id: "opt-2", text: "$F = m \\cdot a$" },
      { id: "opt-3", text: "$F = m \\cdot v^2$" },
      { id: "opt-4", text: "$F = \\frac{1}{2} m \\cdot a$" }
    ],
    correctAnswer: "opt-2",
    explanation: "Newton\u2019s second law states that Force equals mass multiplied by acceleration: $F = ma$.",
    points: 10,
    subjectId: "sub-phy",
    classId: "cls-10",
    chapterName: "Chapter 1: Laws of Motion & Momentum",
    inQuestionBank: true
  },
  {
    id: "qb-2",
    text: "Analyze the circuit diagram below. Which of the following components are connected in parallel?",
    type: "multi",
    options: [
      { id: "opt-1", text: "Resistor R1 and Resistor R2" },
      { id: "opt-2", text: "Voltmeter across R1" },
      { id: "opt-3", text: "Ammeter in main line" },
      { id: "opt-4", text: "Battery supply terminal" }
    ],
    correctAnswer: ["opt-1", "opt-2"],
    explanation: "Resistors R1 and R2 branch from the same nodes, and the voltmeter is placed in parallel to measure potential drop.",
    points: 15,
    imageUrl: "https://images.unsplash.com/photo-1581092160607-ee22621dd758?w=800&auto=format&fit=crop&q=80",
    subjectId: "sub-phy",
    classId: "cls-10",
    chapterName: "Chapter 2: Electricity & Ohm\u2019s Law",
    inQuestionBank: true
  },
  {
    id: "qb-3",
    text: "Light travels faster in water than in a vacuum. (True or False)",
    type: "true_false",
    options: [
      { id: "opt-true", text: "True" },
      { id: "opt-false", text: "False" }
    ],
    correctAnswer: "opt-false",
    explanation: "The speed of light is highest in a vacuum (approx 3\xD710\u2078 m/s) and decreases in denser optical media like water due to refraction.",
    points: 10,
    subjectId: "sub-phy",
    classId: "cls-9",
    chapterName: "Chapter 1: Reflection & Refraction of Light",
    inQuestionBank: true
  },
  {
    id: "qb-4",
    text: "What is the discriminant of the quadratic equation $ax^2 + bx + c = 0$?",
    type: "single",
    options: [
      { id: "opt-1", text: "$\\Delta = b^2 - 4ac$" },
      { id: "opt-2", text: "$\\Delta = b^2 + 4ac$" },
      { id: "opt-3", text: "$\\Delta = \\frac{2a}{-b}$" },
      { id: "opt-4", text: "$\\Delta = 4ab - c^2$" }
    ],
    correctAnswer: "opt-1",
    explanation: "The discriminant determines the nature of roots: $\\Delta = b^2 - 4ac$. The quadratic formula is $x = \\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}$.",
    points: 10,
    subjectId: "sub-math",
    classId: "cls-10",
    chapterName: "Chapter 2: Quadratic Equations & Polynomials",
    inQuestionBank: true
  },
  {
    id: "qb-5",
    text: "Which of the following numbers are prime numbers? (Select all that apply)",
    type: "multi",
    options: [
      { id: "opt-1", text: "29" },
      { id: "opt-2", text: "37" },
      { id: "opt-3", text: "51" },
      { id: "opt-4", text: "97" }
    ],
    correctAnswer: ["opt-1", "opt-2", "opt-4"],
    explanation: "51 is divisible by 3 (3 \xD7 17 = 51). 29, 37, and 97 are prime numbers.",
    points: 15,
    subjectId: "sub-math",
    classId: "cls-8",
    chapterName: "Chapter 1: Number Systems & Factors",
    inQuestionBank: true
  },
  {
    id: "qb-6",
    text: "Binary search operates in O(log n) time complexity on a sorted array.",
    type: "true_false",
    options: [
      { id: "opt-true", text: "True" },
      { id: "opt-false", text: "False" }
    ],
    correctAnswer: "opt-true",
    explanation: "Binary search halves the search space at each comparison, achieving logarithmic time complexity.",
    points: 10,
    subjectId: "sub-cs",
    classId: "cls-9",
    chapterName: "Chapter 3: Algorithms & Time Complexity",
    inQuestionBank: true
  }
];
var loginAudits = [
  {
    id: "log-1",
    timestamp: new Date(Date.now() - 15 * 60 * 1e3).toISOString(),
    userId: "usr-admin-1",
    userName: "Dr. R. K. Deshmukh",
    role: "superadmin",
    identifier: "admin",
    ipAddress: "192.168.1.104",
    userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/122.0",
    status: "Success"
  },
  {
    id: "log-2",
    timestamp: new Date(Date.now() - 32 * 60 * 1e3).toISOString(),
    userId: "usr-teach-1",
    userName: "Prof. Vikram Sharma",
    role: "teacher",
    identifier: "teacher.sharma",
    ipAddress: "192.168.1.112",
    userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
    status: "Success"
  },
  {
    id: "log-3",
    timestamp: new Date(Date.now() - 55 * 60 * 1e3).toISOString(),
    userId: "usr-stud-1",
    userName: "Aarav Sharma",
    role: "student",
    identifier: "NRES-10A-01",
    ipAddress: "192.168.1.189",
    userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/121.0",
    status: "Success"
  },
  {
    id: "log-4",
    timestamp: new Date(Date.now() - 80 * 60 * 1e3).toISOString(),
    userName: "Unauthorized Guest",
    role: "unauthenticated",
    identifier: "unknown.portal.test",
    ipAddress: "192.168.1.205",
    userAgent: "Mozilla/5.0 (Linux; Android 14)",
    status: "Failed",
    failureReason: "Invalid school credentials or unregistered username"
  },
  {
    id: "log-5",
    timestamp: new Date(Date.now() - 110 * 60 * 1e3).toISOString(),
    userId: "usr-parent-1",
    userName: "Mr. Rajesh Sharma",
    role: "parent",
    identifier: "parent.sharma",
    ipAddress: "192.168.1.144",
    userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_3)",
    status: "Success"
  }
];
var cheatingAudits = [
  {
    id: "cht-1",
    timestamp: new Date(Date.now() - 12 * 60 * 60 * 1e3).toISOString(),
    studentId: "usr-stud-2",
    studentName: "Rohan Patel",
    studentRollNo: "NRES-10A-02",
    examId: "exam-past-1",
    examTitle: "Unit Test 1: Shakespearean Drama & Grammar Foundations",
    violationCount: 1,
    actionTaken: "Warning 1",
    details: "Browser window blur recorded (1 strike). Student switched away from active exam window."
  },
  {
    id: "cht-2",
    timestamp: new Date(Date.now() - 48 * 60 * 60 * 1e3).toISOString(),
    studentId: "usr-stud-x1",
    studentName: "Vivek Kulkarni",
    studentRollNo: "NRES-10B-14",
    examId: "exam-past-1",
    examTitle: "Unit Test 1: Shakespearean Drama & Grammar Foundations",
    violationCount: 3,
    actionTaken: "Flagged & Force-Submitted",
    details: "Exceeded maximum allowable focus loss warnings. Exam terminated automatically by window blur guard."
  },
  {
    id: "cht-3",
    timestamp: new Date(Date.now() - 60 * 60 * 1e3).toISOString(),
    studentId: "usr-stud-1",
    studentName: "Aarav Sharma",
    studentRollNo: "NRES-10A-01",
    examId: "exam-up-1",
    examTitle: "Standard 10 Mathematics: Trigonometry & Quadratic Roots",
    violationCount: 1,
    actionTaken: "Warning 1",
    details: "Alt-Tab key sequence registered. Secondary desktop display blur intercepted."
  }
];
var deletedCredentialAudits = [
  {
    id: "del-1",
    timestamp: new Date(Date.now() - 3 * 24 * 60 * 60 * 1e3).toISOString(),
    deletedUserId: "usr-fac-temp-9",
    deletedUserName: "Sanjay Deshmukh (Visiting Lecturer)",
    role: "teacher",
    identifier: "NRES-FAC-088",
    deletedBy: "Dr. R. K. Deshmukh (Super Admin)",
    reason: "Guest lecture semester tenure ended"
  },
  {
    id: "del-2",
    timestamp: new Date(Date.now() - 10 * 24 * 60 * 60 * 1e3).toISOString(),
    deletedUserId: "usr-stud-arch-12",
    deletedUserName: "Karan Mehra (Alumnus)",
    role: "student",
    identifier: "NRES-10A-99",
    deletedBy: "Dr. R. K. Deshmukh (Super Admin)",
    reason: "School leaving certificate issued"
  }
];
var schoolNotices = [
  {
    id: "ntc-1",
    title: "Standard 10 SSC Preliminary Examination Schedule Released",
    content: "The official schedule for standard 10 preliminary online mock exams is published. All candidates must log in 15 minutes before the exam window and ensure uninterrupted camera and full-screen connectivity.",
    category: "Exam Schedule",
    targetAudience: "All",
    authorName: "Dr. R. K. Deshmukh",
    authorRole: "superadmin",
    createdAt: new Date(Date.now() - 2 * 3600 * 1e3).toISOString()
  },
  {
    id: "ntc-2",
    title: "Zero Tolerance Policy on Window Blur & External Tab Switching",
    content: "Students are cautioned that the online examination system automatically logs browser focus blurs. Exceeding 2 blur infractions leads to immediate auto-submission and a malpractice flag on the institutional record.",
    category: "Urgent Alert",
    targetAudience: "Students",
    authorName: "Prof. Vikram Sharma",
    authorRole: "teacher",
    createdAt: new Date(Date.now() - 24 * 3600 * 1e3).toISOString()
  },
  {
    id: "ntc-3",
    title: "Parent-Teacher Communication Portal & Answer Key Review Window",
    content: "Parents are invited to review test performance, unlocked model answers, and teacher feedback directly through the Student Performance tab and Helpdesk messaging system.",
    category: "General Announcement",
    targetAudience: "Parents",
    authorName: "Dr. R. K. Deshmukh",
    authorRole: "superadmin",
    createdAt: new Date(Date.now() - 48 * 3600 * 1e3).toISOString()
  },
  {
    id: "ntc-4",
    title: "Physics Mechanics Formula Guide & Solved Exemplars Uploaded",
    content: "Prof. Vikram Sharma has uploaded comprehensive revision notes and MIT interactive circuit simulation links to the Study Materials repository for Standard 10 Division A & B.",
    category: "Academic Notice",
    targetAudience: "Students",
    authorName: "Prof. Vikram Sharma",
    authorRole: "teacher",
    createdAt: new Date(Date.now() - 72 * 3600 * 1e3).toISOString()
  }
];
var academicConfig = {
  bronzeMinPercentage: 60,
  silverMinPercentage: 75,
  goldMinPercentage: 90,
  courseCompletionCriteria: { ...DEFAULT_COURSE_COMPLETION_CRITERIA },
  testBadges: [
    { id: "tb-1", name: "Centurion (100%)", minPercentage: 100, description: "Flawless 100% score on unit or term assessment", iconName: "Crown" },
    { id: "tb-2", name: "Prodigy (90%+)", minPercentage: 90, description: "Achieved 90% or higher in subject test", iconName: "Star" },
    { id: "tb-3", name: "Merit Scholar (75%+)", minPercentage: 75, description: "Distinction score of 75% or higher", iconName: "Award" },
    { id: "tb-4", name: "Credit Scholar (60%+)", minPercentage: 60, description: "Solid academic score of 60% or higher", iconName: "CheckCircle" }
  ],
  overallBadges: [
    { id: "ob-1", name: "Academic Titan", criteriaType: "bonusPoints", thresholdValue: 250, description: "Accumulated 250+ institutional bonus points", iconName: "Zap" },
    { id: "ob-2", name: "Valedictorian Circle", criteriaType: "topRank", thresholdValue: 3, description: "Ranks in Top 3 annual positions across standards", iconName: "Trophy" },
    { id: "ob-3", name: "Consistent Achiever", criteriaType: "averageScore", thresholdValue: 80, description: "Maintains 80%+ cumulative average across all tests", iconName: "TrendingUp" }
  ],
  standingTiers: [
    { id: "st-1", tierName: "Summa Cum Laude / High Distinction", minAveragePercentage: 90, color: "emerald", badgeLabel: "Tier I: High Distinction" },
    { id: "st-2", tierName: "First Class with Distinction", minAveragePercentage: 75, color: "blue", badgeLabel: "Tier II: Distinction" },
    { id: "st-3", tierName: "First Class", minAveragePercentage: 60, color: "amber", badgeLabel: "Tier III: First Class" },
    { id: "st-4", tierName: "Second Class / Pass", minAveragePercentage: 40, color: "slate", badgeLabel: "Tier IV: Satisfactory Pass" }
  ]
};
var issuedCertificatesStore = [];
var studentBadgesStore = [];
var platformAuditLogsStore = [];
var examChapterMetaStore = {};
var phase8SchemaEnsured = false;
var phase9SchemaEnsured = false;
var authorizedSchoolRecordsStore = [];
var userControlMetaStore = {};
async function ensurePhase9Schema() {
  if (!isPostgresMode() || phase9SchemaEnsured) return;
  try {
    await pool.query(`
      ALTER TABLE users
        ADD COLUMN IF NOT EXISTS account_status TEXT NOT NULL DEFAULT 'active',
        ADD COLUMN IF NOT EXISTS status_reason TEXT,
        ADD COLUMN IF NOT EXISTS token_version INTEGER NOT NULL DEFAULT 1;
      CREATE TABLE IF NOT EXISTS authorized_school_records (
        id TEXT PRIMARY KEY,
        record_type TEXT NOT NULL CHECK (record_type IN ('student', 'teacher')),
        identifier TEXT NOT NULL,
        expected_name TEXT,
        class_id TEXT REFERENCES classes(id) ON DELETE SET NULL,
        division_id TEXT REFERENCES divisions(id) ON DELETE SET NULL,
        verification_hint TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (record_type, identifier)
      );
    `);
    phase9SchemaEnsured = true;
  } catch (err) {
    console.warn("[Phase9 Schema] Warning ensuring Phase 9 tables:", err);
  }
}
var phase10SchemaEnsured = false;
var SCHOOL_TIMEZONE = process.env.SCHOOL_TIMEZONE || "Asia/Kolkata";
function formatSchoolDateTime(isoOrDate) {
  if (!isoOrDate) return "scheduled window";
  try {
    const d = typeof isoOrDate === "string" ? new Date(isoOrDate) : isoOrDate;
    if (Number.isNaN(d.getTime())) return "scheduled window";
    return new Intl.DateTimeFormat("en-IN", {
      timeZone: SCHOOL_TIMEZONE,
      dateStyle: "medium",
      timeStyle: "short"
    }).format(d);
  } catch {
    return new Date(isoOrDate).toUTCString();
  }
}
async function ensurePhase10Schema() {
  if (!isPostgresMode() || phase10SchemaEnsured) return;
  try {
    await pool.query(`
      ALTER TABLE school_notices
        ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'approved',
        ADD COLUMN IF NOT EXISTS priority TEXT NOT NULL DEFAULT 'normal',
        ADD COLUMN IF NOT EXISTS is_pinned BOOLEAN NOT NULL DEFAULT FALSE,
        ADD COLUMN IF NOT EXISTS class_id TEXT,
        ADD COLUMN IF NOT EXISTS division_id TEXT,
        ADD COLUMN IF NOT EXISTS subject_id TEXT,
        ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ,
        ADD COLUMN IF NOT EXISTS attachment_name TEXT,
        ADD COLUMN IF NOT EXISTS attachment_url TEXT,
        ADD COLUMN IF NOT EXISTS reviewed_by TEXT,
        ADD COLUMN IF NOT EXISTS review_note TEXT,
        ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ;
      ALTER TABLE users
        ADD COLUMN IF NOT EXISTS can_publish_school_notices BOOLEAN NOT NULL DEFAULT FALSE;
      CREATE TABLE IF NOT EXISTS notice_reads (
        notice_id TEXT NOT NULL REFERENCES school_notices(id) ON DELETE CASCADE,
        user_id   TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        read_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (notice_id, user_id)
      );
      CREATE INDEX IF NOT EXISTS idx_school_notices_status ON school_notices(status);
      CREATE INDEX IF NOT EXISTS idx_notice_reads_user ON notice_reads(user_id);
    `);
    phase10SchemaEnsured = true;
  } catch (err) {
    console.warn("[Phase10 Schema] Warning ensuring Phase 10 tables:", err);
  }
}
async function getUserControlMeta(userId) {
  if (isPostgresMode()) {
    await ensurePhase9Schema();
    const res = await pool.query(
      `SELECT COALESCE(account_status, 'active') AS account_status, status_reason, COALESCE(token_version, 1) AS token_version
       FROM users WHERE id = $1 LIMIT 1`,
      [userId]
    );
    const row = res.rows[0];
    if (row) {
      return {
        accountStatus: row.account_status || "active",
        statusReason: row.status_reason ?? null,
        tokenVersion: Number(row.token_version ?? 1) || 1
      };
    }
  }
  const u = users.find((x) => x.id === userId);
  const mem = userControlMetaStore[userId];
  return {
    accountStatus: u?.accountStatus || mem?.accountStatus || "active",
    statusReason: u?.statusReason ?? mem?.statusReason ?? null,
    tokenVersion: Number(u?.tokenVersion ?? mem?.tokenVersion ?? 1) || 1
  };
}
async function updateUserControlMeta(userId, patch) {
  if (isPostgresMode()) {
    await ensurePhase9Schema();
    const cur2 = await getUserControlMeta(userId);
    const nextStatus2 = patch.accountStatus ?? cur2.accountStatus;
    const nextReason2 = patch.statusReason !== void 0 ? patch.statusReason : cur2.statusReason;
    const res = await pool.query(
      `UPDATE users
       SET account_status = $1,
           status_reason = $2,
           token_version = COALESCE(token_version, 1) + $3,
           updated_at = NOW()
       WHERE id = $4
       RETURNING account_status, status_reason, token_version`,
      [nextStatus2, nextReason2, patch.incrementTokenVersion ? 1 : 0, userId]
    );
    const row = res.rows[0];
    return {
      accountStatus: row?.account_status || nextStatus2,
      statusReason: row?.status_reason ?? nextReason2,
      tokenVersion: Number(row?.token_version ?? cur2.tokenVersion) || 1
    };
  }
  const u = users.find((x) => x.id === userId);
  const cur = await getUserControlMeta(userId);
  const nextStatus = patch.accountStatus ?? cur.accountStatus;
  const nextReason = patch.statusReason !== void 0 ? patch.statusReason : cur.statusReason;
  const nextTv = cur.tokenVersion + (patch.incrementTokenVersion ? 1 : 0);
  userControlMetaStore[userId] = { accountStatus: nextStatus, statusReason: nextReason, tokenVersion: nextTv };
  if (u) {
    u.accountStatus = nextStatus;
    u.statusReason = nextReason;
    u.tokenVersion = nextTv;
    saveStateToDisk();
  }
  return { accountStatus: nextStatus, statusReason: nextReason, tokenVersion: nextTv };
}
async function ensurePhase8Schema() {
  if (!isPostgresMode() || phase8SchemaEnsured) return;
  try {
    await pool.query(`
      ALTER TABLE exams
        ADD COLUMN IF NOT EXISTS chapter_number TEXT,
        ADD COLUMN IF NOT EXISTS chapter_name TEXT,
        ADD COLUMN IF NOT EXISTS allowed_attempts INTEGER NOT NULL DEFAULT 1,
        ADD COLUMN IF NOT EXISTS source_material_id TEXT,
        ADD COLUMN IF NOT EXISTS ai_generated BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE academic_config
        ADD COLUMN IF NOT EXISTS course_completion_criteria JSONB NOT NULL DEFAULT '{"minExamsPerSubject": 2, "minAveragePercentage": 60, "minPassRate": 100}'::jsonb;
      CREATE TABLE IF NOT EXISTS student_badges (
        id TEXT PRIMARY KEY,
        dedupe_key TEXT NOT NULL UNIQUE,
        student_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        badge_code TEXT NOT NULL,
        badge_name TEXT NOT NULL,
        tier TEXT NOT NULL CHECK (tier IN ('Bronze', 'Silver', 'Gold', 'Diamond')),
        category TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        exam_id TEXT REFERENCES exams(id) ON DELETE SET NULL,
        subject_id TEXT REFERENCES subjects(id) ON DELETE SET NULL,
        percentage NUMERIC(5, 2),
        awarded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS completion_certificates (
        id TEXT PRIMARY KEY,
        certificate_code TEXT NOT NULL UNIQUE,
        student_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        subject_id TEXT NOT NULL REFERENCES subjects(id) ON DELETE CASCADE,
        class_id TEXT REFERENCES classes(id) ON DELETE SET NULL,
        completed_exams_count INTEGER NOT NULL CHECK (completed_exams_count > 0),
        average_percentage NUMERIC(5, 2) NOT NULL,
        criteria_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
        issued_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (student_id, subject_id)
      );
      CREATE TABLE IF NOT EXISTS platform_audit_logs (
        id TEXT PRIMARY KEY,
        occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        actor_id TEXT,
        actor_role TEXT,
        action TEXT NOT NULL,
        target_type TEXT NOT NULL,
        target_id TEXT,
        details JSONB NOT NULL DEFAULT '{}'::jsonb
      );
    `);
    phase8SchemaEnsured = true;
  } catch (err) {
    console.warn("[Phase8 Schema] Warning ensuring Phase 8 tables:", err);
  }
}
async function recordPlatformAudit(entry) {
  const id = `paud-${Date.now()}-${crypto4.randomBytes(3).toString("hex")}`;
  const cleanDetails = entry.details ? { ...entry.details } : {};
  delete cleanDetails.password;
  delete cleanDetails.passwordHash;
  delete cleanDetails.token;
  if (isPostgresMode()) {
    try {
      await ensurePhase8Schema();
      await pool.query(
        `INSERT INTO platform_audit_logs (id, actor_id, actor_role, action, target_type, target_id, details)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
        [
          id,
          entry.actorId || null,
          entry.actorRole || null,
          entry.action,
          entry.targetType,
          entry.targetId || null,
          JSON.stringify(cleanDetails)
        ]
      );
      return;
    } catch (err) {
      console.warn("[Platform Audit] Failed PG insert:", err);
    }
  }
  platformAuditLogsStore.unshift({
    id,
    occurredAt: (/* @__PURE__ */ new Date()).toISOString(),
    actorId: entry.actorId || null,
    actorRole: entry.actorRole || null,
    action: entry.action,
    targetType: entry.targetType,
    targetId: entry.targetId || null,
    details: cleanDetails
  });
}
async function syncAndGetStudentHonors(studentId) {
  if (isPostgresMode()) {
    await ensurePhase8Schema();
    const repos = runtimeStorage.getRepositories();
    const [student2, subsRes, examsRes, subjectsRes, cfg] = await Promise.all([
      repos.userAuth.findById(studentId),
      repos.attemptsAndSubmissions.listSubmissions({ studentId }, { page: 1, limit: 1e3 }),
      repos.exams.listExams({}, { page: 1, limit: 1e3 }),
      repos.academicStructure.listSubjects(),
      repos.academicStructure.getAcademicConfig().catch(() => academicConfig)
    ]);
    const certsRes = await pool.query(
      `SELECT id, certificate_code, student_id, subject_id, class_id, completed_exams_count, average_percentage, criteria_snapshot, issued_at
       FROM completion_certificates WHERE student_id = $1 ORDER BY issued_at DESC`,
      [studentId]
    );
    const existingCertificates2 = certsRes.rows.map((r) => ({
      id: r.id,
      certificateCode: r.certificate_code,
      studentId: r.student_id,
      subjectId: r.subject_id,
      classId: r.class_id,
      completedExamsCount: Number(r.completed_exams_count),
      averagePercentage: Number(r.average_percentage),
      criteriaSnapshot: r.criteria_snapshot || DEFAULT_COURSE_COMPLETION_CRITERIA,
      issuedAt: r.issued_at instanceof Date ? r.issued_at.toISOString() : String(r.issued_at)
    }));
    const examsById2 = new Map(
      examsRes.items.map((e) => [
        e.id,
        {
          id: e.id,
          title: e.title,
          subjectId: e.subjectId,
          chapterName: e.chapterName || examChapterMetaStore[e.id]?.chapterName,
          chapterNumber: e.chapterNumber || examChapterMetaStore[e.id]?.chapterNumber
        }
      ])
    );
    const subjectsById2 = new Map(
      subjectsRes.map((s) => [s.id, { id: s.id, name: s.name }])
    );
    const cfgRowRes = await pool.query(
      `SELECT course_completion_criteria FROM academic_config WHERE id = 'default' LIMIT 1`
    ).catch(() => ({ rows: [] }));
    const mergedConfig = {
      ...academicConfig,
      ...cfg || {},
      courseCompletionCriteria: normalizeCourseCriteria(
        cfgRowRes.rows[0]?.course_completion_criteria || cfg?.courseCompletionCriteria || academicConfig.courseCompletionCriteria
      )
    };
    const result2 = evaluateStudentHonors({
      studentId,
      classId: student2?.classId || null,
      submissions: subsRes.items,
      examsById: examsById2,
      subjectsById: subjectsById2,
      existingCertificates: existingCertificates2,
      config: mergedConfig
    });
    for (const badge of result2.earnedBadges) {
      await pool.query(
        `INSERT INTO student_badges (id, dedupe_key, student_id, badge_code, badge_name, tier, category, description, exam_id, subject_id, percentage, awarded_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         ON CONFLICT (dedupe_key) DO NOTHING`,
        [
          `bdg-${crypto4.randomUUID()}`,
          `${studentId}:${badge.dedupeKey}`,
          studentId,
          badge.badgeCode,
          badge.badgeName,
          badge.tier,
          badge.category,
          badge.description,
          badge.examId,
          badge.subjectId,
          badge.percentage,
          badge.awardedAt
        ]
      );
    }
    for (const cert of result2.newlyEligibleCertificates) {
      const ins = await pool.query(
        `INSERT INTO completion_certificates (id, certificate_code, student_id, subject_id, class_id, completed_exams_count, average_percentage, criteria_snapshot, issued_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)
         ON CONFLICT (student_id, subject_id) DO NOTHING
         RETURNING id`,
        [
          cert.id,
          cert.certificateCode,
          cert.studentId,
          cert.subjectId,
          cert.classId || null,
          cert.completedExamsCount,
          cert.averagePercentage,
          JSON.stringify(cert.criteriaSnapshot),
          cert.issuedAt
        ]
      );
      if ((ins.rowCount ?? 0) > 0) {
        await recordPlatformAudit({
          actorId: studentId,
          actorRole: "system",
          action: "certificate_issued",
          targetType: "completion_certificate",
          targetId: cert.id,
          details: { subjectId: cert.subjectId, certificateCode: cert.certificateCode, averagePercentage: cert.averagePercentage }
        });
      }
    }
    return {
      ...result2,
      criteria: mergedConfig.courseCompletionCriteria
    };
  }
  const student = users.find((u) => u.id === studentId);
  const subs = submissions.filter((s) => s.studentId === studentId);
  const examsById = new Map(
    exams.map((e) => [
      e.id,
      {
        id: e.id,
        title: e.title,
        subjectId: e.subjectId,
        chapterName: e.chapterName,
        chapterNumber: e.chapterNumber
      }
    ])
  );
  const subjectsById = new Map(
    subjects.map((s) => [s.id, { id: s.id, name: s.name }])
  );
  const existingCertificates = issuedCertificatesStore.filter((c) => c.studentId === studentId);
  const result = evaluateStudentHonors({
    studentId,
    classId: student?.classId || null,
    submissions: subs,
    examsById,
    subjectsById,
    existingCertificates,
    config: academicConfig
  });
  for (const badge of result.earnedBadges) {
    const key = `${studentId}:${badge.dedupeKey}`;
    if (!studentBadgesStore.some((b) => b.dedupeKey === key)) {
      studentBadgesStore.push({ id: `bdg-${crypto4.randomUUID()}`, dedupeKey: key, studentId, ...badge });
    }
  }
  for (const cert of result.newlyEligibleCertificates) {
    if (!issuedCertificatesStore.some((c) => c.studentId === studentId && c.subjectId === cert.subjectId)) {
      issuedCertificatesStore.push(cert);
      await recordPlatformAudit({
        actorId: studentId,
        actorRole: "system",
        action: "certificate_issued",
        targetType: "completion_certificate",
        targetId: cert.id,
        details: { subjectId: cert.subjectId, certificateCode: cert.certificateCode }
      });
    }
  }
  return {
    ...result,
    criteria: normalizeCourseCriteria(academicConfig.courseCompletionCriteria)
  };
}
var appNotifications = [
  {
    id: "notif-1",
    title: "New Exam Result: Mathematics Unit Assessment 1",
    message: "Results have been published! Aarav Sharma scored 46/50 (92% - Grade A1 Outstanding) with zero integrity infractions.",
    category: "result",
    targetRole: "all",
    targetUserId: "usr-stud-1",
    linkTab: "exams",
    linkId: "ex-math-101",
    metadata: {
      score: 46,
      totalMarks: 50,
      percentage: 92,
      subjectName: "Mathematics",
      teacherName: "Prof. Vikram Sharma",
      urgency: "normal"
    },
    timestamp: new Date(Date.now() - 35 * 60 * 1e3).toISOString(),
    read: false
  },
  {
    id: "notif-2",
    title: "Upcoming Deadline: Science & Physics Mid-Term Assessment",
    message: "Online CBT examination begins tomorrow at 10:00 AM. 45-minute countdown timer with window blur proctoring active.",
    category: "deadline",
    targetRole: "all",
    linkTab: "exams",
    metadata: {
      dueDate: "Tomorrow, 10:00 AM",
      urgency: "high",
      subjectName: "Science & Physics"
    },
    timestamp: new Date(Date.now() - 2 * 60 * 60 * 1e3).toISOString(),
    read: false
  },
  {
    id: "notif-3",
    title: "Teacher Announcement: Physics Revision Notes Uploaded",
    message: "Prof. Vikram Sharma published comprehensive revision notes and solved 5-year board exemplars in the Study Notes section.",
    category: "announcement",
    targetRole: "all",
    linkTab: "materials",
    metadata: {
      teacherName: "Prof. Vikram Sharma",
      subjectName: "Science & Physics"
    },
    timestamp: new Date(Date.now() - 5 * 60 * 60 * 1e3).toISOString(),
    read: false
  },
  {
    id: "notif-4",
    title: "Ward Result Alert: Aarav Sharma Scored 92%",
    message: "Mathematics Mid-Term evaluated. Performance standing: Diamond Scholar Tier I. Answer sheet and question analysis now available.",
    category: "result",
    targetRole: "parent",
    targetUserId: "usr-stud-1",
    linkTab: "submissions",
    linkId: "ex-math-101",
    metadata: {
      percentage: 92,
      subjectName: "Mathematics"
    },
    timestamp: new Date(Date.now() - 14 * 60 * 60 * 1e3).toISOString(),
    read: false
  },
  {
    id: "notif-5",
    title: "Institutional Circular: Parent-Teacher Consultation Timetable",
    message: "Official consultation schedule released by Dr. R. K. Deshmukh. Slots are available for booking in the Circulars tab.",
    category: "announcement",
    targetRole: "all",
    linkTab: "notices",
    metadata: {
      urgency: "high"
    },
    timestamp: new Date(Date.now() - 24 * 60 * 60 * 1e3).toISOString(),
    read: true
  },
  {
    id: "notif-6",
    title: "Upcoming Assessment: English Literature Term Test",
    message: "Scheduled for Thursday at 11:30 AM. Syllabus encompasses Chapters 1 to 5 with critical poetry analysis.",
    category: "deadline",
    targetRole: "student",
    linkTab: "exams",
    metadata: {
      dueDate: "Thursday, 11:30 AM",
      urgency: "normal",
      subjectName: "English Literature"
    },
    timestamp: new Date(Date.now() - 36 * 60 * 60 * 1e3).toISOString(),
    read: true
  }
];
var now = /* @__PURE__ */ new Date();
var oneHourAgo = new Date(now.getTime() - 60 * 60 * 1e3).toISOString();
var twoHoursAhead = new Date(now.getTime() + 2 * 60 * 60 * 1e3).toISOString();
var yesterdayStart = new Date(now.getTime() - 26 * 60 * 60 * 1e3).toISOString();
var yesterdayEnd = new Date(now.getTime() - 24 * 60 * 60 * 1e3).toISOString();
var tomorrowStart = new Date(now.getTime() + 24 * 60 * 60 * 1e3).toISOString();
var tomorrowEnd = new Date(now.getTime() + 27 * 60 * 60 * 1e3).toISOString();
var daysAgo = (days, hourOffset = 0) => new Date(now.getTime() - (days * 24 * 60 + hourOffset * 60) * 60 * 1e3).toISOString();
var exams = [
  {
    id: "exam-live-1",
    title: "Mid-Term Assessment: Classical Mechanics & Electric Circuits",
    description: "Comprehensive evaluation on Newton laws, circuit analysis, and wave optics. Anti-cheating window monitor active.",
    subjectId: "sub-phy",
    subjectName: "Physics & Applied Science",
    classId: "cls-10",
    className: "Standard 10 (SSC)",
    divisionId: "div-10a",
    divisionName: "Division A",
    teacherId: "usr-teach-1",
    teacherName: "Prof. Vikram Sharma",
    status: "published",
    startTime: oneHourAgo,
    endTime: twoHoursAhead,
    // Currently OPEN & Active!
    durationMinutes: 20,
    passingScore: 50,
    totalMarks: 35,
    questionCount: 3,
    questions: [
      {
        id: "q-1",
        text: "According to Newton\u2019s Second Law of Motion, what is the mathematical formula for force?",
        type: "single",
        options: [
          { id: "opt-1", text: "$F = \\frac{m}{a}$" },
          { id: "opt-2", text: "$F = m \\cdot a$" },
          { id: "opt-3", text: "$F = m \\cdot v^2$" },
          { id: "opt-4", text: "$F = \\frac{1}{2} m \\cdot a$" }
        ],
        correctAnswer: "opt-2",
        explanation: "Newton\u2019s second law states that Force equals mass multiplied by acceleration: $F = m \\cdot a$.",
        points: 10,
        imageUrl: ""
      },
      {
        id: "q-2",
        text: "Study the electrical laboratory setup photograph below. Which elements are wired in parallel configuration?",
        type: "multi",
        options: [
          { id: "opt-1", text: "Resistor R1 and Resistor R2 branches" },
          { id: "opt-2", text: "Voltmeter across the primary load" },
          { id: "opt-3", text: "Ammeter in the primary trunk" },
          { id: "opt-4", text: "Emergency isolation switch" }
        ],
        correctAnswer: ["opt-1", "opt-2"],
        explanation: "Parallel branches share the same terminal potential difference (resistors R1 and R2, plus the measuring voltmeter).",
        points: 15,
        imageUrl: "https://images.unsplash.com/photo-1581092160607-ee22621dd758?w=800&auto=format&fit=crop&q=80"
      },
      {
        id: "q-3",
        text: "The velocity of light in a vacuum is invariant to the motion of the observer.",
        type: "true_false",
        options: [
          { id: "opt-true", text: "True" },
          { id: "opt-false", text: "False" }
        ],
        correctAnswer: "opt-true",
        explanation: "According to Einstein\u2019s special relativity, the speed of light in vacuum (c) is constant in all inertial frames.",
        points: 10,
        imageUrl: ""
      }
    ],
    createdAt: "2025-03-01T10:00:00Z"
  },
  {
    id: "exam-past-1",
    title: "Unit Test 1: Shakespearean Drama & Grammar Foundations",
    description: "Detailed assessment covering Act I & II, syntax parsing, and active/passive voice transformation.",
    subjectId: "sub-eng",
    subjectName: "English Literature & Composition",
    classId: "cls-10",
    className: "Standard 10 (SSC)",
    divisionId: "div-10a",
    divisionName: "Division A",
    teacherId: "usr-teach-2",
    teacherName: "Mrs. Meera Nair",
    status: "completed",
    startTime: yesterdayStart,
    endTime: yesterdayEnd,
    // Closed! Detailed review unlocked for students!
    durationMinutes: 30,
    passingScore: 40,
    totalMarks: 30,
    questionCount: 3,
    questions: [
      {
        id: "qe-1",
        text: 'In "The Merchant of Venice", where does Portia reside?',
        type: "single",
        options: [
          { id: "o-1", text: "Venice" },
          { id: "o-2", text: "Belmont" },
          { id: "o-3", text: "Padua" },
          { id: "o-4", text: "Verona" }
        ],
        correctAnswer: "o-2",
        explanation: "Portia is the wealthy heiress residing at Belmont estate.",
        points: 10
      },
      {
        id: "qe-2",
        text: 'Identify the grammatically correct passive voice transformations for: "The student solved the problem."',
        type: "multi",
        options: [
          { id: "o-1", text: "The problem was solved by the student." },
          { id: "o-2", text: "The problem is being solved by the student." },
          { id: "o-3", text: "The problem has been solved by the student." }
        ],
        correctAnswer: ["o-1"],
        explanation: 'Simple past "solved" transforms into "was solved" in standard passive voice.',
        points: 10
      },
      {
        id: "qe-3",
        text: "An oxymoron is a figure of speech in which contradictory terms appear in conjunction.",
        type: "true_false",
        options: [
          { id: "opt-true", text: "True" },
          { id: "opt-false", text: "False" }
        ],
        correctAnswer: "opt-true",
        explanation: 'Examples of oxymorons include "deafening silence" and "cruel kindness".',
        points: 10
      }
    ],
    createdAt: "2025-02-20T10:00:00Z"
  },
  {
    id: "exam-up-1",
    title: "Standard 10 Mathematics: Trigonometry & Quadratic Roots",
    description: "Upcoming scheduled test. Calculator permitted; formulas must be derived.",
    subjectId: "sub-math",
    subjectName: "Advanced Mathematics",
    classId: "cls-10",
    className: "Standard 10 (SSC)",
    divisionId: "div-10a",
    divisionName: "Division A",
    teacherId: "usr-teach-1",
    teacherName: "Prof. Vikram Sharma",
    status: "published",
    startTime: tomorrowStart,
    endTime: tomorrowEnd,
    durationMinutes: 45,
    passingScore: 50,
    totalMarks: 40,
    questionCount: 4,
    questions: [
      {
        id: "qm-1",
        text: "What is the value of the fundamental trigonometric identity $\\sin^2(\\theta) + \\cos^2(\\theta)$?",
        type: "single",
        options: [
          { id: "o-1", text: "$0$" },
          { id: "o-2", text: "$1$" },
          { id: "o-3", text: "$2$" },
          { id: "o-4", text: "$\\tan(\\theta)$" }
        ],
        correctAnswer: "o-2",
        explanation: "Pythagorean trigonometric identity: $\\sin^2(\\theta) + \\cos^2(\\theta) = 1$ for all angles $\\theta$.",
        points: 10
      }
    ],
    createdAt: "2025-03-02T11:00:00Z"
  },
  {
    id: "exam-draft-1",
    title: "Draft: Modern World History & Industrial Revolution",
    description: "Working draft for upcoming Standard 9 social science exam.",
    subjectId: "sub-soc",
    subjectName: "Social Studies & History",
    classId: "cls-9",
    className: "Standard 9",
    divisionId: "div-9a",
    divisionName: "Division A",
    teacherId: "usr-teach-1",
    teacherName: "Prof. Vikram Sharma",
    status: "draft",
    startTime: tomorrowStart,
    endTime: tomorrowEnd,
    durationMinutes: 30,
    passingScore: 40,
    totalMarks: 20,
    questionCount: 1,
    questions: [
      {
        id: "qd-1",
        text: "The steam engine was patented by James Watt in 1769.",
        type: "true_false",
        options: [
          { id: "opt-true", text: "True" },
          { id: "opt-false", text: "False" }
        ],
        correctAnswer: "opt-true",
        explanation: "James Watt made crucial improvements that catalyzed industrial development.",
        points: 20
      }
    ],
    createdAt: "2025-03-05T14:00:00Z"
  },
  {
    id: "exam-cls9-cs1",
    title: "Unit Test 1: Computer Science & Computational Logic",
    description: "Boolean algebra, algorithms, and fundamental computer concepts for Standard 9.",
    subjectId: "sub-cs",
    subjectName: "Computer Science & Logic",
    classId: "cls-9",
    className: "Standard 9",
    divisionId: "div-9a",
    divisionName: "Division A",
    teacherId: "usr-teach-2",
    teacherName: "Mrs. Meera Nair",
    status: "completed",
    startTime: yesterdayStart,
    endTime: yesterdayEnd,
    durationMinutes: 30,
    passingScore: 40,
    totalMarks: 30,
    questionCount: 3,
    questions: [
      {
        id: "qcs-1",
        text: "Binary search operates in O(log n) time complexity on a sorted array.",
        type: "true_false",
        options: [
          { id: "opt-true", text: "True" },
          { id: "opt-false", text: "False" }
        ],
        correctAnswer: "opt-true",
        explanation: "Binary search divides the search space in half at each step.",
        points: 10
      }
    ],
    createdAt: "2025-02-15T10:00:00Z"
  },
  {
    id: "exam-cls8-math1",
    title: "Unit Test 1: Mathematics - Rational Numbers & Linear Equations",
    description: "Core concepts evaluation for Standard 8 Division B.",
    subjectId: "sub-math",
    subjectName: "Advanced Mathematics",
    classId: "cls-8",
    className: "Standard 8",
    divisionId: "div-8b",
    divisionName: "Division B",
    teacherId: "usr-teach-1",
    teacherName: "Prof. Vikram Sharma",
    status: "completed",
    startTime: yesterdayStart,
    endTime: yesterdayEnd,
    durationMinutes: 30,
    passingScore: 40,
    totalMarks: 30,
    questionCount: 3,
    questions: [
      {
        id: "qm8-1",
        text: "The additive inverse of -5/7 is 5/7.",
        type: "true_false",
        options: [
          { id: "opt-true", text: "True" },
          { id: "opt-false", text: "False" }
        ],
        correctAnswer: "opt-true",
        explanation: "-5/7 + 5/7 = 0.",
        points: 10
      }
    ],
    createdAt: "2025-02-18T10:00:00Z"
  }
];
var submissions = [
  // Class 9 Submission for Priya Verma
  {
    id: "subm-cls9-1",
    examId: "exam-cls9-cs1",
    examTitle: "Unit Test 1: Computer Science & Computational Logic",
    subjectName: "Computer Science & Logic",
    studentId: "usr-stud-4",
    studentName: "Priya Verma",
    studentRollNo: "NRES-9A-04",
    classId: "cls-9",
    divisionId: "div-9a",
    answers: {},
    score: 27,
    totalMarks: 30,
    percentage: 90,
    passed: true,
    bonusPointsAwarded: 90,
    submittedAt: daysAgo(5, 2),
    cheatingFlagged: false,
    cheatingDetails: { violationCount: 0, blurTimestamps: [] },
    rescheduled: false
  },
  // Class 8 Submission for Ananya Sharma
  {
    id: "subm-cls8-1",
    examId: "exam-cls8-math1",
    examTitle: "Unit Test 1: Mathematics - Rational Numbers & Linear Equations",
    subjectName: "Advanced Mathematics",
    studentId: "usr-stud-3",
    studentName: "Ananya Sharma",
    studentRollNo: "NRES-8B-07",
    classId: "cls-8",
    divisionId: "div-8b",
    answers: {},
    score: 28,
    totalMarks: 30,
    percentage: 93,
    passed: true,
    bonusPointsAwarded: 93,
    submittedAt: daysAgo(6, 1),
    cheatingFlagged: false,
    cheatingDetails: { violationCount: 0, blurTimestamps: [] },
    rescheduled: false
  },
  // 24 days ago: Diagnostic Mathematics
  {
    id: "subm-hist-1",
    examId: "exam-diag-math",
    examTitle: "Diagnostic Assessment: Arithmetic Progressions & Linear Equations",
    subjectName: "Mathematics",
    studentId: "usr-stud-1",
    studentName: "Aarav Sharma",
    studentRollNo: "NRES-10A-01",
    classId: "cls-10",
    divisionId: "div-10a",
    answers: {},
    score: 22,
    totalMarks: 30,
    percentage: 73,
    passed: true,
    bonusPointsAwarded: 73,
    submittedAt: daysAgo(24, 2),
    cheatingFlagged: false,
    cheatingDetails: { violationCount: 0, blurTimestamps: [] },
    rescheduled: false
  },
  {
    id: "subm-hist-2",
    examId: "exam-diag-math",
    examTitle: "Diagnostic Assessment: Arithmetic Progressions & Linear Equations",
    subjectName: "Mathematics",
    studentId: "usr-stud-2",
    studentName: "Rohan Patel",
    studentRollNo: "NRES-10A-02",
    classId: "cls-10",
    divisionId: "div-10a",
    answers: {},
    score: 18,
    totalMarks: 30,
    percentage: 60,
    passed: true,
    bonusPointsAwarded: 60,
    submittedAt: daysAgo(24, 1),
    cheatingFlagged: false,
    cheatingDetails: { violationCount: 0, blurTimestamps: [] },
    rescheduled: false
  },
  // 18 days ago: Science & Chemical Reactions
  {
    id: "subm-hist-3",
    examId: "exam-chem-1",
    examTitle: "Unit Test: Chemical Reactions, Acids & Bases",
    subjectName: "Physics & Applied Science",
    studentId: "usr-stud-1",
    studentName: "Aarav Sharma",
    studentRollNo: "NRES-10A-01",
    classId: "cls-10",
    divisionId: "div-10a",
    answers: {},
    score: 28,
    totalMarks: 35,
    percentage: 80,
    passed: true,
    bonusPointsAwarded: 80,
    submittedAt: daysAgo(18, 3),
    cheatingFlagged: false,
    cheatingDetails: { violationCount: 0, blurTimestamps: [] },
    rescheduled: false
  },
  {
    id: "subm-hist-4",
    examId: "exam-chem-1",
    examTitle: "Unit Test: Chemical Reactions, Acids & Bases",
    subjectName: "Physics & Applied Science",
    studentId: "usr-stud-2",
    studentName: "Rohan Patel",
    studentRollNo: "NRES-10A-02",
    classId: "cls-10",
    divisionId: "div-10a",
    answers: {},
    score: 24,
    totalMarks: 35,
    percentage: 69,
    passed: true,
    bonusPointsAwarded: 69,
    submittedAt: daysAgo(18, 2),
    cheatingFlagged: false,
    cheatingDetails: { violationCount: 0, blurTimestamps: [] },
    rescheduled: false
  },
  // 12 days ago: Social Studies & Civics
  {
    id: "subm-hist-5",
    examId: "exam-civics-1",
    examTitle: "Unit Assessment: Federalism & Democratic Governance",
    subjectName: "Social Studies & Civics",
    studentId: "usr-stud-1",
    studentName: "Aarav Sharma",
    studentRollNo: "NRES-10A-01",
    classId: "cls-10",
    divisionId: "div-10a",
    answers: {},
    score: 26,
    totalMarks: 30,
    percentage: 87,
    passed: true,
    bonusPointsAwarded: 87,
    submittedAt: daysAgo(12, 1),
    cheatingFlagged: false,
    cheatingDetails: { violationCount: 0, blurTimestamps: [] },
    rescheduled: false
  },
  {
    id: "subm-hist-6",
    examId: "exam-civics-1",
    examTitle: "Unit Assessment: Federalism & Democratic Governance",
    subjectName: "Social Studies & Civics",
    studentId: "usr-stud-2",
    studentName: "Rohan Patel",
    studentRollNo: "NRES-10A-02",
    classId: "cls-10",
    divisionId: "div-10a",
    answers: {},
    score: 23,
    totalMarks: 30,
    percentage: 77,
    passed: true,
    bonusPointsAwarded: 77,
    submittedAt: daysAgo(12, 2),
    cheatingFlagged: false,
    cheatingDetails: { violationCount: 0, blurTimestamps: [] },
    rescheduled: false
  },
  // 7 days ago: Mathematics Advanced Trigonometry
  {
    id: "subm-hist-7",
    examId: "exam-trig-1",
    examTitle: "Weekly Quiz: Trigonometric Identities & Heights and Distances",
    subjectName: "Mathematics",
    studentId: "usr-stud-1",
    studentName: "Aarav Sharma",
    studentRollNo: "NRES-10A-01",
    classId: "cls-10",
    divisionId: "div-10a",
    answers: {},
    score: 28,
    totalMarks: 30,
    percentage: 93,
    passed: true,
    bonusPointsAwarded: 93,
    submittedAt: daysAgo(7, 4),
    cheatingFlagged: false,
    cheatingDetails: { violationCount: 0, blurTimestamps: [] },
    rescheduled: false
  },
  {
    id: "subm-hist-8",
    examId: "exam-trig-1",
    examTitle: "Weekly Quiz: Trigonometric Identities & Heights and Distances",
    subjectName: "Mathematics",
    studentId: "usr-stud-2",
    studentName: "Rohan Patel",
    studentRollNo: "NRES-10A-02",
    classId: "cls-10",
    divisionId: "div-10a",
    answers: {},
    score: 22,
    totalMarks: 30,
    percentage: 73,
    passed: true,
    bonusPointsAwarded: 73,
    submittedAt: daysAgo(7, 3),
    cheatingFlagged: false,
    cheatingDetails: { violationCount: 0, blurTimestamps: [] },
    rescheduled: false
  },
  // Yesterday: English Literature & Grammar
  {
    id: "subm-1",
    examId: "exam-past-1",
    examTitle: "Unit Test 1: Shakespearean Drama & Grammar Foundations",
    subjectName: "English Literature & Composition",
    studentId: "usr-stud-1",
    studentName: "Aarav Sharma",
    studentRollNo: "NRES-10A-01",
    classId: "cls-10",
    divisionId: "div-10a",
    answers: {
      "qe-1": "o-2",
      "qe-2": ["o-1"],
      "qe-3": "opt-true"
    },
    score: 30,
    totalMarks: 30,
    percentage: 100,
    passed: true,
    bonusPointsAwarded: 100,
    submittedAt: yesterdayStart,
    cheatingFlagged: false,
    cheatingDetails: {
      violationCount: 0,
      blurTimestamps: []
    },
    rescheduled: false
  },
  {
    id: "subm-2",
    examId: "exam-past-1",
    examTitle: "Unit Test 1: Shakespearean Drama & Grammar Foundations",
    subjectName: "English Literature & Composition",
    studentId: "usr-stud-2",
    studentName: "Rohan Patel",
    studentRollNo: "NRES-10A-02",
    classId: "cls-10",
    divisionId: "div-10a",
    answers: {
      "qe-1": "o-1",
      "qe-2": ["o-1"],
      "qe-3": "opt-true"
    },
    score: 20,
    totalMarks: 30,
    percentage: 67,
    passed: true,
    bonusPointsAwarded: 67,
    submittedAt: yesterdayStart,
    cheatingFlagged: false,
    cheatingDetails: {
      violationCount: 1,
      blurTimestamps: [yesterdayStart],
      reason: "Temporary focus blur (1 strike)"
    },
    rescheduled: false
  }
];
var studyMaterials = [
  {
    id: "mat-1",
    title: "Standard 10 Physics: Formulas, Newton Laws & Circuit Diagrams",
    description: "Comprehensive revision guide including solved derivations, circuit notation standards, and SI units.",
    subjectId: "sub-phy",
    subjectName: "Physics & Applied Science",
    classId: "cls-10",
    className: "Standard 10 (SSC)",
    divisionId: "div-10a",
    divisionName: "Division A",
    teacherId: "usr-teach-1",
    teacherName: "Prof. Vikram Sharma",
    type: "file",
    url: "https://images.unsplash.com/photo-1635070041078-e363dbe005cb?w=800&auto=format&fit=crop&q=80",
    fileName: "Std10_Physics_Quick_Derivations_v2.pdf",
    fileSize: "3.4 MB",
    createdAt: "2025-02-15T09:00:00Z"
  },
  {
    id: "mat-2",
    title: "Interactive Circuit Simulator & Lab Demonstrations (MIT Physics)",
    description: "Recommended digital simulation reference link to practice parallel and series resistor configurations.",
    subjectId: "sub-phy",
    subjectName: "Physics & Applied Science",
    classId: "cls-10",
    className: "Standard 10 (SSC)",
    divisionId: "div-10a",
    divisionName: "Division A",
    teacherId: "usr-teach-1",
    teacherName: "Prof. Vikram Sharma",
    type: "link",
    url: "https://phet.colorado.edu/en/simulations/circuit-construction-kit-dc",
    createdAt: "2025-02-18T11:00:00Z"
  },
  {
    id: "mat-3",
    title: "Shakespearean Context: Venetian Law and Merchant Guilds",
    description: "Historical context reading for Act IV trial scenes and character motivation analysis.",
    subjectId: "sub-eng",
    subjectName: "English Literature & Composition",
    classId: "cls-10",
    className: "Standard 10 (SSC)",
    divisionId: "div-10a",
    divisionName: "Division A",
    teacherId: "usr-teach-2",
    teacherName: "Mrs. Meera Nair",
    type: "file",
    url: "https://images.unsplash.com/photo-1457369804613-52c61a468e7d?w=800&auto=format&fit=crop&q=80",
    fileName: "Merchant_of_Venice_Critical_Notes.pdf",
    fileSize: "1.8 MB",
    createdAt: "2025-02-22T14:00:00Z"
  }
];
var supportTickets = [
  {
    id: "tkt-101",
    parentId: "usr-parent-1",
    parentName: "Mr. Rajesh Sharma",
    studentId: "usr-stud-1",
    studentName: "Aarav Sharma",
    studentClass: "Standard 10 (SSC) - Division A",
    subject: "Request regarding upcoming Board Practical Schedule & Model Papers",
    category: "General Query",
    message: "Respected Management, we would like to confirm whether the preliminary physics mock exam scheduled this week adheres to the new SSC question pattern. Also, will the teacher provide model answers after the exam closes?",
    status: "In Progress",
    priority: "medium",
    createdAt: "2025-03-01T09:30:00Z",
    updatedAt: "2025-03-02T11:15:00Z",
    replies: [
      {
        id: "rep-1",
        senderId: "usr-teach-1",
        senderName: "Prof. Vikram Sharma",
        senderRole: "teacher",
        message: "Dear Mr. Sharma, yes, all questions in the active and upcoming tests strictly conform to the Maharashtra SSC pattern. Complete answer keys and explanations unlock automatically as soon as the test time window concludes.",
        timestamp: "2025-03-02T11:15:00Z"
      }
    ]
  },
  {
    id: "tkt-102",
    parentId: "usr-parent-2",
    parentName: "Mrs. Sunita Patel",
    studentId: "usr-stud-2",
    studentName: "Rohan Patel",
    studentClass: "Standard 10 (SSC) - Division A",
    subject: "Temporary Broadband Disconnection warning during online unit test",
    category: "Technical Issue",
    message: "Good morning, Rohan noticed an accidental window blur warning strike yesterday when an incoming system notification briefly popped up on his desktop. Could the teacher review this log?",
    status: "Resolved",
    priority: "low",
    createdAt: "2025-02-28T14:20:00Z",
    updatedAt: "2025-03-01T16:00:00Z",
    replies: [
      {
        id: "rep-2",
        senderId: "usr-admin-1",
        senderName: "Dr. R. K. Deshmukh",
        senderRole: "superadmin",
        message: "Dear Mrs. Patel, we reviewed the audit trail. Only 1 momentary warning was logged and his final score of 67% was successfully auto-graded without any penalty or cheating flag. He remains in good standing.",
        timestamp: "2025-03-01T16:00:00Z"
      }
    ]
  }
];
app.post("/api/storage/upload-pdf", requireAuth, async (req, res) => {
  req.setTimeout(0);
  res.setTimeout(0);
  try {
    const defaultVisibility = String(req.query.visibility || req.headers["x-visibility"] || "private").toLowerCase() === "public" ? "public" : "private";
    const headerFilename = typeof req.headers["x-filename"] === "string" ? req.headers["x-filename"] : void 0;
    const result = await streamPdfUploadToDisk(req, UPLOAD_DIR, {
      defaultVisibility,
      headerFilename
    });
    const fileIsPrivate = result.visibility === "private";
    if (isPostgresMode()) {
      await runtimeStorage.getRepositories().storageMetadata.upsertFileMetadata(
        {
          filename: result.filename,
          uploadedBy: req.user.id,
          uploaderRole: req.user.role,
          isPrivate: fileIsPrivate,
          createdAt: (/* @__PURE__ */ new Date()).toISOString()
        },
        void 0,
        { id: req.user.id, role: req.user.role }
      );
    } else {
      uploadedFiles = uploadedFiles.filter((f) => f.filename !== result.filename);
      uploadedFiles.push({
        filename: result.filename,
        uploadedBy: req.user.id,
        uploaderRole: req.user.role,
        isPrivate: fileIsPrivate,
        createdAt: (/* @__PURE__ */ new Date()).toISOString()
      });
    }
    await recordPlatformAudit({
      actorId: req.user.id,
      actorRole: req.user.role,
      action: "pdf_uploaded",
      targetType: "uploaded_file",
      targetId: result.filename,
      details: { size: result.size, visibility: result.visibility, maxBytes: MAX_PDF_UPLOAD_BYTES }
    });
    return res.status(201).json({
      message: "PDF uploaded successfully",
      url: `/api/storage/files/${result.filename}`,
      filename: result.filename,
      size: result.size,
      contentType: "application/pdf",
      visibility: result.visibility,
      maxAllowedBytes: MAX_PDF_UPLOAD_BYTES
    });
  } catch (err) {
    if (err instanceof PdfUploadError) {
      return res.status(err.statusCode).json({ error: err.message });
    }
    console.error("[Storage] Error during streaming PDF upload:", err);
    return res.status(500).json({ error: "PDF upload failed: " + (err?.message || "Internal error") });
  }
});
app.get("/api/storage/pdfs", requireAuth, async (req, res) => {
  try {
    let entries = [];
    if (isPostgresMode()) {
      const r = await pool.query(
        `SELECT filename, uploaded_by, uploader_role, is_private, created_at
         FROM uploaded_files
         WHERE LOWER(filename) LIKE '%.pdf'
         ORDER BY created_at DESC LIMIT 200`
      );
      entries = r.rows.map((row) => ({
        filename: row.filename,
        uploadedBy: row.uploaded_by,
        uploaderRole: row.uploader_role,
        isPrivate: Boolean(row.is_private),
        createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at)
      }));
    } else {
      entries = uploadedFiles.filter((f) => String(f.filename || "").toLowerCase().endsWith(".pdf"));
    }
    const visible = entries.filter((f) => req.user.role === "superadmin" || f.uploadedBy === req.user.id || !f.isPrivate).map((f) => {
      const fp = path4.join(UPLOAD_DIR, path4.basename(f.filename));
      let size = 0;
      try {
        if (fs4.existsSync(fp)) size = fs4.statSync(fp).size;
      } catch {
      }
      return {
        ...f,
        size,
        url: `/api/storage/files/${f.filename}`
      };
    });
    return res.json({ pdfs: visible, maxBytes: MAX_PDF_UPLOAD_BYTES });
  } catch (err) {
    return sendPgRouteError(res, err);
  }
});
app.post("/api/storage/upload", requireAuth, requireRole("teacher", "superadmin"), async (req, res) => {
  try {
    const { filename, contentType, visibility, isPrivate } = req.body;
    const base64Data = req.body.base64Data || req.body.dataUrl;
    if (!base64Data) {
      return res.status(400).json({ error: "No base64 file data provided" });
    }
    const approxBytes = Math.ceil(base64Data.length * 3 / 4);
    if (approxBytes > 1048576) {
      return res.status(400).json({ error: "File size exceeds 1MB institutional limit (Max 1MB allowed)." });
    }
    const validMimes = ["image/jpeg", "image/jpg", "image/png", "image/webp"];
    const mime = contentType || "image/jpeg";
    if (!validMimes.includes(mime.toLowerCase())) {
      return res.status(400).json({ error: "Only JPG, PNG, and WebP images are allowed." });
    }
    const cleanBase64 = base64Data.replace(/^data:image\/\w+;base64,/, "");
    const buffer = Buffer.from(cleanBase64, "base64");
    const ext = mime.includes("png") ? ".png" : mime.includes("webp") ? ".webp" : ".jpg";
    const rawClean = (filename || "asset").replace(/[^a-zA-Z0-9_-]/g, "_").replace(/^_+/, "").slice(0, 32) || "asset";
    const entropy = crypto4.randomBytes(12).toString("hex");
    const uniqueFileName = `${rawClean}-${entropy}${ext}`;
    const destination = path4.join(UPLOAD_DIR, uniqueFileName);
    fs4.writeFileSync(destination, buffer);
    const fileIsPrivate = Boolean(isPrivate) || String(visibility || "").toLowerCase() === "private";
    if (isPostgresMode()) {
      await runtimeStorage.getRepositories().storageMetadata.upsertFileMetadata(
        {
          filename: uniqueFileName,
          uploadedBy: req.user.id,
          uploaderRole: req.user.role,
          isPrivate: fileIsPrivate,
          createdAt: (/* @__PURE__ */ new Date()).toISOString()
        },
        void 0,
        { id: req.user.id, role: req.user.role }
      );
    } else {
      uploadedFiles = uploadedFiles.filter((f) => f.filename !== uniqueFileName);
      uploadedFiles.push({
        filename: uniqueFileName,
        uploadedBy: req.user.id,
        uploaderRole: req.user.role,
        isPrivate: fileIsPrivate,
        createdAt: (/* @__PURE__ */ new Date()).toISOString()
      });
    }
    const publicUrl = `/api/storage/files/${uniqueFileName}`;
    console.log(`[Storage] Uploaded image successfully: ${uniqueFileName} (${buffer.length} bytes)`);
    return res.status(201).json({
      message: "File successfully uploaded to Storage",
      url: publicUrl,
      filename: uniqueFileName,
      size: buffer.length,
      contentType: mime,
      visibility: fileIsPrivate ? "private" : "public"
    });
  } catch (error) {
    console.error("[Storage] Error during file upload:", error);
    return res.status(500).json({ error: "Storage upload failed: " + error.message });
  }
});
app.get("/api/storage/files/:filename", async (req, res) => {
  const { filename } = req.params;
  if (!filename || filename.includes("/") || filename.includes("\\") || filename.includes("..") || filename.includes("\0")) {
    return res.status(400).json({ error: "Invalid filename." });
  }
  const sanitized = path4.basename(filename);
  const filePath = path4.join(UPLOAD_DIR, sanitized);
  const meta = isPostgresMode() ? await runtimeStorage.getRepositories().storageMetadata.findByFilename(sanitized) : uploadedFiles.find((f) => f.filename === sanitized);
  const requiresPrivateAuth = Boolean(meta?.isPrivate) || sanitized.startsWith("private_") || sanitized.startsWith("private-");
  if (requiresPrivateAuth) {
    const authResult = await authenticateBearerRequest(req);
    if (!("user" in authResult)) {
      return res.status(authResult.status).json(authResult.body);
    }
    const caller = authResult.user;
    const isOwnerOrAdmin = caller.role === "superadmin" || meta && meta.uploadedBy === caller.id;
    if (!isOwnerOrAdmin) {
      return res.status(403).json({ error: "Access denied: you are not authorized to access this private file." });
    }
  }
  if (!fs4.existsSync(filePath)) {
    return res.status(404).json({ error: "Requested file not found in storage bucket." });
  }
  const ext = path4.extname(sanitized).toLowerCase();
  let mime = "image/jpeg";
  if (ext === ".png") mime = "image/png";
  if (ext === ".webp") mime = "image/webp";
  if (ext === ".pdf") {
    mime = "application/pdf";
    res.setHeader("Content-Disposition", `inline; filename="${sanitized}"`);
  }
  res.setHeader("Content-Type", mime);
  return res.sendFile(filePath);
});
app.delete("/api/storage/files/:filename", requireAuth, requireRole("teacher", "superadmin"), async (req, res) => {
  const { filename } = req.params;
  if (!filename || filename.includes("/") || filename.includes("\\") || filename.includes("..") || filename.includes("\0")) {
    return res.status(400).json({ error: "Invalid filename." });
  }
  const sanitized = path4.basename(filename);
  const filePath = path4.join(UPLOAD_DIR, sanitized);
  if (isPostgresMode()) {
    try {
      const repos = runtimeStorage.getRepositories();
      const meta = await repos.storageMetadata.findByFilename(sanitized);
      if (req.user.role === "teacher" && (!meta || meta.uploadedBy !== req.user.id)) {
        return res.status(403).json({ error: "Unauthorized: you can only delete files you uploaded." });
      }
      if (!fs4.existsSync(filePath)) {
        return res.status(404).json({ error: "File not found in storage" });
      }
      fs4.unlinkSync(filePath);
      await repos.storageMetadata.deleteFileMetadata(sanitized, void 0, { id: req.user.id, role: req.user.role });
      return res.json({ message: "File deleted from storage" });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  if (req.user.role === "teacher") {
    const meta = uploadedFiles.find((f) => f.filename === sanitized);
    const fileUrl = `/api/storage/files/${sanitized}`;
    const referencedByOtherTeacher = exams.some((e) => e.teacherId && e.teacherId !== req.user.id && Array.isArray(e.questions) && e.questions.some((q) => q.imageUrl && String(q.imageUrl).includes(fileUrl))) || questionBank.some((q) => q.teacherId && q.teacherId !== req.user.id && q.imageUrl && String(q.imageUrl).includes(fileUrl)) || studyMaterials.some((m) => m.teacherId && m.teacherId !== req.user.id && m.url && String(m.url).includes(fileUrl));
    const ownedViaResource = exams.some((e) => e.teacherId === req.user.id && Array.isArray(e.questions) && e.questions.some((q) => q.imageUrl && String(q.imageUrl).includes(fileUrl))) || questionBank.some((q) => q.teacherId === req.user.id && q.imageUrl && String(q.imageUrl).includes(fileUrl)) || studyMaterials.some((m) => m.teacherId === req.user.id && m.url && String(m.url).includes(fileUrl));
    const isOwner = meta ? meta.uploadedBy === req.user.id : ownedViaResource;
    if (!isOwner || referencedByOtherTeacher) {
      return res.status(403).json({ error: "Unauthorized: you can only delete files you uploaded." });
    }
  }
  if (fs4.existsSync(filePath)) {
    try {
      fs4.unlinkSync(filePath);
      uploadedFiles = uploadedFiles.filter((f) => f.filename !== sanitized);
      return res.json({ message: "File deleted from storage" });
    } catch (err) {
      return res.status(500).json({ error: "Failed to delete file from storage: " + err.message });
    }
  }
  return res.status(404).json({ error: "File not found in storage" });
});
var DATA_DIR = path4.join(process.cwd(), "data");
var STATE_FILE = process.env.DB_FILE ? path4.resolve(process.env.DB_FILE) : path4.join(DATA_DIR, "nexus_school_db.json");
var examAttempts = [];
var submissionAudits = [];
var uploadedFiles = [];
function getSystemStatePayload() {
  return {
    academicYears,
    classes,
    divisions,
    subjects,
    classSubjects,
    users,
    questionBank,
    loginAudits,
    cheatingAudits,
    deletedCredentialAudits,
    schoolNotices,
    academicConfig,
    appNotifications,
    exams,
    submissions,
    submissionAudits,
    studyMaterials,
    supportTickets,
    examAttempts,
    uploadedFiles
  };
}
function applyLoadedState(loaded) {
  if (!loaded || typeof loaded !== "object") return;
  if (Array.isArray(loaded.academicYears) && loaded.academicYears.length > 0) academicYears = loaded.academicYears;
  if (Array.isArray(loaded.classes) && loaded.classes.length > 0) classes = loaded.classes;
  if (Array.isArray(loaded.divisions) && loaded.divisions.length > 0) divisions = loaded.divisions;
  if (Array.isArray(loaded.subjects) && loaded.subjects.length > 0) subjects = loaded.subjects;
  if (Array.isArray(loaded.classSubjects) && loaded.classSubjects.length > 0) classSubjects = loaded.classSubjects;
  if (Array.isArray(loaded.users) && loaded.users.length > 0) {
    users = loaded.users.filter((u) => u && u.username !== "theoneandonlyking999" && u.id !== "usr-admin-owner" && !(u.email && u.email.includes("theoneandonlyking999")));
  }
  if (Array.isArray(loaded.questionBank) && loaded.questionBank.length > 0) questionBank = loaded.questionBank;
  if (Array.isArray(loaded.loginAudits)) loginAudits = loaded.loginAudits;
  if (Array.isArray(loaded.cheatingAudits)) cheatingAudits = loaded.cheatingAudits;
  if (Array.isArray(loaded.deletedCredentialAudits)) deletedCredentialAudits = loaded.deletedCredentialAudits;
  if (Array.isArray(loaded.schoolNotices) && loaded.schoolNotices.length > 0) schoolNotices = loaded.schoolNotices;
  if (loaded.academicConfig) academicConfig = loaded.academicConfig;
  if (Array.isArray(loaded.appNotifications)) appNotifications = loaded.appNotifications;
  if (Array.isArray(loaded.exams) && loaded.exams.length > 0) exams = loaded.exams;
  if (Array.isArray(loaded.submissions) && loaded.submissions.length > 0) submissions = loaded.submissions;
  if (Array.isArray(loaded.submissionAudits)) submissionAudits = loaded.submissionAudits;
  if (Array.isArray(loaded.studyMaterials) && loaded.studyMaterials.length > 0) studyMaterials = loaded.studyMaterials;
  if (Array.isArray(loaded.supportTickets) && loaded.supportTickets.length > 0) supportTickets = loaded.supportTickets;
  if (Array.isArray(loaded.examAttempts)) examAttempts = loaded.examAttempts;
  if (Array.isArray(loaded.uploadedFiles)) uploadedFiles = loaded.uploadedFiles;
}
var runtimeStorage = new RuntimeStorageManager();
function saveStateToDisk() {
  if (runtimeStorage.isInitialized() && runtimeStorage.getMode() === "postgres") {
    return;
  }
  const payload = getSystemStatePayload();
  const serialized = JSON.stringify(payload);
  try {
    const targetDir = path4.dirname(STATE_FILE);
    if (!fs4.existsSync(targetDir)) {
      fs4.mkdirSync(targetDir, { recursive: true });
    }
    const tempFile = `${STATE_FILE}.tmp.${process.pid}`;
    fs4.writeFileSync(tempFile, serialized, "utf-8");
    fs4.renameSync(tempFile, STATE_FILE);
  } catch (err) {
    try {
      fs4.writeFileSync(STATE_FILE, serialized, "utf-8");
    } catch (fallbackErr) {
      console.error("Failed to save state to disk:", fallbackErr.message || err.message);
    }
  }
}
function loadStateFromDisk() {
  const storageCfg = resolveStorageConfig(process.env);
  if (!storageCfg.ok || storageCfg.mode !== "json") {
    return;
  }
  try {
    if (fs4.existsSync(STATE_FILE)) {
      const raw = fs4.readFileSync(STATE_FILE, "utf-8");
      const loaded = JSON.parse(raw);
      applyLoadedState(loaded);
      console.log("\u2705 Loaded state from local disk cache.");
    } else {
      saveStateToDisk();
      console.log("\u2705 Initialized state on local disk cache.");
    }
  } catch (err) {
    console.warn("Could not load persistent state from disk:", err.message);
  }
}
loadStateFromDisk();
function ensureHashedPasswords() {
  let modified = false;
  let hasRawStored = false;
  for (const u of users) {
    if ("rawPassword" in u) {
      hasRawStored = true;
      break;
    }
  }
  if (hasRawStored && fs4.existsSync(STATE_FILE)) {
    try {
      const purgeBackup = path4.join(path4.dirname(STATE_FILE), `nexus_school_db.pre-plaintext-purge-${Date.now()}.json`);
      fs4.copyFileSync(STATE_FILE, purgeBackup);
      console.log(`[Security] Safe backup before purging plaintext passwords created at: ${purgeBackup}`);
    } catch (e) {
      console.warn("[Security] Could not create pre-plaintext-purge backup:", e.message);
    }
  }
  for (const u of users) {
    if (!u.password || typeof u.password !== "string" || u.password.trim().length === 0) {
      u.password = bcrypt2.hashSync(generateSecureTemporaryPassword(), 12);
      u.mustChangePassword = true;
      modified = true;
    } else if (!u.password.startsWith("$2a$") && !u.password.startsWith("$2b$") && !u.password.startsWith("$2y$")) {
      const plain = u.password.trim();
      u.password = bcrypt2.hashSync(plain, 12);
      u.mustChangePassword = true;
      modified = true;
    }
    if ("rawPassword" in u) {
      delete u.rawPassword;
      modified = true;
    }
  }
  if (modified) {
    saveStateToDisk();
  }
}
ensureHashedPasswords();
app.use((req, res, next) => {
  if (["POST", "PUT", "DELETE", "PATCH"].includes(req.method) && req.path.startsWith("/api/")) {
    res.on("finish", () => {
      if (res.statusCode >= 200 && res.statusCode < 300) {
        saveStateToDisk();
      }
    });
  }
  next();
});
function publicUser(u) {
  if (!u) return null;
  const { password, rawPassword, ...rest } = u;
  return rest;
}
function generateSecureTemporaryPassword() {
  const chars = "abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789!@#$%&*";
  const bytes = crypto4.randomBytes(16);
  let result = "";
  for (let i = 0; i < 16; i++) {
    result += chars[bytes[i] % chars.length];
  }
  return result;
}
var ALLOWED_PORTAL_ROLES = ["student", "parent", "teacher", "superadmin"];
function normalizePhone(raw) {
  if (typeof raw !== "string" && typeof raw !== "number") return null;
  const digits = String(raw).replace(/\D/g, "");
  if (!digits) return null;
  if (digits.length === 10) return digits;
  if (digits.length === 11 && digits.startsWith("0")) return digits.slice(1);
  if (digits.length === 12 && digits.startsWith("91")) return digits.slice(2);
  if (digits.length === 14 && digits.startsWith("0091")) return digits.slice(4);
  if (digits.length >= 11 && digits.length <= 15 && !digits.startsWith("0") && !digits.startsWith("91")) {
    return digits;
  }
  return null;
}
function findParentByExactPhone(rawPhone) {
  const normalizedPhone = normalizePhone(rawPhone);
  if (!normalizedPhone) return { normalizedPhone: null };
  const matches = users.filter((u) => u.role === "parent" && normalizePhone(u.phone) === normalizedPhone);
  if (matches.length > 1) {
    return { ambiguous: true, normalizedPhone };
  }
  if (matches.length === 1) {
    return { parent: matches[0], normalizedPhone };
  }
  return { normalizedPhone };
}
function generateUniqueUserId(prefix, extraUsers = []) {
  for (let attempt = 0; attempt < 25; attempt++) {
    const suffix = crypto4.randomUUID().replace(/-/g, "").slice(0, 12);
    const candidate = `usr-${prefix}-${suffix}`;
    const taken = users.some((u) => u.id === candidate) || extraUsers.some((u) => u.id === candidate);
    if (!taken) return candidate;
  }
  throw new Error("Unable to generate unique user ID.");
}
function isUsernameTaken(username, excludeUserId, extraUsers = []) {
  const target = username.trim().toLowerCase();
  if (!target) return true;
  return users.some((u) => u.id !== excludeUserId && u.username && u.username.toLowerCase() === target) || extraUsers.some((u) => u.id !== excludeUserId && u.username && u.username.toLowerCase() === target);
}
function isEmailTaken(email, excludeUserId, extraUsers = []) {
  const target = email.trim().toLowerCase();
  if (!target) return false;
  return users.some((u) => u.id !== excludeUserId && u.email && u.email.toLowerCase() === target) || extraUsers.some((u) => u.id !== excludeUserId && u.email && u.email.toLowerCase() === target);
}
function generateUniqueUsername(prefix, fullName, extraUsers = []) {
  const sanitized = fullName.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 10) || "user";
  const base = `${prefix}.${sanitized}`;
  if (!isUsernameTaken(base, void 0, extraUsers)) {
    return base;
  }
  for (let attempt = 0; attempt < 20; attempt++) {
    const rand = crypto4.randomInt(100, 1e3);
    const candidate = `${base}${rand}`;
    if (!isUsernameTaken(candidate, void 0, extraUsers)) return candidate;
  }
  for (let attempt = 0; attempt < 15; attempt++) {
    const hex = crypto4.randomBytes(4).toString("hex");
    const candidate = `${base}_${hex}`;
    if (!isUsernameTaken(candidate, void 0, extraUsers)) return candidate;
  }
  throw new Error("Unable to generate unique username after maximum attempts.");
}
var PASSWORD_CHANGE_EXEMPT_PATHS = /* @__PURE__ */ new Set([
  "/api/auth/me",
  "/api/auth/change-password",
  "/api/auth/logout"
]);
var isPostgresMode = () => runtimeStorage.isInitialized() && runtimeStorage.getMode() === "postgres";
async function hydratePgUserForAuth(u) {
  const repos = runtimeStorage.getRepositories();
  const hydrated = { ...u };
  if (u.role === "parent") {
    hydrated.childrenIds = await repos.userAuth.getLinkedChildIds(u.id);
  } else if (u.role === "teacher") {
    hydrated.assignedSubjects = await repos.userAuth.getTeacherAssignments(u.id);
  }
  return hydrated;
}
async function authenticateBearerRequest(req) {
  const authHeader = req.headers.authorization || "";
  const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  if (!token) {
    return { ok: false, status: 401, body: { error: "Authentication required" } };
  }
  try {
    const payload = jwt.verify(token, JWT_SECRET);
    if (!payload || typeof payload.sub !== "string" || payload.sub.length === 0) {
      return { ok: false, status: 401, body: { error: "Authentication required" } };
    }
    let user = null;
    if (isPostgresMode()) {
      const pgUser = await runtimeStorage.getRepositories().userAuth.findById(payload.sub);
      if (pgUser) user = await hydratePgUserForAuth(pgUser);
    } else {
      user = users.find((u) => u.id === payload.sub);
    }
    if (!user) {
      return { ok: false, status: 401, body: { error: "Authentication required" } };
    }
    if (typeof payload.role !== "string" || payload.role.length === 0 || payload.role !== user.role) {
      return { ok: false, status: 401, body: { error: "Authentication required" } };
    }
    const ctrl = await getUserControlMeta(user.id);
    if (ctrl.accountStatus !== "active") {
      return {
        ok: false,
        status: 401,
        body: {
          error: `Account is currently ${ctrl.accountStatus}. Please contact school administration.`,
          code: "ACCOUNT_INACTIVE"
        }
      };
    }
    const tokenTv = typeof payload.tv === "number" ? payload.tv : 1;
    if (tokenTv < ctrl.tokenVersion) {
      return {
        ok: false,
        status: 401,
        body: {
          error: "Your session was terminated by an administrator. Please sign in again.",
          code: "SESSION_REVOKED"
        }
      };
    }
    if (user.mustChangePassword === true && !PASSWORD_CHANGE_EXEMPT_PATHS.has(req.path)) {
      return {
        ok: false,
        status: 403,
        body: {
          error: "Password change required before accessing portal resources.",
          code: "PASSWORD_CHANGE_REQUIRED"
        }
      };
    }
    return { ok: true, user };
  } catch {
    return { ok: false, status: 401, body: { error: "Authentication required" } };
  }
}
async function requireAuth(req, res, next) {
  const authResult = await authenticateBearerRequest(req);
  if (!("user" in authResult)) {
    opsMetrics.recordSecurityEvent("auth_401");
    opsLogger.security({
      event: "AUTH_REJECTED",
      requestId: req.requestId || null,
      method: req.method,
      path: req.path,
      status: authResult.status
    });
    return res.status(authResult.status).json(authResult.body);
  }
  req.user = authResult.user;
  return next();
}
async function hydratePgExams(examRows) {
  if (!Array.isArray(examRows) || examRows.length === 0) return [];
  const repos = runtimeStorage.getRepositories();
  const [pgClasses, pgDivisions, pgSubjects, teachersRes] = await Promise.all([
    repos.academicStructure.listClasses(true),
    repos.academicStructure.listDivisions(void 0, true),
    repos.academicStructure.listSubjects(),
    repos.userAuth.listUsers({ role: "teacher" }, { page: 1, limit: 1e3 })
  ]);
  const clsMap = new Map(pgClasses.map((c) => [c.id, c.name]));
  const divMap = new Map(pgDivisions.map((d) => [d.id, d.name]));
  const subMap = new Map(pgSubjects.map((s) => [s.id, s.name]));
  const tchMap = new Map(teachersRes.items.map((t) => [t.id, t.name]));
  return examRows.map((e) => ({
    ...e,
    targetClassId: e.classId,
    targetDivisionId: e.isAllDivisions ? "all" : e.divisionId || "all",
    subjectName: e.subjectName || subMap.get(e.subjectId) || null,
    className: e.className || clsMap.get(e.classId) || null,
    divisionName: e.divisionName || (e.isAllDivisions ? "All Divisions" : e.divisionId ? divMap.get(e.divisionId) || null : null),
    teacherName: e.teacherName || (e.teacherId ? tchMap.get(e.teacherId) || null : null),
    questionCount: Array.isArray(e.questions) ? e.questions.length : Number(e.questionCount || 0)
  }));
}
async function hydratePgMaterials(materialRows) {
  if (!Array.isArray(materialRows) || materialRows.length === 0) return [];
  const repos = runtimeStorage.getRepositories();
  const [pgClasses, pgDivisions, pgSubjects, teachersRes, adminsRes] = await Promise.all([
    repos.academicStructure.listClasses(true),
    repos.academicStructure.listDivisions(void 0, true),
    repos.academicStructure.listSubjects(),
    repos.userAuth.listUsers({ role: "teacher" }, { page: 1, limit: 1e3 }),
    repos.userAuth.listUsers({ role: "superadmin" }, { page: 1, limit: 100 })
  ]);
  const clsMap = new Map(pgClasses.map((c) => [c.id, c.name]));
  const divMap = new Map(pgDivisions.map((d) => [d.id, d.name]));
  const subMap = new Map(pgSubjects.map((s) => [s.id, s.name]));
  const userMap = new Map([...teachersRes.items, ...adminsRes.items].map((u) => [u.id, u.name]));
  return materialRows.map((m) => ({
    ...m,
    subjectName: m.subjectName || subMap.get(m.subjectId) || null,
    className: m.className || clsMap.get(m.classId) || null,
    divisionName: m.divisionName || (m.divisionId === "all" ? "All Divisions" : m.divisionId ? divMap.get(m.divisionId) || null : null),
    teacherName: m.teacherName || (m.teacherId ? userMap.get(m.teacherId) || null : null)
  }));
}
async function hydratePgSubmissions(subRows) {
  if (!Array.isArray(subRows) || subRows.length === 0) return [];
  const repos = runtimeStorage.getRepositories();
  const [examsRes, pgSubjects, pgClasses, pgDivisions, studentsRes] = await Promise.all([
    repos.exams.listExams({}, { page: 1, limit: 5e3 }),
    repos.academicStructure.listSubjects(),
    repos.academicStructure.listClasses(true),
    repos.academicStructure.listDivisions(void 0, true),
    repos.userAuth.listUsers({ role: "student" }, { page: 1, limit: 5e3 })
  ]);
  const examMap = new Map(examsRes.items.map((e) => [e.id, e]));
  const subMap = new Map(pgSubjects.map((s) => [s.id, s.name]));
  const clsMap = new Map(pgClasses.map((c) => [c.id, c.name]));
  const divMap = new Map(pgDivisions.map((d) => [d.id, d.name]));
  const stuMap = new Map(studentsRes.items.map((s) => [s.id, s]));
  return subRows.map((sub) => {
    const ex = examMap.get(sub.examId);
    const stu = stuMap.get(sub.studentId);
    return {
      ...sub,
      examTitle: sub.examTitle || ex?.title || null,
      subjectId: sub.subjectId || ex?.subjectId || null,
      subjectName: sub.subjectName || (ex?.subjectId ? subMap.get(ex.subjectId) || null : null),
      studentName: sub.studentName || stu?.name || null,
      studentRollNo: sub.studentRollNo || stu?.rollNo || null,
      className: sub.className || clsMap.get(sub.classId) || null,
      divisionName: sub.divisionName || (sub.divisionId ? divMap.get(sub.divisionId) || null : null)
    };
  });
}
function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user) {
      opsMetrics.recordSecurityEvent("auth_401");
      opsLogger.security({
        event: "AUTH_REQUIRED_MISSING_USER",
        requestId: req.requestId || null,
        method: req.method,
        path: req.path,
        status: 401
      });
      return res.status(401).json({ error: "Authentication required" });
    }
    if (!roles.includes(req.user.role)) {
      opsMetrics.recordSecurityEvent("forbidden_403");
      opsLogger.security({
        event: "RBAC_FORBIDDEN",
        requestId: req.requestId || null,
        method: req.method,
        path: req.path,
        status: 403,
        userId: req.user.id,
        role: req.user.role,
        requiredRoles: roles
      });
      return res.status(403).json({ error: "Forbidden: Insufficient privileges" });
    }
    next();
  };
}
function getTeacherAssignedClassIds(teacher) {
  const assigned = /* @__PURE__ */ new Set();
  if (teacher && Array.isArray(teacher.assignedSubjects)) {
    teacher.assignedSubjects.forEach((asg) => {
      if (asg.classId) assigned.add(asg.classId);
    });
  }
  return assigned;
}
function canTeacherAccessClass(user, classId) {
  if (!user) return false;
  if (user.role === "superadmin") return true;
  if (user.role !== "teacher") return false;
  const assigned = getTeacherAssignedClassIds(user);
  if (assigned.size === 0) return false;
  return Boolean(classId) && assigned.has(classId);
}
function canTeacherAccessSubject(user, classId, subjectId) {
  if (!user) return false;
  if (user.role === "superadmin") return true;
  if (!canTeacherAccessClass(user, classId)) return false;
  if (!subjectId) return false;
  const assignments = Array.isArray(user.assignedSubjects) ? user.assignedSubjects : [];
  return assignments.some((asg) => asg.classId === classId && (!asg.subjectId || asg.subjectId === subjectId));
}
var EXAM_SUBMIT_GRACE_MS2 = 60 * 1e3;
function getActiveSubmissions() {
  return (submissions || []).filter((s) => s && !s.rescheduled && !s.deleted);
}
function getActiveExamAttempt(examId, studentId) {
  return (examAttempts || []).find(
    (a) => a && a.examId === examId && a.studentId === studentId && !a.rescheduled && a.status !== "rescheduled"
  );
}
function getExamCheatingAuditsForAttempt(studentId, examId, attemptId) {
  return (cheatingAudits || []).filter((c) => {
    if (!c || c.studentId !== studentId || c.examId !== examId || c.superseded) return false;
    if (attemptId && c.attemptId && c.attemptId !== attemptId) return false;
    return true;
  });
}
function reverseSubmissionBonusPointsOnce(submission, targetStudent) {
  if (!submission || submission.bonusPointsReversed) return;
  const student = targetStudent || users.find((u) => u.id === submission.studentId && u.role === "student");
  const awarded = Math.max(0, Number(submission.bonusPointsAwarded) || 0);
  if (student && awarded > 0) {
    student.bonusPoints = Math.max(0, (Number(student.bonusPoints) || 0) - awarded);
  }
  submission.bonusPointsReversed = true;
}
function getQuestionPoints(q, fallback = 10) {
  return normalizeQuestionPoints(q, fallback);
}
function normalizeAndValidateExamQuestionsList(questionsList, defaultPoints = 10) {
  if (!Array.isArray(questionsList)) {
    return { ok: false, error: "questions must be an array." };
  }
  const normalized = [];
  for (let i = 0; i < questionsList.length; i++) {
    const res = validateAndNormalizeQuestionInput(questionsList[i], { defaultPoints });
    if ("error" in res) {
      return { ok: false, error: `Question #${i + 1}: ${res.error}` };
    }
    normalized.push(res.question);
  }
  return { ok: true, questions: normalized };
}
function doesExamMatchStudent(exam, student) {
  const effectiveClassId = String(exam?.classId || exam?.targetClassId || "").trim();
  const matchesClass = Boolean(effectiveClassId) && Boolean(student?.classId) && effectiveClassId === student.classId;
  const effectiveDivId = String(exam?.divisionId || exam?.targetDivisionId || "").trim();
  const matchesDiv = Boolean(exam?.isAllDivisions) || effectiveDivId === "all" || Boolean(effectiveDivId) && Boolean(student?.divisionId) && effectiveDivId === student.divisionId;
  return { matchesClass, matchesDiv };
}
function computeQuestionsTotalMarks(questionsList, defaultPoints = 1) {
  return (Array.isArray(questionsList) ? questionsList : []).reduce(
    (sum, q) => sum + getQuestionPoints(q, defaultPoints),
    0
  );
}
function getAttemptTiming(exam, attempt, nowMs = Date.now()) {
  const rawDur = Number(exam?.durationMinutes);
  const validDurationMin = Number.isFinite(rawDur) && rawDur > 0 ? rawDur : 30;
  const totalDurationMs = validDurationMin * 60 * 1e3;
  const windowEndMs = exam?.endTime ? new Date(exam.endTime).getTime() : NaN;
  const hasWindowEnd = Number.isFinite(windowEndMs);
  let personalDeadlineMs = hasWindowEnd ? windowEndMs : nowMs + totalDurationMs;
  if (attempt?.startedAt) {
    const startedMs = new Date(attempt.startedAt).getTime();
    if (Number.isFinite(startedMs)) {
      const personalOnlyMs = startedMs + totalDurationMs;
      personalDeadlineMs = hasWindowEnd ? Math.min(personalOnlyMs, windowEndMs) : personalOnlyMs;
    }
  }
  const remainingSeconds = Math.max(0, Math.floor((personalDeadlineMs - nowMs) / 1e3));
  const isExpired = nowMs > personalDeadlineMs;
  const isBeyondGrace = nowMs > personalDeadlineMs + EXAM_SUBMIT_GRACE_MS2;
  return {
    durationMinutes: validDurationMin,
    totalDurationMs,
    personalDeadlineMs,
    remainingSeconds,
    isExpired,
    isBeyondGrace
  };
}
function validateAndNormalizeExamConfig(params) {
  const examTitle = typeof params.title === "string" ? params.title.trim() : "";
  if (!examTitle) {
    return { errorStatus: 400, error: "Exam title is required and cannot be empty." };
  }
  const classId = typeof params.classId === "string" ? params.classId.trim() : "";
  if (!classId) {
    return { errorStatus: 400, error: "classId is required and cannot be empty." };
  }
  const cls = classes.find((c) => c.id === classId && !c.archived);
  if (!cls) {
    return { errorStatus: 400, error: `Invalid or nonexistent class "${classId}".` };
  }
  const subjectId = typeof params.subjectId === "string" ? params.subjectId.trim() : "";
  if (!subjectId) {
    return { errorStatus: 400, error: "subjectId is required and cannot be empty." };
  }
  const subj = subjects.find((s) => s.id === subjectId);
  if (!subj) {
    return { errorStatus: 400, error: `Invalid or nonexistent subject "${subjectId}".` };
  }
  const classSubjMappings = (classSubjects || []).filter((cs) => cs.classId === classId);
  if (classSubjMappings.length > 0 && !classSubjMappings.some((cs) => cs.subjectId === subjectId)) {
    return { errorStatus: 400, error: `Subject "${subjectId}" is not offered for class "${cls.name}".` };
  }
  if (params.user?.role === "teacher") {
    if (!canTeacherAccessClass(params.user, classId)) {
      return { errorStatus: 403, error: "You are only authorized to manage exams for classes assigned to your faculty profile." };
    }
    if (!canTeacherAccessSubject(params.user, classId, subjectId)) {
      return { errorStatus: 403, error: "You are not authorized to assign exams for subjects outside your faculty profile." };
    }
  }
  const divisionId = params.divisionId !== void 0 && params.divisionId !== null && String(params.divisionId).trim() !== "" ? String(params.divisionId).trim() : "all";
  const div = divisionId === "all" ? null : divisions.find((d) => d.id === divisionId && d.classId === classId && !d.archived);
  if (divisionId !== "all" && !div) {
    return { errorStatus: 400, error: `Invalid division "${divisionId}" for class "${cls.name}".` };
  }
  if (params.status !== void 0 && !["draft", "published", "completed", "cancelled"].includes(String(params.status))) {
    return { errorStatus: 400, error: "Invalid exam status. Must be draft, published, completed, or cancelled." };
  }
  const rawDuration = params.durationMinutes !== void 0 ? params.durationMinutes : params.defaultDuration ?? 30;
  if (rawDuration === null || rawDuration === "" || typeof rawDuration === "boolean" || !Number.isFinite(Number(rawDuration)) || Number(rawDuration) <= 0) {
    return { errorStatus: 400, error: "durationMinutes must be a positive number greater than 0." };
  }
  const durationMinutes = Number(rawDuration);
  const rawPassing = params.passingScore !== void 0 ? params.passingScore : 40;
  if (rawPassing === null || rawPassing === "" || typeof rawPassing === "boolean" || !Number.isFinite(Number(rawPassing)) || Number(rawPassing) < 0 || Number(rawPassing) > 100) {
    return { errorStatus: 400, error: "passingScore must be a number between 0 and 100." };
  }
  const passingScore = Number(rawPassing);
  const startRaw = params.startTime !== void 0 ? params.startTime : (/* @__PURE__ */ new Date()).toISOString();
  const endRaw = params.endTime !== void 0 ? params.endTime : new Date(Date.now() + Math.max(durationMinutes + 120, 120) * 60 * 1e3).toISOString();
  const startDate = new Date(startRaw);
  const endDate = new Date(endRaw);
  if (!startRaw || isNaN(startDate.getTime()) || !endRaw || isNaN(endDate.getTime())) {
    return { errorStatus: 400, error: "Invalid startTime or endTime date format." };
  }
  if (startDate.getTime() >= endDate.getTime()) {
    return { errorStatus: 400, error: "startTime must be strictly earlier than endTime." };
  }
  return {
    ok: true,
    examTitle,
    classId,
    subjectId,
    divisionId,
    cls,
    subj,
    div,
    durationMinutes,
    passingScore,
    startTime: startDate.toISOString(),
    endTime: endDate.toISOString(),
    status: params.status !== void 0 ? String(params.status) : "draft"
  };
}
function canParentAccessStudent(user, student) {
  if (!user || !student || student.role !== "student") return false;
  if (user.role === "superadmin") return true;
  if (user.role === "teacher") return canTeacherAccessClass(user, student.classId);
  if (user.role !== "parent") return false;
  return student.parentId === user.id || Array.isArray(user.childrenIds) && user.childrenIds.includes(student.id);
}
function getParentLinkedChildIds(parentUser) {
  const ids = /* @__PURE__ */ new Set();
  if (!parentUser || parentUser.role !== "parent") return ids;
  users.forEach((u) => {
    if (u.role === "student" && canParentAccessStudent(parentUser, u)) {
      ids.add(u.id);
    }
  });
  return ids;
}
function isNotificationVisibleToUser(user, n, linkedChildIds) {
  if (!user || !n) return false;
  const targetUid = typeof n.targetUserId === "string" ? n.targetUserId.trim() : "";
  if (targetUid) {
    if (n.targetRole === "parent") {
      return user.role === "parent" && (targetUid === user.id || linkedChildIds.has(targetUid));
    }
    if (user.role === "parent" && n.targetRole === "student" && linkedChildIds.has(targetUid)) {
      return true;
    }
    if (n.targetRole && n.targetRole !== "all" && n.targetRole !== user.role) {
      return false;
    }
    return targetUid === user.id;
  }
  if (!n.targetRole || n.targetRole === "all") return true;
  if (n.targetRole === user.role) return true;
  if (user.role === "parent" && n.targetRole === "student") return true;
  return false;
}
function isNotificationReadByUser(n, userId) {
  if (n?.read === true) {
    return true;
  }
  if (Array.isArray(n?.readBy)) {
    return n.readBy.includes(userId);
  }
  return false;
}
function markNotificationReadForUser(n, userId) {
  if (!Array.isArray(n.readBy)) {
    n.readBy = [];
  }
  if (!n.readBy.includes(userId)) {
    n.readBy.push(userId);
  }
}
var noticeReadsStore = {};
var facultySchoolNoticePermissionStore = {};
function createNotificationSafe(params) {
  try {
    if (!params.title || !params.message) return false;
    if (!Array.isArray(appNotifications)) {
      appNotifications = [];
    }
    if (params.eventKey) {
      const exists = appNotifications.some(
        (n) => n && n.eventKey === params.eventKey && n.targetRole === params.targetRole && (n.targetUserId || "") === (params.targetUserId || "")
      );
      if (exists) return false;
    }
    const newNotif = {
      id: `notif-${Date.now()}-${crypto4.randomBytes(3).toString("hex")}`,
      title: params.title,
      message: params.message,
      category: params.category || "exam",
      targetRole: params.targetRole,
      ...params.targetUserId ? { targetUserId: params.targetUserId } : {},
      linkTab: params.linkTab || "exams",
      ...params.linkId ? { linkId: params.linkId } : {},
      metadata: params.metadata || {},
      ...params.eventKey ? { eventKey: params.eventKey } : {},
      timestamp: (/* @__PURE__ */ new Date()).toISOString(),
      read: false,
      readBy: []
    };
    appNotifications.unshift(newNotif);
    return true;
  } catch (err) {
    console.error("Notification creation error (non-fatal):", err);
    return false;
  }
}
async function persistNotification(params) {
  try {
    if (!params.title || !params.message) return false;
    if (isPostgresMode()) {
      const repos = runtimeStorage.getRepositories();
      return await repos.notifications.createIfNotExists({
        id: `notif-${Date.now()}-${crypto4.randomBytes(3).toString("hex")}`,
        title: params.title,
        message: params.message,
        category: params.category || "announcement",
        targetRole: params.targetRole || "all",
        targetUserId: params.targetUserId || null,
        linkTab: params.linkTab || "exams",
        linkId: params.linkId || null,
        metadata: params.metadata || {},
        eventKey: params.eventKey || null,
        legacyReadAll: false,
        createdAt: (/* @__PURE__ */ new Date()).toISOString()
      });
    }
    return createNotificationSafe(params);
  } catch (err) {
    console.error("Notification persistence error (non-fatal):", err);
    return false;
  }
}
async function loadAllUsersForNotifications() {
  if (isPostgresMode()) {
    const repos = runtimeStorage.getRepositories();
    const res = await repos.userAuth.listUsers({}, { page: 1, limit: 5e3 });
    const hydrated = await Promise.all(res.items.map((u) => hydratePgUserForAuth(u)));
    const statusRes = await pool.query(`SELECT id, COALESCE(account_status, 'active') AS account_status FROM users`).catch(() => ({ rows: [] }));
    const statusMap = new Map((statusRes.rows || []).map((r) => [r.id, r.account_status]));
    return hydrated.map((u) => ({
      ...u,
      accountStatus: statusMap.get(u.id) || "active"
    }));
  }
  return (users || []).map((u) => ({
    ...u,
    accountStatus: u.accountStatus || userControlMetaStore[u.id]?.accountStatus || "active"
  }));
}
function getLinkedParentsForStudentFromList(studentId, allUsers) {
  return allUsers.filter((u) => {
    if (!u || u.role !== "parent") return false;
    if (u.accountStatus && u.accountStatus !== "active") return false;
    const childIds = Array.isArray(u.childrenIds) ? u.childrenIds : [];
    const stu = allUsers.find((s) => s.id === studentId);
    return childIds.includes(studentId) || stu && stu.parentId === u.id;
  });
}
function getEligibleStudentsFromList(exam, allUsers) {
  if (!exam) return [];
  return allUsers.filter((u) => {
    if (!u || u.role !== "student") return false;
    if (u.accountStatus && u.accountStatus !== "active") return false;
    const { matchesClass, matchesDiv } = doesExamMatchStudent(exam, u);
    return matchesClass && matchesDiv;
  });
}
async function notifyExamLifecycleEvent(exam, eventType) {
  if (!exam || !exam.id) return 0;
  let created = 0;
  const safeTitle = String(exam.title || "Examination").trim();
  const scheduleSig = `${exam.startTime || ""}|${exam.endTime || ""}|${exam.durationMinutes || ""}`;
  const startLabel = formatSchoolDateTime(exam.startTime);
  let title = "";
  let message = "";
  let keyPrefix = "";
  let category = "exam";
  let actionHint;
  if (eventType === "published") {
    title = `New Exam Scheduled: ${safeTitle}`;
    message = `New ${safeTitle} has been scheduled (${startLabel}).`;
    keyPrefix = `exam_published:${exam.id}`;
  } else if (eventType === "schedule_changed") {
    title = `Exam Schedule Updated: ${safeTitle}`;
    message = `Your examination schedule for "${safeTitle}" has been updated (${startLabel}).`;
    keyPrefix = `exam_schedule:${exam.id}:${scheduleSig}`;
  } else if (eventType === "cancelled") {
    title = `Exam Cancelled: ${safeTitle}`;
    message = `The examination "${safeTitle}" has been cancelled or postponed.`;
    keyPrefix = `exam_cancelled:${exam.id}`;
  } else if (eventType === "deleted") {
    title = `Exam Removed: ${safeTitle}`;
    message = `The examination "${safeTitle}" has been removed from the schedule.`;
    keyPrefix = `exam_deleted:${exam.id}`;
  } else if (eventType === "reminder_24h" || eventType === "approaching") {
    title = `Upcoming Exam Reminder: ${safeTitle}`;
    message = `Reminder: "${safeTitle}" is scheduled within 24 hours (${startLabel}).`;
    keyPrefix = `exam_reminder_24h:${exam.id}`;
    category = "deadline";
  } else if (eventType === "reminder_15m") {
    title = `Exam Starts in 15 Minutes: ${safeTitle}`;
    message = `Your ${safeTitle} starts in 15 minutes (${startLabel}).`;
    keyPrefix = `exam_reminder_15m:${exam.id}`;
    category = "deadline";
  } else if (eventType === "starting_now") {
    title = `Test Starting Now: ${safeTitle}`;
    message = `Your examination "${safeTitle}" is starting now. Click here to begin.`;
    keyPrefix = `exam_starting_now:${exam.id}`;
    category = "exam";
    actionHint = "start_test";
  }
  const allUsers = await loadAllUsersForNotifications();
  const eligibleStudents = getEligibleStudentsFromList(exam, allUsers);
  for (const stu of eligibleStudents) {
    if (await persistNotification({
      title,
      message,
      category,
      targetRole: "student",
      targetUserId: stu.id,
      linkTab: "exams",
      linkId: exam.id,
      metadata: {
        examId: exam.id,
        eventType,
        classId: exam.classId,
        divisionId: exam.divisionId,
        ...actionHint ? { action: actionHint } : {}
      },
      eventKey: `${keyPrefix}:${stu.id}`
    })) {
      created++;
    }
    if (eventType !== "starting_now") {
      const parents = getLinkedParentsForStudentFromList(stu.id, allUsers);
      for (const par of parents) {
        const parentMsg = eventType === "published" ? `New examination scheduled for ${stu.name}: ${safeTitle} (${startLabel}).` : eventType === "reminder_15m" ? `${stu.name}'s "${safeTitle}" starts in 15 minutes (${startLabel}).` : eventType === "reminder_24h" || eventType === "approaching" ? `Reminder for ${stu.name}: "${safeTitle}" is scheduled at ${startLabel}.` : eventType === "schedule_changed" ? `Schedule updated for ${stu.name}'s "${safeTitle}" (${startLabel}).` : `${stu.name}'s "${safeTitle}" has been cancelled or removed.`;
        if (await persistNotification({
          title: `${title} (${stu.name})`,
          message: parentMsg,
          category,
          targetRole: "parent",
          targetUserId: par.id,
          linkTab: "exams",
          linkId: exam.id,
          metadata: {
            examId: exam.id,
            eventType,
            childId: stu.id,
            childName: stu.name,
            classId: exam.classId,
            divisionId: exam.divisionId
          },
          eventKey: `${keyPrefix}:parent:${par.id}:child:${stu.id}`
        })) {
          created++;
        }
      }
    }
  }
  if (eventType === "published" || eventType === "schedule_changed" || eventType === "cancelled" || eventType === "deleted") {
    if (exam.teacherId) {
      const teacherUser = allUsers.find((u) => u.id === exam.teacherId && u.role === "teacher");
      if (teacherUser && await persistNotification({
        title,
        message,
        category,
        targetRole: "teacher",
        targetUserId: teacherUser.id,
        linkTab: "exams",
        linkId: exam.id,
        metadata: { examId: exam.id, eventType, classId: exam.classId, divisionId: exam.divisionId },
        eventKey: `${keyPrefix}:${teacherUser.id}`
      })) {
        created++;
      }
    }
    const admins = allUsers.filter((u) => u && u.role === "superadmin");
    for (const adm of admins) {
      if (await persistNotification({
        title,
        message,
        category,
        targetRole: "superadmin",
        targetUserId: adm.id,
        linkTab: "exams",
        linkId: exam.id,
        metadata: { examId: exam.id, eventType, classId: exam.classId, divisionId: exam.divisionId },
        eventKey: `${keyPrefix}:${adm.id}`
      })) {
        created++;
      }
    }
  }
  if (!isPostgresMode() && created > 0) saveStateToDisk();
  return created;
}
async function notifyStudentExamEvent(exam, student, eventType, uniqueRef) {
  if (!exam || !student) return 0;
  let created = 0;
  const safeTitle = String(exam.title || "Examination").trim();
  const ref = uniqueRef || `${Date.now()}`;
  const allUsers = await loadAllUsersForNotifications();
  const linkedParents = getLinkedParentsForStudentFromList(student.id, allUsers);
  if (eventType === "rescheduled") {
    if (await persistNotification({
      title: `Exam Rescheduled: ${safeTitle}`,
      message: `Your attempt for "${safeTitle}" has been rescheduled. You may retake the examination within the active window.`,
      category: "exam",
      targetRole: "student",
      targetUserId: student.id,
      linkTab: "exams",
      linkId: exam.id,
      metadata: { examId: exam.id, eventType },
      eventKey: `exam_rescheduled:${exam.id}:${student.id}:${ref}`
    })) {
      created++;
    }
    if (exam.teacherId) {
      if (await persistNotification({
        title: `Exam Rescheduled: ${safeTitle}`,
        message: `${student.name}'s attempt for "${safeTitle}" was rescheduled.`,
        category: "exam",
        targetRole: "teacher",
        targetUserId: exam.teacherId,
        linkTab: "submissions",
        linkId: exam.id,
        metadata: { examId: exam.id, eventType, studentId: student.id },
        eventKey: `exam_rescheduled:${exam.id}:${student.id}:${ref}:${exam.teacherId}`
      })) {
        created++;
      }
    }
  } else if (eventType === "submitted") {
    if (await persistNotification({
      title: `Exam Submitted: ${safeTitle}`,
      message: `Your submission for "${safeTitle}" has been recorded successfully.`,
      category: "exam",
      targetRole: "student",
      targetUserId: student.id,
      linkTab: "exams",
      linkId: exam.id,
      metadata: { examId: exam.id, eventType },
      eventKey: `exam_submitted:${exam.id}:${student.id}:${ref}`
    })) {
      created++;
    }
    if (exam.teacherId) {
      if (await persistNotification({
        title: `New Submission / Evaluation Pending: ${safeTitle}`,
        message: `${student.name} submitted "${safeTitle}". Review or evaluate the submission.`,
        category: "exam",
        targetRole: "teacher",
        targetUserId: exam.teacherId,
        linkTab: "submissions",
        linkId: exam.id,
        metadata: { examId: exam.id, eventType, studentId: student.id },
        eventKey: `exam_submitted:${exam.id}:${student.id}:${ref}:${exam.teacherId}`
      })) {
        created++;
      }
    }
    for (const par of linkedParents) {
      if (await persistNotification({
        title: `Exam Completed: ${safeTitle} (${student.name})`,
        message: `${student.name} has completed and submitted "${safeTitle}".`,
        category: "exam",
        targetRole: "parent",
        targetUserId: par.id,
        linkTab: "exams",
        linkId: exam.id,
        metadata: { examId: exam.id, eventType, childId: student.id, childName: student.name },
        eventKey: `exam_submitted:${exam.id}:${student.id}:${ref}:parent:${par.id}`
      })) {
        created++;
      }
    }
  } else if (eventType === "results_published") {
    if (await persistNotification({
      title: `Results Available: ${safeTitle}`,
      message: `Your examination result for "${safeTitle}" is now available.`,
      category: "result",
      targetRole: "student",
      targetUserId: student.id,
      linkTab: "results",
      linkId: exam.id,
      metadata: { examId: exam.id, eventType },
      eventKey: `exam_results:${exam.id}:${student.id}:${ref}`
    })) {
      created++;
    }
    for (const par of linkedParents) {
      if (await persistNotification({
        title: `Result Published: ${safeTitle} (${student.name})`,
        message: `${student.name}'s examination result for "${safeTitle}" is now available.`,
        category: "result",
        targetRole: "parent",
        targetUserId: par.id,
        linkTab: "results",
        linkId: exam.id,
        metadata: { examId: exam.id, eventType, childId: student.id, childName: student.name },
        eventKey: `exam_results:${exam.id}:${student.id}:${ref}:parent:${par.id}`
      })) {
        created++;
      }
    }
  }
  if (!isPostgresMode() && created > 0) saveStateToDisk();
  return created;
}
async function emitApproachingExamNotifications() {
  try {
    const nowMs = Date.now();
    const horizon24hMs = nowMs + 24 * 60 * 60 * 1e3;
    const horizon15mMs = nowMs + 15 * 60 * 1e3;
    let totalCreated = 0;
    let allExamsList = [];
    if (isPostgresMode()) {
      const exRes = await runtimeStorage.getRepositories().exams.listExams({ status: "published" }, { page: 1, limit: 1e3 });
      allExamsList = exRes.items || [];
    } else {
      allExamsList = (exams || []).filter((e) => e && e.status === "published");
    }
    for (const exam of allExamsList) {
      if (!exam || exam.status !== "published" || !exam.startTime) continue;
      const startMs = new Date(exam.startTime).getTime();
      const endMs = exam.endTime ? new Date(exam.endTime).getTime() : startMs + (Number(exam.durationMinutes) || 60) * 60 * 1e3;
      if (!Number.isFinite(startMs)) continue;
      if (startMs <= nowMs && (!Number.isFinite(endMs) || nowMs <= endMs)) {
        totalCreated += await notifyExamLifecycleEvent(exam, "starting_now");
      } else if (startMs > nowMs && startMs <= horizon15mMs) {
        totalCreated += await notifyExamLifecycleEvent(exam, "reminder_15m");
      } else if (startMs > nowMs && startMs <= horizon24hMs) {
        totalCreated += await notifyExamLifecycleEvent(exam, "reminder_24h");
      }
    }
    return totalCreated;
  } catch (err) {
    console.error("Approaching exam notification check error (non-fatal):", err);
    return 0;
  }
}
async function notifyNoticeLifecycleEvent(notice, eventType) {
  if (!notice || !notice.id) return 0;
  let created = 0;
  const allUsers = await loadAllUsersForNotifications();
  const safeTitle = String(notice.title || "School Notice").trim();
  const isUrgent = notice.priority === "urgent" || notice.category === "Urgent Alert";
  if (eventType === "pending_approval") {
    const admins = allUsers.filter((u) => u && u.role === "superadmin");
    for (const adm of admins) {
      if (await persistNotification({
        title: `Faculty Notice Pending Approval: ${safeTitle}`,
        message: `${notice.authorName || "Faculty"} submitted a class notice "${safeTitle}" for Admin review.`,
        category: "announcement",
        targetRole: "superadmin",
        targetUserId: adm.id,
        linkTab: "notices",
        linkId: notice.id,
        metadata: { noticeId: notice.id, eventType, classId: notice.classId, divisionId: notice.divisionId },
        eventKey: `notice_pending:${notice.id}:${adm.id}`
      })) {
        created++;
      }
    }
    return created;
  }
  if (eventType === "rejected") {
    if (notice.authorId) {
      if (await persistNotification({
        title: `Notice Not Approved: ${safeTitle}`,
        message: `Your notice "${safeTitle}" was rejected by Admin.${notice.reviewNote ? ` Note: ${notice.reviewNote}` : ""}`,
        category: "announcement",
        targetRole: "teacher",
        targetUserId: notice.authorId,
        linkTab: "notices",
        linkId: notice.id,
        metadata: { noticeId: notice.id, eventType },
        eventKey: `notice_rejected:${notice.id}:${notice.authorId}`
      })) {
        created++;
      }
    }
    return created;
  }
  if (eventType === "approved" && notice.authorId) {
    if (await persistNotification({
      title: `Notice Approved & Published: ${safeTitle}`,
      message: `Your notice "${safeTitle}" has been approved by Admin and published to the target audience.`,
      category: "announcement",
      targetRole: "teacher",
      targetUserId: notice.authorId,
      linkTab: "notices",
      linkId: notice.id,
      metadata: { noticeId: notice.id, eventType },
      eventKey: `notice_approved_author:${notice.id}:${notice.authorId}`
    })) {
      created++;
    }
  }
  const aud = String(notice.targetAudience || "All").toLowerCase();
  const targetClassId = notice.classId || "";
  const targetDivId = notice.divisionId || "";
  const actionLabel = eventType === "withdrawn" ? `Notice Withdrawn: ${safeTitle}` : eventType === "updated" ? `Notice Updated: ${safeTitle}` : isUrgent ? `Urgent Notice: ${safeTitle}` : `New Notice: ${safeTitle}`;
  const bodyMsg = eventType === "withdrawn" ? `The notice "${safeTitle}" has been withdrawn.` : eventType === "updated" ? `The notice "${safeTitle}" has been updated.` : String(notice.content || "").slice(0, 160);
  const sig = eventType === "updated" ? `${Date.now()}` : eventType;
  for (const u of allUsers) {
    if (!u || u.role === "superadmin") continue;
    if (u.accountStatus && u.accountStatus !== "active") continue;
    if (u.id === notice.authorId) continue;
    let matches = false;
    if (u.role === "teacher") {
      if (aud === "all" || aud.includes("faculty") || aud.includes("teacher") || aud.includes("staff")) {
        matches = !targetClassId || canTeacherAccessClass(u, targetClassId);
      }
    } else if (u.role === "student") {
      if (aud === "all" || aud.includes("student")) {
        matches = (!targetClassId || u.classId === targetClassId) && (!targetDivId || targetDivId === "all" || u.divisionId === targetDivId);
      }
    } else if (u.role === "parent") {
      if (aud === "all" || aud.includes("parent")) {
        if (!targetClassId) {
          matches = true;
        } else {
          const children = allUsers.filter(
            (c) => c.role === "student" && (Array.isArray(u.childrenIds) && u.childrenIds.includes(c.id) || c.parentId === u.id)
          );
          matches = children.some(
            (c) => c.classId === targetClassId && (!targetDivId || targetDivId === "all" || c.divisionId === targetDivId)
          );
        }
      }
    }
    if (matches) {
      if (await persistNotification({
        title: actionLabel,
        message: bodyMsg,
        category: "announcement",
        targetRole: u.role,
        targetUserId: u.id,
        linkTab: "notices",
        linkId: notice.id,
        metadata: { noticeId: notice.id, eventType, urgent: isUrgent, classId: targetClassId || void 0 },
        eventKey: `notice_${sig}:${notice.id}:${u.id}`
      })) {
        created++;
      }
    }
  }
  return created;
}
function isNoticeVisibleToUser(user, notice, allUsersList) {
  if (!user || !notice) return false;
  if (user.role === "superadmin") return true;
  const status = notice.status || "approved";
  if (notice.authorId && notice.authorId === user.id) return true;
  if (status !== "approved") return false;
  if (notice.expiresAt) {
    const expMs = new Date(notice.expiresAt).getTime();
    if (Number.isFinite(expMs) && expMs < Date.now()) return false;
  }
  const rawAud = String(notice.targetAudience || "All").trim().toLowerCase();
  const targetClassId = notice.classId || "";
  const targetDivId = notice.divisionId || "";
  if (user.role === "teacher") {
    const roleMatch = !rawAud || rawAud === "all" || rawAud.includes("faculty") || rawAud.includes("teacher") || rawAud.includes("staff");
    if (!roleMatch) return false;
    return !targetClassId || canTeacherAccessClass(user, targetClassId);
  }
  if (user.role === "student") {
    const roleMatch = !rawAud || rawAud === "all" || rawAud.includes("student");
    if (!roleMatch) return false;
    if (targetClassId && user.classId !== targetClassId) return false;
    if (targetDivId && targetDivId !== "all" && user.divisionId !== targetDivId) return false;
    return true;
  }
  if (user.role === "parent") {
    const roleMatch = !rawAud || rawAud === "all" || rawAud.includes("parent");
    if (!roleMatch) return false;
    if (!targetClassId) return true;
    const poolUsers = allUsersList || users || [];
    const childIds = Array.isArray(user.childrenIds) ? user.childrenIds : [];
    const children = poolUsers.filter((c) => c.role === "student" && (childIds.includes(c.id) || c.parentId === user.id));
    return children.some(
      (c) => c.classId === targetClassId && (!targetDivId || targetDivId === "all" || c.divisionId === targetDivId)
    );
  }
  return false;
}
function canStudentTakeExam(student, exam) {
  if (!student || student.role !== "student") {
    return { allowed: false, status: 403, error: "Only enrolled students can take examinations" };
  }
  if (!exam) {
    return { allowed: false, status: 404, error: "Exam not found" };
  }
  if (exam.status !== "published") {
    return { allowed: false, status: 403, error: "Exam is not published or is still in draft state" };
  }
  const now2 = /* @__PURE__ */ new Date();
  if (exam.startTime && now2 < new Date(exam.startTime)) {
    return { allowed: false, status: 403, error: "Exam time window has not opened yet" };
  }
  if (exam.endTime && now2 > new Date(exam.endTime)) {
    return { allowed: false, status: 403, error: "Exam time window has expired" };
  }
  const { matchesClass, matchesDiv } = doesExamMatchStudent(exam, student);
  if (!matchesClass || !matchesDiv) {
    return { allowed: false, status: 403, error: "Exam is not assigned to your class and division" };
  }
  const alreadySubmitted = submissions.some((s) => s.examId === exam.id && s.studentId === student.id && !s.rescheduled && !s.deleted);
  if (alreadySubmitted) {
    return { allowed: false, status: 403, error: "You have already submitted this exam" };
  }
  return { allowed: true, status: 200 };
}
var loginRateLimits = /* @__PURE__ */ new Map();
function isLoginRateLimited(key) {
  const now2 = Date.now();
  const record = loginRateLimits.get(key);
  if (!record) return false;
  if (now2 > record.resetAt) {
    loginRateLimits.delete(key);
    return false;
  }
  return record.count >= 5;
}
function recordFailedLoginAttempt(key) {
  const now2 = Date.now();
  const record = loginRateLimits.get(key);
  if (!record || now2 > record.resetAt) {
    loginRateLimits.set(key, { count: 1, resetAt: now2 + 15 * 60 * 1e3 });
  } else {
    record.count += 1;
  }
}
function clearLoginRateLimit(key) {
  loginRateLimits.delete(key);
}
async function checkUserPassword(u, plainPassword) {
  if (!u || !plainPassword || typeof plainPassword !== "string") return false;
  const trimmed = plainPassword.trim();
  if (u.password && typeof u.password === "string") {
    if (u.password.startsWith("$2a$") || u.password.startsWith("$2b$") || u.password.startsWith("$2y$")) {
      try {
        if (await comparePasswordAsync(plainPassword, u.password)) {
          return true;
        }
        if (trimmed !== plainPassword && await comparePasswordAsync(trimmed, u.password)) {
          return true;
        }
      } catch {
      }
      return false;
    }
  }
  if (u.password && (u.password === plainPassword || u.password === trimmed)) {
    u.password = await bcrypt2.hash(trimmed, 12);
    delete u.rawPassword;
    saveStateToDisk();
    return true;
  }
  return false;
}
var handleLoginCore = async (req, res, forcedRole) => {
  const { username, email, identifier, password, expectedRole } = req.body || {};
  let effectiveRole;
  if (forcedRole) {
    if (expectedRole !== void 0) {
      if (typeof expectedRole !== "string" || !ALLOWED_PORTAL_ROLES.includes(expectedRole)) {
        return res.status(400).json({ error: "Invalid expectedRole specified." });
      }
      if (expectedRole !== forcedRole) {
        return res.status(400).json({ error: `This endpoint only accepts "${forcedRole}" portal logins.` });
      }
    }
    effectiveRole = forcedRole;
  } else {
    if (typeof expectedRole !== "string" || !ALLOWED_PORTAL_ROLES.includes(expectedRole)) {
      return res.status(400).json({ error: "A valid expectedRole (student, parent, teacher, superadmin) is required." });
    }
    effectiveRole = expectedRole;
  }
  let lookup = (username || email || identifier || "").trim().toLowerCase();
  const clientIp = req.ip || req.socket.remoteAddress || "127.0.0.1";
  if (lookup === "student" || lookup === "rohan" || lookup === "aarav") lookup = "student.demo";
  else if (lookup === "teacher" || lookup === "sharma") lookup = "teacher.demo";
  else if (lookup === "admin" || lookup === "principal" || lookup === "director") lookup = "admin";
  else if (lookup === "parent") lookup = "parent.demo";
  const normalizedPhone = normalizePhone(lookup);
  const canonicalRateLookup = normalizedPhone ? `phone:${normalizedPhone}` : lookup;
  const rateLimitKey = `${effectiveRole}:${canonicalRateLookup}:${clientIp}`;
  if (isLoginRateLimited(rateLimitKey)) {
    opsMetrics.recordSecurityEvent("rate_limit_429");
    opsLogger.security({
      event: "LOGIN_RATE_LIMITED",
      requestId: req.requestId || null,
      portal: effectiveRole,
      status: 429
    });
    return res.status(429).json({ error: "Too many failed login attempts. Please try again after 15 minutes." });
  }
  const genericError = "Invalid institutional credentials";
  if (!lookup || !password || typeof password !== "string" || password.trim().length === 0) {
    recordFailedLoginAttempt(rateLimitKey);
    return res.status(401).json({ error: genericError });
  }
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  const isExplicitEmail = Boolean(email && typeof email === "string" && email.trim().length > 0);
  if (isExplicitEmail || lookup.includes("@")) {
    if (!emailRegex.test(lookup)) {
      return res.status(400).json({ error: "Invalid email format. Please provide a valid email address (e.g. user@domain.tld)" });
    }
  }
  if (isPostgresMode()) {
    try {
      const { userAuth } = runtimeStorage.getRepositories();
      const creds = await userAuth.findAuthCredentialsByIdentifier(lookup, effectiveRole);
      const canonicalUserRateKey2 = creds ? `${effectiveRole}:uid:${creds.id}:${clientIp}` : null;
      if (canonicalUserRateKey2 && isLoginRateLimited(canonicalUserRateKey2)) {
        opsMetrics.recordSecurityEvent("rate_limit_429");
        opsLogger.security({
          event: "LOGIN_RATE_LIMITED",
          requestId: req.requestId || null,
          portal: effectiveRole,
          status: 429
        });
        return res.status(429).json({ error: "Too many failed login attempts. Please try again after 15 minutes." });
      }
      const passwordOk = creds ? await comparePasswordAsync(password, creds.passwordHash) : false;
      if (!creds || !passwordOk) {
        recordFailedLoginAttempt(rateLimitKey);
        if (canonicalUserRateKey2) recordFailedLoginAttempt(canonicalUserRateKey2);
        opsMetrics.recordSecurityEvent("auth_401");
        opsLogger.security({
          event: "LOGIN_FAILED",
          requestId: req.requestId || null,
          portal: effectiveRole,
          userId: creds?.id || null,
          status: 401
        });
        await userAuth.recordLoginAudit({
          id: `log-${Date.now()}-${crypto4.randomBytes(2).toString("hex")}`,
          userId: creds?.id ?? null,
          userName: creds?.username ?? lookup,
          role: creds ? creds.role : "unauthenticated",
          identifier: lookup,
          ipAddress: clientIp,
          userAgent: String(req.headers["user-agent"] || "Browser Client"),
          status: "Failed",
          failureReason: `Invalid credentials for "${effectiveRole}" portal`
        });
        return res.status(401).json({ error: genericError });
      }
      clearLoginRateLimit(rateLimitKey);
      if (canonicalUserRateKey2) clearLoginRateLimit(canonicalUserRateKey2);
      const pgUser = await userAuth.findById(creds.id);
      if (!pgUser) return res.status(401).json({ error: genericError });
      const ctrl = await getUserControlMeta(pgUser.id);
      if (ctrl.accountStatus !== "active") {
        const statusMsg = ctrl.accountStatus === "pending" ? "Your account registration is pending Admin approval." : ctrl.accountStatus === "rejected" ? "Your account registration was rejected by school administration." : `Your account is currently ${ctrl.accountStatus}. Please contact school administration.`;
        return res.status(403).json({ error: statusMsg, accountStatus: ctrl.accountStatus });
      }
      const hydrated = await hydratePgUserForAuth(pgUser);
      await userAuth.recordLoginAudit({
        id: `log-${Date.now()}-${crypto4.randomBytes(2).toString("hex")}`,
        userId: hydrated.id,
        userName: hydrated.name,
        role: hydrated.role,
        identifier: hydrated.username || hydrated.email || hydrated.id,
        ipAddress: clientIp,
        userAgent: String(req.headers["user-agent"] || "Browser Client"),
        status: "Success"
      });
      const token2 = jwt.sign({ sub: hydrated.id, role: hydrated.role, tv: ctrl.tokenVersion }, JWT_SECRET, { expiresIn: "8h" });
      return res.json({
        success: true,
        token: token2,
        user: hydrated,
        customClaims: {
          role: hydrated.role,
          school: "Nexus Ranaji English School",
          classId: hydrated.classId || null,
          divisionId: hydrated.divisionId || null
        }
      });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const cleanDigits = lookup.replace(/\D/g, "");
  const cleanAlphanum = lookup.replace(/[^a-z0-9]/g, "");
  const portalUsers = users.filter((u) => u.role === effectiveRole);
  const candidateUsers = portalUsers.filter((u) => {
    if (u.username) {
      const uLower = u.username.toLowerCase();
      if (uLower === lookup) return true;
      if (uLower === `${effectiveRole}.${lookup}`) return true;
      if (uLower.replace(new RegExp(`^${effectiveRole}\\.`), "") === lookup) return true;
    }
    if (u.email && u.email.toLowerCase() === lookup) return true;
    if (u.rollNo) {
      const rLower = u.rollNo.toLowerCase();
      if (rLower === lookup) return true;
      if (/^\d+$/.test(lookup) && rLower.replace(/\D/g, "") === lookup && !normalizedPhone) return true;
      if (rLower.replace(/[^a-z0-9]/g, "") === cleanAlphanum && cleanAlphanum.length > 0) return true;
    }
    if (u.employeeId) {
      const eLower = u.employeeId.toLowerCase();
      if (eLower === lookup) return true;
      if (eLower.replace(/[^a-z0-9]/g, "") === cleanAlphanum && cleanAlphanum.length > 0) return true;
    }
    if (u.id && u.id.toLowerCase() === lookup) return true;
    if (normalizedPhone && normalizePhone(u.phone) === normalizedPhone) return true;
    if (u.name && u.name.toLowerCase() === lookup) return true;
    return false;
  });
  const canonicalUserRateKey = candidateUsers.length === 1 ? `${effectiveRole}:uid:${candidateUsers[0].id}:${clientIp}` : null;
  if (canonicalUserRateKey && isLoginRateLimited(canonicalUserRateKey)) {
    opsMetrics.recordSecurityEvent("rate_limit_429");
    opsLogger.security({
      event: "LOGIN_RATE_LIMITED",
      requestId: req.requestId || null,
      portal: effectiveRole,
      status: 429
    });
    return res.status(429).json({ error: "Too many failed login attempts. Please try again after 15 minutes." });
  }
  let matchedUser = void 0;
  for (const c of candidateUsers) {
    if (await checkUserPassword(c, password)) {
      matchedUser = c;
      break;
    }
  }
  if (!matchedUser) {
    recordFailedLoginAttempt(rateLimitKey);
    if (canonicalUserRateKey) {
      recordFailedLoginAttempt(canonicalUserRateKey);
    }
    opsMetrics.recordSecurityEvent("auth_401");
    opsLogger.security({
      event: "LOGIN_FAILED",
      requestId: req.requestId || null,
      portal: effectiveRole,
      userId: candidateUsers.length === 1 ? candidateUsers[0].id : null,
      status: 401
    });
    loginAudits.unshift({
      id: `log-${Date.now()}`,
      timestamp: (/* @__PURE__ */ new Date()).toISOString(),
      userId: candidateUsers.length === 1 ? candidateUsers[0].id : void 0,
      userName: candidateUsers.length === 1 ? candidateUsers[0].name : lookup,
      role: candidateUsers.length === 1 ? candidateUsers[0].role : "unauthenticated",
      identifier: lookup,
      ipAddress: clientIp,
      userAgent: req.headers["user-agent"] || "Browser Client",
      status: "Failed",
      failureReason: `Invalid credentials for "${effectiveRole}" portal`
    });
    return res.status(401).json({ error: genericError });
  }
  clearLoginRateLimit(rateLimitKey);
  if (canonicalUserRateKey) {
    clearLoginRateLimit(canonicalUserRateKey);
  }
  const jsonCtrl = await getUserControlMeta(matchedUser.id);
  if (jsonCtrl.accountStatus !== "active") {
    const statusMsg = jsonCtrl.accountStatus === "pending" ? "Your account registration is pending Admin approval." : jsonCtrl.accountStatus === "rejected" ? "Your account registration was rejected by school administration." : `Your account is currently ${jsonCtrl.accountStatus}. Please contact school administration.`;
    return res.status(403).json({ error: statusMsg, accountStatus: jsonCtrl.accountStatus });
  }
  loginAudits.unshift({
    id: `log-${Date.now()}`,
    timestamp: (/* @__PURE__ */ new Date()).toISOString(),
    userId: matchedUser.id,
    userName: matchedUser.name,
    role: matchedUser.role,
    identifier: matchedUser.username || matchedUser.rollNo || matchedUser.employeeId || matchedUser.email,
    ipAddress: clientIp,
    userAgent: req.headers["user-agent"] || "Browser Client",
    status: "Success"
  });
  const token = jwt.sign({ sub: matchedUser.id, role: matchedUser.role, tv: jsonCtrl.tokenVersion }, JWT_SECRET, { expiresIn: "8h" });
  return res.json({
    success: true,
    token,
    user: publicUser(matchedUser),
    customClaims: {
      role: matchedUser.role,
      school: "Nexus Ranaji English School",
      classId: matchedUser.classId || null,
      divisionId: matchedUser.divisionId || null
    }
  });
};
app.post("/api/auth/login", (req, res) => handleLoginCore(req, res));
app.post("/api/auth/student/login", (req, res) => handleLoginCore(req, res, "student"));
app.post("/api/auth/faculty/login", (req, res) => handleLoginCore(req, res, "teacher"));
app.get("/api/auth/registration-options", async (req, res) => {
  try {
    if (isPostgresMode()) {
      const ac = runtimeStorage.getRepositories().academicStructure;
      const [pgClasses, pgDivisions] = await Promise.all([ac.listClasses(), ac.listDivisions()]);
      return res.json({ classes: pgClasses, divisions: pgDivisions });
    }
    return res.json({ classes, divisions });
  } catch (err) {
    return sendPgRouteError(res, err);
  }
});
async function handleSelfRegistration(req, res, forcedRole) {
  try {
    const rawRole = String(forcedRole || req.body?.role || "").trim().toLowerCase();
    const role = rawRole === "faculty" ? "teacher" : rawRole;
    if (!["student", "teacher", "parent"].includes(role)) {
      return res.status(403).json({
        error: "Only Student, Faculty, and Parent accounts can be self-registered. Privileged roles are forbidden."
      });
    }
    const name = String(req.body?.name || "").trim();
    const email = req.body?.email ? String(req.body.email).trim().toLowerCase() : null;
    const phone = req.body?.phone ? String(req.body.phone).trim() : null;
    const password = String(req.body?.password || "");
    const verificationCode = String(req.body?.verificationCode || "").trim();
    if (!name || name.length < 2) {
      return res.status(400).json({ error: "Full name is required." });
    }
    if (!email && !phone) {
      return res.status(400).json({ error: "Email or mobile number is required." });
    }
    if (!password || password.length < 8) {
      return res.status(400).json({ error: "Password must be at least 8 characters long." });
    }
    const admissionNumber = req.body?.admissionNumber ? String(req.body.admissionNumber).trim() : "";
    const employeeId = req.body?.employeeId ? String(req.body.employeeId).trim() : "";
    const classId = req.body?.classId ? String(req.body.classId).trim() : null;
    const divisionId = req.body?.divisionId ? String(req.body.divisionId).trim() : null;
    const rawChildAdm = req.body?.childAdmissionNumbers ?? req.body?.childAdmissionNumber;
    const childAdmissionNumbers = Array.isArray(rawChildAdm) ? rawChildAdm.map((s) => String(s).trim()).filter(Boolean) : typeof rawChildAdm === "string" ? rawChildAdm.split(",").map((s) => s.trim()).filter(Boolean) : [];
    const usernameBase = String(
      req.body?.username || (role === "student" ? admissionNumber.toLowerCase() : role === "teacher" ? employeeId.toLowerCase() : (email || phone || name).toLowerCase())
    ).replace(/[^a-z0-9._-]/g, "").slice(0, 40);
    if (!usernameBase || usernameBase.length < 3) {
      return res.status(400).json({ error: "Valid username or institutional identifier is required." });
    }
    let existingUsers = [];
    let authRecords = [];
    if (isPostgresMode()) {
      await ensurePhase9Schema();
      const [uRes, recRes] = await Promise.all([
        runtimeStorage.getRepositories().userAuth.listUsers({}, { page: 1, limit: 5e3 }),
        pool.query(
          `SELECT id, record_type, identifier, expected_name, class_id, division_id, verification_hint, created_at
           FROM authorized_school_records`
        )
      ]);
      existingUsers = uRes.items;
      authRecords = recRes.rows.map((r) => ({
        id: r.id,
        recordType: r.record_type,
        identifier: r.identifier,
        expectedName: r.expected_name,
        classId: r.class_id,
        divisionId: r.division_id,
        verificationHint: r.verification_hint
      }));
    } else {
      existingUsers = users;
      authRecords = authorizedSchoolRecordsStore;
    }
    const dupUser = existingUsers.find(
      (u) => u.username && u.username.toLowerCase() === usernameBase.toLowerCase() || email && u.email && u.email.toLowerCase() === email || phone && u.phone && u.phone.replace(/\D/g, "") === phone.replace(/\D/g, "") && phone.replace(/\D/g, "").length >= 8 || role === "student" && admissionNumber && u.rollNo && u.rollNo.toLowerCase() === admissionNumber.toLowerCase() || role === "teacher" && employeeId && u.employeeId && u.employeeId.toLowerCase() === employeeId.toLowerCase()
    );
    if (dupUser) {
      return res.status(409).json({
        error: "Duplicate account detected: an account with this username, contact, admission number, or employee ID already exists."
      });
    }
    let linkedChildrenIds = [];
    if (role === "student") {
      if (!admissionNumber || !classId || !divisionId) {
        return res.status(400).json({ error: "Student registration requires admission number, class, and division." });
      }
    } else if (role === "teacher") {
      if (!employeeId) {
        return res.status(400).json({ error: "Faculty registration requires an authorized employee ID." });
      }
      const matchedRecord = authRecords.find(
        (r) => r.recordType === "teacher" && r.identifier.toLowerCase() === employeeId.toLowerCase()
      );
      if (!matchedRecord) {
        return res.status(403).json({
          error: "Employee ID not found in authorized school faculty records. Unknown persons cannot register as faculty."
        });
      }
      if (matchedRecord.verificationHint && matchedRecord.verificationHint !== verificationCode) {
        return res.status(403).json({ error: "Faculty verification code does not match school records." });
      }
    } else if (role === "parent") {
      if (childAdmissionNumbers.length === 0) {
        return res.status(400).json({ error: "Parent registration requires at least one student admission number." });
      }
      for (const adm of childAdmissionNumbers) {
        const studentMatch = existingUsers.find(
          (u) => u.role === "student" && u.rollNo && u.rollNo.toLowerCase() === adm.toLowerCase()
        );
        const recMatch = authRecords.find(
          (r) => r.recordType === "student" && r.identifier.toLowerCase() === adm.toLowerCase()
        );
        if (!studentMatch && !recMatch) {
          return res.status(403).json({
            error: `Student admission number "${adm}" could not be verified for parent linking.`
          });
        }
        if (recMatch?.verificationHint && recMatch.verificationHint !== verificationCode) {
          return res.status(403).json({
            error: `Verification details for student "${adm}" do not match school records.`
          });
        }
        if (studentMatch) {
          linkedChildrenIds.push(studentMatch.id);
        }
      }
    }
    const newId = `usr-${role.slice(0, 3)}-${Date.now()}-${crypto4.randomBytes(2).toString("hex")}`;
    const passwordHash = bcrypt2.hashSync(password, 12);
    const createdAt = (/* @__PURE__ */ new Date()).toISOString();
    if (isPostgresMode()) {
      const repos = runtimeStorage.getRepositories();
      await repos.userAuth.createUser({
        id: newId,
        name,
        username: usernameBase,
        email,
        phone,
        role,
        passwordHash,
        mustChangePassword: false,
        rollNo: role === "student" ? admissionNumber : null,
        employeeId: role === "teacher" ? employeeId : null,
        classId: role === "student" ? classId : null,
        divisionId: role === "student" ? divisionId : null,
        bonusPoints: 0,
        createdAt
      });
      if (role === "parent" && linkedChildrenIds.length > 0) {
        await repos.userAuth.replaceParentChildren(newId, linkedChildrenIds);
      }
      await updateUserControlMeta(newId, {
        accountStatus: "pending",
        statusReason: "Self-registered; pending Admin approval"
      });
    } else {
      const newUser = {
        id: newId,
        name,
        username: usernameBase,
        email,
        phone,
        role,
        password: passwordHash,
        mustChangePassword: false,
        accountStatus: "pending",
        statusReason: "Self-registered; pending Admin approval",
        tokenVersion: 1,
        rollNo: role === "student" ? admissionNumber : void 0,
        employeeId: role === "teacher" ? employeeId : void 0,
        classId: role === "student" ? classId : void 0,
        divisionId: role === "student" ? divisionId : void 0,
        childrenIds: role === "parent" ? linkedChildrenIds : void 0,
        assignedSubjects: role === "teacher" ? [] : void 0,
        bonusPoints: 0,
        createdAt
      };
      users.push(newUser);
      if (role === "parent" && linkedChildrenIds.length > 0) {
        for (const cid of linkedChildrenIds) {
          const child = users.find((u) => u.id === cid);
          if (child) child.parentId = newId;
        }
      }
      saveStateToDisk();
    }
    await recordPlatformAudit({
      actorId: newId,
      actorRole: role,
      action: "self_registration_submitted",
      targetType: "user",
      targetId: newId,
      details: { role, username: usernameBase, accountStatus: "pending", linkedChildrenCount: linkedChildrenIds.length }
    });
    const allAdmins = (await loadAllUsersForNotifications()).filter((u) => u && u.role === "superadmin");
    for (const adm of allAdmins) {
      await persistNotification({
        title: `New ${role === "teacher" ? "Faculty" : role === "parent" ? "Parent" : "Student"} Registration Pending`,
        message: `${name} (${usernameBase}) submitted a ${role} registration awaiting Admin verification.`,
        category: "admin",
        targetRole: "superadmin",
        targetUserId: adm.id,
        linkTab: "accounts",
        linkId: newId,
        metadata: { userId: newId, role, eventType: "registration_submitted" },
        eventKey: `reg_submitted:${newId}:${adm.id}`
      });
    }
    return res.status(201).json({
      message: role === "student" ? "Registration submitted successfully. Your account is waiting for Admin verification." : "Registration submitted successfully and is Pending Admin Approval.",
      account: {
        id: newId,
        name,
        username: usernameBase,
        role,
        accountStatus: "pending"
      }
    });
  } catch (err) {
    return sendPgRouteError(res, err);
  }
}
app.post("/api/auth/register", (req, res) => handleSelfRegistration(req, res));
app.post("/api/auth/register/student", (req, res) => handleSelfRegistration(req, res, "student"));
app.post("/api/auth/register/faculty", (req, res) => handleSelfRegistration(req, res, "teacher"));
app.post("/api/auth/register/parent", (req, res) => handleSelfRegistration(req, res, "parent"));
app.get("/api/admin/authorized-records", requireAuth, requireRole("superadmin"), async (req, res) => {
  try {
    if (isPostgresMode()) {
      await ensurePhase9Schema();
      const r = await pool.query(
        `SELECT id, record_type, identifier, expected_name, class_id, division_id, verification_hint, created_at
         FROM authorized_school_records ORDER BY created_at DESC LIMIT 500`
      );
      return res.json({
        records: r.rows.map((row) => ({
          id: row.id,
          recordType: row.record_type,
          identifier: row.identifier,
          expectedName: row.expected_name,
          classId: row.class_id,
          divisionId: row.division_id,
          verificationHint: row.verification_hint,
          createdAt: row.created_at
        }))
      });
    }
    return res.json({ records: authorizedSchoolRecordsStore });
  } catch (err) {
    return sendPgRouteError(res, err);
  }
});
app.post("/api/admin/authorized-records", requireAuth, requireRole("superadmin"), async (req, res) => {
  try {
    const recordType = String(req.body?.recordType || "").trim();
    const identifier = String(req.body?.identifier || "").trim();
    const expectedName = req.body?.expectedName ? String(req.body.expectedName).trim() : null;
    const classId = req.body?.classId ? String(req.body.classId).trim() : null;
    const divisionId = req.body?.divisionId ? String(req.body.divisionId).trim() : null;
    const verificationHint = req.body?.verificationHint ? String(req.body.verificationHint).trim() : null;
    if (!["student", "teacher"].includes(recordType) || !identifier) {
      return res.status(400).json({ error: 'recordType ("student" or "teacher") and identifier are required.' });
    }
    const id = `authrec-${Date.now()}-${crypto4.randomBytes(2).toString("hex")}`;
    if (isPostgresMode()) {
      await ensurePhase9Schema();
      await pool.query(
        `INSERT INTO authorized_school_records (id, record_type, identifier, expected_name, class_id, division_id, verification_hint)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (record_type, identifier) DO UPDATE
         SET expected_name = EXCLUDED.expected_name, class_id = EXCLUDED.class_id, division_id = EXCLUDED.division_id, verification_hint = EXCLUDED.verification_hint`,
        [id, recordType, identifier, expectedName, classId, divisionId, verificationHint]
      );
    } else {
      authorizedSchoolRecordsStore = authorizedSchoolRecordsStore.filter(
        (r) => !(r.recordType === recordType && r.identifier.toLowerCase() === identifier.toLowerCase())
      );
      authorizedSchoolRecordsStore.push({
        id,
        recordType,
        identifier,
        expectedName,
        classId,
        divisionId,
        verificationHint,
        createdAt: (/* @__PURE__ */ new Date()).toISOString()
      });
    }
    return res.status(201).json({ message: "Authorized school record saved", record: { id, recordType, identifier, classId, divisionId } });
  } catch (err) {
    return sendPgRouteError(res, err);
  }
});
app.get("/api/admin/accounts", requireAuth, requireRole("superadmin"), async (req, res) => {
  try {
    const roleFilter = typeof req.query.role === "string" ? req.query.role.trim() : "";
    const statusFilter = typeof req.query.status === "string" ? req.query.status.trim() : "";
    const search = typeof req.query.search === "string" ? req.query.search.trim().toLowerCase() : "";
    let allUsersList = [];
    let recentLogins = [];
    let schoolRecords = [];
    if (isPostgresMode()) {
      await ensurePhase9Schema();
      const repos = runtimeStorage.getRepositories();
      const [uRes, lRes, recRes] = await Promise.all([
        repos.userAuth.listUsers({}, { page: 1, limit: 5e3 }),
        repos.audits.listLoginAudits({}, { page: 1, limit: 200 }, { id: req.user.id, role: "superadmin" }),
        pool.query(
          `SELECT id, record_type, identifier, expected_name, class_id, division_id
           FROM authorized_school_records`
        )
      ]);
      const hydrated = await Promise.all(uRes.items.map((u) => hydratePgUserForAuth(u)));
      const metaRes = await pool.query(
        `SELECT id, COALESCE(account_status, 'active') AS account_status, status_reason, COALESCE(token_version, 1) AS token_version FROM users`
      );
      const metaMap = new Map(metaRes.rows.map((r) => [r.id, r]));
      allUsersList = hydrated.map((u) => {
        const m = metaMap.get(u.id);
        return {
          ...u,
          accountStatus: m?.account_status || "active",
          statusReason: m?.status_reason || null,
          tokenVersion: Number(m?.token_version ?? 1) || 1
        };
      });
      recentLogins = lRes.items;
      schoolRecords = recRes.rows.map((r) => ({
        id: r.id,
        recordType: r.record_type,
        identifier: r.identifier,
        expectedName: r.expected_name,
        classId: r.class_id,
        divisionId: r.division_id
      }));
    } else {
      allUsersList = users.map((u) => ({
        ...publicUser(u),
        accountStatus: u.accountStatus || userControlMetaStore[u.id]?.accountStatus || "active",
        statusReason: u.statusReason ?? userControlMetaStore[u.id]?.statusReason ?? null,
        tokenVersion: Number(u.tokenVersion ?? userControlMetaStore[u.id]?.tokenVersion ?? 1) || 1
      }));
      recentLogins = loginAudits.slice(0, 200);
      schoolRecords = authorizedSchoolRecordsStore;
    }
    const filtered = allUsersList.filter((u) => u.role !== "superadmin").filter((u) => !roleFilter || roleFilter === "all" || u.role === roleFilter).filter((u) => !statusFilter || statusFilter === "all" || u.accountStatus === statusFilter).filter((u) => {
      if (!search) return true;
      return String(u.name || "").toLowerCase().includes(search) || String(u.username || "").toLowerCase().includes(search) || String(u.rollNo || "").toLowerCase().includes(search) || String(u.employeeId || "").toLowerCase().includes(search) || String(u.classId || "").toLowerCase().includes(search) || String(u.role || "").toLowerCase().includes(search);
    }).map((u) => {
      const lastLogin = recentLogins.find((l) => l.userId === u.id && l.status === "Success");
      let officialRecord = null;
      let officialRecordMatch = null;
      if (u.role === "student" && u.rollNo) {
        const rec = schoolRecords.find(
          (r) => r.recordType === "student" && String(r.identifier || "").toLowerCase() === String(u.rollNo).toLowerCase()
        );
        if (!rec) {
          officialRecordMatch = "not_in_records";
        } else {
          officialRecord = {
            identifier: rec.identifier,
            expectedName: rec.expectedName,
            classId: rec.classId,
            divisionId: rec.divisionId
          };
          const classMatches = !rec.classId || rec.classId === u.classId;
          const divMatches = !rec.divisionId || rec.divisionId === u.divisionId;
          officialRecordMatch = classMatches && divMatches ? "matched" : "mismatch";
        }
      }
      return {
        ...u,
        lastLoginAt: lastLogin?.occurredAt || lastLogin?.timestamp || null,
        officialRecord,
        officialRecordMatch
      };
    });
    return res.json({ accounts: filtered, total: filtered.length });
  } catch (err) {
    return sendPgRouteError(res, err);
  }
});
app.post("/api/admin/accounts/:id/approve", requireAuth, requireRole("superadmin"), async (req, res) => {
  try {
    const { id } = req.params;
    const reason = String(req.body?.reason || "Approved by school administrator").trim();
    const { assignedSubjects, childrenIds } = req.body || {};
    let target = null;
    if (isPostgresMode()) {
      const repos = runtimeStorage.getRepositories();
      target = await repos.userAuth.findById(id);
      if (!target) return res.status(404).json({ error: "Account not found." });
      if (target.role === "superadmin") return res.status(403).json({ error: "Cannot alter Superadmin status." });
      if (target.role === "teacher" && Array.isArray(assignedSubjects)) {
        await repos.userAuth.replaceTeacherAssignments(id, assignedSubjects);
      }
      if (target.role === "parent" && Array.isArray(childrenIds)) {
        await repos.userAuth.replaceParentChildren(id, childrenIds);
      }
    } else {
      target = users.find((u) => u.id === id);
      if (!target) return res.status(404).json({ error: "Account not found." });
      if (target.role === "superadmin") return res.status(403).json({ error: "Cannot alter Superadmin status." });
      if (target.role === "teacher" && Array.isArray(assignedSubjects)) {
        target.assignedSubjects = assignedSubjects;
      }
      if (target.role === "parent" && Array.isArray(childrenIds)) {
        target.childrenIds = childrenIds;
        for (const cid of childrenIds) {
          const child = users.find((u) => u.id === cid);
          if (child) child.parentId = id;
        }
      }
    }
    const updatedCtrl = await updateUserControlMeta(id, { accountStatus: "active", statusReason: reason });
    await persistNotification({
      title: "Account Registration Approved",
      message: `Your ${target.role} account has been approved by Admin. Welcome to Nexus Ranaji Examination System.`,
      category: "admin",
      targetRole: target.role,
      targetUserId: id,
      linkTab: "exams",
      linkId: id,
      metadata: { userId: id, eventType: "account_approved" },
      eventKey: `account_approved:${id}`
    });
    if (target.role === "teacher" && Array.isArray(assignedSubjects) && assignedSubjects.length > 0) {
      await persistNotification({
        title: "Assigned Classes & Subjects Updated",
        message: `Admin assigned ${assignedSubjects.length} class/subject allocation(s) to your faculty account.`,
        category: "admin",
        targetRole: "teacher",
        targetUserId: id,
        linkTab: "exams",
        linkId: id,
        metadata: { userId: id, eventType: "faculty_assignment_changed", count: assignedSubjects.length },
        eventKey: `faculty_assign_approve:${id}:${Date.now()}`
      });
    }
    await recordPlatformAudit({
      actorId: req.user.id,
      actorRole: "superadmin",
      action: "account_approved",
      targetType: "user",
      targetId: id,
      details: { targetRole: target.role, reason }
    });
    return res.json({ message: "Account approved and activated.", accountStatus: updatedCtrl.accountStatus, reason });
  } catch (err) {
    return sendPgRouteError(res, err);
  }
});
app.post("/api/admin/accounts/:id/reject", requireAuth, requireRole("superadmin"), async (req, res) => {
  try {
    const { id } = req.params;
    const reason = String(req.body?.reason || "").trim();
    if (!reason) return res.status(400).json({ error: "A reason is required to reject an account." });
    const target = isPostgresMode() ? await runtimeStorage.getRepositories().userAuth.findById(id) : users.find((u) => u.id === id);
    if (!target) return res.status(404).json({ error: "Account not found." });
    if (target.role === "superadmin") return res.status(403).json({ error: "Cannot reject Superadmin." });
    const updatedCtrl = await updateUserControlMeta(id, {
      accountStatus: "rejected",
      statusReason: reason,
      incrementTokenVersion: true
    });
    await recordPlatformAudit({
      actorId: req.user.id,
      actorRole: "superadmin",
      action: "account_rejected",
      targetType: "user",
      targetId: id,
      details: { targetRole: target.role, reason }
    });
    return res.json({ message: "Account registration rejected.", accountStatus: updatedCtrl.accountStatus, reason });
  } catch (err) {
    return sendPgRouteError(res, err);
  }
});
app.post("/api/admin/accounts/:id/status", requireAuth, requireRole("superadmin"), async (req, res) => {
  try {
    const { id } = req.params;
    const status = String(req.body?.status || "").trim();
    const reason = String(req.body?.reason || "").trim();
    if (!["active", "suspended", "inactive"].includes(status)) {
      return res.status(400).json({ error: "status must be active, suspended, or inactive." });
    }
    if (!reason) {
      return res.status(400).json({ error: "A reason is required for every account status change." });
    }
    const target = isPostgresMode() ? await runtimeStorage.getRepositories().userAuth.findById(id) : users.find((u) => u.id === id);
    if (!target) return res.status(404).json({ error: "Account not found." });
    if (target.role === "superadmin") return res.status(403).json({ error: "Cannot suspend or deactivate Superadmin." });
    const updatedCtrl = await updateUserControlMeta(id, {
      accountStatus: status,
      statusReason: reason,
      incrementTokenVersion: status !== "active"
    });
    await recordPlatformAudit({
      actorId: req.user.id,
      actorRole: "superadmin",
      action: `account_status_${status}`,
      targetType: "user",
      targetId: id,
      details: { targetRole: target.role, status, reason }
    });
    return res.json({
      message: `Account status updated to ${status}.`,
      accountStatus: updatedCtrl.accountStatus,
      tokenVersion: updatedCtrl.tokenVersion,
      reason
    });
  } catch (err) {
    return sendPgRouteError(res, err);
  }
});
app.post("/api/admin/accounts/:id/force-logout", requireAuth, requireRole("superadmin"), async (req, res) => {
  try {
    const { id } = req.params;
    const reason = String(req.body?.reason || "").trim();
    if (!reason) {
      return res.status(400).json({ error: "A reason is required for Force Logout." });
    }
    if (id === req.user.id) {
      return res.status(400).json({ error: "Use standard Sign Out to end your own Admin session." });
    }
    const target = isPostgresMode() ? await runtimeStorage.getRepositories().userAuth.findById(id) : users.find((u) => u.id === id);
    if (!target) return res.status(404).json({ error: "Account not found." });
    if (target.role === "superadmin") {
      return res.status(403).json({ error: "Force Logout is restricted to Student, Faculty, and Parent accounts." });
    }
    const updatedCtrl = await updateUserControlMeta(id, {
      incrementTokenVersion: true,
      statusReason: `Force Logout: ${reason}`
    });
    await recordPlatformAudit({
      actorId: req.user.id,
      actorRole: "superadmin",
      action: "individual_force_logout",
      targetType: "user",
      targetId: id,
      details: {
        adminId: req.user.id,
        affectedAccountId: id,
        affectedRole: target.role,
        newTokenVersion: updatedCtrl.tokenVersion,
        reason
      }
    });
    return res.json({
      message: "All active sessions for the selected account have been revoked.",
      affectedAccountId: id,
      tokenVersion: updatedCtrl.tokenVersion,
      reason
    });
  } catch (err) {
    return sendPgRouteError(res, err);
  }
});
app.get("/api/auth/me", requireAuth, (req, res) => {
  return res.json({ user: publicUser(req.user) });
});
app.get(["/api/auth/public-users", "/api/users/public"], (req, res) => {
  return res.json({
    users: []
  });
});
app.post("/api/auth/change-password", requireAuth, async (req, res) => {
  const { currentPassword, oldPassword, newPassword } = req.body || {};
  const effectiveCurrent = (currentPassword || oldPassword || "").trim();
  if (!newPassword || typeof newPassword !== "string" || newPassword.length < 8) {
    return res.status(400).json({ error: "New password must be at least 8 characters long." });
  }
  if (req.user.username && newPassword.toLowerCase() === req.user.username.toLowerCase()) {
    return res.status(400).json({ error: "New password cannot be equal to your username." });
  }
  if (isPostgresMode()) {
    try {
      const { userAuth } = runtimeStorage.getRepositories();
      const creds = await userAuth.findAuthCredentialsByIdentifier(req.user.username, req.user.role);
      if (!creds || !effectiveCurrent || !await comparePasswordAsync(effectiveCurrent, creds.passwordHash)) {
        return res.status(401).json({ error: "Current password is incorrect." });
      }
      const newHash2 = await hashPasswordAsync(newPassword, 12);
      await userAuth.updatePasswordHash(req.user.id, newHash2, false);
      const updated = await userAuth.findById(req.user.id);
      return res.json({ success: true, message: "Password updated successfully.", user: updated });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  if (!effectiveCurrent || !await checkUserPassword(req.user, effectiveCurrent)) {
    return res.status(401).json({ error: "Current password is incorrect." });
  }
  const newHash = await bcrypt2.hash(newPassword, 12);
  const now2 = (/* @__PURE__ */ new Date()).toISOString();
  req.user.password = newHash;
  delete req.user.rawPassword;
  req.user.mustChangePassword = false;
  req.user.passwordChangedAt = now2;
  const targetIdx = users.findIndex((u) => u.id === req.user.id);
  if (targetIdx !== -1) {
    users[targetIdx].password = newHash;
    delete users[targetIdx].rawPassword;
    users[targetIdx].mustChangePassword = false;
    users[targetIdx].passwordChangedAt = now2;
  }
  saveStateToDisk();
  return res.json({ success: true, message: "Password updated successfully.", user: publicUser(req.user) });
});
app.get("/api/auth/users", requireAuth, requireRole("superadmin"), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const result = await runtimeStorage.getRepositories().userAuth.listUsers({}, { page: 1, limit: 5e3 });
      const hydrated = await Promise.all(result.items.map((u) => hydratePgUserForAuth(u)));
      const { items: items2, pagination: pagination2 } = paginateArray(hydrated, req, 2e3, 5e3);
      return res.json({ users: items2, pagination: pagination2, total: pagination2.total });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const sanitizedUsers = users.map((u) => publicUser(u));
  const { items, pagination } = paginateArray(sanitizedUsers, req, 2e3, 5e3);
  return res.json({ users: items, pagination, total: pagination.total });
});
app.get("/api/admin/credentials", requireAuth, requireRole("superadmin"), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const result = await runtimeStorage.getRepositories().userAuth.listUsers({}, { page: 1, limit: 5e3 });
      const hydrated = await Promise.all(result.items.map((u) => hydratePgUserForAuth(u)));
      const { items: items2, pagination: pagination2 } = paginateArray(hydrated, req, 2e3, 5e3);
      return res.json({ users: items2, pagination: pagination2, total: pagination2.total });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const sanitizedUsers = users.map((u) => publicUser(u));
  const { items, pagination } = paginateArray(sanitizedUsers, req, 2e3, 5e3);
  return res.json({ users: items, pagination, total: pagination.total });
});
var getNormalizedLogins = () => loginAudits.map((l) => ({
  ...l,
  status: l.status ? l.status.toLowerCase() : "success",
  email: l.email || l.identifier || `${(l.userName || "user").replace(/\s+/g, ".").toLowerCase()}@nexusrana.edu`,
  userName: l.userName || l.name || "Institutional User"
}));
var getNormalizedDeletions = () => deletedCredentialAudits.map((d) => ({
  ...d,
  deletedUserName: d.deletedUserName || d.name || "Institutional Account",
  deletedRole: d.deletedRole || d.role || "user",
  deletedUserEmail: d.deletedUserEmail || d.identifier || "Removed Identifier",
  deletedByAdminName: d.deletedByAdminName || d.deletedBy || "System Administrator",
  reason: d.reason || "Institutional compliance purge"
}));
app.get(["/api/admin/audits", "/api/admin/audit"], requireAuth, requireRole("superadmin"), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const actor = { id: req.user.id, role: req.user.role };
      const auditsRepo = runtimeStorage.getRepositories().audits;
      const [loginsRes, cheatingRes, deletionsRes] = await Promise.all([
        auditsRepo.listLoginAudits({}, { page: 1, limit: 200 }, actor),
        auditsRepo.listCheatingAudits({ includeSuperseded: true }, { page: 1, limit: 200 }, actor),
        auditsRepo.listDeletedCredentialAudits({}, { page: 1, limit: 200 }, actor)
      ]);
      const combined2 = [
        ...loginsRes.items.map((l) => ({ ...l, timestamp: l.occurredAt, auditType: "login" })),
        ...cheatingRes.items.map((c) => ({ ...c, timestamp: c.occurredAt || c.timestamp, auditType: "cheating" })),
        ...deletionsRes.items.map((d) => ({ ...d, timestamp: d.deletedAt, auditType: "deletion" }))
      ].sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
      const { items: items2, pagination: pagination2 } = paginateArray(combined2, req);
      return res.json({ audits: items2, items: items2, pagination: pagination2, total: pagination2.total });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const combined = [
    ...getNormalizedLogins().map((l) => ({ ...l, auditType: "login" })),
    ...cheatingAudits.map((c) => ({ ...c, auditType: "cheating" })),
    ...getNormalizedDeletions().map((d) => ({ ...d, auditType: "deletion" }))
  ].sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
  const { items, pagination } = paginateArray(combined, req);
  res.json({ audits: items, items, pagination, total: pagination.total });
});
app.get(["/api/admin/audits/logins", "/api/admin/audit/logins"], requireAuth, requireRole("superadmin"), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const page = Math.max(1, Number(req.query.page) || 1);
      const limit = Math.max(1, Math.min(200, Number(req.query.limit) || 50));
      const resPg = await runtimeStorage.getRepositories().audits.listLoginAudits(
        {},
        { page, limit },
        { id: req.user.id, role: req.user.role }
      );
      const normalizedLogins = resPg.items.map((l) => ({
        ...l,
        timestamp: l.timestamp || l.occurredAt,
        status: String(l.status || "success").toLowerCase(),
        email: l.email || l.identifier || null,
        userName: l.userName || l.name || "Institutional User"
      }));
      return res.json({
        logins: normalizedLogins,
        audits: normalizedLogins,
        pagination: { page: resPg.page, limit: resPg.limit, total: resPg.total, totalPages: resPg.totalPages },
        total: resPg.total
      });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { items, pagination } = paginateArray(getNormalizedLogins(), req);
  res.json({ logins: items, audits: items, pagination, total: pagination.total });
});
app.get(["/api/admin/audits/cheating", "/api/admin/audit/cheating"], requireAuth, requireRole("superadmin"), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const page = Math.max(1, Number(req.query.page) || 1);
      const limit = Math.max(1, Math.min(200, Number(req.query.limit) || 50));
      const resPg = await runtimeStorage.getRepositories().audits.listCheatingAudits(
        { includeSuperseded: true },
        { page, limit },
        { id: req.user.id, role: req.user.role }
      );
      return res.json({
        cheatingAudits: resPg.items,
        audits: resPg.items,
        cheatingEvents: resPg.items,
        pagination: { page: resPg.page, limit: resPg.limit, total: resPg.total, totalPages: resPg.totalPages },
        total: resPg.total
      });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { items, pagination } = paginateArray(cheatingAudits, req);
  res.json({ cheatingAudits: items, audits: items, cheatingEvents: items, pagination, total: pagination.total });
});
app.get(["/api/admin/audits/deleted-credentials", "/api/admin/audit/deletions"], requireAuth, requireRole("superadmin"), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const page = Math.max(1, Number(req.query.page) || 1);
      const limit = Math.max(1, Math.min(200, Number(req.query.limit) || 50));
      const resPg = await runtimeStorage.getRepositories().audits.listDeletedCredentialAudits(
        {},
        { page, limit },
        { id: req.user.id, role: req.user.role }
      );
      return res.json({
        deletedAudits: resPg.items,
        audits: resPg.items,
        deletions: resPg.items,
        pagination: { page: resPg.page, limit: resPg.limit, total: resPg.total, totalPages: resPg.totalPages },
        total: resPg.total
      });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { items, pagination } = paginateArray(getNormalizedDeletions(), req);
  res.json({ deletedAudits: items, audits: items, deletions: items, pagination, total: pagination.total });
});
app.get("/api/admin/audits/key-health", requireAuth, requireRole("superadmin"), (req, res) => {
  res.json({
    poolStatus: geminiPool.getPoolStatus(),
    healthLogs: geminiPool.getKeyHealthLogs()
  });
});
app.post(["/api/admin/create-credential", "/api/auth/users", "/api/admin/credentials"], requireAuth, requireRole("superadmin"), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const {
        name: name2,
        phone: phone2,
        email: email2,
        role: role2,
        username: username2,
        password: password2,
        classId: classId2,
        divisionId: divisionId2,
        rollNo: rollNo2,
        parentId: parentId2,
        parentName: parentName2,
        parentPhone: parentPhone2,
        employeeId: employeeId2,
        assignedSubjects: assignedSubjects2
      } = req.body;
      if (!name2 || !role2) {
        return res.status(400).json({ error: "Full Name and Role are required." });
      }
      const validRoles2 = ["superadmin", "teacher", "student", "parent"];
      if (!validRoles2.includes(role2)) {
        return res.status(400).json({ error: "Invalid user role specified" });
      }
      const finalPhone2 = (phone2 || "").trim();
      const explicitUsername2 = (username2 || "").trim();
      const repos = runtimeStorage.getRepositories();
      if (explicitUsername2) {
        const existingByUsername = await repos.userAuth.findByIdentifier(explicitUsername2);
        if (existingByUsername && existingByUsername.username.toLowerCase() === explicitUsername2.toLowerCase()) {
          return res.status(409).json({ error: `Username "${explicitUsername2}" is already taken.` });
        }
      }
      if (password2 !== void 0 && password2 !== null && String(password2).trim().length > 0 && String(password2).trim().length < 8) {
        return res.status(400).json({ error: "Password must be at least 8 characters long." });
      }
      if (role2 === "student" && (!classId2 || !divisionId2 || !rollNo2)) {
        return res.status(400).json({ error: "Class, Division, and Roll Number are compulsory for students." });
      }
      const finalEmail2 = (email2 || "").trim();
      if (finalEmail2) {
        const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
        if (!emailRegex.test(finalEmail2)) {
          return res.status(400).json({ error: "Invalid email format. Please provide a valid email address." });
        }
        const existingByEmail = await repos.userAuth.findByIdentifier(finalEmail2);
        if (existingByEmail && existingByEmail.email?.toLowerCase() === finalEmail2.toLowerCase()) {
          return res.status(409).json({ error: `A user with email ${finalEmail2} already exists` });
        }
      }
      const cleanUsername2 = explicitUsername2 || `${role2.slice(0, 3)}.${String(name2).toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 10)}.${crypto4.randomBytes(2).toString("hex")}`;
      const hasCustomPassword2 = Boolean(password2 && typeof password2 === "string" && password2.trim().length > 0);
      const rawPassword2 = hasCustomPassword2 ? String(password2).trim() : generateSecureTemporaryPassword();
      const hashedPassword2 = bcrypt2.hashSync(rawPassword2, 12);
      const finalEmployeeId2 = employeeId2 && String(employeeId2).trim() ? String(employeeId2).trim() : role2 === "teacher" || role2 === "superadmin" ? `NRES-${role2 === "superadmin" ? "ADM" : "FAC"}-${crypto4.randomInt(100, 1e3)}` : void 0;
      const newId2 = `usr-${role2.slice(0, 3)}-${Date.now()}-${crypto4.randomBytes(2).toString("hex")}`;
      const nowIso = (/* @__PURE__ */ new Date()).toISOString();
      const txResult = await runtimeStorage.withTransaction(async (tx) => {
        let linkedParent2 = null;
        let createdParent2 = null;
        let parentTempPassword2;
        if (role2 === "student") {
          const rawParentId = typeof parentId2 === "string" ? parentId2.trim() : "";
          const pName = (req.body.parentName || parentName2 || "").trim();
          const pPhoneRaw = (req.body.parentPhone || parentPhone2 || "").trim();
          if (rawParentId) {
            const targetParent = await repos.userAuth.findById(rawParentId, tx);
            if (!targetParent) {
              throw new AppDatabaseError({ code: "NOT_FOUND", httpStatus: 404, message: "Selected parent account was not found." });
            }
            if (targetParent.role !== "parent") {
              throw new AppDatabaseError({ code: "VALIDATION_ERROR", httpStatus: 400, message: "Selected user ID is not a parent account." });
            }
            linkedParent2 = targetParent;
          } else if (pName || pPhoneRaw) {
            if (!pName || !pPhoneRaw) {
              throw new AppDatabaseError({ code: "VALIDATION_ERROR", httpStatus: 400, message: "Both Parent Name and Parent Mobile Number are required when auto-creating a parent account." });
            }
            const pNorm = normalizePhone(pPhoneRaw);
            if (!pNorm) {
              throw new AppDatabaseError({ code: "VALIDATION_ERROR", httpStatus: 400, message: "Invalid parent mobile number." });
            }
            const existingParent = await repos.userAuth.findByIdentifier(pNorm, tx);
            if (existingParent && existingParent.role === "parent") {
              linkedParent2 = existingParent;
            } else {
              parentTempPassword2 = generateSecureTemporaryPassword();
              const parentUsername = `par.${pName.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 10)}.${crypto4.randomBytes(2).toString("hex")}`;
              createdParent2 = await repos.userAuth.createUser(
                {
                  id: `usr-par-${Date.now()}-${crypto4.randomBytes(2).toString("hex")}`,
                  name: pName,
                  username: parentUsername,
                  phone: pNorm,
                  role: "parent",
                  passwordHash: bcrypt2.hashSync(parentTempPassword2, 12),
                  mustChangePassword: true,
                  bonusPoints: 0,
                  createdAt: nowIso
                },
                tx
              );
            }
          }
        }
        const createdUser = await repos.userAuth.createUser(
          {
            id: newId2,
            name: name2.trim(),
            username: cleanUsername2,
            email: finalEmail2 || void 0,
            phone: finalPhone2 || void 0,
            role: role2,
            passwordHash: hashedPassword2,
            mustChangePassword: !hasCustomPassword2,
            rollNo: role2 === "student" ? String(rollNo2).trim() : void 0,
            employeeId: finalEmployeeId2,
            classId: role2 === "student" ? classId2 : void 0,
            divisionId: role2 === "student" ? divisionId2 : void 0,
            bonusPoints: role2 === "student" ? 100 : 0,
            createdAt: nowIso
          },
          tx
        );
        const effectiveParentId = createdParent2?.id || linkedParent2?.id;
        if (role2 === "student" && effectiveParentId) {
          await repos.userAuth.linkParentChild(effectiveParentId, newId2, tx);
        }
        if (role2 === "teacher" && Array.isArray(assignedSubjects2) && assignedSubjects2.length > 0) {
          await repos.userAuth.replaceTeacherAssignments(
            newId2,
            assignedSubjects2.map((a) => ({
              teacherId: newId2,
              classId: a.classId,
              divisionId: a.divisionId || "all",
              subjectId: a.subjectId
            })),
            tx
          );
        }
        return { createdUser, createdParent: createdParent2, linkedParent: linkedParent2, parentTempPassword: parentTempPassword2 };
      });
      const hydrated = await hydratePgUserForAuth(txResult.createdUser);
      return res.status(201).json({
        message: "User credential generated successfully",
        user: hydrated,
        temporaryPassword: rawPassword2,
        username: cleanUsername2,
        ...txResult.createdParent ? { parent: await hydratePgUserForAuth(txResult.createdParent), parentTemporaryPassword: txResult.parentTempPassword } : txResult.linkedParent ? { parent: await hydratePgUserForAuth(txResult.linkedParent) } : {}
      });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const {
    name,
    phone,
    email,
    role,
    username,
    password,
    classId,
    divisionId,
    rollNo,
    parentId,
    parentName,
    parentPhone,
    employeeId,
    assignedSubjects
  } = req.body;
  if (!name || !role) {
    return res.status(400).json({ error: "Full Name and Role are required." });
  }
  const validRoles = ["superadmin", "teacher", "student", "parent"];
  if (!validRoles.includes(role)) {
    return res.status(400).json({ error: "Invalid user role specified" });
  }
  const finalPhone = (phone || "").trim();
  const explicitUsername = (username || "").trim();
  if (explicitUsername && isUsernameTaken(explicitUsername)) {
    return res.status(409).json({ error: `Username "${explicitUsername}" is already taken.` });
  }
  const cleanUsername = explicitUsername || generateUniqueUsername(role.slice(0, 3), name);
  if (password !== void 0 && password !== null && String(password).trim().length > 0 && String(password).trim().length < 8) {
    return res.status(400).json({ error: "Password must be at least 8 characters long." });
  }
  const hasCustomPassword = Boolean(password && typeof password === "string" && password.trim().length > 0);
  const rawPassword = hasCustomPassword ? String(password).trim() : generateSecureTemporaryPassword();
  const hashedPassword = bcrypt2.hashSync(rawPassword, 12);
  if (role === "student") {
    if (!classId || !divisionId || !rollNo) {
      return res.status(400).json({ error: "Class, Division, and Roll Number are compulsory for students." });
    }
  }
  const finalEmployeeId = employeeId && String(employeeId).trim() ? String(employeeId).trim() : role === "teacher" || role === "superadmin" ? `NRES-${role === "superadmin" ? "ADM" : "FAC"}-${crypto4.randomInt(100, 1e3)}` : void 0;
  const finalEmail = (email || "").trim();
  if (finalEmail) {
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(finalEmail)) {
      return res.status(400).json({ error: "Invalid email format. Please provide a valid email address." });
    }
    if (isEmailTaken(finalEmail)) {
      return res.status(409).json({ error: `A user with email ${finalEmail} already exists` });
    }
  }
  let resolvedParentId;
  let linkedParent = null;
  let createdParent = null;
  let parentTempPassword;
  if (role === "student") {
    const rawParentId = typeof parentId === "string" ? parentId.trim() : "";
    const pName = (req.body.parentName || parentName || "").trim();
    const pPhoneRaw = (req.body.parentPhone || parentPhone || "").trim();
    if (rawParentId) {
      const targetParent = users.find((u) => u.id === rawParentId);
      if (!targetParent) {
        return res.status(404).json({ error: "Selected parent account was not found." });
      }
      if (targetParent.role !== "parent") {
        return res.status(400).json({ error: "Selected user ID is not a parent account." });
      }
      resolvedParentId = targetParent.id;
      linkedParent = targetParent;
    } else if (pName || pPhoneRaw) {
      if (!pName || !pPhoneRaw) {
        return res.status(400).json({
          error: "Both Parent Name and Parent Mobile Number are required to link or create a parent."
        });
      }
      const phoneLookup = findParentByExactPhone(pPhoneRaw);
      if (!phoneLookup.normalizedPhone) {
        return res.status(400).json({
          error: "Invalid parent mobile number. Please provide a valid 10-digit mobile number."
        });
      }
      if (phoneLookup.ambiguous) {
        return res.status(409).json({
          error: "Multiple parent accounts match this mobile number. Please select the exact parent account."
        });
      }
      if (phoneLookup.parent) {
        resolvedParentId = phoneLookup.parent.id;
        linkedParent = phoneLookup.parent;
      } else {
        const parentUsername = generateUniqueUsername("parent", pName);
        parentTempPassword = generateSecureTemporaryPassword();
        const parentHashed = bcrypt2.hashSync(parentTempPassword, 12);
        const parentNewId = generateUniqueUserId("parent");
        createdParent = {
          id: parentNewId,
          name: pName,
          role: "parent",
          phone: pPhoneRaw,
          username: parentUsername,
          password: parentHashed,
          mustChangePassword: true,
          createdAt: (/* @__PURE__ */ new Date()).toISOString(),
          childrenIds: []
        };
        resolvedParentId = parentNewId;
      }
    }
  }
  const prefix = role === "superadmin" ? "admin" : role === "teacher" ? "teach" : role === "student" ? "stud" : "parent";
  const newId = generateUniqueUserId(prefix, createdParent ? [createdParent] : []);
  const newUser = {
    id: newId,
    name: name.trim(),
    email: finalEmail || void 0,
    role,
    phone: finalPhone || void 0,
    username: cleanUsername,
    password: hashedPassword,
    mustChangePassword: !hasCustomPassword,
    createdAt: (/* @__PURE__ */ new Date()).toISOString(),
    bonusPoints: role === "student" ? 100 : void 0
  };
  if (role === "superadmin") {
    newUser.employeeId = finalEmployeeId;
  } else if (role === "student") {
    newUser.classId = classId;
    newUser.divisionId = divisionId;
    newUser.rollNo = rollNo.trim();
    newUser.parentId = resolvedParentId;
    if (createdParent) {
      createdParent.childrenIds = [newId];
      users.push(createdParent);
    } else if (linkedParent) {
      linkedParent.childrenIds = linkedParent.childrenIds || [];
      if (!linkedParent.childrenIds.includes(newId)) {
        linkedParent.childrenIds.push(newId);
      }
    }
  } else if (role === "teacher") {
    newUser.employeeId = finalEmployeeId;
    newUser.assignedSubjects = assignedSubjects || [];
  } else if (role === "parent") {
    newUser.childrenIds = [];
  }
  users.push(newUser);
  saveStateToDisk();
  return res.status(201).json({
    message: "User credential generated successfully",
    user: publicUser(newUser),
    temporaryPassword: rawPassword,
    username: cleanUsername,
    ...createdParent ? {
      parent: publicUser(createdParent),
      parentTemporaryPassword: parentTempPassword
    } : linkedParent ? {
      parent: publicUser(linkedParent)
    } : {}
  });
});
app.post("/api/admin/credentials/bulk", requireAuth, requireRole("superadmin"), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const rawUsers2 = req.body.users || req.body.credentials;
      if (!Array.isArray(rawUsers2) || rawUsers2.length === 0) {
        return res.status(400).json({ error: "Users or credentials array is required and must not be empty" });
      }
      const repos = runtimeStorage.getRepositories();
      const [pgClasses, pgDivisions] = await Promise.all([
        repos.academicStructure.listClasses(false),
        repos.academicStructure.listDivisions(void 0, false)
      ]);
      const resolvePgClassId = (rawClassId, rawClassName) => {
        if (rawClassId) {
          const byId = pgClasses.find((c) => c.id === rawClassId);
          if (byId) return byId.id;
        }
        if (rawClassName) {
          const n = String(rawClassName).toLowerCase().trim();
          const exact = pgClasses.find(
            (c) => c.name.toLowerCase() === n || c.id.toLowerCase() === n || c.name.toLowerCase().replace(/\s*\(.*\)\s*/g, "").trim() === n
          );
          if (exact) return exact.id;
          const numMatch = n.match(/^(?:class|std|standard)?\s*(\d{1,2})$/i);
          if (numMatch) {
            const tokenRx = new RegExp(`\\b${numMatch[1]}\\b`);
            const byNum = pgClasses.find((c) => tokenRx.test(c.name.toLowerCase()) || Number(c.level) === Number(numMatch[1]));
            if (byNum) return byNum.id;
          }
        }
        return null;
      };
      const resolvePgDivId = (rawDivId, rawDivName, cId) => {
        if (rawDivId) {
          const byId = pgDivisions.find((d) => d.id === rawDivId);
          if (byId) return byId.id;
        }
        if (rawDivName) {
          const n = String(rawDivName).toLowerCase().trim();
          const candidates = cId ? pgDivisions.filter((d) => d.classId === cId) : pgDivisions;
          const exact = candidates.find((d) => d.name.toLowerCase() === n || d.id.toLowerCase() === n);
          if (exact) return exact.id;
          const stripped = n.replace(/^(?:division|div|section|sec)\s+/i, "").trim();
          const byToken = candidates.find((d) => d.name.toLowerCase().replace(/^(?:division|div|section|sec)\s+/i, "").trim() === stripped);
          if (byToken) return byToken.id;
        }
        return null;
      };
      const skippedDuplicates2 = [];
      const seenBatchUsernames = /* @__PURE__ */ new Set();
      const seenBatchEmails = /* @__PURE__ */ new Set();
      const stagedUsers = [];
      for (const u of rawUsers2) {
        const role = (u.role || "student").toLowerCase();
        const validRoles = ["superadmin", "teacher", "student", "parent"];
        const cleanName = (u.name || "").trim();
        if (!cleanName) {
          skippedDuplicates2.push({ name: u.name || "(empty)", username: u.username || "", reason: "Full Name is required" });
          continue;
        }
        if (!validRoles.includes(role)) {
          skippedDuplicates2.push({ name: cleanName, username: u.username || "", reason: `Invalid role: ${role}` });
          continue;
        }
        const classId = role === "student" ? resolvePgClassId(u.classId, u.className || u["Class Name"] || u.class) : null;
        const divisionId = role === "student" ? resolvePgDivId(u.divisionId, u.divisionName || u["Division Name"] || u.division, classId) : null;
        const rollNo = (u.rollNo || u["Roll Number"] || "").toString().trim();
        if (role === "student" && (!classId || !rollNo)) {
          skippedDuplicates2.push({ name: cleanName, username: u.username || "", reason: "Students require a valid class and rollNo" });
          continue;
        }
        let validatedParentId = null;
        if (role === "student") {
          const rawParentRef = (u.parentId || u.parentUsername || "").toString().trim();
          if (rawParentRef) {
            const foundParent = await repos.userAuth.findById(rawParentRef) || await repos.userAuth.findByIdentifier(rawParentRef);
            const stagedParent = stagedUsers.find(
              (s) => s.role === "parent" && (s.newId === rawParentRef || s.cleanUsername.toLowerCase() === rawParentRef.toLowerCase())
            );
            if (foundParent && foundParent.role === "parent") {
              validatedParentId = foundParent.id;
            } else if (stagedParent) {
              validatedParentId = stagedParent.newId;
            } else {
              skippedDuplicates2.push({
                name: cleanName,
                username: u.username || "",
                reason: `Referenced parent "${rawParentRef}" was not found or is not a parent account`
              });
              continue;
            }
          }
        }
        const employeeId = role === "superadmin" || role === "teacher" ? (u.employeeId || u["Employee ID"] || "").toString().trim() || `NRES-${role === "superadmin" ? "ADM" : "FAC"}-${crypto4.randomInt(100, 1e3)}` : void 0;
        const cleanEmail = (u.email || "").trim();
        if (cleanEmail) {
          const lowerEmail = cleanEmail.toLowerCase();
          const dupEmail = seenBatchEmails.has(lowerEmail) ? { email: cleanEmail } : await repos.userAuth.findByIdentifier(cleanEmail);
          if (dupEmail && dupEmail.email?.toLowerCase() === lowerEmail) {
            skippedDuplicates2.push({ name: cleanName, username: u.username || "", reason: "Duplicate email" });
            continue;
          }
        }
        const preferredU = (u.username || "").trim();
        const cleanUsername = preferredU || `${role.slice(0, 3)}.${cleanName.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 10)}.${crypto4.randomBytes(2).toString("hex")}`;
        const lowerUsername = cleanUsername.toLowerCase();
        const dupUser = seenBatchUsernames.has(lowerUsername) ? { username: cleanUsername } : await repos.userAuth.findByIdentifier(cleanUsername);
        if (dupUser && dupUser.username.toLowerCase() === lowerUsername) {
          skippedDuplicates2.push({ name: cleanName, username: cleanUsername, reason: "Duplicate username" });
          continue;
        }
        const rawCustomPassword = u.password !== void 0 && u.password !== null ? String(u.password).trim() : "";
        if (rawCustomPassword.length > 0 && rawCustomPassword.length < 8) {
          skippedDuplicates2.push({
            name: cleanName,
            username: cleanUsername,
            reason: "Custom password must be at least 8 characters long"
          });
          continue;
        }
        const hasCustomPass = rawCustomPassword.length >= 8;
        const rawPass = hasCustomPass ? rawCustomPassword : generateSecureTemporaryPassword();
        const passwordHash = await hashPasswordAsync(rawPass, 12);
        const newId = `usr-${role.slice(0, 3)}-${Date.now()}-${crypto4.randomBytes(3).toString("hex")}`;
        seenBatchUsernames.add(lowerUsername);
        if (cleanEmail) seenBatchEmails.add(cleanEmail.toLowerCase());
        stagedUsers.push({
          u,
          newId,
          role,
          cleanName,
          cleanEmail,
          cleanUsername,
          passwordHash,
          hasCustomPass,
          rawPass,
          rollNo: role === "student" ? rollNo : void 0,
          employeeId,
          classId: role === "student" ? classId || void 0 : void 0,
          divisionId: role === "student" ? divisionId || void 0 : void 0,
          validatedParentId,
          createdAt: (/* @__PURE__ */ new Date()).toISOString()
        });
      }
      const createdRecords = await runtimeStorage.withTransaction(async (tx) => {
        const txCreated = [];
        let cachedPgStudents = null;
        for (const item of stagedUsers) {
          const created = await repos.userAuth.createUser(
            {
              id: item.newId,
              name: item.cleanName,
              email: item.cleanEmail || void 0,
              role: item.role,
              phone: (item.u.phone || item.u["Phone Number"] || "").trim() || void 0,
              username: item.cleanUsername,
              passwordHash: item.passwordHash,
              mustChangePassword: !item.hasCustomPass,
              rollNo: item.rollNo,
              employeeId: item.employeeId,
              classId: item.classId,
              divisionId: item.divisionId,
              bonusPoints: item.role === "student" ? 100 : 0,
              createdAt: item.createdAt
            },
            tx
          );
          if (item.role === "student" && item.validatedParentId) {
            await repos.userAuth.linkParentChild(item.validatedParentId, created.id, tx);
          }
          if (item.role === "parent") {
            const refs = [];
            if (Array.isArray(item.u.childrenIds)) {
              refs.push(...item.u.childrenIds.map((x) => String(x).trim()).filter(Boolean));
            }
            for (const rawList of [
              item.u.linkedStudentId,
              item.u.linkedStudentUsername,
              item.u.linkedStudentRollNo,
              item.u["Linked Student Username"],
              item.u["Linked Student Roll No"]
            ]) {
              if (typeof rawList === "string" && rawList.trim()) {
                refs.push(...rawList.split(",").map((s) => s.trim()).filter(Boolean));
              }
            }
            if (refs.length > 0) {
              const resolvedStudentIds = [];
              for (const ref of refs) {
                const byId = await repos.userAuth.findById(ref, tx);
                if (byId && byId.role === "student") {
                  resolvedStudentIds.push(byId.id);
                  continue;
                }
                const byIdent = await repos.userAuth.findByIdentifier(ref, tx);
                if (byIdent && byIdent.role === "student") {
                  resolvedStudentIds.push(byIdent.id);
                  continue;
                }
                if (!cachedPgStudents) {
                  const pgStudents = await repos.userAuth.listUsers({ role: "student" }, { page: 1, limit: 5e3 }, tx);
                  cachedPgStudents = pgStudents.items;
                }
                const byRoll = cachedPgStudents.find(
                  (s) => s.rollNo && s.rollNo.toLowerCase() === ref.toLowerCase()
                );
                if (byRoll) {
                  resolvedStudentIds.push(byRoll.id);
                }
              }
              const uniqueChildIds = Array.from(new Set(resolvedStudentIds));
              if (uniqueChildIds.length > 0) {
                await repos.userAuth.replaceParentChildren(created.id, uniqueChildIds, tx);
              }
            }
          }
          if (item.role === "teacher" && Array.isArray(item.u.assignedSubjects) && item.u.assignedSubjects.length > 0) {
            await repos.userAuth.replaceTeacherAssignments(
              created.id,
              item.u.assignedSubjects.filter((asg) => asg && asg.classId && asg.subjectId).map((asg) => ({
                teacherId: created.id,
                classId: String(asg.classId),
                divisionId: asg.divisionId ? String(asg.divisionId) : null,
                subjectId: String(asg.subjectId)
              })),
              tx
            );
          }
          txCreated.push({ record: created, temporaryPassword: item.rawPass });
        }
        return txCreated;
      });
      const createdList2 = await Promise.all(
        createdRecords.map(async (entry) => ({
          user: await hydratePgUserForAuth(entry.record),
          temporaryPassword: entry.temporaryPassword
        }))
      );
      return res.status(201).json({
        message: `Processed bulk credentials: ${createdList2.length} created, ${skippedDuplicates2.length} skipped`,
        importedCount: createdList2.length,
        users: createdList2.map((entry) => ({
          ...entry.user,
          temporaryPassword: entry.temporaryPassword
        })),
        skippedDuplicates: skippedDuplicates2
      });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const rawUsers = req.body.users || req.body.credentials;
  if (!Array.isArray(rawUsers) || rawUsers.length === 0) {
    return res.status(400).json({ error: "Users or credentials array is required and must not be empty" });
  }
  const createdList = [];
  const skippedDuplicates = [];
  const resolveClassId = (rawClassId, rawClassName) => {
    if (rawClassId) {
      const byId = classes.find((c) => c.id === rawClassId);
      if (byId) return byId.id;
    }
    if (rawClassName) {
      const name = String(rawClassName).toLowerCase().trim();
      let found = classes.find(
        (c) => c.name.toLowerCase() === name || c.id.toLowerCase() === name || c.name.toLowerCase().replace(/\s*\(.*\)\s*/g, "").trim() === name
      );
      if (found) return found.id;
      const numMatch = name.match(/^(?:class|std|standard)?\s*(\d{1,2})$/i);
      if (numMatch) {
        const tokenRx = new RegExp(`\\b${numMatch[1]}\\b`);
        found = classes.find((c) => tokenRx.test(c.name.toLowerCase()));
        if (found) return found.id;
      }
    }
    return null;
  };
  const resolveDivisionId = (rawDivId, rawDivName, classId) => {
    if (rawDivId) {
      const byId = divisions.find((d) => d.id === rawDivId);
      if (byId) return byId.id;
    }
    if (rawDivName) {
      const name = String(rawDivName).toLowerCase().trim();
      let candidates = divisions;
      if (classId) candidates = divisions.filter((d) => d.classId === classId);
      let found = candidates.find((d) => d.name.toLowerCase() === name || d.id === name);
      if (found) return found.id;
      found = candidates.find((d) => d.name.toLowerCase().includes(name) || name.includes(d.name.toLowerCase()));
      if (found) return found.id;
    }
    return null;
  };
  const resolveUniqueBulkUsername = (role, cleanName, preferred) => {
    const batchUsers = createdList.map((e) => e.user);
    const trimmedPreferred = (preferred || "").trim();
    if (trimmedPreferred) {
      if (!isUsernameTaken(trimmedPreferred, void 0, batchUsers)) {
        return trimmedPreferred;
      }
      return generateUniqueUsername(role, trimmedPreferred, batchUsers);
    }
    return generateUniqueUsername(role, cleanName, batchUsers);
  };
  const stagedNewUsers = [];
  const stagedParentLinkPairs = [];
  const stagedStudentParentPairs = [];
  for (const u of rawUsers) {
    const role = (u.role || "student").toLowerCase();
    const validRoles = ["superadmin", "teacher", "student", "parent"];
    const cleanName = (u.name || "").trim();
    if (!cleanName) {
      skippedDuplicates.push({ name: u.name || "(empty)", username: u.username || "", reason: "Full Name is required" });
      continue;
    }
    if (!validRoles.includes(role)) {
      skippedDuplicates.push({ name: cleanName, username: u.username || "", reason: `Invalid role: ${role}` });
      continue;
    }
    const batchUsers = createdList.map((e) => e.user);
    const explicitUsername = (u.username || "").trim();
    if (explicitUsername && isUsernameTaken(explicitUsername, void 0, batchUsers)) {
      skippedDuplicates.push({ name: cleanName, username: explicitUsername, reason: `Username "${explicitUsername}" already exists` });
      continue;
    }
    const cleanEmail = (u.email || "").trim();
    if (cleanEmail && isEmailTaken(cleanEmail, void 0, batchUsers)) {
      skippedDuplicates.push({ name: cleanName, username: explicitUsername || "", reason: `Email "${cleanEmail}" already exists` });
      continue;
    }
    const rawCustomPassword = u.password !== void 0 && u.password !== null ? String(u.password).trim() : "";
    if (rawCustomPassword.length > 0 && rawCustomPassword.length < 8) {
      skippedDuplicates.push({
        name: cleanName,
        username: explicitUsername || "",
        reason: "Custom password must be at least 8 characters long"
      });
      continue;
    }
    const cleanUsername = resolveUniqueBulkUsername(role, cleanName, u.username);
    let classId = null;
    let divisionId = null;
    let rollNo;
    let employeeId;
    let validatedParent = null;
    if (role === "student") {
      classId = resolveClassId(u.classId, u.className || u["Class Name"]);
      divisionId = resolveDivisionId(u.divisionId, u.divisionName || u["Division Name"], classId);
      rollNo = (u.rollNo || u["Roll Number"] || "").trim() || void 0;
      if (!classId) {
        skippedDuplicates.push({ name: cleanName, username: cleanUsername, reason: "Class could not be resolved (provide Class Name or classId matching existing classes)" });
        continue;
      }
      if (!divisionId) {
        skippedDuplicates.push({ name: cleanName, username: cleanUsername, reason: "Division could not be resolved (provide Division Name or divisionId matching existing divisions)" });
        continue;
      }
      if (!rollNo) {
        skippedDuplicates.push({ name: cleanName, username: cleanUsername, reason: "Roll Number is compulsory for students" });
        continue;
      }
      const suppliedParentId = u.parentId !== void 0 && u.parentId !== null ? String(u.parentId).trim() : "";
      if (suppliedParentId) {
        validatedParent = users.find((existing) => existing.id === suppliedParentId) || stagedNewUsers.find((staged) => staged.id === suppliedParentId);
        if (!validatedParent) {
          skippedDuplicates.push({
            name: cleanName,
            username: cleanUsername,
            reason: `Selected parent account "${suppliedParentId}" was not found`
          });
          continue;
        }
        if (validatedParent.role !== "parent") {
          skippedDuplicates.push({
            name: cleanName,
            username: cleanUsername,
            reason: `Referenced user "${suppliedParentId}" is not a parent account`
          });
          continue;
        }
      }
    }
    if (role === "teacher" || role === "superadmin") {
      employeeId = (u.employeeId || u["Employee ID"] || "").trim() || `NRES-${role === "superadmin" ? "ADM" : "FAC"}-${crypto4.randomInt(100, 1e3)}`;
    }
    const prefix = role === "superadmin" ? "admin" : role === "teacher" ? "teach" : role === "student" ? "stud" : "parent";
    const newId = generateUniqueUserId(prefix, batchUsers);
    const hasCustomPass = rawCustomPassword.length >= 8;
    const rawPass = hasCustomPass ? rawCustomPassword : generateSecureTemporaryPassword();
    const defaultPassword = await hashPasswordAsync(rawPass, 12);
    const newUser = {
      id: newId,
      name: cleanName,
      email: cleanEmail || void 0,
      role,
      phone: (u.phone || u["Phone Number"] || "").trim() || void 0,
      username: cleanUsername,
      password: defaultPassword,
      mustChangePassword: !hasCustomPass,
      createdAt: (/* @__PURE__ */ new Date()).toISOString(),
      bonusPoints: role === "student" ? 100 : void 0
    };
    if (role === "superadmin" || role === "teacher") {
      newUser.employeeId = employeeId;
      if (role === "teacher") newUser.assignedSubjects = u.assignedSubjects || [];
    } else if (role === "student") {
      newUser.classId = classId;
      newUser.divisionId = divisionId;
      newUser.rollNo = rollNo;
      if (validatedParent) {
        newUser.parentId = validatedParent.id;
        stagedParentLinkPairs.push({ parent: validatedParent, childId: newId });
      }
    } else if (role === "parent") {
      const resolvedChildIds = Array.isArray(u.childrenIds) ? [...u.childrenIds] : [];
      const refs = [];
      for (const rawList of [u.linkedStudentId, u.linkedStudentUsername, u.linkedStudentRollNo, u["Linked Student Username"], u["Linked Student Roll No"]]) {
        if (typeof rawList === "string" && rawList.trim()) {
          refs.push(...rawList.split(",").map((s) => s.trim()).filter(Boolean));
        }
      }
      const allCandidateStudents = [...users, ...stagedNewUsers];
      for (const ref of refs) {
        const match = allCandidateStudents.find(
          (existing) => existing.role === "student" && (existing.id === ref || existing.username?.toLowerCase() === ref.toLowerCase() || existing.rollNo?.toLowerCase() === ref.toLowerCase())
        );
        if (match && !resolvedChildIds.includes(match.id)) {
          resolvedChildIds.push(match.id);
          stagedStudentParentPairs.push({ student: match, parentId: newId });
        }
      }
      newUser.childrenIds = resolvedChildIds;
    }
    stagedNewUsers.push(newUser);
    createdList.push({ user: newUser, temporaryPassword: rawPass });
  }
  for (const { parent, childId } of stagedParentLinkPairs) {
    parent.childrenIds = Array.isArray(parent.childrenIds) ? parent.childrenIds : [];
    if (!parent.childrenIds.includes(childId)) {
      parent.childrenIds.push(childId);
    }
  }
  for (const { student, parentId } of stagedStudentParentPairs) {
    student.parentId = parentId;
  }
  users.push(...stagedNewUsers);
  saveStateToDisk();
  res.status(201).json({
    message: `Processed bulk credentials: ${createdList.length} created, ${skippedDuplicates.length} skipped`,
    importedCount: createdList.length,
    users: createdList.map((entry) => ({
      ...publicUser(entry.user),
      temporaryPassword: entry.temporaryPassword
    })),
    skippedDuplicates
  });
});
app.put(["/api/admin/credentials/:id", "/api/auth/users/:id"], requireAuth, requireRole("superadmin"), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const { id: id2 } = req.params;
      const repos = runtimeStorage.getRepositories();
      const current2 = await repos.userAuth.findById(id2);
      if (!current2) {
        return res.status(404).json({ error: "User credential not found" });
      }
      const { name: name2, phone: phone2, email: email2, password: password2, rollNo: rollNo2, employeeId: employeeId2, classId: classId2, divisionId: divisionId2, assignedSubjects: assignedSubjects2, parentId: parentId2, childrenIds: childrenIds2 } = req.body;
      if (password2 !== void 0 && password2 !== null && String(password2).trim().length > 0) {
        return res.status(400).json({ error: "Password cannot be modified via profile edit. Use the explicit password reset action." });
      }
      if (email2 !== void 0) {
        const trimmedEmail = String(email2).trim();
        if (trimmedEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedEmail)) {
          return res.status(400).json({ error: "Invalid email format. Please provide a valid email address." });
        }
      }
      const updated = await runtimeStorage.withTransaction(async (tx) => {
        const u = await repos.userAuth.updateUser(
          id2,
          {
            ...name2 !== void 0 ? { name: String(name2).trim() } : {},
            ...phone2 !== void 0 ? { phone: String(phone2).trim() || void 0 } : {},
            ...email2 !== void 0 ? { email: String(email2).trim() || void 0 } : {},
            ...rollNo2 !== void 0 ? { rollNo: String(rollNo2).trim() || void 0 } : {},
            ...employeeId2 !== void 0 ? { employeeId: String(employeeId2).trim() || void 0 } : {},
            ...classId2 !== void 0 ? { classId: classId2 || void 0 } : {},
            ...divisionId2 !== void 0 ? { divisionId: divisionId2 || void 0 } : {}
          },
          tx
        );
        if (current2.role === "teacher" && Array.isArray(assignedSubjects2)) {
          await repos.userAuth.replaceTeacherAssignments(
            id2,
            assignedSubjects2.map((a) => ({
              teacherId: id2,
              classId: a.classId,
              divisionId: a.divisionId || "all",
              subjectId: a.subjectId
            })),
            tx
          );
        }
        if (current2.role === "parent" && Array.isArray(childrenIds2)) {
          await repos.userAuth.replaceParentChildren(id2, childrenIds2, tx);
        }
        if (current2.role === "student" && parentId2 !== void 0) {
          const prevParents = await repos.userAuth.getLinkedParentIds(id2, tx);
          for (const pp of prevParents) {
            if (pp !== parentId2) await repos.userAuth.unlinkParentChild(pp, id2, tx);
          }
          if (parentId2 && String(parentId2).trim()) {
            await repos.userAuth.linkParentChild(String(parentId2).trim(), id2, tx);
          }
        }
        return u;
      });
      return res.json({
        message: "User credential updated successfully",
        user: updated ? await hydratePgUserForAuth(updated) : null
      });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { id } = req.params;
  const index = users.findIndex((u) => u.id === id);
  if (index === -1) {
    return res.status(404).json({ error: "User credential not found" });
  }
  const current = users[index];
  const {
    name,
    phone,
    email,
    username,
    password,
    role,
    rollNo,
    employeeId,
    classId,
    divisionId,
    assignedSubjects,
    parentId,
    childrenIds,
    bonusPoints
  } = req.body;
  if (password !== void 0 && password !== null && String(password).trim().length > 0) {
    return res.status(400).json({
      error: "Password cannot be modified via profile edit. Use the explicit password reset action."
    });
  }
  if (role !== void 0) {
    if (typeof role !== "string" || !ALLOWED_PORTAL_ROLES.includes(role)) {
      return res.status(400).json({ error: "Invalid user role specified." });
    }
    if (current.role === "superadmin" && role !== "superadmin" && users.filter((u) => u.role === "superadmin").length <= 1) {
      return res.status(400).json({ error: "Cannot change the role of the only remaining superadmin account" });
    }
  }
  if (username !== void 0) {
    const trimmedUsername = String(username).trim();
    if (!trimmedUsername) {
      return res.status(400).json({ error: "Username cannot be empty." });
    }
    if (isUsernameTaken(trimmedUsername, id)) {
      return res.status(409).json({ error: `Username "${trimmedUsername}" is already taken.` });
    }
  }
  if (email !== void 0) {
    const trimmedEmail = String(email).trim();
    if (trimmedEmail) {
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (!emailRegex.test(trimmedEmail)) {
        return res.status(400).json({ error: "Invalid email format. Please provide a valid email address." });
      }
      if (isEmailTaken(trimmedEmail, id)) {
        return res.status(409).json({ error: `Email "${trimmedEmail}" is already assigned to another account.` });
      }
    }
  }
  if (parentId !== void 0 && parentId !== null && String(parentId).trim().length > 0) {
    const targetParent = users.find((u) => u.id === String(parentId).trim());
    if (!targetParent) {
      return res.status(404).json({ error: "Selected parent account was not found." });
    }
    if (targetParent.role !== "parent") {
      return res.status(400).json({ error: "Selected user ID is not a parent account." });
    }
  }
  const updatedUser = {
    ...current,
    ...name !== void 0 && { name: name.trim() },
    ...phone !== void 0 && { phone: phone.trim() },
    ...email !== void 0 && { email: email.trim() || void 0 },
    ...username !== void 0 && { username: username.trim() },
    ...role !== void 0 && { role },
    ...rollNo !== void 0 && { rollNo: rollNo.trim() },
    ...employeeId !== void 0 && { employeeId: employeeId.trim() },
    ...classId !== void 0 && { classId },
    ...divisionId !== void 0 && { divisionId },
    ...assignedSubjects !== void 0 && { assignedSubjects },
    ...parentId !== void 0 && { parentId: parentId ? String(parentId).trim() : void 0 },
    ...childrenIds !== void 0 && { childrenIds },
    ...bonusPoints !== void 0 && { bonusPoints: Number(bonusPoints) }
  };
  delete updatedUser.rawPassword;
  delete updatedUser.avatarUrl;
  if (updatedUser.role === "student" && parentId !== void 0) {
    if (current.parentId && current.parentId !== parentId) {
      const prevParent = users.find((u) => u.id === current.parentId);
      if (prevParent && prevParent.childrenIds) {
        prevParent.childrenIds = prevParent.childrenIds.filter((cid) => cid !== id);
      }
    }
    if (parentId) {
      const newParent = users.find((u) => u.id === parentId);
      if (newParent) {
        newParent.childrenIds = newParent.childrenIds || [];
        if (!newParent.childrenIds.includes(id)) {
          newParent.childrenIds.push(id);
        }
      }
    }
  }
  users[index] = updatedUser;
  saveStateToDisk();
  return res.json({
    message: "User credential updated successfully",
    user: publicUser(updatedUser)
  });
});
app.post(["/api/admin/credentials/:id/reset-password", "/api/auth/users/:id/reset-password"], requireAuth, requireRole("superadmin"), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const { id: id2 } = req.params;
      const repos = runtimeStorage.getRepositories();
      const target2 = await repos.userAuth.findById(id2);
      if (!target2) {
        return res.status(404).json({ error: "User credential not found" });
      }
      const { newPassword: newPassword2 } = req.body || {};
      let clearPwd2;
      if (newPassword2 !== void 0 && newPassword2 !== null && String(newPassword2).trim().length > 0) {
        clearPwd2 = String(newPassword2).trim();
        if (clearPwd2.length < 8) {
          return res.status(400).json({ error: "New password must be at least 8 characters long." });
        }
      } else {
        clearPwd2 = generateSecureTemporaryPassword();
      }
      await repos.userAuth.updatePasswordHash(id2, bcrypt2.hashSync(clearPwd2, 12), true);
      const updated = await repos.userAuth.findById(id2);
      return res.json({
        message: "User password reset successfully",
        user: updated ? await hydratePgUserForAuth(updated) : null,
        temporaryPassword: clearPwd2
      });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { id } = req.params;
  const index = users.findIndex((u) => u.id === id);
  if (index === -1) {
    return res.status(404).json({ error: "User credential not found" });
  }
  const { newPassword } = req.body || {};
  let clearPwd;
  if (newPassword !== void 0 && newPassword !== null && String(newPassword).trim().length > 0) {
    clearPwd = String(newPassword).trim();
    if (clearPwd.length < 8) {
      return res.status(400).json({ error: "New password must be at least 8 characters long." });
    }
  } else {
    clearPwd = generateSecureTemporaryPassword();
  }
  const target = users[index];
  target.password = bcrypt2.hashSync(clearPwd, 12);
  delete target.rawPassword;
  target.mustChangePassword = true;
  target.passwordChangedAt = (/* @__PURE__ */ new Date()).toISOString();
  saveStateToDisk();
  return res.json({
    message: "User password reset successfully",
    user: publicUser(target),
    temporaryPassword: clearPwd
  });
});
app.delete(["/api/admin/credentials/:id", "/api/auth/users/:id"], requireAuth, requireRole("superadmin"), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const { id: id2 } = req.params;
      if (id2 === req.user.id) {
        return res.status(400).json({ error: "Cannot delete your own administrative account" });
      }
      const repos = runtimeStorage.getRepositories();
      const target = await repos.userAuth.findById(id2);
      if (!target) {
        return res.status(404).json({ error: "User not found" });
      }
      if (target.role === "superadmin") {
        const admins = await repos.userAuth.listUsers({ role: "superadmin" }, { page: 1, limit: 10 });
        if (admins.total <= 1) {
          return res.status(400).json({ error: "Cannot delete the only remaining superadmin account" });
        }
      }
      await repos.userAuth.deleteUser(id2, {
        id: `del-${Date.now()}-${crypto4.randomBytes(2).toString("hex")}`,
        deletedUserName: target.name,
        role: target.role,
        identifier: target.rollNo || target.employeeId || target.phone || target.username || target.email || target.id,
        deletedBy: `${req.user.name} (${req.user.role})`,
        reason: req.body?.reason || "Super Admin management action"
      });
      return res.json({ message: "User credential permanently deleted from the institution", deletedUserId: id2 });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { id } = req.params;
  const index = users.findIndex((u) => u.id === id);
  if (index === -1) {
    return res.status(404).json({ error: "User not found" });
  }
  if (id === req.user.id) {
    return res.status(400).json({ error: "Cannot delete your own administrative account" });
  }
  const user = users[index];
  if (user.role === "superadmin" && users.filter((u) => u.role === "superadmin").length <= 1) {
    return res.status(400).json({ error: "Cannot delete the only remaining superadmin account" });
  }
  deletedCredentialAudits.unshift({
    id: `del-${Date.now()}`,
    timestamp: (/* @__PURE__ */ new Date()).toISOString(),
    deletedUserId: user.id,
    deletedUserName: user.name,
    role: user.role,
    identifier: user.rollNo || user.employeeId || user.phone || user.username || user.email,
    deletedBy: `${req.user.name} (${req.user.role})`,
    reason: req.body?.reason || "Super Admin management action"
  });
  if (deletedCredentialAudits.length > 50) deletedCredentialAudits.pop();
  if (user.role === "student" && user.parentId) {
    const parent = users.find((u) => u.id === user.parentId);
    if (parent && parent.childrenIds) {
      parent.childrenIds = parent.childrenIds.filter((cid) => cid !== user.id);
    }
  }
  if (user.role === "parent" && Array.isArray(user.childrenIds)) {
    for (const childId of user.childrenIds) {
      const child = users.find((u) => u.id === childId);
      if (child) {
        child.parentId = void 0;
      }
    }
  }
  users.splice(index, 1);
  return res.json({ message: "User credential permanently deleted from the institution", deletedUserId: id });
});
var handleGetClasses = async (req, res) => {
  if (isPostgresMode()) {
    try {
      const ac = runtimeStorage.getRepositories().academicStructure;
      const [pgClasses, pgDivisions, pgSubjects, pgYears] = await Promise.all([
        ac.listClasses(true),
        ac.listDivisions(void 0, true),
        ac.listSubjects(),
        ac.listAcademicYears()
      ]);
      const csLists = await Promise.all(pgClasses.map((c) => ac.listClassSubjects(c.id)));
      const pgClassSubjects = pgClasses.flatMap(
        (c, idx) => csLists[idx].map((subjectId) => ({ classId: c.id, subjectId }))
      );
      return res.json({
        classes: pgClasses,
        divisions: pgDivisions,
        subjects: pgSubjects,
        classSubjects: pgClassSubjects,
        academicYears: pgYears
      });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  res.json({ classes, divisions, subjects, classSubjects, academicYears });
};
app.get("/api/teacher/classes", handleGetClasses);
app.get("/api/teacher/classes/", handleGetClasses);
app.get("/api/classes", handleGetClasses);
app.get("/api/classes/", handleGetClasses);
app.get("/api/admin/classes", handleGetClasses);
app.get("/api/admin/classes/", handleGetClasses);
app.post("/api/admin/classes", requireAuth, requireRole("superadmin"), async (req, res) => {
  const { name, level } = req.body;
  if (!name || typeof name !== "string" || !name.trim()) {
    return res.status(400).json({ error: "Class name is required" });
  }
  const trimmedName = name.trim();
  const parsedLevel = Number(level);
  if (isNaN(parsedLevel) || parsedLevel < 1 || parsedLevel > 12) {
    return res.status(400).json({ error: "Valid standard/grade level between 1 and 12 is required" });
  }
  if (isPostgresMode()) {
    try {
      const created = await runtimeStorage.getRepositories().academicStructure.createClass({
        id: `cls-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
        name: trimmedName,
        level: parsedLevel,
        archived: false
      });
      return res.status(201).json({ message: `Class "${trimmedName}" created successfully!`, class: created });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const duplicate = classes.find(
    (c) => !c.archived && c.name.toLowerCase() === trimmedName.toLowerCase()
  );
  if (duplicate) {
    return res.status(409).json({ error: `A class named "${trimmedName}" already exists.` });
  }
  const newClass = {
    id: `cls-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
    name: trimmedName,
    level: parsedLevel,
    archived: false
  };
  classes.push(newClass);
  res.status(201).json({ message: `Class "${trimmedName}" created successfully!`, class: newClass });
});
app.put("/api/admin/classes/:id", requireAuth, requireRole("superadmin"), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const { id: id2 } = req.params;
      const { name: name2, level: level2, archived: archived2 } = req.body;
      const patch = {};
      if (name2 !== void 0) {
        const trimmed = String(name2).trim();
        if (!trimmed) return res.status(400).json({ error: "Class name cannot be empty" });
        patch.name = trimmed;
      }
      if (level2 !== void 0) {
        const parsedLevel = Number(level2);
        if (!isNaN(parsedLevel) && parsedLevel >= 1 && parsedLevel <= 12) {
          patch.level = parsedLevel;
        }
      }
      if (archived2 !== void 0) patch.archived = Boolean(archived2);
      const updated = await runtimeStorage.getRepositories().academicStructure.updateClass(id2, patch);
      if (!updated) return res.status(404).json({ error: "Class not found" });
      return res.json({ message: "Class updated successfully", class: updated });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { id } = req.params;
  const { name, level, archived } = req.body;
  const c = classes.find((item) => item.id === id);
  if (!c) return res.status(404).json({ error: "Class not found" });
  if (name !== void 0) {
    const trimmed = name.trim();
    if (!trimmed) return res.status(400).json({ error: "Class name cannot be empty" });
    const duplicate = classes.find(
      (other) => other.id !== id && !other.archived && other.name.toLowerCase() === trimmed.toLowerCase()
    );
    if (duplicate) return res.status(409).json({ error: `A class named "${trimmed}" already exists.` });
    c.name = trimmed;
  }
  if (level !== void 0) {
    const parsedLevel = Number(level);
    if (!isNaN(parsedLevel) && parsedLevel >= 1 && parsedLevel <= 12) {
      c.level = parsedLevel;
    }
  }
  if (archived !== void 0) c.archived = Boolean(archived);
  res.json({ message: "Class updated successfully", class: c });
});
app.delete("/api/admin/classes/:id", requireAuth, requireRole("superadmin"), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const { id: id2 } = req.params;
      const repos = runtimeStorage.getRepositories();
      const targetClass2 = await repos.academicStructure.getClassById(id2);
      if (!targetClass2) return res.status(404).json({ error: "Class not found" });
      const [studentsRes, examsRes, subsRes, divsRes] = await Promise.all([
        repos.userAuth.listUsers({ role: "student", classId: id2 }, { page: 1, limit: 1 }),
        repos.exams.listExams({ classId: id2 }, { page: 1, limit: 1 }),
        repos.attemptsAndSubmissions.listSubmissions({ classId: id2 }, { page: 1, limit: 1 }),
        repos.academicStructure.listDivisions(id2, true)
      ]);
      const hasHistoricalData2 = studentsRes.total > 0 || examsRes.total > 0 || subsRes.total > 0 || divsRes.length > 0;
      if (hasHistoricalData2) {
        const archivedClass = await repos.academicStructure.updateClass(id2, { archived: true });
        return res.json({
          message: `Class "${targetClass2.name}" safely archived. Historical academic records remain preserved.`,
          archived: true,
          class: archivedClass,
          dependencies: {
            students: studentsRes.total,
            exams: examsRes.total,
            submissions: subsRes.total,
            divisions: divsRes.length
          }
        });
      }
      await repos.academicStructure.deleteClass(id2);
      return res.json({ message: `Class "${targetClass2.name}" removed completely.`, deletedId: id2 });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { id } = req.params;
  const classIndex = classes.findIndex((c) => c.id === id);
  if (classIndex === -1) return res.status(404).json({ error: "Class not found" });
  const targetClass = classes[classIndex];
  const dependentStudents = users.filter((u) => u.role === "student" && u.classId === id);
  const dependentExams = exams.filter((e) => e.classId === id);
  const dependentSubmissions = submissions.filter((s) => s.classId === id);
  const dependentDivisions = divisions.filter((d) => d.classId === id);
  const hasHistoricalData = dependentStudents.length > 0 || dependentExams.length > 0 || dependentSubmissions.length > 0 || dependentDivisions.length > 0;
  if (hasHistoricalData) {
    targetClass.archived = true;
    return res.json({
      message: `Class "${targetClass.name}" safely archived. It contains ${dependentStudents.length} students, ${dependentExams.length} exams, ${dependentSubmissions.length} submissions, and ${dependentDivisions.length} divisions. Historical academic records remain preserved.`,
      archived: true,
      class: targetClass,
      dependencies: {
        students: dependentStudents.length,
        exams: dependentExams.length,
        submissions: dependentSubmissions.length,
        divisions: dependentDivisions.length
      }
    });
  }
  classes.splice(classIndex, 1);
  res.json({ message: `Class "${targetClass.name}" removed completely.`, deletedId: id });
});
app.post("/api/admin/divisions", requireAuth, requireRole("superadmin"), async (req, res) => {
  const { classId, name, roomNumber } = req.body;
  if (!classId || typeof classId !== "string" || !classId.trim()) {
    return res.status(400).json({ error: "Target Class is required" });
  }
  if (!name || typeof name !== "string" || !name.trim()) {
    return res.status(400).json({ error: "Division name is required" });
  }
  if (isPostgresMode()) {
    try {
      const created = await runtimeStorage.getRepositories().academicStructure.createDivision({
        id: `div-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
        classId: classId.trim(),
        name: name.trim(),
        roomNumber: (roomNumber || "").trim() || null,
        archived: false
      });
      return res.status(201).json({ message: `Division "${created.name}" added successfully!`, division: created });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const targetClass = classes.find((c) => c.id === classId.trim() && !c.archived);
  if (!targetClass) {
    return res.status(404).json({ error: "Target Class does not exist or has been archived" });
  }
  const trimmedName = name.trim();
  const duplicate = divisions.find(
    (d) => !d.archived && d.classId === targetClass.id && d.name.toLowerCase() === trimmedName.toLowerCase()
  );
  if (duplicate) {
    return res.status(409).json({ error: `Division "${trimmedName}" already exists in ${targetClass.name}.` });
  }
  const newDiv = {
    id: `div-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
    classId: targetClass.id,
    name: trimmedName,
    roomNumber: (roomNumber || "").trim(),
    archived: false
  };
  divisions.push(newDiv);
  res.status(201).json({ message: `Division "${trimmedName}" added to ${targetClass.name} successfully!`, division: newDiv });
});
app.put("/api/admin/divisions/:id", requireAuth, requireRole("superadmin"), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const { id: id2 } = req.params;
      const { name: name2, roomNumber: roomNumber2, archived: archived2 } = req.body;
      const patch = {};
      if (name2 !== void 0) {
        const trimmed = String(name2).trim();
        if (!trimmed) return res.status(400).json({ error: "Division name cannot be empty" });
        patch.name = trimmed;
      }
      if (roomNumber2 !== void 0) patch.roomNumber = String(roomNumber2).trim();
      if (archived2 !== void 0) patch.archived = Boolean(archived2);
      const updated = await runtimeStorage.getRepositories().academicStructure.updateDivision(id2, patch);
      if (!updated) return res.status(404).json({ error: "Division not found" });
      return res.json({ message: "Division updated successfully", division: updated });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { id } = req.params;
  const { name, roomNumber, archived } = req.body;
  const div = divisions.find((d) => d.id === id);
  if (!div) return res.status(404).json({ error: "Division not found" });
  if (name !== void 0) {
    const trimmed = name.trim();
    if (!trimmed) return res.status(400).json({ error: "Division name cannot be empty" });
    const duplicate = divisions.find(
      (other) => other.id !== id && !other.archived && other.classId === div.classId && other.name.toLowerCase() === trimmed.toLowerCase()
    );
    if (duplicate) return res.status(409).json({ error: `Division "${trimmed}" already exists in this class.` });
    div.name = trimmed;
  }
  if (roomNumber !== void 0) div.roomNumber = roomNumber.trim();
  if (archived !== void 0) div.archived = Boolean(archived);
  res.json({ message: "Division updated successfully", division: div });
});
app.delete("/api/admin/divisions/:id", requireAuth, requireRole("superadmin"), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const { id: id2 } = req.params;
      const repos = runtimeStorage.getRepositories();
      const targetDiv2 = await repos.academicStructure.getDivisionById(id2);
      if (!targetDiv2) return res.status(404).json({ error: "Division not found" });
      const [studentsRes, subsRes] = await Promise.all([
        repos.userAuth.listUsers({ role: "student", divisionId: id2 }, { page: 1, limit: 1 }),
        repos.attemptsAndSubmissions.listSubmissions({}, { page: 1, limit: 1e3 })
      ]);
      const depSubs = subsRes.items.filter((s) => s.divisionId === id2);
      if (studentsRes.total > 0 || depSubs.length > 0) {
        const archivedDiv = await repos.academicStructure.updateDivision(id2, { archived: true });
        return res.json({
          message: `Division "${targetDiv2.name}" safely archived. Historical records are preserved.`,
          archived: true,
          division: archivedDiv
        });
      }
      await repos.academicStructure.deleteDivision(id2);
      return res.json({ message: `Division "${targetDiv2.name}" removed completely.`, deletedId: id2 });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { id } = req.params;
  const divIndex = divisions.findIndex((d) => d.id === id);
  if (divIndex === -1) return res.status(404).json({ error: "Division not found" });
  const targetDiv = divisions[divIndex];
  const dependentStudents = users.filter((u) => u.role === "student" && u.divisionId === id);
  const dependentSubmissions = submissions.filter((s) => s.divisionId === id);
  const hasHistoricalData = dependentStudents.length > 0 || dependentSubmissions.length > 0;
  if (hasHistoricalData) {
    targetDiv.archived = true;
    return res.json({
      message: `Division "${targetDiv.name}" safely archived. It contains ${dependentStudents.length} students and ${dependentSubmissions.length} submissions. Historical records are preserved.`,
      archived: true,
      division: targetDiv
    });
  }
  divisions.splice(divIndex, 1);
  res.json({ message: `Division "${targetDiv.name}" removed completely.`, deletedId: id });
});
app.post("/api/admin/subjects", requireAuth, requireRole("superadmin"), async (req, res) => {
  const { name, code, icon } = req.body;
  if (!name || typeof name !== "string" || !name.trim()) {
    return res.status(400).json({ error: "Subject name is required" });
  }
  if (!code || typeof code !== "string" || !code.trim()) {
    return res.status(400).json({ error: "Subject code is required" });
  }
  const trimmedName = name.trim();
  const trimmedCode = code.trim().toUpperCase();
  if (isPostgresMode()) {
    try {
      const created = await runtimeStorage.getRepositories().academicStructure.createSubject({
        id: `sub-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
        name: trimmedName,
        code: trimmedCode,
        icon: icon && typeof icon === "string" ? icon.trim() : "BookOpen"
      });
      return res.status(201).json({ message: `Subject "${trimmedName}" (${trimmedCode}) created successfully!`, subject: created });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const existingCode = subjects.find((s) => s.code.toUpperCase() === trimmedCode);
  if (existingCode) {
    return res.status(409).json({ error: `Subject code "${trimmedCode}" is already assigned to "${existingCode.name}".` });
  }
  const existingName = subjects.find((s) => s.name.toLowerCase() === trimmedName.toLowerCase());
  if (existingName) {
    return res.status(409).json({ error: `A subject named "${trimmedName}" already exists with code ${existingName.code}.` });
  }
  const newSub = {
    id: `sub-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
    name: trimmedName,
    code: trimmedCode,
    icon: icon && typeof icon === "string" ? icon.trim() : "BookOpen"
  };
  subjects.push(newSub);
  res.status(201).json({ message: `Subject "${trimmedName}" (${trimmedCode}) created successfully!`, subject: newSub });
});
app.delete("/api/admin/subjects/:id", requireAuth, requireRole("superadmin"), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const { id: id2 } = req.params;
      const repos = runtimeStorage.getRepositories();
      const targetSub2 = await repos.academicStructure.getSubjectById(id2);
      if (!targetSub2) return res.status(404).json({ error: "Subject not found" });
      const [examsRes, qbRes] = await Promise.all([
        repos.exams.listExams({ subjectId: id2 }, { page: 1, limit: 1 }),
        repos.questionBank.listQuestions({ subjectId: id2 }, { page: 1, limit: 1 })
      ]);
      if (examsRes.total > 0 || qbRes.total > 0) {
        return res.status(400).json({
          error: `Cannot delete Subject "${targetSub2.name}": It has active dependencies (${examsRes.total} exams, ${qbRes.total} questions).`
        });
      }
      await repos.academicStructure.deleteSubject(id2);
      return res.json({ message: `Subject "${targetSub2.name}" removed successfully.`, deletedId: id2 });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { id } = req.params;
  const subIndex = subjects.findIndex((s) => s.id === id);
  if (subIndex === -1) return res.status(404).json({ error: "Subject not found" });
  const targetSub = subjects[subIndex];
  const dependentExams = exams.filter((e) => e.subjectId === id || e.subject && e.subject.toLowerCase() === targetSub.name.toLowerCase());
  const dependentQuestions = questionBank.filter((q) => q.subjectId === id || q.subject && q.subject.toLowerCase() === targetSub.name.toLowerCase());
  const dependentTeachers = users.filter((u) => u.role === "teacher" && Array.isArray(u.assignedSubjects) && u.assignedSubjects.some((a) => a.subjectId === id));
  if (dependentExams.length > 0 || dependentQuestions.length > 0 || dependentTeachers.length > 0) {
    return res.status(400).json({
      error: `Cannot delete Subject "${targetSub.name}": It has active dependencies (${dependentExams.length} exams, ${dependentQuestions.length} questions, ${dependentTeachers.length} teacher assignments).`
    });
  }
  subjects.splice(subIndex, 1);
  classSubjects = classSubjects.filter((cs) => cs.subjectId !== id);
  res.json({ message: `Subject "${targetSub.name}" removed successfully.`, deletedId: id });
});
app.post("/api/admin/teachers/assign", requireAuth, requireRole("superadmin"), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const { teacherId: teacherId2, assignments: assignments2 } = req.body;
      if (!teacherId2) return res.status(400).json({ error: "Teacher ID is required" });
      const repos = runtimeStorage.getRepositories();
      const teacher2 = await repos.userAuth.findById(teacherId2);
      if (!teacher2 || teacher2.role !== "teacher") {
        return res.status(404).json({ error: "Teacher not found or is not a faculty member" });
      }
      if (!Array.isArray(assignments2)) {
        return res.status(400).json({ error: "Assignments must be provided as an array" });
      }
      const [pgClasses, pgDivisions, pgSubjects] = await Promise.all([
        repos.academicStructure.listClasses(false),
        repos.academicStructure.listDivisions(void 0, false),
        repos.academicStructure.listSubjects()
      ]);
      const validatedAssignments2 = [];
      const seenKeys2 = /* @__PURE__ */ new Set();
      for (const item of assignments2) {
        if (!item.classId || !item.divisionId || !item.subjectId) {
          return res.status(400).json({ error: "Each assignment requires a valid class, division, and subject" });
        }
        const c = pgClasses.find((cls) => cls.id === item.classId && !cls.archived);
        if (!c) return res.status(400).json({ error: `Invalid class specified in assignment (ID: ${item.classId})` });
        if (item.divisionId !== "all") {
          const d = pgDivisions.find((div) => div.id === item.divisionId && div.classId === item.classId && !div.archived);
          if (!d) return res.status(400).json({ error: `Division does not exist or does not belong to ${c.name}` });
        }
        const s = pgSubjects.find((subj) => subj.id === item.subjectId);
        if (!s) return res.status(400).json({ error: `Invalid subject specified in assignment (ID: ${item.subjectId})` });
        const key = `${item.classId}|${item.divisionId}|${item.subjectId}`;
        if (!seenKeys2.has(key)) {
          seenKeys2.add(key);
          validatedAssignments2.push({
            teacherId: teacherId2,
            classId: item.classId,
            divisionId: item.divisionId,
            subjectId: item.subjectId
          });
        }
      }
      await repos.userAuth.replaceTeacherAssignments(teacherId2, validatedAssignments2);
      const hydrated = await hydratePgUserForAuth(teacher2);
      return res.json({
        message: `Teacher assignments updated for ${teacher2.name} (${validatedAssignments2.length} active allocation(s)).`,
        teacher: hydrated,
        assignmentsCount: validatedAssignments2.length
      });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { teacherId, assignments } = req.body;
  if (!teacherId) return res.status(400).json({ error: "Teacher ID is required" });
  const teacher = users.find((u) => u.id === teacherId && u.role === "teacher");
  if (!teacher) return res.status(404).json({ error: "Teacher not found or is not a faculty member" });
  if (!Array.isArray(assignments)) {
    return res.status(400).json({ error: "Assignments must be provided as an array" });
  }
  const validatedAssignments = [];
  const seenKeys = /* @__PURE__ */ new Set();
  for (const item of assignments) {
    if (!item.classId || !item.divisionId || !item.subjectId) {
      return res.status(400).json({ error: "Each assignment requires a valid class, division, and subject" });
    }
    const c = classes.find((cls) => cls.id === item.classId && !cls.archived);
    if (!c) {
      return res.status(400).json({ error: `Invalid class specified in assignment (ID: ${item.classId})` });
    }
    const d = divisions.find((div) => div.id === item.divisionId && div.classId === item.classId && !div.archived);
    if (!d) {
      return res.status(400).json({ error: `Division does not exist or does not belong to ${c.name}` });
    }
    const s = subjects.find((subj) => subj.id === item.subjectId);
    if (!s) {
      return res.status(400).json({ error: `Invalid subject specified in assignment (ID: ${item.subjectId})` });
    }
    const key = `${item.classId}|${item.divisionId}|${item.subjectId}`;
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      validatedAssignments.push({
        classId: item.classId,
        divisionId: item.divisionId,
        subjectId: item.subjectId
      });
    }
  }
  teacher.assignedSubjects = validatedAssignments;
  await persistNotification({
    title: "Class & Subject Assignments Updated",
    message: `Admin updated your assigned classes and subjects (${validatedAssignments.length} active allocation(s)).`,
    category: "admin",
    targetRole: "teacher",
    targetUserId: teacher.id,
    linkTab: "exams",
    linkId: teacher.id,
    metadata: { userId: teacher.id, eventType: "faculty_assignment_changed", count: validatedAssignments.length },
    eventKey: `faculty_assign:${teacher.id}:${Date.now()}`
  });
  res.json({
    message: `Teacher assignments updated for ${teacher.name} (${validatedAssignments.length} active allocation(s)).`,
    teacher: publicUser(teacher),
    assignmentsCount: validatedAssignments.length
  });
});
app.get("/api/admin/stats", requireAuth, requireRole("superadmin"), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const repos = runtimeStorage.getRepositories();
      const [studentsRes, teachersRes, parentsRes, pgClasses, examsRes, subsRes] = await Promise.all([
        repos.userAuth.listUsers({ role: "student" }, { page: 1, limit: 1 }),
        repos.userAuth.listUsers({ role: "teacher" }, { page: 1, limit: 1 }),
        repos.userAuth.listUsers({ role: "parent" }, { page: 1, limit: 1 }),
        repos.academicStructure.listClasses(true),
        repos.exams.listExams({}, { page: 1, limit: 1e3 }),
        repos.attemptsAndSubmissions.listSubmissions({}, { page: 1, limit: 5e3 })
      ]);
      const now2 = /* @__PURE__ */ new Date();
      const activeExams2 = examsRes.items.filter((e) => e.status === "published" && new Date(e.endTime) > now2).length;
      const activeSubs2 = subsRes.items.filter((s) => !s.rescheduled && !s.deleted);
      const totalSubmissions2 = activeSubs2.length;
      const avgPassRate2 = totalSubmissions2 > 0 ? Math.round(activeSubs2.filter((s) => s.passed).length / totalSubmissions2 * 100) : 100;
      const flaggedCheatersCount2 = activeSubs2.filter((s) => s.cheatingFlagged).length;
      return res.json({
        totalStudents: studentsRes.total,
        totalTeachers: teachersRes.total,
        totalParents: parentsRes.total,
        totalClasses: pgClasses.length,
        totalExams: examsRes.total,
        activeExams: activeExams2,
        totalSubmissions: totalSubmissions2,
        avgPassRate: avgPassRate2,
        flaggedCheatersCount: flaggedCheatersCount2
      });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const totalStudents = users.filter((u) => u.role === "student").length;
  const totalTeachers = users.filter((u) => u.role === "teacher").length;
  const totalParents = users.filter((u) => u.role === "parent").length;
  const totalClasses = classes.length;
  const totalExams = exams.length;
  const activeExams = exams.filter((e) => e.status === "published" && new Date(e.endTime) > /* @__PURE__ */ new Date()).length;
  const activeSubs = getActiveSubmissions();
  const totalSubmissions = activeSubs.length;
  const avgPassRate = totalSubmissions > 0 ? Math.round(activeSubs.filter((s) => s.passed).length / totalSubmissions * 100) : 100;
  const flaggedCheatersCount = activeSubs.filter((s) => s.cheatingFlagged).length;
  res.json({
    totalStudents,
    totalTeachers,
    totalParents,
    totalClasses,
    totalExams,
    activeExams,
    totalSubmissions,
    avgPassRate,
    flaggedCheatersCount
  });
});
app.get("/api/teacher/exams", requireAuth, requireRole("teacher", "superadmin"), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const filters = {};
      if (req.user.role === "teacher") filters.teacherId = req.user.id;
      const page = Math.max(1, Number(req.query.page || 1) || 1);
      const limit = Math.min(200, Math.max(1, Number(req.query.limit || 50) || 50));
      const result = await runtimeStorage.getRepositories().exams.listExams(filters, { page, limit });
      const hydratedExams = await hydratePgExams(result.items);
      return res.json({
        exams: hydratedExams,
        pagination: { page: result.page, limit: result.limit, total: result.total, totalPages: result.totalPages },
        total: result.total
      });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  let list = exams;
  if (req.user.role === "teacher") {
    list = exams.filter((e) => e.teacherId === req.user.id);
  }
  const { items, pagination } = paginateArray(list, req);
  res.json({ exams: items, pagination, total: pagination.total });
});
app.post(["/api/teacher/exams", "/api/exams"], requireAuth, requireRole("teacher", "superadmin"), async (req, res) => {
  const {
    title,
    description,
    subjectId: rawSubjectId,
    classId: rawClassId,
    targetClassId,
    divisionId: rawDivId,
    targetDivisionId,
    status,
    startTime,
    endTime,
    durationMinutes,
    passingScore,
    questions,
    chapterNumber,
    chapterName,
    allowedAttempts,
    aiGenerated
  } = req.body;
  if (questions !== void 0 && !Array.isArray(questions)) {
    return res.status(400).json({ error: "questions must be an array." });
  }
  const resolvedClassId = rawClassId !== void 0 ? rawClassId : targetClassId;
  const resolvedDivisionId = rawDivId !== void 0 ? rawDivId : targetDivisionId;
  if (isPostgresMode()) {
    try {
      const examId = `exam-${Date.now()}-${crypto4.randomBytes(2).toString("hex")}`;
      const startIso = startTime || (/* @__PURE__ */ new Date()).toISOString();
      const dur = Number(durationMinutes ?? 30);
      const endIso = endTime || new Date(Date.now() + Math.max((Number.isFinite(dur) ? dur : 30) + 120, 120) * 60 * 1e3).toISOString();
      const rawDiv = resolvedDivisionId !== void 0 && resolvedDivisionId !== null ? String(resolvedDivisionId).trim() : "all";
      const isAll = !rawDiv || rawDiv.toLowerCase() === "all";
      const qList = Array.isArray(questions) ? questions.map((q, idx) => ({
        ...q,
        id: q.id || `eq-${Date.now()}-${idx}`,
        examId,
        position: q.position !== void 0 ? q.position : idx
      })) : [];
      const actor = req.user.role === "teacher" ? { id: req.user.id, role: "teacher" } : { id: req.user.id, role: "superadmin" };
      const created = await runtimeStorage.getRepositories().exams.createExamWithQuestions(
        {
          id: examId,
          title,
          description: description || "",
          subjectId: rawSubjectId,
          classId: resolvedClassId,
          divisionId: isAll ? null : rawDiv,
          isAllDivisions: isAll,
          teacherId: req.user.id,
          status: status || "draft",
          startTime: startIso,
          endTime: endIso,
          durationMinutes: dur,
          passingScore: passingScore !== void 0 ? Number(passingScore) : 40,
          totalMarks: 0,
          questions: qList,
          createdAt: (/* @__PURE__ */ new Date()).toISOString()
        },
        void 0,
        actor
      );
      await ensurePhase8Schema();
      await pool.query(
        `UPDATE exams
         SET chapter_number = $1, chapter_name = $2, allowed_attempts = $3, ai_generated = $4
         WHERE id = $5`,
        [
          chapterNumber ? String(chapterNumber).trim() : null,
          chapterName ? String(chapterName).trim() : null,
          Math.max(1, Number(allowedAttempts ?? 1) || 1),
          Boolean(aiGenerated),
          examId
        ]
      ).catch(() => void 0);
      examChapterMetaStore[examId] = {
        chapterNumber: chapterNumber ? String(chapterNumber).trim() : void 0,
        chapterName: chapterName ? String(chapterName).trim() : void 0,
        allowedAttempts: Math.max(1, Number(allowedAttempts ?? 1) || 1),
        aiGenerated: Boolean(aiGenerated)
      };
      await recordPlatformAudit({
        actorId: req.user?.id,
        actorRole: req.user?.role,
        action: (status || "draft") === "published" ? "exam_published" : "exam_created_draft",
        targetType: "exam",
        targetId: examId,
        details: { title, chapterNumber: chapterNumber || null, chapterName: chapterName || null, status: status || "draft" }
      });
      if ((created?.status || status) === "published") {
        await notifyExamLifecycleEvent(created, "published");
      }
      return res.status(201).json({
        message: "Exam created successfully",
        exam: {
          ...created,
          ...examChapterMetaStore[examId]
        }
      });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const validated = validateAndNormalizeExamConfig({
    title,
    classId: resolvedClassId,
    divisionId: resolvedDivisionId,
    subjectId: rawSubjectId,
    startTime,
    endTime,
    durationMinutes,
    passingScore,
    status,
    user: req.user,
    defaultDuration: 30
  });
  if (!("ok" in validated)) {
    return res.status(validated.errorStatus).json({ error: validated.error });
  }
  const normalizedQ = normalizeAndValidateExamQuestionsList(questions || [], 10);
  if (!("ok" in normalizedQ && normalizedQ.ok)) {
    return res.status(400).json({ error: normalizedQ.error });
  }
  const questionList = normalizedQ.questions;
  const totalMarks = computeQuestionsTotalMarks(questionList, 10);
  const newExam = {
    id: `exam-${Date.now()}-${crypto4.randomBytes(2).toString("hex")}`,
    title: validated.examTitle,
    description: description || "",
    subjectId: validated.subjectId,
    subjectName: validated.subj.name || "General Subject",
    classId: validated.classId,
    targetClassId: validated.classId,
    className: validated.cls.name || "Standard 10",
    divisionId: validated.divisionId,
    targetDivisionId: validated.divisionId,
    divisionName: validated.div?.name || (validated.divisionId === "all" ? "All Divisions" : "Division A"),
    teacherId: req.user.id,
    teacherName: req.user.name,
    status: validated.status,
    startTime: validated.startTime,
    endTime: validated.endTime,
    durationMinutes: validated.durationMinutes,
    passingScore: validated.passingScore,
    totalMarks,
    questionCount: questionList.length,
    questions: questionList,
    createdAt: (/* @__PURE__ */ new Date()).toISOString()
  };
  exams.unshift(newExam);
  if (newExam.status === "published") {
    await notifyExamLifecycleEvent(newExam, "published");
  }
  saveStateToDisk();
  res.status(201).json({ message: "Exam created successfully", exam: newExam });
});
app.put("/api/teacher/exams/:id", requireAuth, requireRole("teacher", "superadmin"), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const { id: id2 } = req.params;
      const repos = runtimeStorage.getRepositories();
      const current2 = await repos.exams.findById(id2);
      if (!current2) return res.status(404).json({ error: "Exam not found" });
      if (req.user.role === "teacher" && current2.teacherId !== req.user.id) {
        return res.status(403).json({ error: "You can only modify exams authored by you." });
      }
      if (req.body.id !== void 0 && req.body.id !== current2.id || req.user.role === "teacher" && req.body.teacherId !== void 0 && req.body.teacherId !== current2.teacherId) {
        return res.status(403).json({ error: "Exam identifier and authorship fields cannot be reassigned." });
      }
      if (req.body.questions !== void 0 && !Array.isArray(req.body.questions)) {
        return res.status(400).json({ error: "questions must be an array." });
      }
      const nextClassId2 = req.body.classId !== void 0 ? req.body.classId : req.body.targetClassId !== void 0 ? req.body.targetClassId : current2.classId;
      const nextDivId = req.body.divisionId !== void 0 ? req.body.divisionId : req.body.targetDivisionId !== void 0 ? req.body.targetDivisionId : current2.isAllDivisions ? "all" : current2.divisionId || "all";
      const nextSubjectId2 = req.body.subjectId !== void 0 ? req.body.subjectId : current2.subjectId;
      const nextTitle2 = req.body.title !== void 0 ? String(req.body.title).trim() : current2.title;
      const nextStatus2 = req.body.status !== void 0 ? req.body.status : current2.status;
      const nextStart2 = req.body.startTime !== void 0 ? req.body.startTime : current2.startTime;
      const nextEnd2 = req.body.endTime !== void 0 ? req.body.endTime : current2.endTime;
      const nextDuration2 = Number(req.body.durationMinutes !== void 0 ? req.body.durationMinutes : current2.durationMinutes) || 30;
      const nextPassing2 = Number(req.body.passingScore !== void 0 ? req.body.passingScore : current2.passingScore);
      if (!nextTitle2) return res.status(400).json({ error: "Exam title is required." });
      if (new Date(nextEnd2) <= new Date(nextStart2)) {
        return res.status(400).json({ error: "End time must be after start time." });
      }
      if (req.user.role === "teacher" && !canTeacherAccessClass(req.user, nextClassId2)) {
        return res.status(403).json({ error: "You are not authorized to assign exams to this class." });
      }
      const normalizedQ2 = Array.isArray(req.body.questions) ? normalizeAndValidateExamQuestionsList(req.body.questions, 10) : { ok: true, questions: current2.questions };
      if (!("ok" in normalizedQ2 && normalizedQ2.ok)) {
        return res.status(400).json({ error: normalizedQ2.error });
      }
      const totalMarks2 = computeQuestionsTotalMarks(normalizedQ2.questions, 10);
      const updated = await repos.exams.updateExamWithQuestions(
        id2,
        {
          ...current2,
          title: nextTitle2,
          description: req.body.description !== void 0 ? String(req.body.description) : current2.description,
          classId: nextClassId2,
          divisionId: nextDivId === "all" ? null : nextDivId,
          isAllDivisions: nextDivId === "all",
          subjectId: nextSubjectId2,
          status: nextStatus2,
          startTime: new Date(nextStart2).toISOString(),
          endTime: new Date(nextEnd2).toISOString(),
          durationMinutes: nextDuration2,
          passingScore: Number.isFinite(nextPassing2) ? nextPassing2 : 40,
          totalMarks: totalMarks2,
          questions: normalizedQ2.questions
        },
        Array.isArray(req.body.questions),
        void 0,
        { id: req.user.id, role: req.user.role }
      );
      if (updated) {
        const wasPublished2 = current2.status === "published";
        const isNowPublished2 = updated.status === "published";
        const scheduleChanged2 = current2.startTime !== updated.startTime || current2.endTime !== updated.endTime || Number(current2.durationMinutes) !== Number(updated.durationMinutes);
        if (updated.status === "cancelled" && current2.status !== "cancelled") {
          await notifyExamLifecycleEvent(updated, "cancelled");
        } else if (!wasPublished2 && isNowPublished2) {
          await notifyExamLifecycleEvent(updated, "published");
        } else if (isNowPublished2 && scheduleChanged2) {
          await notifyExamLifecycleEvent(updated, "schedule_changed");
        }
      }
      return res.json({ message: "Exam updated successfully", exam: updated });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { id } = req.params;
  const index = exams.findIndex((e) => e.id === id);
  if (index === -1) return res.status(404).json({ error: "Exam not found" });
  const current = exams[index];
  if (req.user.role === "teacher" && current.teacherId !== req.user.id) {
    return res.status(403).json({ error: "You can only modify exams authored by you." });
  }
  if (req.body.id !== void 0 && req.body.id !== current.id || req.user.role === "teacher" && req.body.teacherId !== void 0 && req.body.teacherId !== current.teacherId) {
    return res.status(403).json({ error: "Exam identifier and authorship fields cannot be reassigned." });
  }
  if (req.body.questions !== void 0 && !Array.isArray(req.body.questions)) {
    return res.status(400).json({ error: "questions must be an array." });
  }
  const nextClassId = req.body.classId !== void 0 ? req.body.classId : req.body.targetClassId !== void 0 ? req.body.targetClassId : current.classId || current.targetClassId;
  const nextDivisionId = req.body.divisionId !== void 0 ? req.body.divisionId : req.body.targetDivisionId !== void 0 ? req.body.targetDivisionId : current.divisionId || current.targetDivisionId || "all";
  const nextSubjectId = req.body.subjectId !== void 0 ? req.body.subjectId : current.subjectId;
  const nextTitle = req.body.title !== void 0 ? req.body.title : current.title;
  const nextStatus = req.body.status !== void 0 ? req.body.status : current.status;
  const nextStart = req.body.startTime !== void 0 ? req.body.startTime : current.startTime;
  const nextEnd = req.body.endTime !== void 0 ? req.body.endTime : current.endTime;
  const nextDuration = req.body.durationMinutes !== void 0 ? req.body.durationMinutes : current.durationMinutes;
  const nextPassing = req.body.passingScore !== void 0 ? req.body.passingScore : current.passingScore;
  const validated = validateAndNormalizeExamConfig({
    title: nextTitle,
    classId: nextClassId,
    divisionId: nextDivisionId,
    subjectId: nextSubjectId,
    startTime: nextStart,
    endTime: nextEnd,
    durationMinutes: nextDuration,
    passingScore: nextPassing,
    status: nextStatus,
    user: req.user,
    defaultDuration: 30
  });
  if (!("ok" in validated)) {
    return res.status(validated.errorStatus).json({ error: validated.error });
  }
  const normalizedQ = Array.isArray(req.body.questions) ? normalizeAndValidateExamQuestionsList(req.body.questions, 10) : { ok: true, questions: Array.isArray(current.questions) ? current.questions.map((q) => ({ ...q, points: getQuestionPoints(q, 10), marks: getQuestionPoints(q, 10) })) : [] };
  if (!("ok" in normalizedQ && normalizedQ.ok)) {
    return res.status(400).json({ error: normalizedQ.error });
  }
  const updatedQuestions = normalizedQ.questions;
  const totalMarks = computeQuestionsTotalMarks(updatedQuestions, 10);
  const updatedExam = {
    ...current,
    title: validated.examTitle,
    ...req.body.description !== void 0 && { description: String(req.body.description) },
    subjectId: validated.subjectId,
    subjectName: validated.subj.name || current.subjectName,
    classId: validated.classId,
    targetClassId: validated.classId,
    className: validated.cls.name || current.className,
    divisionId: validated.divisionId,
    targetDivisionId: validated.divisionId,
    divisionName: validated.div?.name || (validated.divisionId === "all" ? "All Divisions" : current.divisionName),
    status: validated.status,
    startTime: validated.startTime,
    endTime: validated.endTime,
    durationMinutes: validated.durationMinutes,
    passingScore: validated.passingScore,
    questions: updatedQuestions,
    questionCount: updatedQuestions.length,
    totalMarks,
    // Protected fields are immutable
    id: current.id,
    teacherId: current.teacherId,
    teacherName: current.teacherName,
    createdAt: current.createdAt
  };
  exams[index] = updatedExam;
  const wasPublished = current.status === "published";
  const isNowPublished = updatedExam.status === "published";
  const scheduleChanged = current.startTime !== updatedExam.startTime || current.endTime !== updatedExam.endTime || Number(current.durationMinutes) !== Number(updatedExam.durationMinutes);
  if (updatedExam.status === "cancelled" && current.status !== "cancelled") {
    await notifyExamLifecycleEvent(updatedExam, "cancelled");
  } else if (!wasPublished && isNowPublished) {
    await notifyExamLifecycleEvent(updatedExam, "published");
  } else if (isNowPublished && scheduleChanged) {
    await notifyExamLifecycleEvent(updatedExam, "schedule_changed");
  }
  saveStateToDisk();
  res.json({ message: "Exam updated successfully", exam: updatedExam });
});
app.delete("/api/teacher/exams/:id", requireAuth, requireRole("teacher", "superadmin"), async (req, res) => {
  const { id } = req.params;
  if (isPostgresMode()) {
    try {
      const actor = req.user.role === "teacher" ? { id: req.user.id, role: "teacher" } : { id: req.user.id, role: "superadmin" };
      const existingExam = await runtimeStorage.getRepositories().exams.findById(id).catch(() => null);
      const deleted = await runtimeStorage.getRepositories().exams.deleteExam(id, void 0, actor);
      if (!deleted) return res.status(404).json({ error: "Exam not found" });
      if (existingExam && existingExam.status === "published") {
        await notifyExamLifecycleEvent(existingExam, "deleted");
      }
      return res.json({ message: "Exam, active attempts/submissions, and linked storage assets cleaned up" });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const exam = exams.find((e) => e.id === id);
  if (!exam) return res.status(404).json({ error: "Exam not found" });
  const examClassId = exam.classId || exam.targetClassId || "";
  if (req.user.role === "teacher") {
    if (exam.teacherId !== req.user.id || !canTeacherAccessClass(req.user, examClassId)) {
      return res.status(403).json({ error: "You can only delete exams authored by you within your assigned classes." });
    }
  }
  const nowIso = (/* @__PURE__ */ new Date()).toISOString();
  const relatedSubmissions = submissions.filter((s) => s.examId === id);
  relatedSubmissions.forEach((subm) => {
    reverseSubmissionBonusPointsOnce(subm);
    if (!subm.deletedAuditRecorded) {
      subm.deletedAuditRecorded = true;
      submissionAudits.unshift({
        ...subm,
        deleted: true,
        deletedAt: nowIso,
        deletedBy: req.user.id,
        archivedReason: "exam_deleted",
        bonusPointsReversed: true
      });
    }
  });
  submissions = submissions.filter((s) => s.examId !== id);
  examAttempts = examAttempts.filter((a) => a.examId !== id);
  cheatingAudits.forEach((c) => {
    if (c && c.examId === id && !c.superseded) {
      c.superseded = true;
      c.examDeleted = true;
      c.supersededAt = nowIso;
    }
  });
  if (exam.questions && Array.isArray(exam.questions)) {
    exam.questions.forEach((q) => {
      if (q.imageUrl) {
        deleteStorageFileIfLocal(q.imageUrl);
      }
    });
  }
  if (exam.status === "published") {
    notifyExamLifecycleEvent(exam, "deleted");
  }
  exams = exams.filter((e) => e.id !== id);
  saveStateToDisk();
  res.json({ message: "Exam, active attempts/submissions, and linked storage assets cleaned up" });
});
app.post("/api/teacher/exams/:id/publish", requireAuth, requireRole("teacher", "superadmin"), async (req, res) => {
  const { id } = req.params;
  if (isPostgresMode()) {
    try {
      const actor = req.user.role === "teacher" ? { id: req.user.id, role: "teacher" } : { id: req.user.id, role: "superadmin" };
      const prevExam = await runtimeStorage.getRepositories().exams.findById(id).catch(() => null);
      const updated = await runtimeStorage.getRepositories().exams.updateExamStatus(id, "published", void 0, actor);
      if (!updated) return res.status(404).json({ error: "Exam not found" });
      if (!prevExam || prevExam.status !== "published") {
        await notifyExamLifecycleEvent(updated, "published");
      }
      return res.json({ message: "Exam published to students", exam: updated });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const exam = exams.find((e) => e.id === id);
  if (!exam) return res.status(404).json({ error: "Exam not found" });
  if (req.user.role === "teacher" && exam.teacherId !== req.user.id) {
    return res.status(403).json({ error: "You can only publish exams authored by you." });
  }
  const wasAlreadyPublished = exam.status === "published";
  exam.status = "published";
  if (!wasAlreadyPublished) {
    notifyExamLifecycleEvent(exam, "published");
  }
  saveStateToDisk();
  res.json({ message: "Exam published to students", exam });
});
app.get("/api/teacher/question-bank", requireAuth, requireRole("teacher", "superadmin"), async (req, res) => {
  const { classId, chapterName, subjectId, type } = req.query;
  if (isPostgresMode()) {
    try {
      if (classId && req.user.role === "teacher" && !canTeacherAccessClass(req.user, String(classId))) {
        return res.status(403).json({ error: "You are not authorized to access questions for this class." });
      }
      const result = await runtimeStorage.getRepositories().questionBank.listQuestions(
        {
          classId: classId ? String(classId) : void 0,
          chapterName: chapterName ? String(chapterName) : void 0,
          subjectId: subjectId ? String(subjectId) : void 0,
          teacherId: req.user.role === "teacher" ? req.user.id : void 0,
          type: type ? String(type) : void 0
        },
        {
          page: Math.max(1, Number(req.query.page || 1) || 1),
          limit: Math.min(200, Math.max(1, Number(req.query.limit || 50) || 50))
        }
      );
      return res.json({
        questions: result.items,
        pagination: { page: result.page, limit: result.limit, total: result.total, totalPages: result.totalPages },
        total: result.total
      });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  let list = questionBank;
  if (req.user.role === "teacher") {
    list = list.filter((q) => canTeacherAccessClass(req.user, q.classId) && (!q.teacherId || q.teacherId === req.user.id));
  }
  if (classId) {
    if (req.user.role === "teacher" && !canTeacherAccessClass(req.user, String(classId))) {
      return res.status(403).json({ error: "You are not authorized to access questions for this class." });
    }
    list = list.filter((q) => q.classId === classId);
  }
  if (chapterName) {
    list = list.filter((q) => q.chapterName === chapterName);
  }
  if (subjectId) {
    list = list.filter((q) => q.subjectId === subjectId);
  }
  const { items, pagination } = paginateArray(list, req);
  res.json({ questions: items, pagination, total: pagination.total });
});
app.post("/api/teacher/question-bank", requireAuth, requireRole("teacher", "superadmin"), async (req, res) => {
  const { text, type, options, correctAnswer, explanation, points, marks, tolerance, imageUrl, subjectId, classId, chapterName } = req.body;
  const targetClassId = (classId || "cls-10").toString().trim();
  const teacherDefaultSubject = req.user.role === "teacher" && Array.isArray(req.user.assignedSubjects) ? req.user.assignedSubjects.find((as) => as.classId === targetClassId)?.subjectId : void 0;
  const targetSubjectId = (subjectId || teacherDefaultSubject || "sub-phy").toString().trim();
  if (isPostgresMode()) {
    try {
      const actor = req.user.role === "teacher" ? { id: req.user.id, role: "teacher" } : { id: req.user.id, role: "superadmin" };
      const created = await runtimeStorage.getRepositories().questionBank.createQuestion(
        {
          id: `qb-${Date.now()}-${crypto4.randomBytes(3).toString("hex")}`,
          text,
          type,
          options,
          correctAnswer,
          explanation,
          points: points !== void 0 ? points : marks,
          tolerance,
          imageUrl,
          subjectId: targetSubjectId,
          classId: targetClassId,
          chapterName: typeof chapterName === "string" && chapterName.trim() ? chapterName.trim() : "General Chapter",
          difficulty: "medium",
          teacherId: req.user.id,
          createdAt: (/* @__PURE__ */ new Date()).toISOString()
        },
        void 0,
        actor
      );
      return res.status(201).json({ message: "Question saved to centralized bank", question: created });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const cls = classes.find((c) => c.id === targetClassId && !c.archived);
  if (!cls) {
    return res.status(400).json({ error: `Invalid or nonexistent class "${targetClassId}".` });
  }
  const subj = subjects.find((s) => s.id === targetSubjectId);
  if (!subj) {
    return res.status(400).json({ error: `Invalid or nonexistent subject "${targetSubjectId}".` });
  }
  const classSubjMappings = (classSubjects || []).filter((cs) => cs.classId === targetClassId);
  if (classSubjMappings.length > 0 && !classSubjMappings.some((cs) => cs.subjectId === targetSubjectId)) {
    return res.status(400).json({ error: `Subject "${targetSubjectId}" is not offered for class "${cls.name}".` });
  }
  if (req.user.role === "teacher") {
    if (!canTeacherAccessClass(req.user, targetClassId)) {
      return res.status(403).json({ error: "You are only authorized to create questions for classes assigned to your faculty profile." });
    }
    if (!canTeacherAccessSubject(req.user, targetClassId, targetSubjectId)) {
      return res.status(403).json({ error: "You are not authorized to create questions for subjects outside your faculty profile." });
    }
  }
  const normalizedRes = validateAndNormalizeQuestionInput(
    { text, type, options, correctAnswer, explanation, points, marks, tolerance, imageUrl },
    { defaultPoints: 10 }
  );
  if ("error" in normalizedRes) {
    return res.status(400).json({ error: normalizedRes.error });
  }
  const newQ = {
    ...normalizedRes.question,
    id: `qb-${Date.now()}-${crypto4.randomBytes(3).toString("hex")}`,
    subjectId: targetSubjectId,
    classId: targetClassId,
    chapterName: typeof chapterName === "string" && chapterName.trim() ? chapterName.trim() : "General Chapter",
    teacherId: req.user.id,
    inQuestionBank: true,
    createdAt: (/* @__PURE__ */ new Date()).toISOString()
  };
  questionBank.unshift(newQ);
  saveStateToDisk();
  res.status(201).json({ message: "Question saved to centralized bank", question: newQ });
});
app.put("/api/teacher/question-bank/:id", requireAuth, requireRole("teacher", "superadmin"), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const { id: id2 } = req.params;
      const repos = runtimeStorage.getRepositories();
      const current2 = await repos.questionBank.findById(id2);
      if (!current2) {
        return res.status(404).json({ error: "Question not found in repository" });
      }
      if (req.body.id !== void 0 && req.body.id !== current2.id || req.body.teacherId !== void 0 && req.body.teacherId !== current2.teacherId) {
        return res.status(403).json({ error: "Question identifier and authorship fields cannot be reassigned." });
      }
      if (req.user.role === "teacher") {
        if (!canTeacherAccessClass(req.user, current2.classId) || current2.teacherId && current2.teacherId !== req.user.id) {
          return res.status(403).json({ error: "Unauthorized: you can only edit your own questions within your assigned classes." });
        }
      }
      const nextClassId2 = req.body.classId !== void 0 ? String(req.body.classId).trim() : current2.classId;
      const nextSubjectId2 = req.body.subjectId !== void 0 ? String(req.body.subjectId).trim() : current2.subjectId;
      if (req.user.role === "teacher") {
        if (!canTeacherAccessClass(req.user, nextClassId2) || !canTeacherAccessSubject(req.user, nextClassId2, nextSubjectId2)) {
          return res.status(403).json({ error: "You are not authorized to assign questions to classes or subjects outside your faculty profile." });
        }
      }
      const candidateInput2 = {
        text: req.body.text !== void 0 ? req.body.text : current2.text,
        type: req.body.type !== void 0 ? req.body.type : current2.type,
        options: req.body.options !== void 0 ? req.body.options : current2.options,
        correctAnswer: req.body.correctAnswer !== void 0 ? req.body.correctAnswer : current2.correctAnswer,
        explanation: req.body.explanation !== void 0 ? req.body.explanation : current2.explanation,
        points: req.body.points !== void 0 ? req.body.points : req.body.marks !== void 0 ? req.body.marks : current2.points,
        marks: req.body.marks !== void 0 ? req.body.marks : current2.points,
        tolerance: req.body.tolerance !== void 0 ? req.body.tolerance : current2.tolerance,
        imageUrl: req.body.imageUrl !== void 0 ? req.body.imageUrl : current2.imageUrl
      };
      const normalizedRes2 = validateAndNormalizeQuestionInput(candidateInput2, { defaultPoints: 10 });
      if ("error" in normalizedRes2) {
        return res.status(400).json({ error: normalizedRes2.error });
      }
      const nextChapterName2 = req.body.chapterName !== void 0 ? typeof req.body.chapterName === "string" && req.body.chapterName.trim() ? req.body.chapterName.trim() : "General Chapter" : current2.chapterName;
      const updated = await repos.questionBank.updateQuestion(
        id2,
        {
          ...normalizedRes2.question,
          classId: nextClassId2,
          subjectId: nextSubjectId2,
          chapterName: nextChapterName2
        },
        void 0,
        { id: req.user.id, role: req.user.role }
      );
      return res.json({ message: "Question updated in centralized repository", question: updated });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { id } = req.params;
  const idx = questionBank.findIndex((q) => q.id === id);
  if (idx === -1) {
    return res.status(404).json({ error: "Question not found in repository" });
  }
  const current = questionBank[idx];
  if (req.body.id !== void 0 && req.body.id !== current.id || req.body.teacherId !== void 0 && req.body.teacherId !== current.teacherId) {
    return res.status(403).json({ error: "Question identifier and authorship fields cannot be reassigned." });
  }
  if (req.user.role === "teacher") {
    if (!canTeacherAccessClass(req.user, current.classId) || current.teacherId && current.teacherId !== req.user.id) {
      return res.status(403).json({ error: "Unauthorized: you can only edit your own questions within your assigned classes." });
    }
  }
  const nextClassId = req.body.classId !== void 0 ? String(req.body.classId).trim() : String(current.classId || "").trim();
  const nextSubjectId = req.body.subjectId !== void 0 ? String(req.body.subjectId).trim() : String(current.subjectId || "").trim();
  const cls = classes.find((c) => c.id === nextClassId && !c.archived);
  if (!cls) {
    return res.status(400).json({ error: `Invalid or nonexistent class "${nextClassId}".` });
  }
  const subj = subjects.find((s) => s.id === nextSubjectId);
  if (!subj) {
    return res.status(400).json({ error: `Invalid or nonexistent subject "${nextSubjectId}".` });
  }
  const classSubjMappings = (classSubjects || []).filter((cs) => cs.classId === nextClassId);
  if (classSubjMappings.length > 0 && !classSubjMappings.some((cs) => cs.subjectId === nextSubjectId)) {
    return res.status(400).json({ error: `Subject "${nextSubjectId}" is not offered for class "${cls.name}".` });
  }
  if (req.user.role === "teacher") {
    if (!canTeacherAccessClass(req.user, nextClassId) || !canTeacherAccessSubject(req.user, nextClassId, nextSubjectId)) {
      return res.status(403).json({ error: "You are not authorized to assign questions to classes or subjects outside your faculty profile." });
    }
  }
  const candidateInput = {
    text: req.body.text !== void 0 ? req.body.text : current.text,
    type: req.body.type !== void 0 ? req.body.type : current.type,
    options: req.body.options !== void 0 ? req.body.options : current.options,
    correctAnswer: req.body.correctAnswer !== void 0 ? req.body.correctAnswer : current.correctAnswer,
    explanation: req.body.explanation !== void 0 ? req.body.explanation : current.explanation,
    points: req.body.points !== void 0 ? req.body.points : req.body.marks !== void 0 ? req.body.marks : current.points,
    marks: req.body.marks !== void 0 ? req.body.marks : current.marks,
    tolerance: req.body.tolerance !== void 0 ? req.body.tolerance : current.tolerance,
    imageUrl: req.body.imageUrl !== void 0 ? req.body.imageUrl : current.imageUrl
  };
  const normalizedRes = validateAndNormalizeQuestionInput(candidateInput, { defaultPoints: 10 });
  if ("error" in normalizedRes) {
    return res.status(400).json({ error: normalizedRes.error });
  }
  const nextChapterName = req.body.chapterName !== void 0 ? typeof req.body.chapterName === "string" && req.body.chapterName.trim() ? req.body.chapterName.trim() : "General Chapter" : current.chapterName;
  const updatedQuestion = {
    ...current,
    ...normalizedRes.question,
    classId: nextClassId,
    subjectId: nextSubjectId,
    chapterName: nextChapterName,
    id: current.id,
    teacherId: current.teacherId,
    inQuestionBank: true,
    updatedAt: (/* @__PURE__ */ new Date()).toISOString()
  };
  questionBank[idx] = updatedQuestion;
  saveStateToDisk();
  res.json({ message: "Question updated in centralized repository", question: updatedQuestion });
});
app.post("/api/teacher/bulk-questions", requireAuth, requireRole("teacher", "superadmin"), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const { questions: questions2, autoScheduleExam: autoScheduleExam2, examDetails: examDetails2 } = req.body;
      if (!Array.isArray(questions2) || questions2.length === 0) {
        return res.status(400).json({ error: "Questions array is required and must not be empty" });
      }
      const teacher2 = req.user;
      const repos = runtimeStorage.getRepositories();
      const pgClasses = await repos.academicStructure.listClasses(false);
      const normalizedBulkQuestions2 = [];
      for (let i = 0; i < questions2.length; i++) {
        const q = questions2[i];
        if (!q || typeof q !== "object") {
          return res.status(400).json({ error: `Invalid question entry at index ${i}.` });
        }
        const qClassId = (q.classId || examDetails2?.classId || "").toString().trim() || "cls-10";
        const qSubjectId = (q.subjectId || examDetails2?.subjectId || "").toString().trim();
        const qCls = pgClasses.find((c) => c.id === qClassId && !c.archived);
        if (!qCls) return res.status(400).json({ error: `Invalid classId "${qClassId}" at row ${i + 1}.` });
        if (teacher2.role === "teacher") {
          if (!canTeacherAccessClass(teacher2, qClassId)) {
            return res.status(403).json({ error: `You are not authorized to upload questions for class "${qClassId}" (row ${i + 1}).` });
          }
          if (qSubjectId && !canTeacherAccessSubject(teacher2, qClassId, qSubjectId)) {
            return res.status(403).json({ error: `You are not authorized to upload questions for subject "${qSubjectId}" (row ${i + 1}).` });
          }
        }
        const validatedQ = validateAndNormalizeQuestionInput(q, { defaultPoints: 1 });
        if ("error" in validatedQ) {
          return res.status(400).json({ error: `Row ${i + 1}: ${validatedQ.error}` });
        }
        normalizedBulkQuestions2.push({
          ...validatedQ.question,
          id: `qb-${Date.now()}-${i}-${crypto4.randomBytes(3).toString("hex")}`,
          subjectId: qSubjectId || "sub-phy",
          classId: qClassId,
          chapterName: q.chapterName || "Uploaded Chapter",
          teacherId: teacher2.id,
          createdAt: (/* @__PURE__ */ new Date()).toISOString()
        });
      }
      const txResult = await runtimeStorage.withTransaction(async (tx) => {
        const addedQuestions2 = await repos.questionBank.createQuestionsBulk(
          normalizedBulkQuestions2,
          tx,
          { id: teacher2.id, role: teacher2.role }
        );
        let newExam = null;
        if (autoScheduleExam2) {
          if (!examDetails2 || typeof examDetails2 !== "object") {
            throw new AppDatabaseError({ code: "VALIDATION_ERROR", httpStatus: 400, message: "examDetails is required when autoScheduleExam is enabled." });
          }
          const divId = examDetails2.divisionId && examDetails2.divisionId !== "all" ? String(examDetails2.divisionId) : null;
          const totalMarks = computeQuestionsTotalMarks(addedQuestions2, 1);
          newExam = await repos.exams.createExamWithQuestions(
            {
              id: `exm-${Date.now()}-${crypto4.randomBytes(2).toString("hex")}`,
              title: String(examDetails2.title || "Bulk Imported Exam").trim(),
              description: String(examDetails2.description || ""),
              subjectId: String(examDetails2.subjectId || addedQuestions2[0].subjectId),
              classId: String(examDetails2.classId || addedQuestions2[0].classId),
              divisionId: divId,
              isAllDivisions: !divId,
              teacherId: teacher2.id,
              status: examDetails2.publishNow === false ? "draft" : "published",
              startTime: new Date(examDetails2.startTime || Date.now()).toISOString(),
              endTime: new Date(examDetails2.endTime || Date.now() + 60 * 6e4).toISOString(),
              durationMinutes: Number(examDetails2.durationMinutes) || 45,
              passingScore: Number(examDetails2.passingScore) || 40,
              totalMarks,
              questions: addedQuestions2.map((q, idx) => ({ ...q, position: idx })),
              createdAt: (/* @__PURE__ */ new Date()).toISOString()
            },
            tx,
            { id: teacher2.id, role: teacher2.role }
          );
        }
        return { addedQuestions: addedQuestions2, newExam };
      });
      return res.status(201).json({
        message: txResult.newExam ? `Uploaded ${txResult.addedQuestions.length} questions and scheduled exam "${txResult.newExam.title}"` : `Successfully added ${txResult.addedQuestions.length} questions to repository`,
        addedCount: txResult.addedQuestions.length,
        questions: txResult.addedQuestions,
        exam: txResult.newExam
      });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { questions, autoScheduleExam, examDetails } = req.body;
  if (!Array.isArray(questions) || questions.length === 0) {
    return res.status(400).json({ error: "Questions array is required and must not be empty" });
  }
  const teacher = req.user;
  let validatedExamConfig = null;
  if (autoScheduleExam) {
    if (!examDetails || typeof examDetails !== "object") {
      return res.status(400).json({ error: "examDetails is required when autoScheduleExam is enabled." });
    }
    validatedExamConfig = validateAndNormalizeExamConfig({
      title: examDetails.title,
      classId: examDetails.classId,
      divisionId: examDetails.divisionId,
      subjectId: examDetails.subjectId,
      startTime: examDetails.startTime,
      endTime: examDetails.endTime,
      durationMinutes: examDetails.durationMinutes,
      passingScore: examDetails.passingScore,
      status: examDetails.publishNow === false ? "draft" : "published",
      user: teacher,
      defaultDuration: 45
    });
    if (!("ok" in validatedExamConfig)) {
      return res.status(validatedExamConfig.errorStatus).json({ error: validatedExamConfig.error });
    }
  }
  const normalizedBulkQuestions = [];
  for (let i = 0; i < questions.length; i++) {
    const q = questions[i];
    if (!q || typeof q !== "object") {
      return res.status(400).json({ error: `Invalid question entry at index ${i}.` });
    }
    const qClassId = (q.classId || examDetails?.classId || "").toString().trim() || "cls-10";
    const qSubjectId = (q.subjectId || examDetails?.subjectId || "").toString().trim();
    const qCls = classes.find((c) => c.id === qClassId && !c.archived);
    if (!qCls) {
      return res.status(400).json({ error: `Invalid classId "${qClassId}" at row ${i + 1}.` });
    }
    if (teacher.role === "teacher") {
      if (!canTeacherAccessClass(teacher, qClassId)) {
        return res.status(403).json({ error: `You are not authorized to upload questions for class "${qClassId}" (row ${i + 1}).` });
      }
      if (qSubjectId && !canTeacherAccessSubject(teacher, qClassId, qSubjectId)) {
        return res.status(403).json({ error: `You are not authorized to upload questions for subject "${qSubjectId}" (row ${i + 1}).` });
      }
    }
    const validatedQ = validateAndNormalizeQuestionInput(q, { defaultPoints: 1 });
    if ("error" in validatedQ) {
      return res.status(400).json({ error: `Row ${i + 1}: ${validatedQ.error}` });
    }
    normalizedBulkQuestions.push({
      ...validatedQ.question,
      subjectId: qSubjectId || "sub-phy",
      classId: qClassId,
      chapterName: q.chapterName || "Uploaded Chapter"
    });
  }
  const addedQuestions = [];
  normalizedBulkQuestions.forEach((normQ, idx) => {
    const newQ = {
      ...normQ,
      id: `qb-${Date.now()}-${idx}-${crypto4.randomBytes(3).toString("hex")}`,
      teacherId: teacher.id,
      inQuestionBank: true,
      createdAt: (/* @__PURE__ */ new Date()).toISOString()
    };
    questionBank.unshift(newQ);
    addedQuestions.push(newQ);
  });
  let createdExam = null;
  if (autoScheduleExam && validatedExamConfig && "ok" in validatedExamConfig) {
    const totalMarks = computeQuestionsTotalMarks(addedQuestions, 1);
    createdExam = {
      id: `exam-${Date.now()}-${crypto4.randomBytes(2).toString("hex")}`,
      title: validatedExamConfig.examTitle,
      description: examDetails.description || "Examination generated from uploaded curriculum question sheet.",
      subjectId: validatedExamConfig.subjectId,
      subjectName: validatedExamConfig.subj.name || "General Science",
      classId: validatedExamConfig.classId,
      targetClassId: validatedExamConfig.classId,
      className: validatedExamConfig.cls.name || "Standard 10",
      divisionId: validatedExamConfig.divisionId,
      targetDivisionId: validatedExamConfig.divisionId,
      divisionName: validatedExamConfig.div?.name || (validatedExamConfig.divisionId === "all" ? "All Divisions" : "Division A"),
      teacherId: teacher.id,
      teacherName: teacher.name,
      status: validatedExamConfig.status,
      startTime: validatedExamConfig.startTime,
      endTime: validatedExamConfig.endTime,
      durationMinutes: validatedExamConfig.durationMinutes,
      passingScore: validatedExamConfig.passingScore,
      totalMarks,
      questionCount: addedQuestions.length,
      questions: addedQuestions,
      createdAt: (/* @__PURE__ */ new Date()).toISOString()
    };
    exams.unshift(createdExam);
    if (createdExam.status === "published") {
      notifyExamLifecycleEvent(createdExam, "published");
    }
  }
  saveStateToDisk();
  res.status(201).json({
    message: createdExam ? `Successfully imported ${addedQuestions.length} questions and scheduled exam "${createdExam.title}"` : `Successfully added ${addedQuestions.length} questions to Question Bank`,
    questionsImported: addedQuestions.length,
    exam: createdExam
  });
});
app.delete("/api/teacher/question-bank/:id", requireAuth, requireRole("teacher", "superadmin"), async (req, res) => {
  const { id } = req.params;
  if (isPostgresMode()) {
    try {
      const actor = req.user.role === "teacher" ? { id: req.user.id, role: "teacher" } : { id: req.user.id, role: "superadmin" };
      const deleted = await runtimeStorage.getRepositories().questionBank.deleteQuestion(id, void 0, actor);
      if (!deleted) return res.status(404).json({ error: "Question not found in repository" });
      return res.json({ message: "Question and linked diagram file deleted successfully", deletedId: id });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const question = questionBank.find((q) => q.id === id);
  if (!question) return res.status(404).json({ error: "Question not found in repository" });
  if (req.user.role === "teacher") {
    if (!canTeacherAccessClass(req.user, question.classId) || question.teacherId && question.teacherId !== req.user.id) {
      return res.status(403).json({ error: "Unauthorized: you can only delete your own questions within your assigned classes." });
    }
  }
  if (question.imageUrl) {
    deleteStorageFileIfLocal(question.imageUrl);
  }
  questionBank = questionBank.filter((q) => q.id !== id);
  saveStateToDisk();
  res.json({ message: "Question and linked diagram file deleted successfully", deletedId: id });
});
app.get("/api/teacher/submissions", requireAuth, requireRole("teacher", "superadmin"), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const repos = runtimeStorage.getRepositories();
      const examId2 = typeof req.query.examId === "string" ? req.query.examId : void 0;
      const result = await repos.attemptsAndSubmissions.listSubmissions(
        { examId: examId2 },
        { page: 1, limit: 1e3 }
      );
      let list2 = result.items;
      if (req.user.role === "teacher") {
        const allTeacherExams = await repos.exams.listExams({}, { page: 1, limit: 1e3 });
        const examMap = new Map(allTeacherExams.items.map((e) => [e.id, e]));
        list2 = list2.filter((s) => {
          const linkedExam = examMap.get(s.examId);
          const classAllowed = canTeacherAccessClass(req.user, s.classId);
          if (linkedExam && linkedExam.teacherId && linkedExam.teacherId !== req.user.id) {
            return false;
          }
          return classAllowed;
        });
      }
      const hydratedList = await hydratePgSubmissions(list2);
      const { items: items2, pagination: pagination2 } = paginateArray(hydratedList, req);
      return res.json({ submissions: items2, pagination: pagination2, total: pagination2.total });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { examId } = req.query;
  let list = getActiveSubmissions();
  if (examId) {
    list = list.filter((s) => s.examId === examId);
  }
  if (req.user.role === "teacher") {
    list = list.filter((s) => {
      const linkedExam = exams.find((e) => e.id === s.examId);
      const classAllowed = canTeacherAccessClass(req.user, s.classId);
      if (linkedExam && linkedExam.teacherId && linkedExam.teacherId !== req.user.id) {
        return false;
      }
      return classAllowed;
    });
  }
  const { items, pagination } = paginateArray(list, req);
  res.json({ submissions: items, pagination, total: pagination.total });
});
app.delete("/api/teacher/submissions/:submissionId", requireAuth, requireRole("teacher", "superadmin"), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const { submissionId: submissionId2 } = req.params;
      const repos = runtimeStorage.getRepositories();
      const targetSubm2 = await repos.attemptsAndSubmissions.findSubmissionById(
        submissionId2,
        false,
        void 0,
        { id: req.user.id, role: req.user.role }
      );
      if (!targetSubm2 || targetSubm2.deleted) {
        return res.status(404).json({ error: "Submission record not found" });
      }
      const linkedExam2 = targetSubm2.examId ? await repos.exams.findById(targetSubm2.examId) : null;
      if (req.user.role === "teacher") {
        if (!canTeacherAccessClass(req.user, targetSubm2.classId) || linkedExam2 && linkedExam2.teacherId && linkedExam2.teacherId !== req.user.id) {
          return res.status(403).json({ error: "Unauthorized: you cannot delete submissions outside your assigned classes or exams." });
        }
      }
      const removed2 = await repos.attemptsAndSubmissions.deleteSubmissionAndArchive(submissionId2, req.user.id);
      return res.json({ message: "Submission record removed from active roster and archived for audit", submission: removed2 });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { submissionId } = req.params;
  const index = submissions.findIndex((s) => s.id === submissionId && !s.deleted);
  if (index === -1) {
    return res.status(404).json({ error: "Submission record not found" });
  }
  const targetSubm = submissions[index];
  const linkedExam = targetSubm.examId ? exams.find((e) => e.id === targetSubm.examId) : null;
  if (req.user.role === "teacher") {
    if (!canTeacherAccessClass(req.user, targetSubm.classId) || linkedExam && linkedExam.teacherId && linkedExam.teacherId !== req.user.id) {
      return res.status(403).json({ error: "Unauthorized: you cannot delete submissions outside your assigned classes or exams." });
    }
  }
  const nowIso = (/* @__PURE__ */ new Date()).toISOString();
  const removed = submissions.splice(index, 1)[0];
  reverseSubmissionBonusPointsOnce(removed);
  if (!removed.deletedAuditRecorded) {
    removed.deletedAuditRecorded = true;
    submissionAudits.unshift({
      ...removed,
      deleted: true,
      deletedAt: nowIso,
      deletedBy: req.user.id,
      archivedReason: "submission_deleted",
      bonusPointsReversed: true
    });
  }
  const hasOtherActive = submissions.some(
    (s) => s.examId === removed.examId && s.studentId === removed.studentId && !s.rescheduled && !s.deleted
  );
  if (!hasOtherActive) {
    examAttempts = examAttempts.filter(
      (a) => !(a.examId === removed.examId && a.studentId === removed.studentId)
    );
    cheatingAudits.forEach((c) => {
      if (c && c.studentId === removed.studentId && c.examId === removed.examId && !c.superseded) {
        c.superseded = true;
        c.supersededAt = nowIso;
        c.supersededReason = "submission_deleted";
      }
    });
  }
  saveStateToDisk();
  res.json({ message: "Submission record removed from active roster and archived for audit", submission: removed });
});
app.patch("/api/teacher/submissions/:submissionId/evaluate", requireAuth, requireRole("teacher", "superadmin"), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const repos = runtimeStorage.getRepositories();
      const { submissionId: submissionId2 } = req.params;
      const targetSubm2 = await repos.attemptsAndSubmissions.findSubmissionById(
        submissionId2,
        false,
        void 0,
        { id: req.user.id, role: req.user.role }
      );
      if (!targetSubm2 || targetSubm2.rescheduled || targetSubm2.deleted) {
        return res.status(404).json({ error: "Active submission record not found" });
      }
      const linkedExam2 = targetSubm2.examId ? await repos.exams.findById(targetSubm2.examId) : null;
      if (!linkedExam2) {
        return res.status(404).json({ error: "Linked exam not found for this submission" });
      }
      if (req.user.role === "teacher") {
        if (!canTeacherAccessClass(req.user, targetSubm2.classId) || linkedExam2.teacherId && linkedExam2.teacherId !== req.user.id) {
          return res.status(403).json({ error: "Unauthorized: you cannot evaluate submissions outside your assigned classes or exams." });
        }
      }
      const { questionGrades: questionGrades2, feedback: feedback2 } = req.body;
      if (!questionGrades2 || typeof questionGrades2 !== "object" || Array.isArray(questionGrades2)) {
        return res.status(400).json({ error: "questionGrades object is required." });
      }
      const questions2 = Array.isArray(linkedExam2.questions) ? linkedExam2.questions : [];
      const subjectiveQuestions2 = questions2.filter((q) => normalizeQuestionType(q.type, "single") === "subjective");
      if (subjectiveQuestions2.length === 0) {
        return res.status(400).json({ error: "This examination has no subjective questions requiring manual evaluation." });
      }
      const nextManualGrades2 = { ...targetSubm2.manualGrades || {} };
      for (const [qId, rawScore] of Object.entries(questionGrades2)) {
        const qObj = subjectiveQuestions2.find((q) => q.id === qId);
        if (!qObj) {
          return res.status(400).json({ error: `Question "${qId}" is not a subjective question in this exam.` });
        }
        const maxPts = getQuestionPoints(qObj, 1);
        if (rawScore === null || rawScore === void 0 || rawScore === "" || typeof rawScore === "boolean" || !Number.isFinite(Number(rawScore))) {
          return res.status(400).json({ error: `Invalid mark value for question "${qId}".` });
        }
        const numScore = Number(rawScore);
        if (numScore < 0 || numScore > maxPts) {
          return res.status(400).json({
            error: `Awarded marks (${numScore}) for question "${qId}" must be between 0 and ${maxPts}.`
          });
        }
        nextManualGrades2[qId] = Math.round(numScore * 100) / 100;
      }
      const missingSubjective2 = subjectiveQuestions2.filter(
        (q) => typeof nextManualGrades2[q.id] !== "number" || !Number.isFinite(nextManualGrades2[q.id])
      );
      let totalScore2 = 0;
      let totalMarks2 = 0;
      const questionEvaluations2 = {};
      questions2.forEach((q) => {
        const ans = targetSubm2.answers ? targetSubm2.answers[q.id] : void 0;
        const isSubj = normalizeQuestionType(q.type, "single") === "subjective";
        const evalRes = gradeQuestionResponse(q, ans, isSubj ? nextManualGrades2[q.id] : void 0);
        totalMarks2 += evalRes.maxPoints;
        totalScore2 += evalRes.awardedPoints;
        questionEvaluations2[q.id] = {
          canonicalType: evalRes.canonicalType,
          maxPoints: evalRes.maxPoints,
          awardedPoints: evalRes.awardedPoints,
          isCorrect: evalRes.isCorrect,
          pendingManual: evalRes.pendingManual
        };
      });
      const clampedScore2 = totalMarks2 > 0 ? Math.max(0, Math.min(totalMarks2, Math.round(totalScore2 * 100) / 100)) : 0;
      const percentage2 = totalMarks2 > 0 && Number.isFinite(clampedScore2) ? Math.max(0, Math.min(100, Math.round(clampedScore2 / totalMarks2 * 100))) : 0;
      const rawPass2 = linkedExam2.passingScore !== void 0 && linkedExam2.passingScore !== null ? Number(linkedExam2.passingScore) : 40;
      const effectivePass2 = Number.isFinite(rawPass2) ? rawPass2 : 40;
      const allGraded2 = missingSubjective2.length === 0;
      const passed2 = allGraded2 ? percentage2 >= effectivePass2 : null;
      const nextBonus2 = allGraded2 ? percentage2 : 0;
      const nextFeedback = feedback2 && typeof feedback2 === "object" && !Array.isArray(feedback2) ? { ...targetSubm2.feedback || {}, ...feedback2 } : targetSubm2.feedback;
      const updated = await repos.attemptsAndSubmissions.updateSubmissionEvaluation(
        submissionId2,
        {
          manualGrades: nextManualGrades2,
          feedback: nextFeedback,
          questionEvaluations: questionEvaluations2,
          score: clampedScore2,
          totalMarks: totalMarks2,
          percentage: percentage2,
          passed: passed2,
          evaluationStatus: allGraded2 ? "evaluated" : "pending_manual",
          status: allGraded2 ? "evaluated" : "pending_evaluation",
          bonusPointsAwarded: nextBonus2,
          evaluatedBy: req.user.id,
          evaluatedAt: (/* @__PURE__ */ new Date()).toISOString()
        },
        void 0,
        { id: req.user.id, role: req.user.role }
      );
      const [hydratedUpdated] = updated ? await hydratePgSubmissions([updated]) : [null];
      if (allGraded2 && hydratedUpdated) {
        const linkedEx = await repos.exams.findById(hydratedUpdated.examId).catch(() => null);
        const targetStu = await repos.userAuth.findById(hydratedUpdated.studentId).catch(() => null);
        if (linkedEx && targetStu) {
          await notifyStudentExamEvent(linkedEx, targetStu, "results_published", hydratedUpdated.id);
        }
      }
      return res.json({
        message: allGraded2 ? "Manual evaluation saved and final result finalized." : "Partial manual evaluation saved.",
        submission: hydratedUpdated
      });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { submissionId } = req.params;
  const targetSubm = submissions.find((s) => s.id === submissionId && !s.rescheduled && !s.deleted);
  if (!targetSubm) {
    return res.status(404).json({ error: "Active submission record not found" });
  }
  const linkedExam = targetSubm.examId ? exams.find((e) => e.id === targetSubm.examId) : null;
  if (!linkedExam) {
    return res.status(404).json({ error: "Linked exam not found for this submission" });
  }
  if (req.user.role === "teacher") {
    if (!canTeacherAccessClass(req.user, targetSubm.classId) || linkedExam.teacherId && linkedExam.teacherId !== req.user.id) {
      return res.status(403).json({ error: "Unauthorized: you cannot evaluate submissions outside your assigned classes or exams." });
    }
  }
  const { questionGrades, feedback } = req.body;
  if (!questionGrades || typeof questionGrades !== "object" || Array.isArray(questionGrades)) {
    return res.status(400).json({ error: "questionGrades object is required." });
  }
  const questions = Array.isArray(linkedExam.questions) ? linkedExam.questions : [];
  const subjectiveQuestions = questions.filter((q) => normalizeQuestionType(q.type, "single") === "subjective");
  if (subjectiveQuestions.length === 0) {
    return res.status(400).json({ error: "This examination has no subjective questions requiring manual evaluation." });
  }
  const nextManualGrades = { ...targetSubm.manualGrades || {} };
  for (const [qId, rawScore] of Object.entries(questionGrades)) {
    const qObj = subjectiveQuestions.find((q) => q.id === qId);
    if (!qObj) {
      return res.status(400).json({ error: `Question "${qId}" is not a subjective question in this exam.` });
    }
    const maxPts = getQuestionPoints(qObj, 1);
    if (rawScore === null || rawScore === void 0 || rawScore === "" || typeof rawScore === "boolean" || !Number.isFinite(Number(rawScore))) {
      return res.status(400).json({ error: `Invalid mark value for question "${qId}".` });
    }
    const numScore = Number(rawScore);
    if (numScore < 0 || numScore > maxPts) {
      return res.status(400).json({
        error: `Awarded marks (${numScore}) for question "${qId}" must be between 0 and ${maxPts}.`
      });
    }
    nextManualGrades[qId] = Math.round(numScore * 100) / 100;
  }
  const missingSubjective = subjectiveQuestions.filter(
    (q) => typeof nextManualGrades[q.id] !== "number" || !Number.isFinite(nextManualGrades[q.id])
  );
  let totalScore = 0;
  let totalMarks = 0;
  const questionEvaluations = {};
  questions.forEach((q) => {
    const ans = targetSubm.answers ? targetSubm.answers[q.id] : void 0;
    const isSubj = normalizeQuestionType(q.type, "single") === "subjective";
    const evalRes = gradeQuestionResponse(q, ans, isSubj ? nextManualGrades[q.id] : void 0);
    totalMarks += evalRes.maxPoints;
    totalScore += evalRes.awardedPoints;
    questionEvaluations[q.id] = {
      canonicalType: evalRes.canonicalType,
      maxPoints: evalRes.maxPoints,
      awardedPoints: evalRes.awardedPoints,
      isCorrect: evalRes.isCorrect,
      pendingManual: evalRes.pendingManual
    };
  });
  const clampedScore = totalMarks > 0 ? Math.max(0, Math.min(totalMarks, Math.round(totalScore * 100) / 100)) : 0;
  const percentage = totalMarks > 0 && Number.isFinite(clampedScore) ? Math.max(0, Math.min(100, Math.round(clampedScore / totalMarks * 100))) : 0;
  const rawPass = linkedExam.passingScore !== void 0 && linkedExam.passingScore !== null ? Number(linkedExam.passingScore) : 40;
  const effectivePass = Number.isFinite(rawPass) ? rawPass : 40;
  const allGraded = missingSubjective.length === 0;
  const passed = allGraded ? percentage >= effectivePass : null;
  const prevBonus = Math.max(0, Number(targetSubm.bonusPointsAwarded) || 0);
  const nextBonus = allGraded ? percentage : 0;
  const targetStudent = users.find((u) => u.id === targetSubm.studentId && u.role === "student");
  if (targetStudent && prevBonus !== nextBonus) {
    targetStudent.bonusPoints = Math.max(0, (Number(targetStudent.bonusPoints) || 0) - prevBonus + nextBonus);
  }
  targetSubm.manualGrades = nextManualGrades;
  if (feedback && typeof feedback === "object" && !Array.isArray(feedback)) {
    targetSubm.feedback = { ...targetSubm.feedback || {}, ...feedback };
  }
  targetSubm.questionEvaluations = questionEvaluations;
  targetSubm.score = clampedScore;
  targetSubm.totalMarks = totalMarks;
  targetSubm.percentage = percentage;
  targetSubm.passed = passed;
  targetSubm.evaluationStatus = allGraded ? "evaluated" : "pending_manual";
  targetSubm.status = allGraded ? "evaluated" : "pending_evaluation";
  targetSubm.bonusPointsAwarded = nextBonus;
  targetSubm.evaluatedBy = req.user.id;
  targetSubm.evaluatedAt = (/* @__PURE__ */ new Date()).toISOString();
  if (allGraded && targetStudent) {
    notifyStudentExamEvent(linkedExam, targetStudent, "results_published", targetSubm.id);
  }
  saveStateToDisk();
  res.json({
    message: allGraded ? "Manual evaluation saved and final result finalized." : "Partial manual evaluation saved.",
    submission: targetSubm
  });
});
app.post("/api/teacher/reschedule", requireAuth, requireRole("teacher", "superadmin"), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const { submissionId: submissionId2, studentId: studentId2, examId: examId2 } = req.body;
      if (!submissionId2 && !(studentId2 && examId2)) {
        return res.status(400).json({ error: "submissionId or (studentId and examId) are required." });
      }
      const repos = runtimeStorage.getRepositories();
      const targetSubm2 = submissionId2 ? await repos.attemptsAndSubmissions.findSubmissionById(submissionId2) : await repos.attemptsAndSubmissions.findActiveSubmission(examId2, studentId2);
      if (submissionId2 && !targetSubm2) {
        return res.status(404).json({ error: "Submission record not found for reschedule." });
      }
      const effectiveExamId2 = targetSubm2?.examId || examId2;
      const effectiveStudentId2 = targetSubm2?.studentId || studentId2;
      const linkedExam2 = effectiveExamId2 ? await repos.exams.findById(effectiveExamId2) : null;
      const targetStudent2 = effectiveStudentId2 ? await repos.userAuth.findById(effectiveStudentId2) : null;
      if (!targetSubm2 && (!linkedExam2 || !targetStudent2)) {
        return res.status(404).json({ error: "Exam or student target not found for reschedule." });
      }
      if (req.user.role === "teacher") {
        const targetClassId = targetSubm2?.classId || linkedExam2?.classId || targetStudent2?.classId || "";
        if (!canTeacherAccessClass(req.user, targetClassId)) {
          return res.status(403).json({ error: "Unauthorized: you cannot reschedule exams outside your assigned classes." });
        }
        if (linkedExam2 && linkedExam2.teacherId && linkedExam2.teacherId !== req.user.id) {
          return res.status(403).json({ error: "Unauthorized: you can only reschedule examinations authored by you." });
        }
      }
      if (targetSubm2 && !targetSubm2.rescheduled) {
        await runtimeStorage.withTransaction(async (tx) => {
          await repos.attemptsAndSubmissions.markSubmissionRescheduled(targetSubm2.id, req.user.id, tx);
          await tx.query(
            `UPDATE cheating_audits SET superseded = TRUE WHERE student_id = $1 AND exam_id = $2 AND superseded = FALSE`,
            [targetSubm2.studentId, targetSubm2.examId]
          );
        });
      }
      if (linkedExam2 && targetStudent2) {
        await repos.notifications.createIfNotExists({
          id: `notif-resch-${Date.now()}-${crypto4.randomBytes(2).toString("hex")}`,
          title: `Exam Rescheduled: ${linkedExam2.title}`,
          message: `Your attempt for "${linkedExam2.title}" has been reset by faculty. You may retake the exam.`,
          category: "exam_rescheduled",
          targetRole: "student",
          targetUserId: targetStudent2.id,
          linkTab: "exams",
          linkId: linkedExam2.id,
          metadata: { examId: linkedExam2.id, studentId: targetStudent2.id },
          eventKey: `rescheduled:${linkedExam2.id}:${targetStudent2.id}:${Date.now()}`,
          legacyReadAll: false,
          createdAt: (/* @__PURE__ */ new Date()).toISOString()
        });
      }
      return res.json({ message: "Exam successfully rescheduled! Student can now retake the test." });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { submissionId, studentId, examId } = req.body;
  if (!submissionId && !(studentId && examId)) {
    return res.status(400).json({ error: "submissionId or (studentId and examId) are required." });
  }
  const targetSubm = submissionId ? submissions.find((s) => s.id === submissionId && !s.deleted) : submissions.find((s) => s.examId === examId && s.studentId === studentId && !s.rescheduled && !s.deleted);
  if (submissionId && !targetSubm) {
    return res.status(404).json({ error: "Submission record not found for reschedule." });
  }
  const effectiveExamId = targetSubm?.examId || examId;
  const effectiveStudentId = targetSubm?.studentId || studentId;
  const linkedExam = effectiveExamId ? exams.find((e) => e.id === effectiveExamId) : null;
  const targetStudent = effectiveStudentId ? users.find((u) => u.id === effectiveStudentId && u.role === "student") : null;
  if (!targetSubm && (!linkedExam || !targetStudent)) {
    return res.status(404).json({ error: "Exam or student target not found for reschedule." });
  }
  if (req.user.role === "teacher") {
    const targetClassId = targetSubm?.classId || linkedExam?.classId || linkedExam?.targetClassId || targetStudent?.classId || "";
    if (!canTeacherAccessClass(req.user, targetClassId)) {
      return res.status(403).json({ error: "Unauthorized: you cannot reschedule exams outside your assigned classes." });
    }
    if (linkedExam && linkedExam.teacherId && linkedExam.teacherId !== req.user.id) {
      return res.status(403).json({ error: "Unauthorized: you can only reschedule examinations authored by you." });
    }
  }
  const nowIso = (/* @__PURE__ */ new Date()).toISOString();
  const matchingSubs = submissions.filter(
    (s) => !s.deleted && (targetSubm && s.id === targetSubm.id || effectiveExamId && effectiveStudentId && s.examId === effectiveExamId && s.studentId === effectiveStudentId && !s.rescheduled)
  );
  matchingSubs.forEach((subm) => {
    reverseSubmissionBonusPointsOnce(subm, targetStudent);
    subm.rescheduled = true;
    subm.rescheduledAt = subm.rescheduledAt || nowIso;
    subm.rescheduledBy = subm.rescheduledBy || req.user.id;
    if (!subm.rescheduleAuditRecorded) {
      subm.rescheduleAuditRecorded = true;
      submissionAudits.unshift({
        ...subm,
        archivedReason: "rescheduled",
        archivedAt: nowIso,
        archivedBy: req.user.id
      });
    }
  });
  if (effectiveExamId && effectiveStudentId) {
    examAttempts = examAttempts.filter(
      (a) => !(a.examId === effectiveExamId && a.studentId === effectiveStudentId)
    );
    cheatingAudits.forEach((c) => {
      if (c && c.studentId === effectiveStudentId && c.examId === effectiveExamId && !c.superseded) {
        c.superseded = true;
        c.supersededAt = nowIso;
        c.supersededReason = "rescheduled";
      }
    });
  }
  if (linkedExam && targetStudent) {
    notifyStudentExamEvent(linkedExam, targetStudent, "rescheduled", nowIso);
  }
  saveStateToDisk();
  res.json({ message: "Exam successfully rescheduled! Student can now retake the test." });
});
app.get("/api/teacher/academic-rules", requireAuth, requireRole("teacher", "superadmin"), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const cfg = await runtimeStorage.getRepositories().academicStructure.getAcademicConfig();
      const effective = cfg && Object.keys(cfg).length > 0 ? cfg : academicConfig;
      return res.json({ config: effective });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  res.json({ config: academicConfig });
});
app.put("/api/teacher/academic-rules", requireAuth, requireRole("superadmin"), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const ac = runtimeStorage.getRepositories().academicStructure;
      const existing = await ac.getAcademicConfig();
      const base = existing && Object.keys(existing).length > 0 ? existing : structuredClone(academicConfig);
      const { testBadges: testBadges2, overallBadges: overallBadges2, standingTiers: standingTiers2, courseCompletionCriteria: courseCompletionCriteria2, bronzeMinPercentage: bronzeMinPercentage2, silverMinPercentage: silverMinPercentage2, goldMinPercentage: goldMinPercentage2 } = req.body;
      const next = {
        ...base,
        ...testBadges2 ? { testBadges: testBadges2 } : {},
        ...overallBadges2 ? { overallBadges: overallBadges2 } : {},
        ...standingTiers2 ? { standingTiers: standingTiers2 } : {},
        ...courseCompletionCriteria2 ? { courseCompletionCriteria: normalizeCourseCriteria(courseCompletionCriteria2) } : {},
        ...bronzeMinPercentage2 !== void 0 ? { bronzeMinPercentage: Number(bronzeMinPercentage2) } : {},
        ...silverMinPercentage2 !== void 0 ? { silverMinPercentage: Number(silverMinPercentage2) } : {},
        ...goldMinPercentage2 !== void 0 ? { goldMinPercentage: Number(goldMinPercentage2) } : {}
      };
      await ac.updateAcademicConfig(next);
      if (isPostgresMode() && courseCompletionCriteria2) {
        await ensurePhase8Schema();
        await pool.query(
          `UPDATE academic_config SET course_completion_criteria = $1::jsonb WHERE id = 'default'`,
          [JSON.stringify(normalizeCourseCriteria(courseCompletionCriteria2))]
        ).catch(() => void 0);
      }
      await recordPlatformAudit({
        actorId: req.user?.id,
        actorRole: req.user?.role,
        action: "academic_criteria_updated",
        targetType: "academic_config",
        targetId: "default",
        details: { courseCompletionCriteria: next.courseCompletionCriteria }
      });
      return res.json({ message: "Academic threshold and standing criteria updated", config: next });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { testBadges, overallBadges, standingTiers, courseCompletionCriteria, bronzeMinPercentage, silverMinPercentage, goldMinPercentage } = req.body;
  if (testBadges) academicConfig.testBadges = testBadges;
  if (overallBadges) academicConfig.overallBadges = overallBadges;
  if (standingTiers) academicConfig.standingTiers = standingTiers;
  if (courseCompletionCriteria) academicConfig.courseCompletionCriteria = normalizeCourseCriteria(courseCompletionCriteria);
  if (bronzeMinPercentage !== void 0) academicConfig.bronzeMinPercentage = Number(bronzeMinPercentage);
  if (silverMinPercentage !== void 0) academicConfig.silverMinPercentage = Number(silverMinPercentage);
  if (goldMinPercentage !== void 0) academicConfig.goldMinPercentage = Number(goldMinPercentage);
  saveStateToDisk();
  res.json({ message: "Academic threshold and standing criteria updated", config: academicConfig });
});
app.get("/api/teacher/student-standings", requireAuth, requireRole("teacher", "superadmin"), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const repos = runtimeStorage.getRepositories();
      const [studentsRes, subsRes, pgClasses, pgDivisions, pgCfg] = await Promise.all([
        repos.userAuth.listUsers({ role: "student" }, { page: 1, limit: 5e3 }),
        repos.attemptsAndSubmissions.listSubmissions({}, { page: 1, limit: 5e3 }),
        repos.academicStructure.listClasses(true),
        repos.academicStructure.listDivisions(void 0, true),
        repos.academicStructure.getAcademicConfig()
      ]);
      const cfg = pgCfg && Object.keys(pgCfg).length > 0 ? pgCfg : academicConfig;
      const standingTiers = Array.isArray(cfg.standingTiers) ? cfg.standingTiers : academicConfig.standingTiers;
      const testBadges = Array.isArray(cfg.testBadges) ? cfg.testBadges : academicConfig.testBadges;
      const overallBadges = Array.isArray(cfg.overallBadges) ? cfg.overallBadges : academicConfig.overallBadges;
      const students2 = studentsRes.items.filter((u) => req.user.role !== "teacher" || canTeacherAccessClass(req.user, u.classId));
      const activeSubs2 = subsRes.items.filter((s) => !s.rescheduled && !s.deleted);
      const leaderboard2 = students2.map((stud) => {
        const studSubmissions = activeSubs2.filter((s) => s.studentId === stud.id);
        const totalExams = studSubmissions.length;
        const avgScore = totalExams > 0 ? Math.round(studSubmissions.reduce((acc, curr) => acc + curr.percentage, 0) / totalExams) : stud.bonusPoints ? Math.min(100, Math.round(stud.bonusPoints / 3)) : 0;
        const cls = pgClasses.find((c) => c.id === stud.classId);
        const div = pgDivisions.find((d) => d.id === stud.divisionId);
        let assignedTier = standingTiers[standingTiers.length - 1];
        for (const tier of standingTiers) {
          if (avgScore >= tier.minAveragePercentage) {
            assignedTier = tier;
            break;
          }
        }
        const earnedTestBadges = [];
        studSubmissions.forEach((subm) => {
          testBadges.forEach((rule) => {
            if (subm.percentage >= rule.minPercentage) {
              earnedTestBadges.push({ ruleId: rule.id, name: rule.name, percentage: subm.percentage, iconName: rule.iconName });
            }
          });
        });
        const earnedOverallBadges = overallBadges.filter(
          (rule) => rule.criteriaType === "bonusPoints" && (stud.bonusPoints || 0) >= rule.thresholdValue || rule.criteriaType === "averageScore" && avgScore >= rule.thresholdValue
        );
        return {
          ...stud,
          className: cls?.name || "Standard 10",
          divisionName: div?.name || "Division A",
          totalExams,
          averagePercentage: avgScore,
          academicStanding: assignedTier,
          earnedTestBadges,
          earnedOverallBadges
        };
      });
      leaderboard2.sort((a, b) => b.averagePercentage - a.averagePercentage || (b.bonusPoints || 0) - (a.bonusPoints || 0));
      const { items, pagination } = paginateArray(leaderboard2, req);
      return res.json({ leaderboard: items, standings: items, pagination, total: pagination.total });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const students = users.filter((u) => {
    if (u.role !== "student") return false;
    if (req.user.role === "teacher") {
      return canTeacherAccessClass(req.user, u.classId);
    }
    return true;
  });
  const activeSubs = getActiveSubmissions();
  const leaderboard = students.map((stud) => {
    const studSubmissions = activeSubs.filter((s) => s.studentId === stud.id);
    const totalExams = studSubmissions.length;
    const avgScore = totalExams > 0 ? Math.round(studSubmissions.reduce((acc, curr) => acc + curr.percentage, 0) / totalExams) : stud.bonusPoints ? Math.min(100, Math.round(stud.bonusPoints / 3)) : 0;
    const cls = classes.find((c) => c.id === stud.classId);
    const div = divisions.find((d) => d.id === stud.divisionId);
    let assignedTier = academicConfig.standingTiers[academicConfig.standingTiers.length - 1];
    for (const tier of academicConfig.standingTiers) {
      if (avgScore >= tier.minAveragePercentage) {
        assignedTier = tier;
        break;
      }
    }
    const earnedTestBadges = [];
    studSubmissions.forEach((subm) => {
      academicConfig.testBadges.forEach((rule) => {
        if (subm.percentage >= rule.minPercentage) {
          earnedTestBadges.push({
            ruleId: rule.id,
            name: rule.name,
            examTitle: subm.examTitle,
            percentage: subm.percentage,
            iconName: rule.iconName
          });
        }
      });
    });
    const earnedOverallBadges = [];
    academicConfig.overallBadges.forEach((rule) => {
      if (rule.criteriaType === "bonusPoints" && (stud.bonusPoints || 0) >= rule.thresholdValue) {
        earnedOverallBadges.push(rule);
      } else if (rule.criteriaType === "averageScore" && avgScore >= rule.thresholdValue) {
        earnedOverallBadges.push(rule);
      }
    });
    return {
      studentId: stud.id,
      name: stud.name,
      rollNo: stud.rollNo || "NRES-ST-001",
      avatarUrl: stud.avatarUrl,
      classId: stud.classId,
      className: cls?.name || "Standard 10",
      divisionName: div?.name || "Division A",
      bonusPoints: stud.bonusPoints || 0,
      totalExamsTaken: totalExams,
      averagePercentage: avgScore,
      academicStanding: assignedTier,
      earnedTestBadges,
      earnedOverallBadges
    };
  });
  leaderboard.sort((a, b) => b.averagePercentage - a.averagePercentage || b.bonusPoints - a.bonusPoints);
  const topRankRule = academicConfig.overallBadges.find((r) => r.criteriaType === "topRank");
  if (topRankRule) {
    leaderboard.slice(0, 3).forEach((item) => {
      if (!item.earnedOverallBadges.some((b) => b.id === topRankRule.id)) {
        item.earnedOverallBadges.push(topRankRule);
      }
    });
  }
  const { limit, offset } = parsePagination(req, 100, 100);
  const total = leaderboard.length;
  const paginatedLeaderboard = leaderboard.slice(offset, offset + limit);
  res.json({
    leaderboard: paginatedLeaderboard,
    config: academicConfig,
    pagination: {
      total,
      limit,
      offset,
      hasMore: offset + limit < total
    }
  });
});
app.get("/api/materials", requireAuth, async (req, res) => {
  if (isPostgresMode()) {
    try {
      const { classId: classId2, divisionId: divisionId2 } = req.query;
      const caller2 = req.user;
      const repos = runtimeStorage.getRepositories();
      if (caller2.role === "student") {
        if (classId2 && String(classId2) !== caller2.classId) {
          return res.status(403).json({ error: "Access denied: you can only view study materials for your enrolled class." });
        }
        if (divisionId2 && String(divisionId2) !== "all" && String(divisionId2) !== caller2.divisionId) {
          return res.status(403).json({ error: "Access denied: you can only view study materials for your enrolled division." });
        }
      } else if (caller2.role === "teacher") {
        if (classId2 && !canTeacherAccessClass(caller2, String(classId2))) {
          return res.status(403).json({ error: "Access denied: you are not assigned to this class." });
        }
      }
      const linkedChildIds = caller2.role === "parent" ? await repos.userAuth.getLinkedChildIds(caller2.id) : [];
      const list2 = await repos.communications.listStudyMaterials(
        {
          classId: classId2 ? String(classId2) : void 0,
          divisionId: divisionId2 ? String(divisionId2) : void 0
        },
        void 0,
        {
          id: caller2.id,
          role: caller2.role,
          linkedChildIds
        }
      );
      const hydratedMaterials = await hydratePgMaterials(list2);
      const { items: items2, pagination: pagination2 } = paginateArray(hydratedMaterials, req);
      return res.json({ materials: items2, pagination: pagination2, total: pagination2.total });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { classId, divisionId } = req.query;
  const caller = req.user;
  let list = studyMaterials;
  if (caller.role === "student") {
    if (classId && String(classId) !== caller.classId) {
      return res.status(403).json({ error: "Access denied: you can only view study materials for your enrolled class." });
    }
    if (divisionId && String(divisionId) !== "all" && String(divisionId) !== caller.divisionId) {
      return res.status(403).json({ error: "Access denied: you can only view study materials for your enrolled division." });
    }
    list = list.filter(
      (m) => m.classId === caller.classId && (!m.divisionId || m.divisionId === "all" || m.divisionId === caller.divisionId)
    );
  } else if (caller.role === "parent") {
    const childStudents = users.filter((u) => u.role === "student" && canParentAccessStudent(caller, u));
    if (classId && !childStudents.some((ch) => ch.classId === String(classId))) {
      return res.status(403).json({ error: "Access denied: requested class does not match any of your linked children." });
    }
    list = list.filter(
      (m) => childStudents.some(
        (ch) => m.classId === ch.classId && (!m.divisionId || m.divisionId === "all" || m.divisionId === ch.divisionId)
      )
    );
  } else if (caller.role === "teacher") {
    if (classId && !canTeacherAccessClass(caller, String(classId))) {
      return res.status(403).json({ error: "Access denied: you are not assigned to this class." });
    }
    list = list.filter((m) => canTeacherAccessClass(caller, m.classId));
  }
  if (classId) {
    list = list.filter((m) => m.classId === classId);
  }
  if (divisionId) {
    list = list.filter((m) => m.divisionId === divisionId);
  }
  const { items, pagination } = paginateArray(list, req);
  res.json({ materials: items, pagination, total: pagination.total });
});
app.post("/api/teacher/materials", requireAuth, requireRole("teacher", "superadmin"), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const { title: title2, description: description2, subjectId: subjectId2, classId: classId2, divisionId: divisionId2, type: type2, url: url2, fileName: fileName2, fileSize: fileSize2 } = req.body;
      if (!title2 || !subjectId2 || !classId2 || !divisionId2 || !url2) {
        return res.status(400).json({ error: "Missing required study material fields" });
      }
      if (req.user.role === "teacher" && !canTeacherAccessClass(req.user, String(classId2))) {
        return res.status(403).json({ error: "You are only authorized to upload study materials for your assigned classes." });
      }
      const repos = runtimeStorage.getRepositories();
      const [allSubj, allCls, allDiv] = await Promise.all([
        repos.academicStructure.listSubjects(),
        repos.academicStructure.listClasses(),
        repos.academicStructure.listDivisions()
      ]);
      const subj2 = allSubj.find((s) => s.id === subjectId2);
      const cls2 = allCls.find((c) => c.id === classId2);
      const div2 = allDiv.find((d) => d.id === divisionId2);
      const newMat2 = await repos.communications.createStudyMaterial(
        {
          id: `mat-${Date.now()}-${crypto4.randomBytes(2).toString("hex")}`,
          title: title2,
          description: description2 || "",
          subjectId: subjectId2,
          classId: classId2,
          divisionId: divisionId2,
          teacherId: req.user.id,
          type: type2 === "link" ? "link" : "file",
          url: url2,
          fileName: fileName2 || (type2 === "file" ? `${title2.replace(/\s+/g, "_")}.pdf` : void 0),
          fileSize: fileSize2 || (type2 === "file" ? "2.1 MB" : void 0),
          createdAt: (/* @__PURE__ */ new Date()).toISOString()
        },
        void 0,
        { id: req.user.id, role: req.user.role }
      );
      return res.status(201).json({
        message: "Study material uploaded",
        material: {
          ...newMat2,
          subjectName: subj2?.name || "Subject Material",
          className: cls2?.name || "Standard 10",
          divisionName: div2?.name || "Division A",
          teacherName: req.user.name
        }
      });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { title, description, subjectId, classId, divisionId, type, url, fileName, fileSize } = req.body;
  if (!title || !subjectId || !classId || !divisionId || !url) {
    return res.status(400).json({ error: "Missing required study material fields" });
  }
  if (req.user.role === "teacher" && !canTeacherAccessClass(req.user, String(classId))) {
    return res.status(403).json({ error: "You are only authorized to upload study materials for your assigned classes." });
  }
  const subj = subjects.find((s) => s.id === subjectId);
  const cls = classes.find((c) => c.id === classId);
  const div = divisions.find((d) => d.id === divisionId);
  const newMat = {
    id: `mat-${Date.now()}`,
    title,
    description: description || "",
    subjectId,
    subjectName: subj?.name || "Subject Material",
    classId,
    className: cls?.name || "Standard 10",
    divisionId,
    divisionName: div?.name || "Division A",
    teacherId: req.user.id,
    teacherName: req.user.name,
    type: type || "file",
    url,
    fileName: fileName || (type === "file" ? `${title.replace(/\s+/g, "_")}.pdf` : void 0),
    fileSize: fileSize || (type === "file" ? "2.1 MB" : void 0),
    createdAt: (/* @__PURE__ */ new Date()).toISOString()
  };
  studyMaterials.unshift(newMat);
  saveStateToDisk();
  res.status(201).json({ message: "Study material uploaded", material: newMat });
});
app.delete("/api/teacher/materials/:id", requireAuth, requireRole("teacher", "superadmin"), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const deleted = await runtimeStorage.getRepositories().communications.deleteStudyMaterial(
        req.params.id,
        void 0,
        { id: req.user.id, role: req.user.role }
      );
      if (!deleted) {
        return res.status(404).json({ error: "Study material not found" });
      }
      return res.json({ message: "Material removed" });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { id } = req.params;
  const material = studyMaterials.find((m) => m.id === id);
  if (!material) {
    return res.status(404).json({ error: "Study material not found" });
  }
  if (req.user.role === "teacher" && (material.teacherId !== req.user.id || !canTeacherAccessClass(req.user, material.classId))) {
    return res.status(403).json({ error: "Unauthorized: you can only delete your own study materials within assigned classes" });
  }
  studyMaterials = studyMaterials.filter((m) => m.id !== id);
  saveStateToDisk();
  res.json({ message: "Material removed" });
});
app.get("/api/student/exams", requireAuth, requireRole("student"), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const student2 = req.user;
      const repos = runtimeStorage.getRepositories();
      const [allExamsRes, studentSubsRes, studentAttemptsRes, allParentsRes] = await Promise.all([
        repos.exams.listExams({ status: "published" }, { page: 1, limit: 1e3 }),
        repos.attemptsAndSubmissions.listSubmissions({ studentId: student2.id }, { page: 1, limit: 1e3 }),
        repos.attemptsAndSubmissions.listAttempts({ studentId: student2.id }, { page: 1, limit: 1e3 }),
        repos.userAuth.listUsers({ role: "parent" }, { page: 1, limit: 1e3 })
      ]);
      const eligibleExams2 = allExamsRes.items.filter((e) => {
        const { matchesClass, matchesDiv } = doesExamMatchStudent(e, student2);
        return matchesClass && matchesDiv && e.status === "published";
      });
      const hydratedEligible = await hydratePgExams(eligibleExams2);
      const studentSubmissions2 = studentSubsRes.items.filter((s) => !s.rescheduled && !s.deleted);
      const enrichedExams2 = hydratedEligible.map((e) => {
        const submission = studentSubmissions2.find((s) => s.examId === e.id);
        const activeAttempt = studentAttemptsRes.items.find((a) => a.examId === e.id && !a.rescheduled);
        const hasSubmitted = !!submission;
        const isWindowClosed = /* @__PURE__ */ new Date() > new Date(e.endTime);
        const isWindowOpen = /* @__PURE__ */ new Date() >= new Date(e.startTime) && !isWindowClosed;
        const attemptTiming = activeAttempt ? getAttemptTiming(e, activeAttempt) : null;
        const isAttemptExpired = Boolean(activeAttempt && (activeAttempt.status === "expired" || attemptTiming?.isExpired));
        const isAttemptLocked = Boolean(hasSubmitted || isAttemptExpired || activeAttempt?.status === "completed");
        return {
          ...e,
          questions: void 0,
          hasSubmitted,
          isAttemptLocked,
          isAttemptExpired,
          attemptStatus: activeAttempt?.status || (hasSubmitted ? "completed" : "not_started"),
          submissionSummary: submission ? {
            score: submission.score,
            totalMarks: submission.totalMarks,
            percentage: submission.percentage,
            passed: submission.passed,
            evaluationStatus: submission.evaluationStatus || "evaluated",
            bonusPointsAwarded: submission.bonusPointsAwarded,
            cheatingFlagged: submission.cheatingFlagged,
            submittedAt: submission.submittedAt
          } : null,
          isWindowClosed,
          isWindowOpen,
          canReview: hasSubmitted && isWindowClosed
        };
      });
      const linkedParentUser2 = allParentsRes.items.find((u) => u.id === student2.parentId);
      const linkedParent2 = linkedParentUser2 ? {
        id: linkedParentUser2.id,
        name: linkedParentUser2.name,
        email: linkedParentUser2.email,
        phone: linkedParentUser2.phone || null,
        relationship: "Primary Guardian",
        username: linkedParentUser2.username
      } : null;
      const totalExams2 = studentSubmissions2.length;
      const avgScore2 = totalExams2 > 0 ? Math.round(studentSubmissions2.reduce((acc, curr) => acc + curr.percentage, 0) / totalExams2) : 0;
      return res.json({
        exams: enrichedExams2,
        metrics: {
          averageScore: avgScore2,
          completedCount: totalExams2,
          pendingCount: enrichedExams2.filter((e) => !e.hasSubmitted && !e.isWindowClosed).length,
          bonusPoints: student2.bonusPoints || 0
        },
        linkedParent: linkedParent2
      });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const student = req.user;
  const eligibleExams = exams.filter((e) => {
    const { matchesClass, matchesDiv } = doesExamMatchStudent(e, student);
    return matchesClass && matchesDiv && e.status === "published";
  });
  const studentSubmissions = getActiveSubmissions().filter((s) => s.studentId === student.id);
  const enrichedExams = eligibleExams.map((e) => {
    const submission = studentSubmissions.find((s) => s.examId === e.id);
    const activeAttempt = getActiveExamAttempt(e.id, student.id);
    const hasSubmitted = !!submission;
    const isWindowClosed = /* @__PURE__ */ new Date() > new Date(e.endTime);
    const isWindowOpen = /* @__PURE__ */ new Date() >= new Date(e.startTime) && !isWindowClosed;
    const attemptTiming = activeAttempt ? getAttemptTiming(e, activeAttempt) : null;
    const isAttemptExpired = Boolean(activeAttempt && (activeAttempt.status === "expired" || attemptTiming?.isExpired));
    const isAttemptLocked = Boolean(hasSubmitted || isAttemptExpired || activeAttempt?.status === "completed");
    return {
      ...e,
      questions: void 0,
      // Do not expose questions in listing
      hasSubmitted,
      isAttemptLocked,
      isAttemptExpired,
      attemptStatus: activeAttempt?.status || (hasSubmitted ? "completed" : "not_started"),
      submissionSummary: submission ? {
        score: submission.score,
        totalMarks: submission.totalMarks,
        percentage: submission.percentage,
        passed: submission.passed,
        evaluationStatus: submission.evaluationStatus || "evaluated",
        bonusPointsAwarded: submission.bonusPointsAwarded,
        cheatingFlagged: submission.cheatingFlagged,
        submittedAt: submission.submittedAt
      } : null,
      isWindowClosed,
      isWindowOpen,
      canReview: hasSubmitted && isWindowClosed
      // LOCKED until entire window closes!
    };
  });
  const linkedParentUser = users.find(
    (u) => u.role === "parent" && (u.id === student.parentId || u.childrenIds && u.childrenIds.includes(student.id))
  );
  const linkedParent = linkedParentUser ? {
    id: linkedParentUser.id,
    name: linkedParentUser.name,
    email: linkedParentUser.email,
    phone: linkedParentUser.phone || null,
    relationship: "Primary Guardian",
    username: linkedParentUser.username
  } : null;
  const totalExams = studentSubmissions.length;
  const avgScore = totalExams > 0 ? Math.round(studentSubmissions.reduce((acc, curr) => acc + curr.percentage, 0) / totalExams) : student.bonusPoints ? Math.min(100, Math.round(student.bonusPoints / 3)) : 85;
  let assignedTier = academicConfig.standingTiers[academicConfig.standingTiers.length - 1];
  for (const tier of academicConfig.standingTiers) {
    if (avgScore >= tier.minAveragePercentage) {
      assignedTier = tier;
      break;
    }
  }
  const earnedTestBadges = [];
  studentSubmissions.forEach((subm) => {
    academicConfig.testBadges.forEach((rule) => {
      if (subm.percentage >= rule.minPercentage) {
        earnedTestBadges.push({
          ruleId: rule.id,
          name: rule.name,
          examTitle: subm.examTitle,
          percentage: subm.percentage,
          iconName: rule.iconName
        });
      }
    });
  });
  const earnedOverallBadges = [];
  academicConfig.overallBadges.forEach((rule) => {
    if (rule.criteriaType === "bonusPoints" && (student.bonusPoints || 0) >= rule.thresholdValue) {
      earnedOverallBadges.push(rule);
    } else if (rule.criteriaType === "averageScore" && avgScore >= rule.thresholdValue) {
      earnedOverallBadges.push(rule);
    }
  });
  const { items: paginatedExams, pagination } = paginateArray(enrichedExams, req);
  res.json({
    exams: paginatedExams,
    pagination,
    total: pagination.total,
    student: {
      ...publicUser(student),
      linkedParent,
      averagePercentage: avgScore,
      academicStanding: assignedTier,
      earnedTestBadges,
      earnedOverallBadges
    },
    linkedParent,
    academicStanding: assignedTier,
    badges: {
      testBadges: earnedTestBadges,
      overallBadges: earnedOverallBadges
    }
  });
});
app.get("/api/student/profile", requireAuth, requireRole("student"), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const student2 = req.user;
      const repos = runtimeStorage.getRepositories();
      const [parentIds, subsRes, pgClasses, pgDivisions, pgCfg] = await Promise.all([
        repos.userAuth.getLinkedParentIds(student2.id),
        repos.attemptsAndSubmissions.listSubmissions({ studentId: student2.id }, { page: 1, limit: 1e3 }),
        repos.academicStructure.listClasses(true),
        repos.academicStructure.listDivisions(void 0, true),
        repos.academicStructure.getAcademicConfig()
      ]);
      const linkedParentUser2 = parentIds.length > 0 ? await repos.userAuth.findById(parentIds[0]) : null;
      const studentSubmissions2 = subsRes.items.filter((s) => !s.rescheduled && !s.deleted);
      const totalExams2 = studentSubmissions2.length;
      const avgScore2 = totalExams2 > 0 ? Math.round(studentSubmissions2.reduce((acc, curr) => acc + curr.percentage, 0) / totalExams2) : student2.bonusPoints ? Math.min(100, Math.round(student2.bonusPoints / 3)) : 85;
      const cfg = pgCfg && Object.keys(pgCfg).length > 0 ? pgCfg : academicConfig;
      const standingTiers = Array.isArray(cfg.standingTiers) ? cfg.standingTiers : academicConfig.standingTiers;
      const testBadges = Array.isArray(cfg.testBadges) ? cfg.testBadges : academicConfig.testBadges;
      const overallBadges = Array.isArray(cfg.overallBadges) ? cfg.overallBadges : academicConfig.overallBadges;
      let assignedTier2 = standingTiers[standingTiers.length - 1];
      for (const tier of standingTiers) {
        if (avgScore2 >= tier.minAveragePercentage) {
          assignedTier2 = tier;
          break;
        }
      }
      const earnedTestBadges2 = [];
      studentSubmissions2.forEach((subm) => {
        testBadges.forEach((rule) => {
          if (subm.percentage >= rule.minPercentage) {
            earnedTestBadges2.push({ ruleId: rule.id, name: rule.name, percentage: subm.percentage, iconName: rule.iconName });
          }
        });
      });
      const earnedOverallBadges2 = overallBadges.filter(
        (rule) => rule.criteriaType === "bonusPoints" && (student2.bonusPoints || 0) >= rule.thresholdValue || rule.criteriaType === "averageScore" && avgScore2 >= rule.thresholdValue
      );
      const studentClass2 = pgClasses.find((c) => c.id === student2.classId);
      const studentDiv2 = pgDivisions.find((d) => d.id === student2.divisionId);
      return res.json({
        student: {
          ...publicUser(student2),
          className: studentClass2?.name || null,
          divisionName: studentDiv2?.name || null,
          averagePercentage: avgScore2,
          academicStanding: assignedTier2
        },
        linkedParent: linkedParentUser2 ? {
          id: linkedParentUser2.id,
          name: linkedParentUser2.name,
          email: linkedParentUser2.email,
          phone: linkedParentUser2.phone || null,
          relationship: "Primary Guardian",
          username: linkedParentUser2.username
        } : null,
        academicStanding: assignedTier2,
        earnedTestBadges: earnedTestBadges2,
        earnedOverallBadges: earnedOverallBadges2,
        totalSubmissions: totalExams2
      });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const student = req.user;
  const linkedParentUser = users.find(
    (u) => u.role === "parent" && (u.id === student.parentId || u.childrenIds && u.childrenIds.includes(student.id))
  );
  const studentSubmissions = getActiveSubmissions().filter((s) => s.studentId === student.id);
  const totalExams = studentSubmissions.length;
  const avgScore = totalExams > 0 ? Math.round(studentSubmissions.reduce((acc, curr) => acc + curr.percentage, 0) / totalExams) : student.bonusPoints ? Math.min(100, Math.round(student.bonusPoints / 3)) : 85;
  let assignedTier = academicConfig.standingTiers[academicConfig.standingTiers.length - 1];
  for (const tier of academicConfig.standingTiers) {
    if (avgScore >= tier.minAveragePercentage) {
      assignedTier = tier;
      break;
    }
  }
  const earnedTestBadges = [];
  studentSubmissions.forEach((subm) => {
    academicConfig.testBadges.forEach((rule) => {
      if (subm.percentage >= rule.minPercentage) {
        earnedTestBadges.push({
          ruleId: rule.id,
          name: rule.name,
          examTitle: subm.examTitle,
          percentage: subm.percentage,
          iconName: rule.iconName
        });
      }
    });
  });
  const earnedOverallBadges = [];
  academicConfig.overallBadges.forEach((rule) => {
    if (rule.criteriaType === "bonusPoints" && (student.bonusPoints || 0) >= rule.thresholdValue) {
      earnedOverallBadges.push(rule);
    } else if (rule.criteriaType === "averageScore" && avgScore >= rule.thresholdValue) {
      earnedOverallBadges.push(rule);
    }
  });
  const studentClass = classes.find((c) => c.id === student.classId);
  const studentDiv = divisions.find((d) => d.id === student.divisionId);
  res.json({
    student: {
      ...publicUser(student),
      className: studentClass?.name || null,
      divisionName: studentDiv?.name || null,
      averagePercentage: avgScore,
      academicStanding: assignedTier
    },
    linkedParent: linkedParentUser ? {
      id: linkedParentUser.id,
      name: linkedParentUser.name,
      email: linkedParentUser.email,
      phone: linkedParentUser.phone || null,
      relationship: "Primary Guardian",
      username: linkedParentUser.username
    } : null,
    academicStanding: assignedTier,
    badges: {
      testBadges: earnedTestBadges,
      overallBadges: earnedOverallBadges
    }
  });
});
app.get("/api/exams/:id/take", requireAuth, requireRole("student"), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const { id: id2 } = req.params;
      const student2 = req.user;
      const repos = runtimeStorage.getRepositories();
      const exam2 = await repos.exams.findById(id2);
      if (!exam2) return res.status(404).json({ error: "Exam not found" });
      const existingSub = await repos.attemptsAndSubmissions.findActiveSubmission(exam2.id, student2.id);
      const { matchesClass, matchesDiv } = doesExamMatchStudent(exam2, student2);
      if (exam2.status !== "published") {
        return res.status(403).json({ error: "This examination is not currently published.", locked: true });
      }
      if (!matchesClass || !matchesDiv) {
        return res.status(403).json({ error: "This examination is not assigned to your class or division.", locked: true });
      }
      if (existingSub) {
        return res.status(403).json({ error: "You have already submitted this examination.", locked: true });
      }
      const now3 = /* @__PURE__ */ new Date();
      if (now3 < new Date(exam2.startTime)) {
        return res.status(403).json({ error: "This examination has not started yet.", locked: true });
      }
      if (now3 > new Date(exam2.endTime)) {
        return res.status(403).json({ error: "The examination window has closed.", locked: true });
      }
      let attempt2 = await repos.attemptsAndSubmissions.createOrGetAttempt({
        id: `att-${Date.now()}-${crypto4.randomBytes(3).toString("hex")}`,
        examId: exam2.id,
        studentId: student2.id,
        startedAt: now3.toISOString(),
        savedAnswers: {},
        serverViolationCount: 0,
        processedEventIds: [],
        status: "in_progress",
        rescheduled: false
      });
      const timing2 = getAttemptTiming(exam2, attempt2, now3.getTime());
      const serverViolationCount2 = Number(attempt2.serverViolationCount) || 0;
      if (attempt2.status === "completed" || attempt2.status === "expired" || timing2.isExpired) {
        if (attempt2.status === "in_progress" && timing2.isExpired) {
          const expiredAttempt = await repos.attemptsAndSubmissions.markAttemptExpired(attempt2.id);
          if (expiredAttempt) attempt2 = expiredAttempt;
        }
        return res.status(403).json({
          error: attempt2.status === "completed" ? "Exam attempt is already completed." : "Your personal examination timer has expired. This attempt is now locked.",
          locked: true,
          expired: true,
          withinGrace: attempt2.status !== "completed" && !timing2.isBeyondGrace,
          attemptStatus: attempt2.status === "completed" ? "completed" : "expired",
          remainingSeconds: 0,
          serverViolationCount: serverViolationCount2,
          attempt: {
            id: attempt2.id,
            startedAt: attempt2.startedAt,
            savedAnswers: attempt2.savedAnswers || {},
            remainingSeconds: 0,
            serverViolationCount: serverViolationCount2,
            status: attempt2.status === "completed" ? "completed" : "expired"
          }
        });
      }
      const sanitizedQuestions2 = (exam2.questions || []).map((q) => {
        const canonicalType = normalizeQuestionType(q.type, "single") || q.type;
        return {
          id: q.id,
          text: q.text,
          type: canonicalType,
          options: safeOptionsArray(q.options),
          points: getQuestionPoints(q, 1),
          imageUrl: q.imageUrl
        };
      });
      return res.json({
        exam: {
          id: exam2.id,
          title: exam2.title,
          description: exam2.description,
          subjectId: exam2.subjectId,
          classId: exam2.classId,
          divisionId: exam2.divisionId,
          teacherId: exam2.teacherId,
          durationMinutes: timing2.durationMinutes,
          totalMarks: exam2.totalMarks,
          passingScore: exam2.passingScore,
          endTime: exam2.endTime,
          questions: sanitizedQuestions2
        },
        questions: sanitizedQuestions2,
        attempt: {
          id: attempt2.id,
          startedAt: attempt2.startedAt,
          savedAnswers: attempt2.savedAnswers || {},
          remainingSeconds: timing2.remainingSeconds,
          serverViolationCount: serverViolationCount2,
          status: attempt2.status
        }
      });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { id } = req.params;
  const student = req.user;
  const exam = exams.find((e) => e.id === id);
  if (!exam) return res.status(404).json({ error: "Exam not found" });
  const check = canStudentTakeExam(student, exam);
  if (!check.allowed) {
    return res.status(check.status).json({ error: check.error, locked: check.status === 403 });
  }
  let attempt = getActiveExamAttempt(exam.id, student.id);
  const now2 = /* @__PURE__ */ new Date();
  if (!attempt) {
    attempt = {
      id: `att-${Date.now()}-${crypto4.randomBytes(3).toString("hex")}`,
      examId: exam.id,
      studentId: student.id,
      startedAt: now2.toISOString(),
      savedAnswers: {},
      serverViolationCount: 0,
      processedEventIds: [],
      status: "in_progress"
    };
    examAttempts.push(attempt);
    saveStateToDisk();
  }
  const timing = getAttemptTiming(exam, attempt, now2.getTime());
  const serverViolationCount = Math.max(
    Number(attempt.serverViolationCount) || 0,
    getExamCheatingAuditsForAttempt(student.id, exam.id, attempt.id).length
  );
  if (attempt.status === "completed" || attempt.status === "expired" || timing.isExpired) {
    if (attempt.status === "in_progress" && timing.isExpired) {
      attempt.status = "expired";
      attempt.expiredAt = now2.toISOString();
      saveStateToDisk();
    }
    return res.status(403).json({
      error: attempt.status === "completed" ? "Exam attempt is already completed." : "Your personal examination timer has expired. This attempt is now locked.",
      locked: true,
      expired: true,
      withinGrace: attempt.status !== "completed" && !timing.isBeyondGrace,
      attemptStatus: attempt.status === "completed" ? "completed" : "expired",
      remainingSeconds: 0,
      serverViolationCount,
      attempt: {
        id: attempt.id,
        startedAt: attempt.startedAt,
        savedAnswers: attempt.savedAnswers || {},
        remainingSeconds: 0,
        serverViolationCount,
        status: attempt.status === "completed" ? "completed" : "expired"
      }
    });
  }
  const sanitizedQuestions = (exam.questions || []).map((q) => {
    const canonicalType = normalizeQuestionType(q.type, "single") || q.type;
    return {
      id: q.id,
      text: q.text,
      type: canonicalType,
      options: safeOptionsArray(q.options),
      points: getQuestionPoints(q, 1),
      imageUrl: q.imageUrl
    };
  });
  res.json({
    exam: {
      id: exam.id,
      title: exam.title,
      description: exam.description,
      subjectName: exam.subjectName,
      className: exam.className,
      divisionName: exam.divisionName,
      teacherName: exam.teacherName,
      durationMinutes: timing.durationMinutes,
      totalMarks: exam.totalMarks,
      passingScore: exam.passingScore,
      endTime: exam.endTime,
      questions: sanitizedQuestions
    },
    questions: sanitizedQuestions,
    attempt: {
      id: attempt.id,
      startedAt: attempt.startedAt,
      savedAnswers: attempt.savedAnswers || {},
      remainingSeconds: timing.remainingSeconds,
      serverViolationCount,
      status: attempt.status
    }
  });
});
app.put("/api/exams/:id/attempt/answers", requireAuth, requireRole("student"), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const { id: id2 } = req.params;
      const { answers: answers2 } = req.body;
      const student2 = req.user;
      if (!answers2 || typeof answers2 !== "object" || Array.isArray(answers2)) {
        return res.status(400).json({ error: "answers object is required." });
      }
      const repos = runtimeStorage.getRepositories();
      const exam2 = await repos.exams.findById(id2);
      if (!exam2) return res.status(404).json({ error: "Exam not found" });
      const { matchesClass, matchesDiv } = doesExamMatchStudent(exam2, student2);
      if (exam2.status !== "published" || !matchesClass || !matchesDiv) {
        return res.status(403).json({ error: "Not authorized to access this exam.", locked: true });
      }
      const existingSub = await repos.attemptsAndSubmissions.findActiveSubmission(exam2.id, student2.id);
      if (existingSub) {
        return res.status(403).json({ error: "You have already submitted this examination.", locked: true });
      }
      const attempt2 = await repos.attemptsAndSubmissions.createOrGetAttempt({
        id: `att-${Date.now()}-${crypto4.randomBytes(3).toString("hex")}`,
        examId: id2,
        studentId: student2.id,
        startedAt: (/* @__PURE__ */ new Date()).toISOString(),
        savedAnswers: {},
        serverViolationCount: 0,
        processedEventIds: [],
        status: "in_progress",
        rescheduled: false
      });
      if (attempt2.status === "completed") {
        return res.status(400).json({ error: "Exam attempt is already closed.", locked: true, attemptStatus: "completed" });
      }
      const timing2 = getAttemptTiming(exam2, attempt2, Date.now());
      if (attempt2.status === "expired" || timing2.isExpired) {
        return res.status(403).json({
          error: "Your personal examination timer has expired. Further answer updates are not permitted.",
          locked: true,
          expired: true,
          attemptStatus: "expired"
        });
      }
      const updatedAttempt = await repos.attemptsAndSubmissions.saveAttemptAnswers(
        attempt2.id,
        answers2,
        void 0,
        { studentId: student2.id, now: /* @__PURE__ */ new Date() }
      );
      return res.json({
        success: true,
        savedAt: (/* @__PURE__ */ new Date()).toISOString(),
        remainingSeconds: timing2.remainingSeconds,
        answerCount: Object.keys(updatedAttempt?.savedAnswers || {}).length
      });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { id } = req.params;
  const { answers } = req.body;
  const student = req.user;
  if (!answers || typeof answers !== "object" || Array.isArray(answers)) {
    return res.status(400).json({ error: "answers object is required." });
  }
  const exam = exams.find((e) => e.id === id);
  const eligibility = canStudentTakeExam(student, exam);
  if (!eligibility.allowed) {
    return res.status(eligibility.status).json({ error: eligibility.error, locked: eligibility.status === 403 });
  }
  let attempt = getActiveExamAttempt(id, student.id);
  if (!attempt) {
    attempt = {
      id: `att-${Date.now()}-${crypto4.randomBytes(3).toString("hex")}`,
      examId: id,
      studentId: student.id,
      startedAt: (/* @__PURE__ */ new Date()).toISOString(),
      savedAnswers: {},
      serverViolationCount: 0,
      processedEventIds: [],
      status: "in_progress"
    };
    examAttempts.push(attempt);
  }
  if (attempt.status === "completed") {
    return res.status(400).json({ error: "Exam attempt is already closed.", locked: true, attemptStatus: "completed" });
  }
  const timing = getAttemptTiming(exam, attempt, Date.now());
  if (attempt.status === "expired" || timing.isExpired) {
    return res.status(403).json({
      error: "Your personal examination timer has expired. Further answer updates are not permitted.",
      locked: true,
      expired: true,
      attemptStatus: "expired"
    });
  }
  attempt.savedAnswers = { ...attempt.savedAnswers || {}, ...answers };
  attempt.updatedAt = (/* @__PURE__ */ new Date()).toISOString();
  saveStateToDisk();
  res.json({
    success: true,
    savedAt: attempt.updatedAt,
    remainingSeconds: timing.remainingSeconds,
    answerCount: Object.keys(attempt.savedAnswers).length
  });
});
app.post("/api/exams/:id/submit", requireAuth, requireRole("student"), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const { id: id2 } = req.params;
      const { answers: answers2, cheatingLog: cheatingLog2 } = req.body;
      const student2 = req.user;
      const idempotencyKey2 = req.headers["idempotency-key"] || req.body?.idempotencyKey;
      const repos = runtimeStorage.getRepositories();
      const exam2 = await repos.exams.findById(id2);
      if (!exam2) return res.status(404).json({ error: "Exam not found" });
      if (idempotencyKey2) {
        const existing = await repos.attemptsAndSubmissions.findByIdempotencyKey(exam2.id, student2.id, idempotencyKey2);
        if (existing) {
          return res.status(200).json({
            message: "Submission replayed idempotently",
            score: existing.score,
            totalMarks: existing.totalMarks,
            percentage: existing.percentage,
            passed: existing.passed,
            submission: existing,
            result: {
              score: existing.score,
              totalMarks: existing.totalMarks,
              percentage: existing.percentage,
              passed: existing.passed,
              bonusPointsAwarded: existing.bonusPointsAwarded,
              cheatingFlagged: existing.cheatingFlagged
            },
            idempotentReplay: true
          });
        }
      }
      const { matchesClass: matchesClass2, matchesDiv: matchesDiv2 } = doesExamMatchStudent(exam2, student2);
      if (exam2.status !== "published" || !matchesClass2 || !matchesDiv2) {
        return res.status(403).json({ error: "Not authorized to submit this examination.", locked: true });
      }
      const alreadySubmitted2 = await repos.attemptsAndSubmissions.findActiveSubmission(exam2.id, student2.id);
      if (alreadySubmitted2) {
        return res.status(409).json({ error: "You have already submitted this examination.", submission: alreadySubmitted2 });
      }
      const attempt2 = await repos.attemptsAndSubmissions.getActiveAttempt(exam2.id, student2.id);
      const effectiveAnswers2 = answers2 && typeof answers2 === "object" && !Array.isArray(answers2) ? { ...attempt2?.savedAnswers || {}, ...answers2 } : { ...attempt2?.savedAnswers || {} };
      const questions2 = Array.isArray(exam2.questions) ? exam2.questions : [];
      let score2 = 0;
      let totalMarks2 = 0;
      let hasSubjectiveQuestions2 = false;
      const questionEvaluations2 = {};
      questions2.forEach((q) => {
        const ans = effectiveAnswers2[q.id];
        const evalRes = gradeQuestionResponse(q, ans);
        totalMarks2 += evalRes.maxPoints;
        score2 += evalRes.awardedPoints;
        if (evalRes.pendingManual) hasSubjectiveQuestions2 = true;
        questionEvaluations2[q.id] = {
          canonicalType: evalRes.canonicalType,
          maxPoints: evalRes.maxPoints,
          awardedPoints: evalRes.awardedPoints,
          isCorrect: evalRes.isCorrect,
          pendingManual: evalRes.pendingManual
        };
      });
      const clampedScore2 = totalMarks2 > 0 ? Math.max(0, Math.min(totalMarks2, Math.round(score2 * 100) / 100)) : 0;
      const percentage2 = totalMarks2 > 0 && Number.isFinite(clampedScore2) ? Math.max(0, Math.min(100, Math.round(clampedScore2 / totalMarks2 * 100))) : 0;
      const rawPassScore2 = exam2.passingScore !== void 0 && exam2.passingScore !== null ? Number(exam2.passingScore) : 40;
      const effectivePassingScore2 = Number.isFinite(rawPassScore2) ? rawPassScore2 : 40;
      const evaluationStatus2 = hasSubjectiveQuestions2 ? "pending_manual" : "evaluated";
      const passed2 = hasSubjectiveQuestions2 ? null : percentage2 >= effectivePassingScore2;
      const bonusAwarded2 = hasSubjectiveQuestions2 ? 0 : percentage2;
      const clientViolationCount2 = Math.max(0, Number(cheatingLog2?.violationCount) || 0);
      const violationCount2 = Math.max(Number(attempt2?.serverViolationCount) || 0, clientViolationCount2);
      const cheatingFlagged2 = violationCount2 >= 3 || cheatingLog2?.cheatingFlagged === true;
      const submittedIso2 = (/* @__PURE__ */ new Date()).toISOString();
      const created = await repos.attemptsAndSubmissions.createSubmission(
        {
          id: `subm-${Date.now()}-${crypto4.randomBytes(2).toString("hex")}`,
          examId: exam2.id,
          studentId: student2.id,
          classId: exam2.classId,
          divisionId: exam2.divisionId,
          answers: effectiveAnswers2,
          questionEvaluations: questionEvaluations2,
          evaluationStatus: evaluationStatus2,
          status: hasSubjectiveQuestions2 ? "pending_evaluation" : "evaluated",
          manualGrades: {},
          feedback: {},
          score: clampedScore2,
          totalMarks: totalMarks2,
          percentage: percentage2,
          passed: passed2,
          bonusPointsAwarded: bonusAwarded2,
          bonusPointsReversed: false,
          submittedAt: submittedIso2,
          cheatingFlagged: cheatingFlagged2,
          cheatingDetails: {
            violationCount: violationCount2,
            blurTimestamps: cheatingLog2?.blurTimestamps || [],
            reason: cheatingFlagged2 ? `Exceeded 2 window blur warnings (Total ${violationCount2} focus losses detected). Exam force-submitted.` : violationCount2 > 0 ? `${violationCount2} minor focus loss warnings logged.` : "Clean session with no tab switches."
          },
          rescheduled: false,
          deleted: false,
          idempotencyKey: idempotencyKey2 || null
        },
        void 0,
        { now: /* @__PURE__ */ new Date(), enforceDeadline: true }
      );
      if (cheatingFlagged2 || violationCount2 > 0) {
        await repos.attemptsAndSubmissions.recordCheatingAudit({
          id: `cht-${Date.now()}-${crypto4.randomBytes(2).toString("hex")}`,
          attemptId: attempt2?.id || null,
          superseded: false,
          timestamp: submittedIso2,
          studentId: student2.id,
          studentName: student2.name,
          studentRollNo: student2.rollNo || "NRES-ST-001",
          examId: exam2.id,
          examTitle: exam2.title,
          violationCount: violationCount2,
          actionTaken: cheatingFlagged2 ? "Flagged & Force-Submitted" : violationCount2 === 2 ? "Warning 2" : "Warning 1",
          details: cheatingFlagged2 ? "Exceeded 2 window blur warnings. Force-submitted with malpractice cheating flag." : `${violationCount2} window focus losses recorded during exam session.`
        });
      }
      const [hydratedCreated] = await hydratePgSubmissions([created]);
      const honorsUpdate = await syncAndGetStudentHonors(student2.id).catch(() => null);
      await recordPlatformAudit({
        actorId: student2.id,
        actorRole: "student",
        action: "exam_submitted",
        targetType: "submission",
        targetId: created.id,
        details: { examId: exam2.id, percentage: created.percentage, passed: created.passed }
      });
      await notifyStudentExamEvent(exam2, student2, "submitted", created.id);
      if (created.evaluationStatus === "evaluated") {
        await notifyStudentExamEvent(exam2, student2, "results_published", created.id);
      }
      return res.status(201).json({
        message: "Examination submitted and graded",
        score: created.score,
        totalMarks: created.totalMarks,
        percentage: created.percentage,
        passed: created.passed,
        submission: hydratedCreated,
        honorsSummary: honorsUpdate ? {
          earnedBadgesCount: honorsUpdate.earnedBadges.length,
          issuedCertificatesCount: honorsUpdate.issuedCertificates.length
        } : void 0,
        result: {
          score: created.score,
          totalMarks: created.totalMarks,
          percentage: created.percentage,
          passed: created.passed,
          bonusPointsAwarded: created.bonusPointsAwarded,
          cheatingFlagged: created.cheatingFlagged
        }
      });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { id } = req.params;
  const { answers, cheatingLog } = req.body;
  const student = req.user;
  const idempotencyKey = req.headers["idempotency-key"] || req.body?.idempotencyKey;
  const exam = exams.find((e) => e.id === id);
  if (!exam) return res.status(404).json({ error: "Exam not found" });
  const activeSubs = getActiveSubmissions();
  if (idempotencyKey) {
    const existing = activeSubs.find(
      (s) => s.idempotencyKey === idempotencyKey && s.studentId === student.id && s.examId === exam.id
    );
    if (existing) {
      return res.status(200).json({
        message: "Submission replayed idempotently",
        score: existing.score,
        totalMarks: existing.totalMarks,
        percentage: existing.percentage,
        passed: existing.passed,
        submission: existing,
        result: {
          score: existing.score,
          totalMarks: existing.totalMarks,
          percentage: existing.percentage,
          passed: existing.passed,
          bonusPointsAwarded: existing.bonusPointsAwarded,
          cheatingFlagged: existing.cheatingFlagged
        },
        idempotentReplay: true
      });
    }
  }
  if (exam.status !== "published") {
    return res.status(400).json({ error: "Cannot submit a non-published or draft examination." });
  }
  const now2 = /* @__PURE__ */ new Date();
  if (exam.startTime && now2 < new Date(exam.startTime)) {
    return res.status(400).json({ error: "Examination window has not opened yet." });
  }
  const { matchesClass, matchesDiv } = doesExamMatchStudent(exam, student);
  if (!matchesClass || !matchesDiv) {
    return res.status(403).json({ error: "This examination is not assigned to your class and division." });
  }
  const alreadySubmitted = activeSubs.find((s) => s.examId === exam.id && s.studentId === student.id);
  if (alreadySubmitted) {
    if (idempotencyKey) {
      return res.status(200).json({
        message: "Submission replayed idempotently",
        score: alreadySubmitted.score,
        totalMarks: alreadySubmitted.totalMarks,
        percentage: alreadySubmitted.percentage,
        passed: alreadySubmitted.passed,
        submission: alreadySubmitted,
        result: {
          score: alreadySubmitted.score,
          totalMarks: alreadySubmitted.totalMarks,
          percentage: alreadySubmitted.percentage,
          passed: alreadySubmitted.passed,
          bonusPointsAwarded: alreadySubmitted.bonusPointsAwarded,
          cheatingFlagged: alreadySubmitted.cheatingFlagged
        },
        idempotentReplay: true
      });
    }
    return res.status(409).json({ error: "You have already submitted this exam. Duplicate submissions are not permitted." });
  }
  const attempt = getActiveExamAttempt(exam.id, student.id);
  if (attempt && attempt.status === "completed") {
    return res.status(409).json({ error: "Exam attempt is already completed and cannot accept further submissions.", locked: true });
  }
  const timing = getAttemptTiming(exam, attempt, now2.getTime());
  if (timing.isBeyondGrace) {
    return res.status(403).json({
      error: "Submission rejected: your personal examination timer and transmission grace window have expired.",
      locked: true,
      expired: true
    });
  }
  const effectiveAnswers = answers !== void 0 && answers !== null && typeof answers === "object" && !Array.isArray(answers) ? answers : attempt?.savedAnswers || {};
  let score = 0;
  let computedTotal = 0;
  let hasSubjectiveQuestions = false;
  const questionEvaluations = {};
  const questions = exam.questions || [];
  questions.forEach((q) => {
    const studentAns = effectiveAnswers ? effectiveAnswers[q.id] : void 0;
    const evalRes = gradeQuestionResponse(q, studentAns);
    computedTotal += evalRes.maxPoints;
    if (evalRes.pendingManual) {
      hasSubjectiveQuestions = true;
    } else {
      score += evalRes.awardedPoints;
    }
    questionEvaluations[q.id] = {
      canonicalType: evalRes.canonicalType,
      maxPoints: evalRes.maxPoints,
      awardedPoints: evalRes.awardedPoints,
      isCorrect: evalRes.isCorrect,
      pendingManual: evalRes.pendingManual
    };
  });
  const totalMarks = questions.length > 0 ? computedTotal : getQuestionPoints({ points: exam.totalMarks }, 0);
  const clampedScore = totalMarks > 0 ? Math.max(0, Math.min(totalMarks, Math.round(score * 100) / 100)) : 0;
  const percentage = totalMarks > 0 && Number.isFinite(clampedScore) ? Math.max(0, Math.min(100, Math.round(clampedScore / totalMarks * 100))) : 0;
  const rawPassScore = exam.passingScore !== void 0 && exam.passingScore !== null ? Number(exam.passingScore) : 40;
  const effectivePassingScore = Number.isFinite(rawPassScore) ? rawPassScore : 40;
  const evaluationStatus = hasSubjectiveQuestions ? "pending_manual" : "evaluated";
  const passed = hasSubjectiveQuestions ? null : percentage >= effectivePassingScore;
  const bonusAwarded = hasSubjectiveQuestions ? 0 : percentage;
  if (bonusAwarded > 0) {
    student.bonusPoints = (Number(student.bonusPoints) || 0) + bonusAwarded;
  }
  const serverAuditEntries = getExamCheatingAuditsForAttempt(student.id, exam.id, attempt?.id || null);
  const serverMaxViolation = serverAuditEntries.reduce(
    (maxVal, entry) => Math.max(maxVal, Number(entry.violationCount) || 1),
    Number(attempt?.serverViolationCount) || 0
  );
  const clientViolationCount = Math.max(0, Number(cheatingLog?.violationCount) || 0);
  const violationCount = Math.max(serverMaxViolation, serverAuditEntries.length, clientViolationCount);
  const cheatingFlagged = violationCount >= 3 || cheatingLog?.cheatingFlagged === true;
  if (clientViolationCount > serverMaxViolation && violationCount > 0) {
    cheatingAudits.unshift({
      id: `cht-${Date.now()}-${crypto4.randomBytes(2).toString("hex")}`,
      attemptId: attempt?.id || null,
      superseded: false,
      timestamp: (/* @__PURE__ */ new Date()).toISOString(),
      studentId: student.id,
      studentName: student.name,
      studentRollNo: student.rollNo || "NRES-ST-001",
      examId: exam.id,
      examTitle: exam.title,
      violationCount,
      actionTaken: cheatingFlagged ? "Flagged & Force-Submitted" : violationCount === 2 ? "Warning 2" : "Warning 1",
      details: cheatingFlagged ? `Exceeded 2 window blur warnings. Force-submitted with malpractice cheating flag.` : `${violationCount} window focus losses recorded during exam session.`
    });
    if (cheatingAudits.length > 500) cheatingAudits.pop();
  }
  const submittedIso = (/* @__PURE__ */ new Date()).toISOString();
  const newSubmission = {
    id: `subm-${Date.now()}-${crypto4.randomBytes(2).toString("hex")}`,
    attemptId: attempt?.id || null,
    examId: exam.id,
    examTitle: exam.title,
    subjectName: exam.subjectName,
    studentId: student.id,
    studentName: student.name,
    studentRollNo: student.rollNo || "NRES-ST-001",
    classId: exam.classId,
    divisionId: exam.divisionId,
    answers: effectiveAnswers,
    questionEvaluations,
    hasSubjectiveQuestions,
    evaluationStatus,
    status: hasSubjectiveQuestions ? "pending_evaluation" : "evaluated",
    manualGrades: {},
    score: clampedScore,
    totalMarks,
    percentage,
    passed,
    bonusPointsAwarded: bonusAwarded,
    bonusPointsReversed: false,
    submittedAt: submittedIso,
    cheatingFlagged,
    cheatingDetails: {
      violationCount,
      blurTimestamps: cheatingLog?.blurTimestamps || [],
      reason: cheatingFlagged ? `Exceeded 2 window blur warnings (Total ${violationCount} focus losses detected). Exam force-submitted.` : violationCount > 0 ? `${violationCount} minor focus loss warnings logged.` : "Clean session with no tab switches."
    },
    rescheduled: false,
    idempotencyKey: idempotencyKey || null
  };
  submissions.unshift(newSubmission);
  if (attempt) {
    attempt.status = "completed";
    attempt.completedAt = submittedIso;
    attempt.serverViolationCount = violationCount;
  } else {
    examAttempts.push({
      id: `att-${Date.now()}-${crypto4.randomBytes(3).toString("hex")}`,
      examId: exam.id,
      studentId: student.id,
      startedAt: submittedIso,
      completedAt: submittedIso,
      savedAnswers: effectiveAnswers,
      serverViolationCount: violationCount,
      processedEventIds: [],
      status: "completed"
    });
  }
  await notifyStudentExamEvent(exam, student, "submitted", newSubmission.id);
  if (!hasSubjectiveQuestions) {
    await notifyStudentExamEvent(exam, student, "results_published", newSubmission.id);
  }
  saveStateToDisk();
  res.status(201).json({
    message: hasSubjectiveQuestions ? "Examination submitted; objective questions graded and subjective responses queued for manual evaluation" : "Examination submitted and auto-graded successfully",
    score: clampedScore,
    totalMarks,
    percentage,
    passed,
    evaluationStatus,
    submission: newSubmission,
    result: {
      score: clampedScore,
      totalMarks,
      percentage,
      passed,
      evaluationStatus,
      hasSubjectiveQuestions,
      bonusPointsAwarded: bonusAwarded,
      newTotalBonusPoints: student.bonusPoints,
      cheatingFlagged,
      violationCount,
      isWindowClosed: /* @__PURE__ */ new Date() > new Date(exam.endTime)
    }
  });
});
app.get("/api/exams/:id/review", requireAuth, async (req, res) => {
  if (isPostgresMode()) {
    try {
      const { id: id2 } = req.params;
      const caller2 = req.user;
      const repos = runtimeStorage.getRepositories();
      const exam2 = await repos.exams.findById(id2);
      if (!exam2) return res.status(404).json({ error: "Exam not found" });
      let submission2 = null;
      if (caller2.role === "student") {
        submission2 = await repos.attemptsAndSubmissions.findActiveSubmission(id2, caller2.id);
      } else if (caller2.role === "parent") {
        const studentIdQuery = req.query.studentId || "";
        const childIds = await repos.userAuth.getLinkedChildIds(caller2.id);
        if (studentIdQuery) {
          if (!childIds.includes(studentIdQuery)) {
            return res.status(403).json({ error: "Access denied: you can only review submissions for your linked children." });
          }
          submission2 = await repos.attemptsAndSubmissions.findActiveSubmission(id2, studentIdQuery);
        } else {
          for (const cid of childIds) {
            submission2 = await repos.attemptsAndSubmissions.findActiveSubmission(id2, cid);
            if (submission2) break;
          }
        }
      } else if (caller2.role === "teacher") {
        const examClassId = exam2.classId || "";
        if (exam2.teacherId !== caller2.id && !canTeacherAccessClass(caller2, examClassId)) {
          return res.status(403).json({ error: "Access denied: you are not authorized to review submissions for this examination." });
        }
        const studentIdQuery = req.query.studentId || "";
        if (studentIdQuery) {
          const targetStudent = await repos.userAuth.findById(studentIdQuery);
          if (targetStudent && !canTeacherAccessClass(caller2, targetStudent.classId)) {
            return res.status(403).json({ error: "Access denied: student is outside your assigned classes." });
          }
          submission2 = await repos.attemptsAndSubmissions.findActiveSubmission(id2, studentIdQuery);
        } else {
          const list = await repos.attemptsAndSubmissions.listSubmissions({ examId: id2 }, { page: 1, limit: 100 });
          submission2 = list.items.find((s) => canTeacherAccessClass(caller2, s.classId)) || null;
        }
      } else if (caller2.role === "superadmin") {
        const studentIdQuery = req.query.studentId || "";
        if (studentIdQuery) {
          submission2 = await repos.attemptsAndSubmissions.findActiveSubmission(id2, studentIdQuery);
        } else {
          const list = await repos.attemptsAndSubmissions.listSubmissions({ examId: id2 }, { page: 1, limit: 1 });
          submission2 = list.items[0] || null;
        }
      }
      if (!submission2) {
        return res.status(404).json({ error: "No submission record found for this examination." });
      }
      const isWindowClosed2 = /* @__PURE__ */ new Date() > new Date(exam2.endTime);
      if ((caller2.role === "student" || caller2.role === "parent") && !isWindowClosed2) {
        return res.status(403).json({
          error: "Exam review is locked until the entire examination window closes.",
          locked: true,
          windowClosesAt: exam2.endTime
        });
      }
      const reviewQuestions = (exam2.questions || []).map((q) => {
        const studentAnswer = submission2.answers?.[q.id] ?? null;
        const evalRes = gradeQuestionResponse(q, studentAnswer, submission2.manualGrades?.[q.id]);
        return {
          id: q.id,
          text: q.text,
          type: evalRes.canonicalType,
          options: safeOptionsArray(q.options),
          points: evalRes.maxPoints,
          awardedPoints: evalRes.awardedPoints,
          pendingManual: evalRes.pendingManual,
          studentAnswer,
          correctAnswer: evalRes.canonicalType === "subjective" ? void 0 : q.correctAnswer,
          explanation: q.explanation || null,
          isCorrect: evalRes.isCorrect
        };
      });
      return res.json({
        exam: {
          id: exam2.id,
          title: exam2.title,
          subjectId: exam2.subjectId,
          classId: exam2.classId,
          divisionId: exam2.divisionId,
          totalMarks: exam2.totalMarks,
          passingScore: exam2.passingScore,
          endTime: exam2.endTime
        },
        submission: submission2,
        questions: reviewQuestions
      });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { id } = req.params;
  const caller = req.user;
  const exam = exams.find((e) => e.id === id);
  if (!exam) return res.status(404).json({ error: "Exam not found" });
  const activeSubs = getActiveSubmissions();
  let submission = null;
  if (caller.role === "student") {
    submission = activeSubs.find((s) => s.examId === id && s.studentId === caller.id);
  } else if (caller.role === "parent") {
    const studentIdQuery = req.query.studentId || "";
    if (studentIdQuery) {
      const targetStudent = users.find((u) => u.id === studentIdQuery);
      if (!targetStudent || !canParentAccessStudent(caller, targetStudent)) {
        return res.status(403).json({ error: "Access denied: you can only review submissions for your linked children." });
      }
      submission = activeSubs.find((s) => s.examId === id && s.studentId === studentIdQuery);
    } else {
      const childIds = getParentLinkedChildIds(caller);
      submission = activeSubs.find((s) => s.examId === id && childIds.has(s.studentId));
    }
  } else if (caller.role === "teacher") {
    const examClassId = exam.classId || exam.targetClassId || "";
    if (exam.teacherId !== caller.id && !canTeacherAccessClass(caller, examClassId)) {
      return res.status(403).json({ error: "Access denied: you are not authorized to review submissions for this examination." });
    }
    const studentIdQuery = req.query.studentId || "";
    if (studentIdQuery) {
      const targetStudent = users.find((u) => u.id === studentIdQuery && u.role === "student");
      if (targetStudent && !canTeacherAccessClass(caller, targetStudent.classId)) {
        return res.status(403).json({ error: "Access denied: student is outside your assigned classes." });
      }
      submission = activeSubs.find((s) => s.examId === id && s.studentId === studentIdQuery);
    } else {
      submission = activeSubs.find((s) => s.examId === id && canTeacherAccessClass(caller, s.classId));
    }
  } else if (caller.role === "superadmin") {
    const studentIdQuery = req.query.studentId || "";
    submission = studentIdQuery ? activeSubs.find((s) => s.examId === id && s.studentId === studentIdQuery) : activeSubs.find((s) => s.examId === id);
  }
  if (!submission) {
    return res.status(404).json({ error: "No submission found for this exam." });
  }
  const nowTime = /* @__PURE__ */ new Date();
  const hasEndTime = Boolean(exam.endTime);
  const endTime = hasEndTime ? new Date(exam.endTime) : null;
  const isWindowClosed = !hasEndTime || !endTime || isNaN(endTime.getTime()) || nowTime >= endTime;
  const isStaff = caller.role === "teacher" || caller.role === "superadmin";
  const isForced = isStaff && (req.query.force === "true" || req.query.force === "1");
  if (!isWindowClosed && !isStaff && !isForced) {
    return res.json({
      locked: true,
      message: "Detailed answer key and review are locked to prevent early answer sharing until the entire exam window concludes for all students.",
      windowClosesAt: exam.endTime,
      submission: {
        id: submission.id,
        examId: submission.examId,
        studentId: submission.studentId,
        score: submission.score,
        totalMarks: submission.totalMarks,
        percentage: submission.percentage,
        passed: submission.passed,
        submittedAt: submission.submittedAt
      },
      summary: {
        score: submission.score,
        totalMarks: submission.totalMarks,
        percentage: submission.percentage,
        passed: submission.passed,
        bonusPointsAwarded: submission.bonusPointsAwarded
      }
    });
  }
  const questionsWithAnswers = (exam.questions || []).map((q) => {
    const studentAnswer = submission.answers ? submission.answers[q.id] : void 0;
    const manualGrade = submission.manualGrades && typeof submission.manualGrades[q.id] === "number" ? submission.manualGrades[q.id] : void 0;
    const evalRes = gradeQuestionResponse(q, studentAnswer, manualGrade);
    return {
      id: q.id,
      text: q.text,
      type: normalizeQuestionType(q.type, "single") || q.type,
      options: safeOptionsArray(q.options),
      points: getQuestionPoints(q, 1),
      tolerance: q.tolerance,
      imageUrl: q.imageUrl,
      correctAnswer: q.correctAnswer,
      explanation: q.explanation,
      studentAnswer,
      awardedPoints: evalRes.awardedPoints,
      isCorrect: evalRes.isCorrect,
      pendingManual: evalRes.pendingManual,
      teacherFeedback: submission.feedback ? submission.feedback[q.id] : void 0
    };
  });
  res.json({
    locked: false,
    examTitle: exam.title,
    subjectName: exam.subjectName,
    submission,
    questions: questionsWithAnswers
  });
});
app.get("/api/parent/children", requireAuth, requireRole("parent", "superadmin"), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const repos = runtimeStorage.getRepositories();
      let targetParent2 = req.user;
      if (req.user.role === "superadmin") {
        const requestedParentId = typeof req.query.parentId === "string" ? req.query.parentId.trim() : "";
        if (requestedParentId) {
          const explicitParent = await repos.userAuth.findById(requestedParentId);
          if (!explicitParent) {
            return res.status(404).json({ error: "Selected parent account was not found." });
          }
          if (explicitParent.role !== "parent") {
            return res.status(400).json({ error: "Selected user ID is not a parent account." });
          }
          targetParent2 = await hydratePgUserForAuth(explicitParent);
        } else {
          return res.json({ parent: publicUser(req.user), children: [] });
        }
      }
      const childIds = await repos.userAuth.getLinkedChildIds(targetParent2.id);
      const [allCls, allDiv, ...childUsers] = await Promise.all([
        repos.academicStructure.listClasses(),
        repos.academicStructure.listDivisions(),
        ...childIds.map((cid) => repos.userAuth.findById(cid))
      ]);
      const childrenWithClasses2 = childUsers.filter((ch) => Boolean(ch && ch.role === "student")).map((ch) => {
        const cls = allCls.find((c) => c.id === ch.classId);
        const div = allDiv.find((d) => d.id === ch.divisionId);
        return {
          ...ch,
          className: cls?.name || "Standard 10",
          divisionName: div?.name || "Division A"
        };
      });
      return res.json({ parent: publicUser(targetParent2), children: childrenWithClasses2 });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  let targetParent = req.user;
  if (req.user.role === "superadmin") {
    const requestedParentId = typeof req.query.parentId === "string" ? req.query.parentId.trim() : "";
    if (requestedParentId) {
      const explicitParent = users.find((u) => u.id === requestedParentId);
      if (!explicitParent) {
        return res.status(404).json({ error: "Selected parent account was not found." });
      }
      if (explicitParent.role !== "parent") {
        return res.status(400).json({ error: "Selected user ID is not a parent account." });
      }
      targetParent = explicitParent;
    } else {
      return res.json({ parent: publicUser(req.user), children: [] });
    }
  }
  const children = users.filter((u) => u.role === "student" && canParentAccessStudent(targetParent, u));
  const childrenWithClasses = children.map((ch) => {
    const cls = classes.find((c) => c.id === ch.classId);
    const div = divisions.find((d) => d.id === ch.divisionId);
    return {
      ...publicUser(ch),
      className: cls?.name || "Standard 10",
      divisionName: div?.name || "Division A"
    };
  });
  res.json({ parent: publicUser(targetParent), children: childrenWithClasses });
});
app.get("/api/parent/child/:studentId/results", requireAuth, async (req, res) => {
  if (isPostgresMode()) {
    try {
      const { studentId: studentId2 } = req.params;
      const repos = runtimeStorage.getRepositories();
      const student2 = await repos.userAuth.findById(studentId2);
      if (!student2) return res.status(404).json({ error: "Child not found" });
      const callerChildIds = req.user.role === "parent" ? await repos.userAuth.getLinkedChildIds(req.user.id) : [];
      const allowed = req.user.role === "superadmin" || req.user.role === "parent" && callerChildIds.includes(student2.id) || req.user.role === "student" && req.user.id === student2.id || req.user.role === "teacher" && canTeacherAccessClass(req.user, student2.classId);
      if (!allowed) {
        return res.status(403).json({ error: "Access denied: You are not authorized to view this student's records." });
      }
      const [subsRes, allCls, allDiv] = await Promise.all([
        repos.attemptsAndSubmissions.listSubmissions({ studentId: studentId2 }, { page: 1, limit: 1e3 }),
        repos.academicStructure.listClasses(),
        repos.academicStructure.listDivisions()
      ]);
      const childSubmissions2 = await hydratePgSubmissions(subsRes.items.filter((s) => !s.rescheduled && !s.deleted));
      const childClass2 = allCls.find((c) => c.id === student2.classId);
      const childDiv2 = allDiv.find((d) => d.id === student2.divisionId);
      return res.json({
        student: {
          ...student2,
          className: childClass2?.name || "Standard 10",
          divisionName: childDiv2?.name || "Division A"
        },
        submissions: childSubmissions2,
        results: childSubmissions2
      });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { studentId } = req.params;
  const student = users.find((u) => u.id === studentId);
  if (!student) return res.status(404).json({ error: "Child not found" });
  if (!canParentAccessStudent(req.user, student)) {
    return res.status(403).json({ error: "Access denied: You are not authorized to view this student's records." });
  }
  const childSubmissions = getActiveSubmissions().filter((s) => s.studentId === studentId);
  const childClass = classes.find((c) => c.id === student.classId);
  const childDiv = divisions.find((d) => d.id === student.divisionId);
  res.json({
    student: {
      ...publicUser(student),
      className: childClass?.name || "Standard 10",
      divisionName: childDiv?.name || "Division A"
    },
    submissions: childSubmissions,
    results: childSubmissions
  });
});
app.get("/api/parent/children/:studentId/details", requireAuth, async (req, res) => {
  if (isPostgresMode()) {
    try {
      const { studentId: studentId2 } = req.params;
      const repos = runtimeStorage.getRepositories();
      const student2 = await repos.userAuth.findById(studentId2);
      if (!student2) return res.status(404).json({ error: "Child not found" });
      const callerChildIds = req.user.role === "parent" ? await repos.userAuth.getLinkedChildIds(req.user.id) : [];
      const allowed = req.user.role === "superadmin" || req.user.role === "parent" && callerChildIds.includes(student2.id) || req.user.role === "student" && req.user.id === student2.id || req.user.role === "teacher" && canTeacherAccessClass(req.user, student2.classId);
      if (!allowed) {
        return res.status(403).json({ error: "Access denied: You are not authorized to view this student's records." });
      }
      const [subsRes, pgClasses, pgDivisions] = await Promise.all([
        repos.attemptsAndSubmissions.listSubmissions({ studentId: studentId2 }, { page: 1, limit: 1e3 }),
        repos.academicStructure.listClasses(true),
        repos.academicStructure.listDivisions(void 0, true)
      ]);
      const childSubmissions2 = await hydratePgSubmissions(subsRes.items.filter((s) => !s.rescheduled && !s.deleted));
      const childClass2 = pgClasses.find((c) => c.id === student2.classId);
      const childDiv2 = pgDivisions.find((d) => d.id === student2.divisionId);
      return res.json({
        student: {
          ...student2,
          className: childClass2?.name || "Standard 10",
          divisionName: childDiv2?.name || "Division A"
        },
        submissions: childSubmissions2
      });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { studentId } = req.params;
  const student = users.find((u) => u.id === studentId);
  if (!student) return res.status(404).json({ error: "Child not found" });
  if (!canParentAccessStudent(req.user, student)) {
    return res.status(403).json({ error: "Access denied: You are not authorized to view this student's records." });
  }
  const childSubmissions = getActiveSubmissions().filter((s) => s.studentId === studentId);
  const childClass = classes.find((c) => c.id === student.classId);
  const childDiv = divisions.find((d) => d.id === student.divisionId);
  res.json({
    student: {
      ...publicUser(student),
      className: childClass?.name || "Standard 10",
      divisionName: childDiv?.name || "Division A"
    },
    submissions: childSubmissions
  });
});
app.get("/api/notices", requireAuth, async (req, res) => {
  try {
    const audience = typeof req.query.audience === "string" ? req.query.audience : void 0;
    const allUsersList = await loadAllUsersForNotifications();
    const callerFull = allUsersList.find((u) => u.id === req.user.id) || req.user;
    let rawNotices = [];
    let readNoticeIds = /* @__PURE__ */ new Set();
    if (isPostgresMode()) {
      await ensurePhase10Schema();
      rawNotices = await runtimeStorage.getRepositories().communications.listNotices(audience);
      const readsRes = await pool.query(`SELECT notice_id FROM notice_reads WHERE user_id = $1`, [req.user.id]).catch(() => ({ rows: [] }));
      readNoticeIds = new Set((readsRes.rows || []).map((r) => String(r.notice_id)));
    } else {
      rawNotices = [...schoolNotices];
      if (audience && typeof audience === "string") {
        const target = audience.toLowerCase();
        rawNotices = rawNotices.filter((n) => {
          const a = (n.targetAudience || "All").toLowerCase();
          return a === "all" || a === target || a.includes(target);
        });
      }
      for (const [nid, uids] of Object.entries(noticeReadsStore)) {
        if (Array.isArray(uids) && uids.includes(req.user.id)) {
          readNoticeIds.add(nid);
        }
      }
    }
    const filtered = rawNotices.filter((n) => isNoticeVisibleToUser(callerFull, n, allUsersList)).map((n) => ({
      ...n,
      status: n.status || "approved",
      priority: n.priority || "normal",
      read: readNoticeIds.has(n.id) || n.authorId && n.authorId === req.user.id
    }));
    const { items, pagination } = paginateArray(filtered, req);
    return res.json({ notices: items, pagination, total: pagination.total });
  } catch (err) {
    return sendPgRouteError(res, err);
  }
});
app.post("/api/notices", requireAuth, requireRole("teacher", "superadmin"), async (req, res) => {
  try {
    const {
      title,
      content,
      category,
      targetAudience,
      isPinned,
      priority,
      classId,
      divisionId,
      subjectId,
      expiresAt,
      attachmentName,
      attachmentUrl
    } = req.body || {};
    const author = req.user;
    if (!title || !content) {
      return res.status(400).json({ error: "Title and content are required for notice publication" });
    }
    const cleanAud = String(targetAudience || "All").trim() || "All";
    const cleanClassId = typeof classId === "string" && classId.trim() ? classId.trim() : null;
    const cleanDivId = typeof divisionId === "string" && divisionId.trim() ? divisionId.trim() : null;
    const cleanSubjId = typeof subjectId === "string" && subjectId.trim() ? subjectId.trim() : null;
    const cleanPriority = priority === "urgent" || category === "Urgent Alert" ? "urgent" : "normal";
    let canPublishSchoolWide = author.role === "superadmin";
    if (author.role === "teacher") {
      if (isPostgresMode()) {
        await ensurePhase10Schema();
        const permRes = await pool.query(`SELECT COALESCE(can_publish_school_notices, FALSE) AS can_pub FROM users WHERE id = $1`, [author.id]).catch(() => ({ rows: [] }));
        canPublishSchoolWide = Boolean(permRes.rows[0]?.can_pub);
      } else {
        canPublishSchoolWide = Boolean(facultySchoolNoticePermissionStore[author.id]);
      }
      const isSchoolWide = cleanAud.toLowerCase() === "all" || !cleanClassId;
      if (isSchoolWide && !canPublishSchoolWide) {
        return res.status(403).json({
          error: "Unauthorized: Faculty cannot publish school-wide notices without Admin permission. Select an assigned class."
        });
      }
      if (cleanClassId && !canTeacherAccessClass(author, cleanClassId)) {
        return res.status(403).json({
          error: "Unauthorized: You can only publish notices for your assigned classes."
        });
      }
    }
    const initialStatus = author.role === "superadmin" ? "approved" : "pending_approval";
    const noticeObj = {
      id: `ntc-${Date.now()}-${crypto4.randomBytes(2).toString("hex")}`,
      title: String(title).trim(),
      content: String(content).trim(),
      category: category || "General Announcement",
      targetAudience: author.role === "teacher" && cleanAud.toLowerCase() === "all" && !canPublishSchoolWide ? "Students and Parents" : cleanAud,
      status: initialStatus,
      isPinned: Boolean(isPinned),
      priority: cleanPriority,
      classId: cleanClassId,
      divisionId: cleanDivId,
      subjectId: cleanSubjId,
      expiresAt: expiresAt ? new Date(expiresAt).toISOString() : null,
      attachmentName: attachmentName ? String(attachmentName).trim() : null,
      attachmentUrl: attachmentUrl ? String(attachmentUrl).trim() : null,
      authorId: author.id,
      authorName: author.name,
      authorRole: author.role,
      createdAt: (/* @__PURE__ */ new Date()).toISOString()
    };
    let created = noticeObj;
    if (isPostgresMode()) {
      await ensurePhase10Schema();
      created = await runtimeStorage.getRepositories().communications.createNotice(noticeObj);
    } else {
      schoolNotices.unshift(noticeObj);
      if (schoolNotices.length > 100) {
        schoolNotices = schoolNotices.slice(0, 100);
      }
      saveStateToDisk();
    }
    if (initialStatus === "approved") {
      await notifyNoticeLifecycleEvent(created, "published");
    } else {
      await notifyNoticeLifecycleEvent(created, "pending_approval");
    }
    return res.status(201).json({
      message: initialStatus === "approved" ? "Notice published and broadcasted successfully" : "Faculty notice submitted and awaiting Admin approval.",
      notice: created
    });
  } catch (err) {
    return sendPgRouteError(res, err);
  }
});
app.patch("/api/notices/:id", requireAuth, requireRole("teacher", "superadmin"), async (req, res) => {
  try {
    const { id } = req.params;
    const { title, content, category, targetAudience, priority, status, classId, divisionId, subjectId, expiresAt } = req.body || {};
    let existing = null;
    if (isPostgresMode()) {
      await ensurePhase10Schema();
      existing = await runtimeStorage.getRepositories().communications.notices.findById(id);
    } else {
      existing = schoolNotices.find((n) => n.id === id) || null;
    }
    if (!existing) return res.status(404).json({ error: "Notice not found" });
    if (req.user.role === "teacher" && existing.authorId !== req.user.id) {
      return res.status(403).json({ error: "Unauthorized: teachers can only edit notices they authored." });
    }
    const patch = {
      ...title !== void 0 ? { title: String(title).trim() } : {},
      ...content !== void 0 ? { content: String(content).trim() } : {},
      ...category !== void 0 ? { category: String(category).trim() } : {},
      ...targetAudience !== void 0 && req.user.role === "superadmin" ? { targetAudience: String(targetAudience).trim() } : {},
      ...priority !== void 0 ? { priority: priority === "urgent" ? "urgent" : "normal" } : {},
      ...status !== void 0 && req.user.role === "superadmin" ? { status } : {},
      ...classId !== void 0 ? { classId: classId || null } : {},
      ...divisionId !== void 0 ? { divisionId: divisionId || null } : {},
      ...subjectId !== void 0 ? { subjectId: subjectId || null } : {},
      ...expiresAt !== void 0 ? { expiresAt: expiresAt ? new Date(expiresAt).toISOString() : null } : {},
      updatedAt: (/* @__PURE__ */ new Date()).toISOString()
    };
    let updated = null;
    if (isPostgresMode()) {
      updated = await runtimeStorage.getRepositories().communications.notices.updateNotice(id, patch);
    } else {
      Object.assign(existing, patch);
      updated = existing;
      saveStateToDisk();
    }
    if (updated && (updated.status || "approved") === "approved") {
      await notifyNoticeLifecycleEvent(updated, "updated");
    } else if (updated && updated.status === "withdrawn") {
      await notifyNoticeLifecycleEvent(updated, "withdrawn");
    }
    return res.json({ message: "Notice updated successfully", notice: updated });
  } catch (err) {
    return sendPgRouteError(res, err);
  }
});
app.patch("/api/notices/:id/review", requireAuth, requireRole("superadmin"), async (req, res) => {
  try {
    const { id } = req.params;
    const { action, reviewNote } = req.body || {};
    if (action !== "approve" && action !== "reject" && action !== "withdraw") {
      return res.status(400).json({ error: "action must be approve, reject, or withdraw." });
    }
    const nextStatus = action === "approve" ? "approved" : action === "reject" ? "rejected" : "withdrawn";
    let updated = null;
    if (isPostgresMode()) {
      await ensurePhase10Schema();
      updated = await runtimeStorage.getRepositories().communications.notices.updateNotice(id, {
        status: nextStatus,
        reviewedBy: req.user.id,
        reviewNote: reviewNote ? String(reviewNote).trim() : null,
        updatedAt: (/* @__PURE__ */ new Date()).toISOString()
      });
    } else {
      const n = schoolNotices.find((item) => item.id === id);
      if (n) {
        n.status = nextStatus;
        n.reviewedBy = req.user.id;
        n.reviewNote = reviewNote ? String(reviewNote).trim() : null;
        n.updatedAt = (/* @__PURE__ */ new Date()).toISOString();
        updated = n;
        saveStateToDisk();
      }
    }
    if (!updated) return res.status(404).json({ error: "Notice not found" });
    await notifyNoticeLifecycleEvent(
      updated,
      action === "approve" ? "approved" : action === "reject" ? "rejected" : "withdrawn"
    );
    await recordPlatformAudit({
      actorId: req.user.id,
      actorRole: "superadmin",
      action: `notice_${action}`,
      targetType: "notice",
      targetId: id,
      details: { status: nextStatus, reviewNote: reviewNote || null }
    });
    return res.json({ message: `Notice ${nextStatus} successfully.`, notice: updated });
  } catch (err) {
    return sendPgRouteError(res, err);
  }
});
app.post("/api/notices/:id/read", requireAuth, async (req, res) => {
  try {
    const { id } = req.params;
    if (isPostgresMode()) {
      await ensurePhase10Schema();
      await pool.query(
        `INSERT INTO notice_reads (notice_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [id, req.user.id]
      );
    } else {
      if (!Array.isArray(noticeReadsStore[id])) {
        noticeReadsStore[id] = [];
      }
      if (!noticeReadsStore[id].includes(req.user.id)) {
        noticeReadsStore[id].push(req.user.id);
      }
      saveStateToDisk();
    }
    return res.json({ success: true });
  } catch (err) {
    return sendPgRouteError(res, err);
  }
});
app.delete("/api/notices/:id", requireAuth, requireRole("teacher", "superadmin"), async (req, res) => {
  if (isPostgresMode()) {
    try {
      await ensurePhase10Schema();
      const existing = await runtimeStorage.getRepositories().communications.notices.findById(req.params.id).catch(() => null);
      const removed = await runtimeStorage.getRepositories().communications.notices.deleteNotice(
        req.params.id,
        void 0,
        { id: req.user.id, role: req.user.role }
      );
      if (!removed) {
        return res.status(404).json({ error: "Notice not found" });
      }
      if (existing && (existing.status || "approved") === "approved") {
        await notifyNoticeLifecycleEvent(existing, "withdrawn");
      }
      return res.json({ message: "Notice removed" });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { id } = req.params;
  const notice = schoolNotices.find((n) => n.id === id);
  if (!notice) {
    return res.status(404).json({ error: "Notice not found" });
  }
  if (req.user.role === "teacher" && notice.authorId !== req.user.id) {
    return res.status(403).json({ error: "Unauthorized: teachers can only delete notices they authored." });
  }
  schoolNotices = schoolNotices.filter((n) => n.id !== id);
  if ((notice.status || "approved") === "approved") {
    await notifyNoticeLifecycleEvent(notice, "withdrawn");
  }
  saveStateToDisk();
  res.json({ message: "Notice removed" });
});
app.get("/api/student/honors", requireAuth, requireRole("student"), async (req, res) => {
  try {
    const honors = await syncAndGetStudentHonors(req.user.id);
    return res.json(honors);
  } catch (err) {
    return sendPgRouteError(res, err);
  }
});
app.get("/api/parent/children/:studentId/honors", requireAuth, requireRole("parent", "superadmin"), async (req, res) => {
  try {
    const { studentId } = req.params;
    if (req.user.role === "parent") {
      if (isPostgresMode()) {
        const childIds = await runtimeStorage.getRepositories().userAuth.getLinkedChildIds(req.user.id);
        if (!childIds.includes(studentId)) {
          return res.status(403).json({ error: "Access denied: you are not authorized to view honors for this student." });
        }
      } else {
        const linked = Array.isArray(req.user.childrenIds) && req.user.childrenIds.includes(studentId);
        if (!linked) {
          return res.status(403).json({ error: "Access denied: you are not authorized to view honors for this student." });
        }
      }
    }
    const honors = await syncAndGetStudentHonors(studentId);
    return res.json(honors);
  } catch (err) {
    return sendPgRouteError(res, err);
  }
});
app.get("/api/admin/honors-overview", requireAuth, requireRole("superadmin"), async (req, res) => {
  try {
    if (isPostgresMode()) {
      await ensurePhase8Schema();
      const [certsRes, badgesRes, auditsRes] = await Promise.all([
        pool.query("SELECT * FROM completion_certificates ORDER BY issued_at DESC LIMIT 200"),
        pool.query("SELECT * FROM student_badges ORDER BY awarded_at DESC LIMIT 500"),
        pool.query("SELECT * FROM platform_audit_logs ORDER BY occurred_at DESC LIMIT 200")
      ]);
      return res.json({
        certificates: certsRes.rows,
        badges: badgesRes.rows,
        auditLogs: auditsRes.rows,
        courseCompletionCriteria: academicConfig.courseCompletionCriteria
      });
    }
    return res.json({
      certificates: issuedCertificatesStore,
      badges: studentBadgesStore,
      auditLogs: platformAuditLogsStore.slice(0, 200),
      courseCompletionCriteria: academicConfig.courseCompletionCriteria
    });
  } catch (err) {
    return sendPgRouteError(res, err);
  }
});
app.get("/api/parent/recipients", requireAuth, requireRole("parent", "superadmin"), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const rawStudentId2 = typeof req.query.studentId === "string" ? req.query.studentId.trim() : "";
      if (!rawStudentId2) return res.json({ recipients: [] });
      const repos = runtimeStorage.getRepositories();
      const student2 = await repos.userAuth.findById(rawStudentId2);
      if (req.user.role === "parent") {
        const childIds = await repos.userAuth.getLinkedChildIds(req.user.id);
        if (!student2 || student2.role !== "student" || !childIds.includes(student2.id)) {
          return res.status(403).json({ error: "Access denied: you are not authorized to view faculty recipients for this student." });
        }
      } else if (!student2 || student2.role !== "student") {
        return res.status(404).json({ error: "Student not found." });
      }
      const [teachersRes, pgSubjects] = await Promise.all([
        repos.userAuth.listUsers({ role: "teacher" }, { page: 1, limit: 1e3 }),
        repos.academicStructure.listSubjects()
      ]);
      const hydratedTeachers = await Promise.all(teachersRes.items.map((t) => hydratePgUserForAuth(t)));
      const assignedTeachers2 = [];
      const addedKeys2 = /* @__PURE__ */ new Set();
      hydratedTeachers.forEach((t) => {
        (t.assignedSubjects || []).forEach((asg) => {
          const matchesClass = asg.classId === student2.classId;
          const matchesDivision = !asg.divisionId || asg.divisionId === "all" || asg.divisionId === student2.divisionId;
          if (matchesClass && matchesDivision) {
            const subj = pgSubjects.find((s) => s.id === asg.subjectId);
            const key = `${t.id}-${asg.subjectId}`;
            if (!addedKeys2.has(key)) {
              addedKeys2.add(key);
              assignedTeachers2.push({
                id: t.id,
                name: t.name,
                role: "teacher",
                email: t.email,
                subjectName: subj?.name || "Assigned Subject",
                subjectCode: subj?.code || "",
                label: `${t.name} (${subj?.name || "Subject Faculty"})`,
                subject: subj?.name || "Subject Teacher"
              });
            }
          }
        });
      });
      return res.json({ recipients: assignedTeachers2 });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const rawStudentId = typeof req.query.studentId === "string" ? req.query.studentId.trim() : "";
  if (!rawStudentId) {
    return res.json({ recipients: [] });
  }
  const student = users.find((u) => u.id === rawStudentId && u.role === "student");
  if (req.user.role === "parent") {
    if (!student || !canParentAccessStudent(req.user, student)) {
      return res.status(403).json({ error: "Access denied: you are not authorized to view faculty recipients for this student." });
    }
  } else if (!student) {
    return res.status(404).json({ error: "Student not found." });
  }
  const teachers = users.filter((u) => u.role === "teacher");
  const assignedTeachers = [];
  const addedKeys = /* @__PURE__ */ new Set();
  teachers.forEach((t) => {
    if (t.assignedSubjects && Array.isArray(t.assignedSubjects)) {
      t.assignedSubjects.forEach((asg) => {
        const matchesClass = asg.classId === student.classId;
        const matchesDivision = !asg.divisionId || asg.divisionId === student.divisionId;
        if (matchesClass && matchesDivision) {
          const subj = subjects.find((s) => s.id === asg.subjectId);
          const key = `${t.id}-${asg.subjectId}`;
          if (!addedKeys.has(key)) {
            addedKeys.add(key);
            assignedTeachers.push({
              id: t.id,
              name: t.name,
              role: "teacher",
              email: t.email,
              subjectName: subj?.name || "Assigned Subject",
              subjectCode: subj?.code || "",
              label: `${t.name} (${subj?.name || "Subject Faculty"})`,
              subject: subj?.name || "Subject Teacher"
            });
          }
        }
      });
    }
  });
  if (assignedTeachers.length === 0) {
    teachers.forEach((t) => {
      const teachesClass = t.assignedSubjects?.some((asg) => asg.classId === student.classId);
      if (teachesClass) {
        assignedTeachers.push({
          id: t.id,
          name: t.name,
          role: "teacher",
          email: t.email,
          subjectName: "Class Faculty",
          subjectCode: "",
          label: `${t.name} (Class Faculty)`,
          subject: "Teacher"
        });
      }
    });
  }
  res.json({
    recipients: assignedTeachers
  });
});
app.get("/api/teacher/roster", requireAuth, requireRole("teacher", "superadmin"), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const repos = runtimeStorage.getRepositories();
      const teacherId2 = req.user.role === "teacher" ? req.user.id : req.query.teacherId || req.user.id;
      const rawTeacher = await repos.userAuth.findById(teacherId2);
      const teacher2 = rawTeacher ? await hydratePgUserForAuth(rawTeacher) : req.user;
      if (!teacher2) return res.status(404).json({ error: "Teacher profile not found" });
      const assignedClassIds2 = /* @__PURE__ */ new Set();
      (teacher2.assignedSubjects || []).forEach((asg) => {
        if (asg.classId) assignedClassIds2.add(asg.classId);
      });
      const filterByClass2 = req.user.role === "teacher" || teacher2.role === "teacher";
      const [studentsRes, parentsRes, pgClasses, pgDivisions] = await Promise.all([
        repos.userAuth.listUsers({ role: "student" }, { page: 1, limit: 5e3 }),
        repos.userAuth.listUsers({ role: "parent" }, { page: 1, limit: 5e3 }),
        repos.academicStructure.listClasses(true),
        repos.academicStructure.listDivisions(void 0, true)
      ]);
      const rosterStudents2 = studentsRes.items.filter((u) => !filterByClass2 || u.classId && assignedClassIds2.has(u.classId));
      const studentIds2 = new Set(rosterStudents2.map((s) => s.id));
      const hydratedParents = await Promise.all(parentsRes.items.map((p) => hydratePgUserForAuth(p)));
      const rosterParents2 = hydratedParents.filter((p) => (p.childrenIds || []).some((cid) => studentIds2.has(cid)));
      const enrichedStudents2 = await Promise.all(
        rosterStudents2.map(async (s) => {
          const parentIds = await repos.userAuth.getLinkedParentIds(s.id);
          const parent = parentIds.length > 0 ? hydratedParents.find((p) => p.id === parentIds[0]) : void 0;
          const cls = pgClasses.find((c) => c.id === s.classId);
          const div = pgDivisions.find((d) => d.id === s.divisionId);
          return {
            ...s,
            parentId: parent?.id,
            className: cls?.name || "Assigned Class",
            divisionName: div?.name || "",
            parentName: parent?.name || null,
            parentPhone: parent?.phone || null,
            parentEmail: parent?.email || null
          };
        })
      );
      const enrichedParents2 = rosterParents2.map((p) => ({
        ...p,
        linkedStudents: (p.childrenIds || []).map((cid) => {
          const stud = studentsRes.items.find((u) => u.id === cid);
          if (!stud) return null;
          const cls = pgClasses.find((c) => c.id === stud.classId);
          const div = pgDivisions.find((d) => d.id === stud.divisionId);
          return {
            id: stud.id,
            name: stud.name,
            rollNo: stud.rollNo,
            classId: stud.classId,
            className: cls?.name || "",
            divisionName: div?.name || "",
            isAssignedToTeacher: filterByClass2 ? Boolean(stud.classId && assignedClassIds2.has(stud.classId)) : true
          };
        }).filter(Boolean)
      }));
      const teacherClassesList2 = pgClasses.filter((c) => !filterByClass2 || assignedClassIds2.has(c.id));
      const teacherDivisionsList2 = pgDivisions.filter((d) => !filterByClass2 || assignedClassIds2.has(d.classId));
      const { limit: limit2, offset: offset2 } = parsePagination(req, 500, 2e3);
      return res.json({
        teacher: {
          id: teacher2.id,
          name: teacher2.name,
          employeeId: teacher2.employeeId,
          assignedClassIds: Array.from(assignedClassIds2)
        },
        students: enrichedStudents2.slice(offset2, offset2 + limit2),
        parents: enrichedParents2.slice(offset2, offset2 + limit2),
        classes: teacherClassesList2,
        divisions: teacherDivisionsList2,
        pagination: {
          limit: limit2,
          offset: offset2,
          totalStudents: enrichedStudents2.length,
          totalParents: enrichedParents2.length,
          hasMoreStudents: offset2 + limit2 < enrichedStudents2.length,
          hasMoreParents: offset2 + limit2 < enrichedParents2.length
        }
      });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const teacherId = req.user.role === "teacher" ? req.user.id : req.query.teacherId || req.user.id;
  const teacher = users.find((u) => u.id === teacherId && (u.role === "teacher" || u.role === "superadmin")) || (req.user.role === "teacher" || req.user.role === "superadmin" ? req.user : null);
  if (!teacher) {
    return res.status(404).json({ error: "Teacher profile not found" });
  }
  const assignedClassIds = /* @__PURE__ */ new Set();
  const assignedDivIds = /* @__PURE__ */ new Set();
  (teacher.assignedSubjects || []).forEach((asg) => {
    if (asg.classId) assignedClassIds.add(asg.classId);
    if (asg.divisionId) assignedDivIds.add(asg.divisionId);
  });
  const filterByClass = req.user.role === "teacher" || teacher.role === "teacher";
  const rosterStudents = users.filter((u) => {
    if (u.role !== "student") return false;
    if (!filterByClass) return true;
    return assignedClassIds.has(u.classId);
  });
  const studentIds = new Set(rosterStudents.map((s) => s.id));
  const rosterParents = users.filter((u) => {
    if (u.role !== "parent") return false;
    return (u.childrenIds || []).some((cid) => studentIds.has(cid));
  });
  const enrichedStudents = rosterStudents.map((s) => {
    const parent = users.find((u) => u.id === s.parentId && u.role === "parent");
    const cls = classes.find((c) => c.id === s.classId);
    const div = divisions.find((d) => d.id === s.divisionId);
    return {
      ...publicUser(s),
      className: cls?.name || "Assigned Class",
      divisionName: div?.name || "",
      parentName: parent?.name || null,
      parentPhone: parent?.phone || null,
      parentEmail: parent?.email || null
    };
  });
  const enrichedParents = rosterParents.map((p) => {
    const linkedStudents = (p.childrenIds || []).map((cid) => {
      const stud = users.find((u) => u.id === cid && u.role === "student");
      if (!stud) return null;
      const cls = classes.find((c) => c.id === stud.classId);
      const div = divisions.find((d) => d.id === stud.divisionId);
      return {
        id: stud.id,
        name: stud.name,
        rollNo: stud.rollNo,
        classId: stud.classId,
        className: cls?.name || "",
        divisionName: div?.name || "",
        isAssignedToTeacher: filterByClass ? assignedClassIds.has(stud.classId) : true
      };
    }).filter(Boolean);
    return {
      ...publicUser(p),
      linkedStudents
    };
  });
  const teacherClassesList = classes.filter((c) => !filterByClass || assignedClassIds.has(c.id));
  const teacherDivisionsList = divisions.filter((d) => !filterByClass || assignedClassIds.has(d.classId));
  const { limit, offset } = parsePagination(req, 500, 2e3);
  const totalStudents = enrichedStudents.length;
  const paginatedStudents = enrichedStudents.slice(offset, offset + limit);
  const totalParents = enrichedParents.length;
  const paginatedParents = enrichedParents.slice(offset, offset + limit);
  res.json({
    teacher: {
      id: teacher.id,
      name: teacher.name,
      employeeId: teacher.employeeId,
      assignedClassIds: Array.from(assignedClassIds)
    },
    students: paginatedStudents,
    parents: paginatedParents,
    classes: teacherClassesList,
    divisions: teacherDivisionsList,
    pagination: {
      totalStudents,
      totalParents,
      limit,
      offset,
      hasMore: offset + limit < Math.max(totalStudents, totalParents)
    }
  });
});
app.post("/api/teacher/students", requireAuth, requireRole("teacher", "superadmin"), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const { name: name2, phone: phone2, email: email2, rollNo: rollNo2, classId: classId2, divisionId: divisionId2, username: username2, password: password2, existingParentId: existingParentId2, parentName: parentName2, parentPhone: parentPhone2, parentEmail: parentEmail2 } = req.body;
      if (!name2 || !phone2 || !classId2) {
        return res.status(400).json({ error: "Student Full Name, Mobile Number, and Class are required" });
      }
      if (!divisionId2) {
        return res.status(400).json({ error: "Division is required when registering a student" });
      }
      if (req.user.role === "teacher" && !canTeacherAccessClass(req.user, classId2)) {
        return res.status(403).json({ error: "You are only authorized to register students into classes assigned to your faculty profile." });
      }
      if (password2 !== void 0 && password2 !== null && String(password2).trim().length > 0 && String(password2).trim().length < 8) {
        return res.status(400).json({ error: "Password must be at least 8 characters long." });
      }
      const repos = runtimeStorage.getRepositories();
      const explicitStudUsername2 = (username2 || "").trim();
      if (explicitStudUsername2) {
        const dupU = await repos.userAuth.findByIdentifier(explicitStudUsername2);
        if (dupU && dupU.username.toLowerCase() === explicitStudUsername2.toLowerCase()) {
          return res.status(409).json({ error: `Username "${explicitStudUsername2}" is already taken.` });
        }
      }
      const studUsername2 = explicitStudUsername2 || `stu.${String(name2).toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 10)}.${crypto4.randomBytes(2).toString("hex")}`;
      const hasCustomStudPass2 = Boolean(password2 && typeof password2 === "string" && password2.trim().length > 0);
      const studPassword2 = hasCustomStudPass2 ? String(password2).trim() : generateSecureTemporaryPassword();
      const studEmail2 = (email2 || "").trim() || `${studUsername2}@student.nexusrana.edu`;
      const dupE = await repos.userAuth.findByIdentifier(studEmail2);
      if (dupE && dupE.email?.toLowerCase() === studEmail2.toLowerCase()) {
        return res.status(409).json({ error: `A user with email ${studEmail2} already exists.` });
      }
      const studentId2 = `usr-stu-${Date.now()}-${crypto4.randomBytes(2).toString("hex")}`;
      const nowIso = (/* @__PURE__ */ new Date()).toISOString();
      const txResult = await runtimeStorage.withTransaction(async (tx) => {
        let linkedParentUser2 = null;
        let newParentUser2 = null;
        let parentTempPassword2;
        if (existingParentId2 && String(existingParentId2).trim()) {
          const ep = await repos.userAuth.findById(String(existingParentId2).trim(), tx);
          if (!ep) throw new AppDatabaseError({ code: "NOT_FOUND", httpStatus: 404, message: "Selected parent account was not found." });
          if (ep.role !== "parent") throw new AppDatabaseError({ code: "VALIDATION_ERROR", httpStatus: 400, message: "Selected user ID is not a parent account." });
          linkedParentUser2 = ep;
        } else if (parentName2 && parentPhone2) {
          const pNorm = normalizePhone(String(parentPhone2));
          if (!pNorm) throw new AppDatabaseError({ code: "VALIDATION_ERROR", httpStatus: 400, message: "Invalid parent mobile number." });
          const existingP = await repos.userAuth.findByIdentifier(pNorm, tx);
          if (existingP && existingP.role === "parent") {
            linkedParentUser2 = existingP;
          } else {
            parentTempPassword2 = generateSecureTemporaryPassword();
            const pUsername = `par.${String(parentName2).toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 10)}.${crypto4.randomBytes(2).toString("hex")}`;
            newParentUser2 = await repos.userAuth.createUser(
              {
                id: `usr-par-${Date.now()}-${crypto4.randomBytes(2).toString("hex")}`,
                name: String(parentName2).trim(),
                username: pUsername,
                phone: pNorm,
                email: (parentEmail2 || "").trim() || `${pUsername}@parent.nexusrana.edu`,
                role: "parent",
                passwordHash: bcrypt2.hashSync(parentTempPassword2, 12),
                mustChangePassword: true,
                bonusPoints: 0,
                createdAt: nowIso
              },
              tx
            );
          }
        }
        const createdStudent = await repos.userAuth.createUser(
          {
            id: studentId2,
            name: String(name2).trim(),
            username: studUsername2,
            email: studEmail2,
            phone: String(phone2).trim(),
            role: "student",
            passwordHash: bcrypt2.hashSync(studPassword2, 12),
            mustChangePassword: !hasCustomStudPass2,
            rollNo: rollNo2 ? String(rollNo2).trim() : `NRES-ST-${crypto4.randomInt(100, 999)}`,
            classId: classId2,
            divisionId: divisionId2,
            bonusPoints: 100,
            createdAt: nowIso
          },
          tx
        );
        const targetParentId = newParentUser2?.id || linkedParentUser2?.id;
        if (targetParentId) {
          await repos.userAuth.linkParentChild(targetParentId, studentId2, tx);
        }
        return { createdStudent, newParentUser: newParentUser2, linkedParentUser: linkedParentUser2, parentTempPassword: parentTempPassword2 };
      });
      return res.status(201).json({
        message: "Student registered and enrolled successfully",
        student: await hydratePgUserForAuth(txResult.createdStudent),
        temporaryPassword: studPassword2,
        ...txResult.newParentUser ? { parent: await hydratePgUserForAuth(txResult.newParentUser), parentTemporaryPassword: txResult.parentTempPassword } : txResult.linkedParentUser ? { parent: await hydratePgUserForAuth(txResult.linkedParentUser) } : {}
      });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const {
    name,
    phone,
    email,
    rollNo,
    classId,
    divisionId,
    username,
    password,
    existingParentId,
    parentName,
    parentPhone,
    parentEmail
  } = req.body;
  const teacher = req.user.role === "teacher" ? req.user : users.find((u) => u.role === "teacher");
  if (!name || !phone || !classId) {
    return res.status(400).json({ error: "Student Full Name, Mobile Number, and Class are required" });
  }
  if (!divisionId) {
    return res.status(400).json({ error: "Division is required when registering a student" });
  }
  if (req.user.role === "teacher" && !canTeacherAccessClass(req.user, classId)) {
    return res.status(403).json({ error: "You are only authorized to register students into classes assigned to your faculty profile." });
  }
  if (password !== void 0 && password !== null && String(password).trim().length > 0 && String(password).trim().length < 8) {
    return res.status(400).json({ error: "Password must be at least 8 characters long." });
  }
  const explicitStudUsername = (username || "").trim();
  if (explicitStudUsername && isUsernameTaken(explicitStudUsername)) {
    return res.status(409).json({ error: `Username "${explicitStudUsername}" is already taken.` });
  }
  const studUsername = explicitStudUsername || generateUniqueUsername("student", name);
  const hasCustomStudPass = Boolean(password && typeof password === "string" && password.trim().length > 0);
  const studPassword = hasCustomStudPass ? String(password).trim() : generateSecureTemporaryPassword();
  const explicitStudEmail = (email || "").trim();
  const studEmail = explicitStudEmail || `${studUsername}@student.nexusrana.edu`;
  if (isEmailTaken(studEmail)) {
    return res.status(409).json({ error: `A user with email ${studEmail} already exists.` });
  }
  let parentId = void 0;
  let linkedParentUser = null;
  let newParentUser = null;
  let parentTempPassword = void 0;
  if (existingParentId !== void 0 && existingParentId !== null && String(existingParentId).trim().length > 0) {
    const existingParent = users.find((u) => u.id === String(existingParentId).trim());
    if (!existingParent) {
      return res.status(404).json({ error: "Selected parent account was not found." });
    }
    if (existingParent.role !== "parent") {
      return res.status(400).json({ error: "Selected user ID is not a parent account." });
    }
    parentId = existingParent.id;
    linkedParentUser = existingParent;
  } else {
    const pName = (parentName || "").trim();
    const pPhoneRaw = (parentPhone || "").trim();
    if (pName || pPhoneRaw) {
      if (!pName || !pPhoneRaw) {
        return res.status(400).json({
          error: "Both Parent Name and Parent Mobile Number are required to link or create a parent."
        });
      }
      const phoneLookup = findParentByExactPhone(pPhoneRaw);
      if (!phoneLookup.normalizedPhone) {
        return res.status(400).json({
          error: "Invalid parent mobile number. Please provide a valid 10-digit mobile number."
        });
      }
      if (phoneLookup.ambiguous) {
        return res.status(409).json({
          error: "Multiple parent accounts match this mobile number. Please select the exact parent account."
        });
      }
      if (phoneLookup.parent) {
        parentId = phoneLookup.parent.id;
        linkedParentUser = phoneLookup.parent;
      } else {
        const parentUsername = generateUniqueUsername("parent", pName);
        const explicitParentEmail = (parentEmail || "").trim();
        const resolvedParentEmail = explicitParentEmail || `${parentUsername}@parent.nexusrana.edu`;
        if (resolvedParentEmail.toLowerCase() === studEmail.toLowerCase() || isEmailTaken(resolvedParentEmail)) {
          return res.status(409).json({ error: `A user with email ${resolvedParentEmail} already exists.` });
        }
        parentId = generateUniqueUserId("parent");
        parentTempPassword = generateSecureTemporaryPassword();
        newParentUser = {
          id: parentId,
          name: pName,
          phone: pPhoneRaw,
          email: resolvedParentEmail,
          role: "parent",
          username: parentUsername,
          password: bcrypt2.hashSync(parentTempPassword, 12),
          mustChangePassword: true,
          childrenIds: [],
          createdAt: (/* @__PURE__ */ new Date()).toISOString(),
          avatarUrl: `https://api.dicebear.com/7.x/initials/svg?seed=${encodeURIComponent(pName)}`
        };
      }
    }
  }
  const studentId = generateUniqueUserId("stud", newParentUser ? [newParentUser] : []);
  if (newParentUser) {
    newParentUser.childrenIds = [studentId];
    users.push(newParentUser);
  } else if (linkedParentUser) {
    linkedParentUser.childrenIds = linkedParentUser.childrenIds || [];
    if (!linkedParentUser.childrenIds.includes(studentId)) {
      linkedParentUser.childrenIds.push(studentId);
    }
  }
  const hashedStudentPassword = bcrypt2.hashSync(studPassword, 12);
  const newStudent = {
    id: studentId,
    name: name.trim(),
    phone: phone.trim(),
    email: studEmail,
    role: "student",
    username: studUsername,
    password: hashedStudentPassword,
    mustChangePassword: !hasCustomStudPass,
    rollNo: rollNo || `NRES-${Date.now().toString().slice(-4)}`,
    classId,
    divisionId: divisionId || (divisions.find((d) => d.classId === classId)?.id || "div-10a"),
    parentId,
    bonusPoints: 100,
    createdAt: (/* @__PURE__ */ new Date()).toISOString(),
    avatarUrl: `https://api.dicebear.com/7.x/initials/svg?seed=${encodeURIComponent(name)}`
  };
  users.push(newStudent);
  saveStateToDisk();
  res.status(201).json({
    message: "Student account generated successfully",
    student: {
      ...publicUser(newStudent),
      rollNo: newStudent.rollNo,
      classId: newStudent.classId,
      divisionId: newStudent.divisionId
    },
    temporaryPassword: studPassword,
    ...newParentUser ? {
      parent: publicUser(newParentUser),
      parentTemporaryPassword: parentTempPassword
    } : linkedParentUser ? {
      parent: publicUser(linkedParentUser)
    } : {
      parent: null
    }
  });
});
app.post("/api/teacher/parents", requireAuth, requireRole("teacher", "superadmin"), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const { name: name2, phone: phone2, email: email2, studentIds: studentIds2, username: username2, password: password2 } = req.body;
      if (!name2 || !phone2) {
        return res.status(400).json({ error: "Parent Full Name and Mobile Contact are required." });
      }
      if (!Array.isArray(studentIds2) || studentIds2.length === 0) {
        return res.status(400).json({ error: "Please select at least one student ward from your classes to link with this parent." });
      }
      const repos = runtimeStorage.getRepositories();
      const uniqueStudentIds = Array.from(new Set(studentIds2.map((s) => String(s || "").trim()).filter(Boolean)));
      const validStudents2 = (await Promise.all(uniqueStudentIds.map((sid) => repos.userAuth.findById(sid)))).filter(
        (u) => Boolean(u && u.role === "student")
      );
      if (validStudents2.length !== uniqueStudentIds.length) {
        return res.status(404).json({ error: "One or more selected student accounts do not exist." });
      }
      if (req.user.role === "teacher" && validStudents2.some((s) => !canTeacherAccessClass(req.user, s.classId))) {
        return res.status(403).json({ error: "You can only link parents to students assigned to your classes." });
      }
      if (password2 !== void 0 && password2 !== null && String(password2).trim().length > 0 && String(password2).trim().length < 8) {
        return res.status(400).json({ error: "Password must be at least 8 characters long." });
      }
      const pNorm = normalizePhone(String(phone2));
      if (!pNorm) {
        return res.status(400).json({ error: "Invalid parent mobile number. Please provide a valid 10-digit mobile number." });
      }
      const dupPhone = await repos.userAuth.findByIdentifier(pNorm);
      if (dupPhone && dupPhone.role === "parent") {
        return res.status(409).json({ error: "A parent account with this mobile number already exists." });
      }
      const explicitUsername = (username2 || "").trim();
      const parentUsername2 = explicitUsername || `par.${String(name2).toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 10)}.${crypto4.randomBytes(2).toString("hex")}`;
      const hasCustomPass = Boolean(password2 && typeof password2 === "string" && password2.trim().length > 0);
      const parentPassword2 = hasCustomPass ? String(password2).trim() : generateSecureTemporaryPassword();
      const parentEmail2 = (email2 || "").trim() || `${parentUsername2}@parent.nexusrana.edu`;
      const parentId2 = `usr-par-${Date.now()}-${crypto4.randomBytes(2).toString("hex")}`;
      const createdParent = await runtimeStorage.withTransaction(async (tx) => {
        const p = await repos.userAuth.createUser(
          {
            id: parentId2,
            name: String(name2).trim(),
            username: parentUsername2,
            phone: pNorm,
            email: parentEmail2,
            role: "parent",
            passwordHash: bcrypt2.hashSync(parentPassword2, 12),
            mustChangePassword: !hasCustomPass,
            bonusPoints: 0,
            createdAt: (/* @__PURE__ */ new Date()).toISOString()
          },
          tx
        );
        await repos.userAuth.replaceParentChildren(parentId2, uniqueStudentIds, tx);
        return p;
      });
      return res.status(201).json({
        message: "Parent account registered and linked successfully",
        parent: await hydratePgUserForAuth(createdParent),
        temporaryPassword: parentPassword2
      });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { name, phone, email, studentIds, username, password } = req.body;
  const teacher = req.user.role === "teacher" ? req.user : users.find((u) => u.role === "teacher");
  if (!name || !phone) {
    return res.status(400).json({ error: "Parent Full Name and Mobile Contact are required." });
  }
  if (!Array.isArray(studentIds) || studentIds.length === 0) {
    return res.status(400).json({ error: "Please select at least one student ward from your classes to link with this parent." });
  }
  const uniqueRequestedStudentIds = Array.from(
    new Set(studentIds.map((sid) => typeof sid === "string" ? sid.trim() : "").filter(Boolean))
  );
  if (uniqueRequestedStudentIds.length === 0) {
    return res.status(400).json({ error: "Please select valid student IDs to link with this parent." });
  }
  const validStudents = users.filter((u) => u.role === "student" && uniqueRequestedStudentIds.includes(u.id));
  if (validStudents.length !== uniqueRequestedStudentIds.length) {
    return res.status(404).json({ error: "One or more selected student accounts do not exist." });
  }
  if (req.user.role === "teacher") {
    const hasUnauthorized = validStudents.some((s) => !canTeacherAccessClass(req.user, s.classId));
    if (hasUnauthorized) {
      return res.status(403).json({ error: "You can only link parents to students assigned to your classes." });
    }
  }
  if (password !== void 0 && password !== null && String(password).trim().length > 0 && String(password).trim().length < 8) {
    return res.status(400).json({ error: "Password must be at least 8 characters long." });
  }
  const phoneLookup = findParentByExactPhone(phone);
  if (!phoneLookup.normalizedPhone) {
    return res.status(400).json({ error: "Invalid parent mobile number. Please provide a valid 10-digit mobile number." });
  }
  if (phoneLookup.ambiguous || phoneLookup.parent) {
    return res.status(409).json({
      error: "A parent account with this mobile number already exists."
    });
  }
  const explicitParentUsername = (username || "").trim();
  if (explicitParentUsername && isUsernameTaken(explicitParentUsername)) {
    return res.status(409).json({ error: `Username "${explicitParentUsername}" is already taken.` });
  }
  const parentUsername = explicitParentUsername || generateUniqueUsername("parent", name);
  const hasCustomParentPass = Boolean(password && typeof password === "string" && password.trim().length > 0);
  const parentPassword = hasCustomParentPass ? String(password).trim() : generateSecureTemporaryPassword();
  const explicitParentEmail = (email || "").trim();
  const parentEmail = explicitParentEmail || `${parentUsername}@parent.nexusrana.edu`;
  if (isEmailTaken(parentEmail)) {
    return res.status(409).json({ error: `A user with email ${parentEmail} already exists.` });
  }
  const parentId = generateUniqueUserId("parent");
  const hashedParentPassword = bcrypt2.hashSync(parentPassword, 12);
  const newParentUser = {
    id: parentId,
    name: name.trim(),
    phone: phone.trim(),
    email: parentEmail,
    role: "parent",
    username: parentUsername,
    password: hashedParentPassword,
    mustChangePassword: !hasCustomParentPass,
    childrenIds: validStudents.map((s) => s.id),
    createdAt: (/* @__PURE__ */ new Date()).toISOString(),
    avatarUrl: `https://api.dicebear.com/7.x/initials/svg?seed=${encodeURIComponent(name)}`
  };
  users.push(newParentUser);
  validStudents.forEach((s) => {
    s.parentId = parentId;
  });
  saveStateToDisk();
  res.status(201).json({
    message: "Parent account registered and linked successfully",
    parent: publicUser(newParentUser),
    temporaryPassword: parentPassword,
    linkedStudents: validStudents.map((s) => ({ id: s.id, name: s.name }))
  });
});
app.put("/api/teacher/users/:id", requireAuth, requireRole("teacher", "superadmin"), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const { id: id2 } = req.params;
      const isTeacherCaller2 = req.user.role === "teacher";
      const repos = runtimeStorage.getRepositories();
      const current2 = await repos.userAuth.findById(id2);
      if (!current2) return res.status(404).json({ error: "User record not found" });
      if (current2.role !== "student" && current2.role !== "parent") {
        return res.status(403).json({ error: "Teachers can only modify student and parent records" });
      }
      const { name: name2, phone: phone2, email: email2, rollNo: rollNo2, classId: classId2, divisionId: divisionId2, password: password2, parentId: parentId2, childrenIds: childrenIds2 } = req.body;
      if (email2 !== void 0 && email2 !== null && String(email2).trim().length > 0) {
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email2).trim())) {
          return res.status(400).json({ error: "Invalid email format. Please provide a valid email address." });
        }
      }
      if (current2.role === "student") {
        if (isTeacherCaller2 && !canTeacherAccessClass(req.user, current2.classId)) {
          return res.status(403).json({ error: "You are not authorized to edit students outside your assigned classes." });
        }
        if (classId2 && isTeacherCaller2 && !canTeacherAccessClass(req.user, classId2)) {
          return res.status(403).json({ error: "Cannot reassign student to a class you do not teach." });
        }
      } else if (current2.role === "parent" && isTeacherCaller2) {
        const currentWards = await repos.userAuth.getLinkedChildIds(id2);
        const wardUsers = (await Promise.all(currentWards.map((cid) => repos.userAuth.findById(cid)))).filter(Boolean);
        if (wardUsers.length === 0 || wardUsers.some((w) => !canTeacherAccessClass(req.user, w.classId))) {
          return res.status(403).json({ error: "You cannot edit orphan parents or parents linked to students outside your assigned classes." });
        }
      }
      if (password2 && typeof password2 === "string" && password2.trim().length > 0 && password2.trim().length < 8) {
        return res.status(400).json({ error: "Password must be at least 8 characters long." });
      }
      const updated = await runtimeStorage.withTransaction(async (tx) => {
        const u = await repos.userAuth.updateUser(
          id2,
          {
            ...name2 ? { name: String(name2).trim() } : {},
            ...phone2 !== void 0 ? { phone: String(phone2).trim() || void 0 } : {},
            ...email2 !== void 0 ? { email: String(email2).trim() || void 0 } : {},
            ...rollNo2 !== void 0 ? { rollNo: String(rollNo2).trim() || void 0 } : {},
            ...classId2 !== void 0 ? { classId: classId2 || void 0 } : {},
            ...divisionId2 !== void 0 ? { divisionId: divisionId2 || void 0 } : {}
          },
          tx
        );
        if (password2 && typeof password2 === "string" && password2.trim().length >= 8) {
          await repos.userAuth.updatePasswordHash(id2, bcrypt2.hashSync(password2.trim(), 12), false, tx);
        }
        if (current2.role === "student" && parentId2 !== void 0) {
          const prevParents = await repos.userAuth.getLinkedParentIds(id2, tx);
          for (const pp of prevParents) {
            if (pp !== parentId2) await repos.userAuth.unlinkParentChild(pp, id2, tx);
          }
          if (parentId2 && String(parentId2).trim()) {
            await repos.userAuth.linkParentChild(String(parentId2).trim(), id2, tx);
          }
        }
        if (current2.role === "parent" && Array.isArray(childrenIds2)) {
          await repos.userAuth.replaceParentChildren(id2, childrenIds2, tx);
        }
        return u;
      });
      return res.json({ message: "User record updated successfully", user: updated ? await hydratePgUserForAuth(updated) : null });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { id } = req.params;
  const isTeacherCaller = req.user.role === "teacher";
  const index = users.findIndex((u) => u.id === id);
  if (index === -1) {
    return res.status(404).json({ error: "User record not found" });
  }
  const current = users[index];
  if (current.role !== "student" && current.role !== "parent") {
    return res.status(403).json({ error: "Teachers can only modify student and parent records" });
  }
  const { name, phone, email, rollNo, classId, divisionId, password, parentId, childrenIds } = req.body;
  if (email !== void 0 && email !== null && String(email).trim().length > 0) {
    const trimmedEmail = String(email).trim();
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(trimmedEmail)) {
      return res.status(400).json({ error: "Invalid email format. Please provide a valid email address." });
    }
    if (isEmailTaken(trimmedEmail, id)) {
      return res.status(409).json({ error: `Email "${trimmedEmail}" is already assigned to another account.` });
    }
  }
  if (current.role === "student") {
    if (isTeacherCaller && !canTeacherAccessClass(req.user, current.classId)) {
      return res.status(403).json({ error: "You are not authorized to edit students outside your assigned classes." });
    }
    if (classId && isTeacherCaller && !canTeacherAccessClass(req.user, classId)) {
      return res.status(403).json({ error: "Cannot reassign student to a class you do not teach." });
    }
    const trimmedParentId = parentId !== void 0 && parentId !== null ? String(parentId).trim() : void 0;
    let validatedNewParent = null;
    if (trimmedParentId) {
      validatedNewParent = users.find((u) => u.id === trimmedParentId);
      if (!validatedNewParent) {
        return res.status(404).json({ error: "Selected parent account was not found." });
      }
      if (validatedNewParent.role !== "parent") {
        return res.status(400).json({ error: "Selected user ID is not a parent account." });
      }
    }
    if (password && typeof password === "string" && password.trim().length > 0 && password.trim().length < 8) {
      return res.status(400).json({ error: "Password must be at least 8 characters long." });
    }
    if (parentId !== void 0) {
      if (current.parentId && current.parentId !== trimmedParentId) {
        const prevParent = users.find((u) => u.id === current.parentId && u.role === "parent");
        if (prevParent && prevParent.childrenIds) {
          prevParent.childrenIds = prevParent.childrenIds.filter((cid) => cid !== id);
        }
      }
      if (validatedNewParent) {
        validatedNewParent.childrenIds = validatedNewParent.childrenIds || [];
        if (!validatedNewParent.childrenIds.includes(id)) {
          validatedNewParent.childrenIds.push(id);
        }
      }
    }
    const updated = {
      ...current,
      ...name && { name: name.trim() },
      ...phone && { phone: phone.trim() },
      ...email !== void 0 && String(email || "").trim().length > 0 && { email: String(email).trim() },
      ...rollNo && { rollNo: rollNo.trim() },
      ...classId && { classId },
      ...divisionId && { divisionId },
      parentId: parentId !== void 0 ? trimmedParentId || void 0 : current.parentId
    };
    if (password && typeof password === "string" && password.trim().length > 0) {
      const cleanPwd = password.trim();
      updated.password = bcrypt2.hashSync(cleanPwd, 12);
      delete updated.rawPassword;
      updated.passwordChangedAt = (/* @__PURE__ */ new Date()).toISOString();
      updated.mustChangePassword = true;
    }
    delete updated.rawPassword;
    users[index] = updated;
    saveStateToDisk();
    return res.json({ message: "Student updated successfully", user: publicUser(updated) });
  }
  if (current.role === "parent") {
    const existingLinkedWards = users.filter(
      (u) => u.role === "student" && (u.parentId === id || Array.isArray(current.childrenIds) && current.childrenIds.includes(u.id))
    );
    if (isTeacherCaller) {
      const hasInScopeWard = existingLinkedWards.some((w) => canTeacherAccessClass(req.user, w.classId));
      if (!hasInScopeWard) {
        return res.status(403).json({ error: "You are not authorized to edit parents without wards in your assigned classes." });
      }
    }
    let normalizedChildrenIds;
    let validatedChildUsers = [];
    if (childrenIds !== void 0) {
      if (!Array.isArray(childrenIds)) {
        return res.status(400).json({ error: "childrenIds must be an array of student user IDs." });
      }
      const dedupedIds = [];
      for (const rawCid of childrenIds) {
        const cid = typeof rawCid === "string" ? rawCid.trim() : "";
        if (!cid) {
          return res.status(400).json({ error: "Every child ID must be a valid non-empty student ID." });
        }
        const childUser = users.find((u) => u.id === cid);
        if (!childUser) {
          return res.status(404).json({ error: `Referenced student account "${cid}" was not found.` });
        }
        if (childUser.role !== "student") {
          return res.status(400).json({ error: `Referenced user "${cid}" is not a student account.` });
        }
        if (isTeacherCaller && !canTeacherAccessClass(req.user, childUser.classId)) {
          return res.status(403).json({ error: "You can only link students assigned to your classes." });
        }
        if (!dedupedIds.includes(cid)) {
          dedupedIds.push(cid);
          validatedChildUsers.push(childUser);
        }
      }
      if (isTeacherCaller) {
        const removesOutOfScopeWard = existingLinkedWards.some(
          (w) => !dedupedIds.includes(w.id) && !canTeacherAccessClass(req.user, w.classId)
        );
        if (removesOutOfScopeWard) {
          return res.status(403).json({ error: "You cannot unlink student wards belonging to classes outside your assignment." });
        }
      }
      normalizedChildrenIds = dedupedIds;
    }
    if (password && typeof password === "string" && password.trim().length > 0 && password.trim().length < 8) {
      return res.status(400).json({ error: "Password must be at least 8 characters long." });
    }
    if (normalizedChildrenIds !== void 0) {
      const oldChildren = Array.isArray(current.childrenIds) ? current.childrenIds : [];
      oldChildren.forEach((cid) => {
        if (!normalizedChildrenIds.includes(cid)) {
          const s = users.find((u) => u.id === cid && u.role === "student");
          if (s && s.parentId === id) {
            s.parentId = void 0;
          }
        }
      });
      validatedChildUsers.forEach((s) => {
        if (s.parentId && s.parentId !== id) {
          const prevParent = users.find((u) => u.id === s.parentId && u.role === "parent");
          if (prevParent && Array.isArray(prevParent.childrenIds)) {
            prevParent.childrenIds = prevParent.childrenIds.filter((cid) => cid !== s.id);
          }
        }
        s.parentId = id;
      });
    }
    const updated = {
      ...current,
      ...name && { name: name.trim() },
      ...phone && { phone: phone.trim() },
      ...email !== void 0 && String(email || "").trim().length > 0 && { email: String(email).trim() },
      ...normalizedChildrenIds !== void 0 && { childrenIds: normalizedChildrenIds }
    };
    if (password && typeof password === "string" && password.trim().length > 0) {
      const cleanPwd = password.trim();
      updated.password = bcrypt2.hashSync(cleanPwd, 12);
      delete updated.rawPassword;
      updated.passwordChangedAt = (/* @__PURE__ */ new Date()).toISOString();
      updated.mustChangePassword = true;
    }
    delete updated.rawPassword;
    users[index] = updated;
    saveStateToDisk();
    return res.json({ message: "Parent updated successfully", user: publicUser(updated) });
  }
  res.status(400).json({ error: "Invalid operation" });
});
app.delete("/api/teacher/users/:id", requireAuth, requireRole("teacher", "superadmin"), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const { id: id2 } = req.params;
      const isTeacherCaller2 = req.user.role === "teacher";
      const repos = runtimeStorage.getRepositories();
      const user2 = await repos.userAuth.findById(id2);
      if (!user2) return res.status(404).json({ error: "User not found" });
      if (user2.role !== "student" && user2.role !== "parent") {
        return res.status(403).json({ error: "Teachers can only remove student and parent accounts" });
      }
      if (isTeacherCaller2 && user2.role === "student" && !canTeacherAccessClass(req.user, user2.classId)) {
        return res.status(403).json({ error: "You cannot remove students from classes you do not teach." });
      }
      if (isTeacherCaller2 && user2.role === "parent") {
        const wardIds = await repos.userAuth.getLinkedChildIds(id2);
        const wards = (await Promise.all(wardIds.map((wid) => repos.userAuth.findById(wid)))).filter(Boolean);
        if (wards.length === 0 || wards.some((w) => !canTeacherAccessClass(req.user, w.classId))) {
          return res.status(403).json({ error: "You cannot remove orphan parents or parents linked to students outside your assigned classes." });
        }
      }
      await repos.userAuth.deleteUser(id2, {
        id: `del-${Date.now()}-${crypto4.randomBytes(2).toString("hex")}`,
        deletedUserName: user2.name,
        role: user2.role,
        identifier: user2.rollNo || user2.phone || user2.username || user2.email || user2.id,
        deletedBy: `${req.user.name} (Teacher)`,
        reason: req.body?.reason || "Roster update by class teacher"
      });
      return res.json({ message: `${user2.role === "student" ? "Student" : "Parent"} removed from roster`, deletedUserId: id2 });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { id } = req.params;
  const isTeacherCaller = req.user.role === "teacher";
  const teacher = isTeacherCaller ? req.user : users.find((u) => u.role === "teacher");
  const index = users.findIndex((u) => u.id === id);
  if (index === -1) {
    return res.status(404).json({ error: "User not found" });
  }
  const user = users[index];
  if (user.role !== "student" && user.role !== "parent") {
    return res.status(403).json({ error: "Teachers can only remove student and parent accounts" });
  }
  if (isTeacherCaller && user.role === "student" && !canTeacherAccessClass(req.user, user.classId)) {
    return res.status(403).json({ error: "You cannot remove students from classes you do not teach." });
  }
  if (isTeacherCaller && user.role === "parent") {
    const linkedWards = users.filter(
      (u) => u.role === "student" && (u.parentId === id || Array.isArray(user.childrenIds) && user.childrenIds.includes(u.id))
    );
    if (linkedWards.length === 0 || linkedWards.some((w) => !canTeacherAccessClass(req.user, w.classId))) {
      return res.status(403).json({ error: "You cannot remove orphan parents or parents linked to students outside your assigned classes." });
    }
  }
  const teacherName = req.body?.teacherName || teacher?.name || "Subject Teacher";
  deletedCredentialAudits.unshift({
    id: `del-${Date.now()}`,
    timestamp: (/* @__PURE__ */ new Date()).toISOString(),
    deletedUserId: user.id,
    deletedUserName: user.name,
    role: user.role,
    identifier: user.rollNo || user.phone || user.username || user.email,
    deletedBy: `${teacherName} (Teacher)`,
    reason: req.body?.reason || "Roster update by class teacher"
  });
  if (deletedCredentialAudits.length > 50) deletedCredentialAudits.pop();
  if (user.role === "student" && user.parentId) {
    const p = users.find((u) => u.id === user.parentId);
    if (p && p.childrenIds) {
      p.childrenIds = p.childrenIds.filter((cid) => cid !== id);
    }
  }
  if (user.role === "parent") {
    users.forEach((u) => {
      if (u.role === "student" && u.parentId === id) {
        u.parentId = void 0;
      }
    });
  }
  users.splice(index, 1);
  res.json({ message: `${user.role === "student" ? "Student" : "Parent"} removed from class roster` });
});
app.post("/api/ai/study-tutor", requireAuth, async (req, res) => {
  const { message, studentClass, subject, history } = req.body;
  if (!message || typeof message !== "string") {
    return res.status(400).json({ error: "Message is required" });
  }
  try {
    const result = await geminiPool.answerStudyQuery({
      message,
      studentClass: studentClass || "Standard 10",
      subject: subject || "General Science & Mathematics",
      conversationHistory: history || []
    });
    res.json(result);
  } catch (err) {
    console.error("AI Study Tutor Error:", err);
    res.status(500).json({
      error: "Failed to process academic query",
      details: err?.message || "AI service unavailable"
    });
  }
});
app.post("/api/ai/generate-quiz", requireAuth, requireRole("teacher", "superadmin"), async (req, res) => {
  const {
    chapterName,
    chapterNumber,
    subject,
    classGrade,
    language,
    educationalBoard,
    difficultyLevel,
    totalQuestions,
    questionTypes,
    totalMarks,
    pdfBase64,
    uploadedPdfFilename,
    studyMaterialText
  } = req.body;
  if (!chapterName || !subject) {
    return res.status(400).json({ error: "Chapter Name and Subject are required for quiz generation" });
  }
  let extractedMaterial = typeof studyMaterialText === "string" ? studyMaterialText.trim() : "";
  if (typeof uploadedPdfFilename === "string" && uploadedPdfFilename.trim().length > 0) {
    try {
      const sanitized = path4.basename(uploadedPdfFilename.trim());
      const filePath = path4.join(UPLOAD_DIR, sanitized);
      if (!fs4.existsSync(filePath)) {
        return res.status(404).json({ error: "Uploaded PDF file not found in storage." });
      }
      const fd = fs4.openSync(filePath, "r");
      try {
        const stat = fs4.statSync(filePath);
        const readLen = Math.min(stat.size, 12 * 1024 * 1024);
        const sliceBuf = Buffer.allocUnsafe(readLen);
        fs4.readSync(fd, sliceBuf, 0, readLen, 0);
        extractedMaterial = extractTextFromPdfBuffer(sliceBuf);
      } finally {
        fs4.closeSync(fd);
      }
    } catch (pdfErr) {
      return res.status(400).json({
        error: pdfErr?.message || "Failed to parse uploaded PDF study material."
      });
    }
  } else if (typeof pdfBase64 === "string" && pdfBase64.trim().length > 0) {
    try {
      const cleanBase64 = pdfBase64.includes(",") ? pdfBase64.split(",").pop() : pdfBase64;
      const pdfBuffer = Buffer.from(cleanBase64, "base64");
      extractedMaterial = extractTextFromPdfBuffer(pdfBuffer);
    } catch (pdfErr) {
      return res.status(400).json({
        error: pdfErr?.message || "Failed to parse uploaded PDF study material."
      });
    }
  }
  try {
    const generatedQuiz = await geminiPool.generateQuiz({
      chapterName,
      chapterNumber: chapterNumber ? String(chapterNumber).trim() : void 0,
      subject,
      classGrade: classGrade || "Standard 10",
      language: language || "English",
      educationalBoard: educationalBoard || "CBSE",
      difficultyLevel: difficultyLevel || "Medium",
      totalQuestions: totalQuestions ? parseInt(totalQuestions, 10) : 5,
      questionTypes: Array.isArray(questionTypes) ? questionTypes : void 0,
      totalMarks: totalMarks ? parseInt(totalMarks, 10) : void 0,
      studyMaterialText: extractedMaterial || void 0
    });
    await recordPlatformAudit({
      actorId: req.user?.id,
      actorRole: req.user?.role,
      action: "ai_quiz_generated",
      targetType: "ai_quiz",
      details: {
        chapterName,
        chapterNumber: chapterNumber || null,
        subject,
        groundedInMaterial: Boolean(extractedMaterial),
        questionCount: generatedQuiz.questions.length
      }
    });
    res.json({
      quiz: generatedQuiz,
      extractedMaterialLength: extractedMaterial.length,
      aiProviderAvailable: true
    });
  } catch (err) {
    console.error("AI Quiz Generator Error:", err?.message || err);
    res.status(503).json({
      error: "AI quiz provider is currently unavailable. Please configure GEMINI_API_KEY or create questions manually.",
      aiUnavailable: true,
      details: err?.message || "AI service unavailable",
      extractedMaterialLength: extractedMaterial.length
    });
  }
});
app.get("/api/ai/chat/config", (req, res) => {
  res.json({
    roles: [
      {
        id: "academic_tutor",
        name: "Academic Tutor (GyanMitra)",
        description: "Step-by-step explanations, syllabus doubts & formula guides for school subjects",
        defaultComplexity: "general",
        icon: "GraduationCap",
        quickPrompts: [
          "Explain Newton's Laws of Motion with real-life examples",
          "How do I solve quadratic equations using the quadratic formula?",
          "What is the difference between mitosis and meiosis?",
          "Tips to score well in English grammar and essay writing"
        ]
      },
      {
        id: "stem_specialist",
        name: "Deep STEM & Complex Reasoning",
        description: "Advanced mathematics, calculus, physics derivations & coding algorithms (Powered by gemini-3.1-pro-preview)",
        defaultComplexity: "complex",
        icon: "Brain",
        quickPrompts: [
          "Prove the Pythagorean Theorem using Euclidean geometry",
          "Derive the kinematic equation v\xB2 = u\xB2 + 2as step-by-step",
          "Explain Dijkstra's algorithm for shortest path in graphs",
          "Solve this stoichiometric mole-concept equation"
        ]
      },
      {
        id: "curriculum_creator",
        name: "Faculty Curriculum & Exam Assistant",
        description: "Assists teachers with lesson plans, question paper rubrics, and educational exercises",
        defaultComplexity: "complex",
        icon: "BookOpen",
        quickPrompts: [
          "Draft a 45-minute lesson plan for Class 10 Light Reflection",
          "Create 5 multi-tiered questions on Polynomials with solutions",
          "Design an active learning group activity for English prose",
          "Generate a grading rubric for a Science laboratory practical"
        ]
      },
      {
        id: "parent_advisor",
        name: "Parent Guidance & Student Counselor",
        description: "Advice for parents on study routines, exam stress management & developmental milestones",
        defaultComplexity: "general",
        icon: "HeartHandshake",
        quickPrompts: [
          "How can I help my child prepare for board exams without excessive stress?",
          "Strategies to reduce screen time and improve focused homework study habits",
          "How to effectively discuss term exam performance with subject teachers",
          "Nutritional and sleep recommendations during exam week"
        ]
      },
      {
        id: "school_admin",
        name: "Institutional Administration Officer",
        description: "Rapid drafting of school circulars, compliance notices & examination directives",
        defaultComplexity: "fast",
        icon: "Building2",
        quickPrompts: [
          "Draft a circular announcing the Mid-Term Examination schedule",
          "Compose a notice regarding upcoming parent-teacher conference (PTM)",
          "Generate institutional guidelines on examination hall conduct",
          "Draft a memo on monsoon school holiday schedule"
        ]
      }
    ],
    complexityTiers: [
      {
        id: "fast",
        name: "Fast Mode",
        model: "gemini-3-flash-preview",
        badge: "\u26A1 Fast (gemini-3-flash-preview)",
        description: "Ultra-low latency for quick definitions, rapid lookups & instant Q&A"
      },
      {
        id: "general",
        name: "Balanced Mode",
        model: "gemini-3.5-flash",
        badge: "\u2B50 General (gemini-3.5-flash)",
        description: "Optimal intelligence and speed for general study, tutoring & discussions"
      },
      {
        id: "complex",
        name: "Deep Reasoning Mode",
        model: "gemini-3.8-flash",
        badge: "\u{1F9E0} Complex (gemini-3.8-flash)",
        description: "Maximum depth for complex multi-step reasoning, mathematical proofs & syllabus design"
      }
    ]
  });
});
app.post("/api/ai/chat", requireAuth, async (req, res) => {
  const { message, history, roleId, taskComplexity, userContext } = req.body;
  if (!message || typeof message !== "string" || message.trim().length === 0) {
    return res.status(400).json({ error: "Valid message string is required" });
  }
  try {
    const result = await geminiPool.multiTurnChat({
      message: message.trim(),
      history: Array.isArray(history) ? history : [],
      roleId: roleId || "academic_tutor",
      taskComplexity: taskComplexity || "general",
      userContext: userContext || {}
    });
    res.json(result);
  } catch (err) {
    console.error("[API /api/ai/chat] Error handling chat message:", err);
    res.status(500).json({
      error: "Failed to process chat response",
      details: err?.message || "Gemini service encountered an issue",
      fallbackReply: "The AI tutor service is momentarily refreshing. Please retry your question."
    });
  }
});
app.get("/api/ai/threads", requireAuth, (req, res) => {
  const userId = req.user.id;
  enforceUserThreadRetention(userId);
  const userThreads = aiThreads.filter((t) => t.userId === userId).sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
  res.json({ threads: userThreads });
});
app.post("/api/ai/threads", requireAuth, (req, res) => {
  const userId = req.user.id;
  const { title, roleId, subject } = req.body;
  const newThread = {
    id: `thread-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`,
    userId,
    title: (title || "New Academic Discussion").trim(),
    roleId: roleId || "academic_tutor",
    subject: subject || "General",
    createdAt: (/* @__PURE__ */ new Date()).toISOString(),
    updatedAt: (/* @__PURE__ */ new Date()).toISOString(),
    messages: []
  };
  aiThreads.unshift(newThread);
  enforceUserThreadRetention(userId);
  res.status(201).json({ thread: newThread });
});
app.get("/api/ai/threads/:id", requireAuth, (req, res) => {
  const userId = req.user.id;
  const thread = aiThreads.find((t) => t.id === req.params.id);
  if (!thread) {
    return res.status(404).json({ error: "Conversation thread not found" });
  }
  if (thread.userId !== userId) {
    return res.status(403).json({ error: "Access denied: This conversation belongs to another user." });
  }
  res.json({ thread });
});
app.post("/api/ai/threads/:id/messages", requireAuth, async (req, res) => {
  const userId = req.user.id;
  const thread = aiThreads.find((t) => t.id === req.params.id);
  if (!thread) {
    return res.status(404).json({ error: "Conversation thread not found" });
  }
  if (thread.userId !== userId) {
    return res.status(403).json({ error: "Access denied: This conversation belongs to another user." });
  }
  const { message, taskComplexity, roleId } = req.body;
  if (!message || typeof message !== "string" || message.trim().length === 0) {
    return res.status(400).json({ error: "Message content is required" });
  }
  const userMsg = {
    id: `msg-${Date.now()}-u`,
    role: "user",
    content: message.trim(),
    timestamp: (/* @__PURE__ */ new Date()).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
  };
  thread.messages.push(userMsg);
  try {
    const user = users.find((u) => u.id === userId);
    const history = thread.messages.slice(0, -1).map((m) => ({
      role: m.role,
      content: m.content,
      text: m.content
    }));
    const aiResult = await geminiPool.multiTurnChat({
      message: message.trim(),
      history,
      roleId: roleId || thread.roleId || "academic_tutor",
      taskComplexity: taskComplexity || "general",
      userContext: {
        name: user?.name,
        role: user?.role,
        class: user?.classId,
        subject: thread.subject
      }
    });
    const modelMsg = {
      id: `msg-${Date.now()}-m`,
      role: "model",
      content: aiResult.reply,
      timestamp: (/* @__PURE__ */ new Date()).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
      modelUsed: aiResult.modelUsed,
      suggestedFollowUps: aiResult.suggestedFollowUps
    };
    thread.messages.push(modelMsg);
    thread.updatedAt = (/* @__PURE__ */ new Date()).toISOString();
    if (thread.title === "New Academic Discussion" && message.trim().length > 0) {
      thread.title = message.trim().slice(0, 36) + (message.trim().length > 36 ? "..." : "");
    }
    res.json({ message: modelMsg, thread });
  } catch (err) {
    console.error("[API /api/ai/threads/messages] Error calling Gemini:", err);
    res.status(500).json({
      error: "Failed to generate AI tutor response",
      details: err?.message || "Gemini service error"
    });
  }
});
app.delete("/api/ai/threads/:id", requireAuth, (req, res) => {
  const userId = req.user.id;
  const threadIndex = aiThreads.findIndex((t) => t.id === req.params.id);
  if (threadIndex === -1) {
    return res.status(404).json({ error: "Conversation thread not found" });
  }
  if (aiThreads[threadIndex].userId !== userId) {
    return res.status(403).json({ error: "Access denied: You cannot delete another user's thread." });
  }
  const deleted = aiThreads.splice(threadIndex, 1)[0];
  res.json({ message: "Conversation thread permanently deleted", threadId: deleted.id });
});
app.get("/api/admin/reports/school-analytics", requireAuth, requireRole("superadmin"), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const repos = runtimeStorage.getRepositories();
      const [teachersRes, studentsRes, parentsRes, subsRes, pgClasses, pgDivisions, examsRes, pgSubjects] = await Promise.all([
        repos.userAuth.listUsers({ role: "teacher" }, { page: 1, limit: 1 }),
        repos.userAuth.listUsers({ role: "student" }, { page: 1, limit: 5e3 }),
        repos.userAuth.listUsers({ role: "parent" }, { page: 1, limit: 1 }),
        repos.attemptsAndSubmissions.listSubmissions({}, { page: 1, limit: 5e3 }),
        repos.academicStructure.listClasses(true),
        repos.academicStructure.listDivisions(void 0, true),
        repos.exams.listExams({}, { page: 1, limit: 2e3 }),
        repos.academicStructure.listSubjects()
      ]);
      const students2 = studentsRes.items;
      const activeSubs2 = subsRes.items.filter((s) => !s.rescheduled && !s.deleted);
      const allPercentages2 = activeSubs2.map((s) => Number(s.percentage) || 0).filter((p) => !isNaN(p));
      const overallAverageScore2 = allPercentages2.length > 0 ? Math.round(allPercentages2.reduce((a, b) => a + b, 0) / allPercentages2.length * 10) / 10 : 0;
      const overallPassCount2 = allPercentages2.filter((p) => p >= 40).length;
      const overallPassRate2 = allPercentages2.length > 0 ? Math.round(overallPassCount2 / allPercentages2.length * 1e3) / 10 : 0;
      const studentAvgs2 = students2.map((s) => {
        const sSubs = activeSubs2.filter((sub) => sub.studentId === s.id);
        if (sSubs.length === 0) return null;
        return sSubs.reduce((a, b) => a + (Number(b.percentage) || 0), 0) / sSubs.length;
      }).filter((v) => v !== null);
      const gradeBuckets2 = [
        { grade: "A1", range: "91% - 100%", description: "Outstanding", min: 91, max: 100 },
        { grade: "A2", range: "81% - 90%", description: "Excellent", min: 81, max: 90.999 },
        { grade: "B1", range: "71% - 80%", description: "Very Good", min: 71, max: 80.999 },
        { grade: "B2", range: "61% - 70%", description: "Good", min: 61, max: 70.999 },
        { grade: "C1", range: "51% - 60%", description: "Fair", min: 51, max: 60.999 },
        { grade: "C2", range: "41% - 50%", description: "Average", min: 41, max: 50.999 },
        { grade: "D", range: "33% - 40%", description: "Pass Threshold", min: 33, max: 40.999 },
        { grade: "E", range: "Below 33%", description: "Remedial Support Required", min: 0, max: 32.999 }
      ];
      const totalGraded2 = studentAvgs2.length || 1;
      const cbseGradeDistribution2 = gradeBuckets2.map((b) => {
        const count = studentAvgs2.filter((avg) => avg >= b.min && avg <= b.max).length;
        return { grade: b.grade, range: b.range, description: b.description, count, percentage: Math.round(count / totalGraded2 * 1e3) / 10 };
      });
      const classDivisionStats2 = pgClasses.map((c) => {
        const classDivs = pgDivisions.filter((d) => d.classId === c.id);
        return {
          classId: c.id,
          className: c.name,
          divisions: classDivs.map((div) => {
            const divStudents = students2.filter((s) => s.classId === c.id && s.divisionId === div.id);
            const divExams = examsRes.items.filter((ex) => ex.classId === c.id);
            const divSubmissions = activeSubs2.filter((sub) => divStudents.some((s) => s.id === sub.studentId));
            const avgScore = divSubmissions.length > 0 ? Math.round(divSubmissions.reduce((a, b) => a + (Number(b.percentage) || 0), 0) / divSubmissions.length) : 0;
            const passCount = divSubmissions.filter((s) => (Number(s.percentage) || 0) >= 40).length;
            return {
              divisionId: div.id,
              divisionName: div.name,
              studentCount: divStudents.length,
              totalExamsConducted: divExams.length,
              totalSubmissions: divSubmissions.length,
              averageScorePercentage: avgScore,
              passRatePercentage: divSubmissions.length > 0 ? Math.round(passCount / divSubmissions.length * 100) : 0
            };
          })
        };
      });
      const subjectPerformance2 = pgSubjects.map((sub) => {
        const subExams = examsRes.items.filter((e) => e.subjectId === sub.id);
        const subExamIds = new Set(subExams.map((e) => e.id));
        const subSubmissions = activeSubs2.filter((s) => subExamIds.has(s.examId));
        const avgScore = subSubmissions.length > 0 ? Math.round(subSubmissions.reduce((a, b) => a + (Number(b.percentage) || 0), 0) / subSubmissions.length) : 0;
        const passCount = subSubmissions.filter((s) => (Number(s.percentage) || 0) >= 40).length;
        return {
          subjectId: sub.id,
          subjectName: sub.name,
          subjectCode: sub.code,
          totalExams: subExams.length,
          totalEvaluations: subSubmissions.length,
          averageScore: avgScore,
          passRatePercentage: subSubmissions.length > 0 ? Math.round(passCount / subSubmissions.length * 100) : 0
        };
      });
      const studentProgressList2 = students2.map((s) => {
        const sSubmissions = activeSubs2.filter((sub) => sub.studentId === s.id);
        const avgScore = sSubmissions.length > 0 ? Math.round(sSubmissions.reduce((a, b) => a + (Number(b.percentage) || 0), 0) / sSubmissions.length) : 0;
        const cls = pgClasses.find((c) => c.id === s.classId);
        const div = pgDivisions.find((d) => d.id === s.divisionId);
        let standing = "No Attempts Yet";
        if (sSubmissions.length > 0) {
          standing = avgScore >= 90 ? "Diamond Scholar (Distinction)" : avgScore >= 75 ? "Gold Scholar (First Class)" : avgScore >= 60 ? "Silver Scholar (Second Class)" : avgScore >= 40 ? "Pass" : "Needs Improvement";
        }
        return {
          id: s.id,
          rollNo: s.rollNo || "N/A",
          name: s.name,
          className: cls?.name || "N/A",
          divisionName: div?.name || "N/A",
          examsAttempted: sSubmissions.length,
          averagePercentage: avgScore,
          bonusPoints: s.bonusPoints ?? 0,
          standing
        };
      });
      const hierarchicalPerformance2 = pgClasses.map((c) => {
        const classDivs = pgDivisions.filter((d) => d.classId === c.id);
        const classStudents = students2.filter((s) => s.classId === c.id);
        const classExams = examsRes.items.filter((ex) => ex.classId === c.id);
        const classSubmissions = activeSubs2.filter((sub) => classStudents.some((s) => s.id === sub.studentId));
        const classAvg = classSubmissions.length > 0 ? Math.round(classSubmissions.reduce((a, b) => a + (Number(b.percentage) || 0), 0) / classSubmissions.length) : 0;
        const classPassCount = classSubmissions.filter((s) => (Number(s.percentage) || 0) >= 40).length;
        const classPassRate = classSubmissions.length > 0 ? Math.round(classPassCount / classSubmissions.length * 100) : 0;
        const divisionsData = classDivs.map((div) => {
          const divStudents = classStudents.filter((s) => s.divisionId === div.id);
          const divStudentIds = new Set(divStudents.map((s) => s.id));
          const divSubmissions = classSubmissions.filter((sub) => divStudentIds.has(sub.studentId));
          const divAvg = divSubmissions.length > 0 ? Math.round(divSubmissions.reduce((a, b) => a + (Number(b.percentage) || 0), 0) / divSubmissions.length) : 0;
          const divPassCount = divSubmissions.filter((s) => (Number(s.percentage) || 0) >= 40).length;
          const divPassRate = divSubmissions.length > 0 ? Math.round(divPassCount / divSubmissions.length * 100) : 0;
          const subjectStats = pgSubjects.map((subj) => {
            const subjExams = classExams.filter((e) => e.subjectId === subj.id && (e.isAllDivisions || e.divisionId === div.id));
            const subjExamIds = new Set(subjExams.map((e) => e.id));
            const subjSubs = divSubmissions.filter((s) => subjExamIds.has(s.examId));
            const pcts = subjSubs.map((s) => Number(s.percentage) || 0);
            const subjAvg = pcts.length > 0 ? Math.round(pcts.reduce((a, b) => a + b, 0) / pcts.length) : 0;
            const subjPass = pcts.filter((p) => p >= 40).length;
            return {
              subjectId: subj.id,
              subjectName: subj.name,
              subjectCode: subj.code,
              icon: subj.icon || "BookOpen",
              totalExams: subjExams.length,
              totalEvaluations: subjSubs.length,
              averageScore: subjAvg,
              highestScore: pcts.length > 0 ? Math.max(...pcts) : 0,
              lowestScore: pcts.length > 0 ? Math.min(...pcts) : 0,
              passRatePercentage: subjSubs.length > 0 ? Math.round(subjPass / subjSubs.length * 100) : 0,
              totalPassed: subjPass,
              totalFailed: subjSubs.length - subjPass
            };
          });
          return {
            divisionId: div.id,
            divisionName: div.name,
            roomNumber: div.roomNumber || "N/A",
            studentCount: divStudents.length,
            totalSubmissions: divSubmissions.length,
            averageScorePercentage: divAvg,
            passRatePercentage: divPassRate,
            subjects: subjectStats
          };
        });
        return {
          classId: c.id,
          className: c.name,
          level: c.level,
          totalDivisions: classDivs.length,
          totalStudents: classStudents.length,
          totalSubmissions: classSubmissions.length,
          averageScore: classAvg,
          overallAverageScore: classAvg,
          overallPassRate: classPassRate,
          divisions: divisionsData
        };
      });
      return res.json({
        generatedAt: (/* @__PURE__ */ new Date()).toISOString(),
        summary: {
          totalStudents: students2.length,
          totalTeachers: teachersRes.total,
          totalParents: parentsRes.total,
          totalClasses: pgClasses.length,
          totalExams: examsRes.total,
          totalSubmissions: activeSubs2.length,
          overallAverageScore: overallAverageScore2,
          overallPassRate: overallPassRate2,
          flaggedMalpracticeCount: activeSubs2.filter((s) => s.cheatingFlagged).length
        },
        cbseGradeDistribution: cbseGradeDistribution2,
        classDivisionStats: classDivisionStats2,
        subjectPerformance: subjectPerformance2,
        hierarchicalPerformance: hierarchicalPerformance2,
        studentProgressList: studentProgressList2
      });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const teachersCount = users.filter((u) => u.role === "teacher").length;
  const students = users.filter((u) => u.role === "student");
  const parentsCount = users.filter((u) => u.role === "parent").length;
  const activeSubs = getActiveSubmissions();
  const allPercentages = activeSubs.map((s) => Number(s.percentage) || 0).filter((p) => !isNaN(p));
  const overallAverageScore = allPercentages.length > 0 ? Math.round(allPercentages.reduce((a, b) => a + b, 0) / allPercentages.length * 10) / 10 : 0;
  const overallPassCount = allPercentages.filter((p) => p >= 40).length;
  const overallPassRate = allPercentages.length > 0 ? Math.round(overallPassCount / allPercentages.length * 1e3) / 10 : 0;
  const studentAvgs = students.map((s) => {
    const sSubs = activeSubs.filter((sub) => sub.studentId === s.id);
    if (sSubs.length === 0) return null;
    return sSubs.reduce((a, b) => a + (Number(b.percentage) || 0), 0) / sSubs.length;
  }).filter((v) => v !== null);
  const gradeBuckets = [
    { grade: "A1", range: "91% - 100%", description: "Outstanding", min: 91, max: 100 },
    { grade: "A2", range: "81% - 90%", description: "Excellent", min: 81, max: 90.999 },
    { grade: "B1", range: "71% - 80%", description: "Very Good", min: 71, max: 80.999 },
    { grade: "B2", range: "61% - 70%", description: "Good", min: 61, max: 70.999 },
    { grade: "C1", range: "51% - 60%", description: "Fair", min: 51, max: 60.999 },
    { grade: "C2", range: "41% - 50%", description: "Average", min: 41, max: 50.999 },
    { grade: "D", range: "33% - 40%", description: "Pass Threshold", min: 33, max: 40.999 },
    { grade: "E", range: "Below 33%", description: "Remedial Support Required", min: 0, max: 32.999 }
  ];
  const totalGraded = studentAvgs.length || 1;
  const cbseGradeDistribution = gradeBuckets.map((b) => {
    const count = studentAvgs.filter((avg) => avg >= b.min && avg <= b.max).length;
    return {
      grade: b.grade,
      range: b.range,
      description: b.description,
      count,
      percentage: Math.round(count / totalGraded * 1e3) / 10
    };
  });
  const classDivisionStats = classes.map((c) => {
    const classDivs = divisions.filter((d) => d.classId === c.id);
    return {
      classId: c.id,
      className: c.name,
      divisions: classDivs.map((div) => {
        const divStudents = students.filter((s) => s.classId === c.id && s.divisionId === div.id);
        const divExams = exams.filter((ex) => ex.targetClassId === c.id || ex.classId === c.id);
        const divSubmissions = activeSubs.filter(
          (sub) => divStudents.some((s) => s.id === sub.studentId)
        );
        const avgScore = divSubmissions.length > 0 ? Math.round(divSubmissions.reduce((a, b) => a + (Number(b.percentage) || 0), 0) / divSubmissions.length) : 0;
        const passCount = divSubmissions.filter((s) => (Number(s.percentage) || 0) >= 40).length;
        const passRate = divSubmissions.length > 0 ? Math.round(passCount / divSubmissions.length * 100) : 0;
        return {
          divisionId: div.id,
          divisionName: div.name,
          studentCount: divStudents.length,
          totalExamsConducted: divExams.length,
          totalSubmissions: divSubmissions.length,
          averageScorePercentage: avgScore,
          passRatePercentage: passRate
        };
      })
    };
  });
  const studentProgressList = students.map((s) => {
    const sSubmissions = activeSubs.filter((sub) => sub.studentId === s.id);
    const avgScore = sSubmissions.length > 0 ? Math.round(sSubmissions.reduce((a, b) => a + (Number(b.percentage) || 0), 0) / sSubmissions.length) : 0;
    const cls = classes.find((c) => c.id === s.classId);
    const div = divisions.find((d) => d.id === s.divisionId);
    let standing = "No Attempts Yet";
    if (sSubmissions.length > 0) {
      standing = avgScore >= 90 ? "Diamond Scholar (Distinction)" : avgScore >= 75 ? "Gold Scholar (First Class)" : avgScore >= 60 ? "Silver Scholar (Second Class)" : avgScore >= 40 ? "Pass" : "Needs Improvement";
    }
    return {
      id: s.id,
      rollNo: s.rollNo || "N/A",
      name: s.name,
      className: cls?.name || "N/A",
      divisionName: div?.name || "N/A",
      examsAttempted: sSubmissions.length,
      averagePercentage: avgScore,
      bonusPoints: s.bonusPoints ?? 0,
      standing
    };
  });
  const subjectPerformance = subjects.map((subj) => {
    const subjExams = exams.filter((e) => e.subjectId === subj.id);
    const examIds = new Set(subjExams.map((e) => e.id));
    const subjSubmissions = submissions.filter((sub) => examIds.has(sub.examId));
    const avg = subjSubmissions.length > 0 ? Math.round(subjSubmissions.reduce((a, b) => a + (Number(b.percentage) || 0), 0) / subjSubmissions.length) : 0;
    const passCount = subjSubmissions.filter((s) => (Number(s.percentage) || 0) >= 40).length;
    const passRate = subjSubmissions.length > 0 ? Math.round(passCount / subjSubmissions.length * 100) : 0;
    return {
      subjectId: subj.id,
      subjectName: subj.name,
      subjectCode: subj.code,
      totalExams: subjExams.length,
      totalEvaluations: subjSubmissions.length,
      averageScore: avg,
      passRatePercentage: passRate
    };
  });
  const hierarchicalPerformance = classes.map((c) => {
    const classDivs = divisions.filter((d) => d.classId === c.id);
    const classStudents = students.filter((s) => s.classId === c.id);
    const classExams = exams.filter((ex) => ex.targetClassId === c.id || ex.classId === c.id);
    const classSubmissions = submissions.filter(
      (sub) => classStudents.some((s) => s.id === sub.studentId)
    );
    const classAvg = classSubmissions.length > 0 ? Math.round(classSubmissions.reduce((a, b) => a + (Number(b.percentage) || 0), 0) / classSubmissions.length) : 0;
    const classPassCount = classSubmissions.filter((s) => (Number(s.percentage) || 0) >= 40).length;
    const classPassRate = classSubmissions.length > 0 ? Math.round(classPassCount / classSubmissions.length * 100) : 0;
    const divisionsData = classDivs.map((div) => {
      const divStudents = classStudents.filter((s) => s.divisionId === div.id);
      const divStudentIds = new Set(divStudents.map((s) => s.id));
      const divSubmissions = classSubmissions.filter((sub) => divStudentIds.has(sub.studentId));
      const divAvg = divSubmissions.length > 0 ? Math.round(divSubmissions.reduce((a, b) => a + (Number(b.percentage) || 0), 0) / divSubmissions.length) : 0;
      const divPassCount = divSubmissions.filter((s) => (Number(s.percentage) || 0) >= 40).length;
      const divPassRate = divSubmissions.length > 0 ? Math.round(divPassCount / divSubmissions.length * 100) : 0;
      const subjectsData = subjects.map((subj) => {
        const subjExams = classExams.filter(
          (e) => e.subjectId === subj.id && (!e.targetDivisionId || e.targetDivisionId === "all" || e.targetDivisionId === div.id || e.divisionId === div.id)
        );
        const subjExamIds = new Set(subjExams.map((e) => e.id));
        const subjSubmissions = divSubmissions.filter(
          (sub) => subjExamIds.has(sub.examId) || sub.subjectName === subj.name || sub.subjectId === subj.id
        );
        const subCount = subjSubmissions.length;
        const avgScore = subCount > 0 ? Math.round(subjSubmissions.reduce((a, b) => a + (Number(b.percentage) || 0), 0) / subCount) : 0;
        const passedCount = subjSubmissions.filter((s) => (Number(s.percentage) || 0) >= 40).length;
        const passRate = subCount > 0 ? Math.round(passedCount / subCount * 100) : 0;
        const highestScore = subCount > 0 ? Math.max(...subjSubmissions.map((s) => Number(s.percentage) || 0)) : 0;
        const lowestScore = subCount > 0 ? Math.min(...subjSubmissions.map((s) => Number(s.percentage) || 0)) : 0;
        return {
          subjectId: subj.id,
          subjectName: subj.name,
          subjectCode: subj.code,
          icon: subj.icon || "BookOpen",
          totalExams: subjExams.length,
          totalEvaluations: subCount,
          averageScore: avgScore,
          passRatePercentage: passRate,
          highestScore,
          lowestScore,
          totalPassed: passedCount,
          totalFailed: subCount - passedCount
        };
      });
      return {
        divisionId: div.id,
        divisionName: div.name,
        roomNumber: div.roomNumber || "N/A",
        studentCount: divStudents.length,
        totalSubmissions: divSubmissions.length,
        averageScorePercentage: divAvg,
        passRatePercentage: divPassRate,
        subjects: subjectsData
      };
    });
    return {
      classId: c.id,
      className: c.name,
      level: c.level,
      totalDivisions: classDivs.length,
      totalStudents: classStudents.length,
      totalExams: classExams.length,
      totalSubmissions: classSubmissions.length,
      overallAverage: classAvg,
      overallPassRate: classPassRate,
      divisions: divisionsData
    };
  });
  const classDivisionBreakdown = classDivisionStats.flatMap(
    (cls) => cls.divisions.map((div) => ({
      className: cls.className,
      divisionName: div.divisionName,
      studentCount: div.studentCount,
      testsConducted: div.totalExamsConducted,
      totalSubmissions: div.totalSubmissions,
      averagePercentage: div.averageScorePercentage,
      passRate: div.passRatePercentage ?? 0
    }))
  );
  const cleanSubmissions = submissions.filter((s) => !s.cheatingFlagged).length;
  const windowBlurIncidents = cheatingAudits.filter((a) => a.action === "focus_loss" || a.action === "tab_switch").length;
  const fullscreenExits = cheatingAudits.filter((a) => a.action === "fullscreen_exit").length;
  const complianceRate = submissions.length > 0 ? Math.round(cleanSubmissions / submissions.length * 1e3) / 10 : 100;
  const schoolConfig = {
    schoolName: "Nexus Ranaji English Medium High School",
    boardAffiliation: "Central Board of Secondary Education (CBSE)",
    affiliationCode: "41029",
    schoolCode: "10482",
    academicYear: academicYears?.find((ay) => ay.isCurrent)?.name || "2026-2027"
  };
  res.json({
    generatedAt: (/* @__PURE__ */ new Date()).toISOString(),
    ...schoolConfig,
    reportReferenceNumber: `NRES/EXAM/${schoolConfig.academicYear.replace("-", "-")}/REP-${Date.now().toString().slice(-4)}`,
    examinationCycle: "Term 1 & Term 2 Annual Assessment Report",
    summary: {
      totalTeachers: teachersCount,
      totalStudents: students.length,
      totalParents: parentsCount,
      totalExamsConducted: exams.length,
      totalSubmissionsEvaluated: submissions.length,
      overallPassRate,
      overallAverageScore,
      totalActiveClasses: classes.length,
      totalDivisions: divisions.length,
      systemCheatingIncidents: cheatingAudits.length
    },
    overview: {
      totalTeachers: teachersCount,
      totalStudents: students.length,
      totalParents: parentsCount,
      totalExamsCreated: exams.length,
      totalSubmissionsRecorded: submissions.length,
      totalActiveClasses: classes.length,
      totalDivisions: divisions.length,
      systemCheatingIncidents: cheatingAudits.length
    },
    cbseGradeDistribution,
    proctoringAudit: {
      totalProctoredSessions: submissions.length,
      cleanSubmissions,
      flaggedViolations: cheatingAudits.length,
      windowBlurIncidents,
      fullscreenExits,
      complianceRate: `${complianceRate}%`
    },
    classDivisionBreakdown,
    classDivisionStats,
    studentProgressList: (() => {
      const { limit, offset } = parsePagination(req, 500, 2e3);
      return studentProgressList.slice(offset, offset + limit);
    })(),
    pagination: (() => {
      const { limit, offset } = parsePagination(req, 500, 2e3);
      return {
        total: studentProgressList.length,
        limit,
        offset,
        hasMore: offset + limit < studentProgressList.length
      };
    })(),
    subjectPerformance,
    hierarchicalPerformance
  });
});
app.get("/api/notifications", requireAuth, async (req, res) => {
  await emitApproachingExamNotifications();
  if (isPostgresMode()) {
    try {
      const caller2 = req.user;
      const repos = runtimeStorage.getRepositories();
      const linkedChildIds2 = caller2.role === "parent" ? await repos.userAuth.getLinkedChildIds(caller2.id) : [];
      const page = Math.max(1, Number(req.query.page) || 1);
      const limit = Math.max(1, Math.min(200, Number(req.query.limit) || 50));
      const allVisible = await repos.notifications.listVisibleForUser(
        { userId: caller2.id, role: caller2.role, linkedChildIds: linkedChildIds2 },
        { page: 1, limit: 1e3 }
      );
      const normalized = allVisible.items.map((n) => ({
        ...n,
        timestamp: n.timestamp || n.createdAt || (/* @__PURE__ */ new Date()).toISOString()
      }));
      const unreadCount2 = normalized.filter((n) => !n.read).length;
      const paged = paginateArray(normalized, { query: { page: String(page), limit: String(limit) } });
      return res.json({
        notifications: paged.items,
        unreadCount: unreadCount2,
        pagination: paged.pagination,
        total: paged.pagination.total
      });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const caller = req.user;
  const linkedChildIds = getParentLinkedChildIds(caller);
  const userNotifications = (appNotifications || []).filter((n) => isNotificationVisibleToUser(caller, n, linkedChildIds)).map((n) => ({
    ...n,
    timestamp: n.timestamp || n.createdAt || (/* @__PURE__ */ new Date()).toISOString(),
    read: isNotificationReadByUser(n, caller.id)
  }));
  const unreadCount = userNotifications.filter((n) => !n.read).length;
  const { items, pagination } = paginateArray(userNotifications, req);
  res.json({
    notifications: items,
    unreadCount,
    pagination,
    total: pagination.total
  });
});
app.get("/api/admin/notifications/overview", requireAuth, requireRole("superadmin"), async (_req, res) => {
  try {
    if (isPostgresMode()) {
      const resRows = await pool.query(
        `SELECT n.id, n.title, n.message, n.category, n.target_role, n.target_user_id,
                n.link_tab, n.link_id, n.metadata, n.event_key, n.created_at,
                COUNT(nr.user_id)::int AS read_count
         FROM notifications n
         LEFT JOIN notification_reads nr ON nr.notification_id = n.id
         GROUP BY n.id
         ORDER BY n.created_at DESC
         LIMIT 200`
      );
      const notifications2 = resRows.rows.map((r) => ({
        id: r.id,
        title: r.title,
        message: r.message,
        category: r.category,
        targetRole: r.target_role,
        targetUserId: r.target_user_id,
        linkTab: r.link_tab,
        linkId: r.link_id,
        metadata: r.metadata || {},
        timestamp: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
        readCount: Number(r.read_count || 0)
      }));
      return res.json({ notifications: notifications2, total: notifications2.length });
    }
    const notifications = (appNotifications || []).slice(0, 200).map((n) => ({
      ...n,
      timestamp: n.timestamp || n.createdAt || (/* @__PURE__ */ new Date()).toISOString(),
      readCount: Array.isArray(n.readBy) ? n.readBy.length : n.read ? 1 : 0
    }));
    return res.json({ notifications, total: notifications.length });
  } catch (err) {
    return sendPgRouteError(res, err);
  }
});
app.post("/api/admin/notifications/broadcast", requireAuth, requireRole("superadmin"), async (req, res) => {
  try {
    const { title, message, roles, classId, divisionId, urgent, linkTab } = req.body || {};
    if (!title || !message) {
      return res.status(400).json({ error: "Title and message are required." });
    }
    const targetRoles = Array.isArray(roles) && roles.length > 0 ? roles.map((r) => String(r).toLowerCase()) : ["all"];
    const cleanClassId = typeof classId === "string" && classId.trim() ? classId.trim() : "";
    const cleanDivId = typeof divisionId === "string" && divisionId.trim() ? divisionId.trim() : "";
    const isUrgent = Boolean(urgent);
    const allUsersList = await loadAllUsersForNotifications();
    const broadcastId = `bcast-${Date.now()}-${crypto4.randomBytes(2).toString("hex")}`;
    let deliveredCount = 0;
    for (const u of allUsersList) {
      if (!u || u.role === "superadmin") continue;
      if (u.accountStatus && u.accountStatus !== "active") continue;
      const roleMatch = targetRoles.includes("all") || targetRoles.includes(u.role);
      if (!roleMatch) continue;
      if (cleanClassId) {
        if (u.role === "student") {
          if (u.classId !== cleanClassId) continue;
          if (cleanDivId && cleanDivId !== "all" && u.divisionId !== cleanDivId) continue;
        } else if (u.role === "teacher") {
          if (!canTeacherAccessClass(u, cleanClassId)) continue;
        } else if (u.role === "parent") {
          const children = allUsersList.filter(
            (c) => c.role === "student" && (Array.isArray(u.childrenIds) && u.childrenIds.includes(c.id) || c.parentId === u.id)
          );
          const matchChild = children.some(
            (c) => c.classId === cleanClassId && (!cleanDivId || cleanDivId === "all" || c.divisionId === cleanDivId)
          );
          if (!matchChild) continue;
        }
      }
      if (await persistNotification({
        title: isUrgent ? `URGENT: ${String(title).trim()}` : String(title).trim(),
        message: String(message).trim(),
        category: isUrgent ? "admin" : "announcement",
        targetRole: u.role,
        targetUserId: u.id,
        linkTab: linkTab || "notices",
        linkId: broadcastId,
        metadata: {
          broadcastId,
          urgent: isUrgent,
          classId: cleanClassId || void 0,
          divisionId: cleanDivId || void 0,
          senderId: req.user.id
        },
        eventKey: `admin_bcast:${broadcastId}:${u.id}`
      })) {
        deliveredCount++;
      }
    }
    if (!isPostgresMode() && deliveredCount > 0) saveStateToDisk();
    await recordPlatformAudit({
      actorId: req.user.id,
      actorRole: "superadmin",
      action: "admin_notification_broadcast",
      targetType: "notification",
      targetId: broadcastId,
      details: { targetRoles, classId: cleanClassId || null, urgent: isUrgent, deliveredCount }
    });
    return res.status(201).json({
      success: true,
      broadcastId,
      deliveredCount,
      message: `Broadcast delivered to ${deliveredCount} recipient(s).`
    });
  } catch (err) {
    return sendPgRouteError(res, err);
  }
});
app.patch("/api/admin/users/:id/notice-permission", requireAuth, requireRole("superadmin"), async (req, res) => {
  try {
    const { id } = req.params;
    const allow = Boolean(req.body?.canPublishSchoolNotices);
    if (isPostgresMode()) {
      await ensurePhase10Schema();
      const upd = await pool.query(
        `UPDATE users SET can_publish_school_notices = $1 WHERE id = $2 AND role = 'teacher' RETURNING id`,
        [allow, id]
      );
      if (upd.rowCount === 0) return res.status(404).json({ error: "Faculty account not found." });
    } else {
      const teacher = users.find((u) => u.id === id && u.role === "teacher");
      if (!teacher) return res.status(404).json({ error: "Faculty account not found." });
      facultySchoolNoticePermissionStore[id] = allow;
      saveStateToDisk();
    }
    await persistNotification({
      title: allow ? "School-Wide Notice Permission Granted" : "School-Wide Notice Permission Revoked",
      message: allow ? "Admin has granted your faculty account permission to publish school-wide notices." : "Admin has restricted your notice publishing to assigned classes only.",
      category: "admin",
      targetRole: "teacher",
      targetUserId: id,
      linkTab: "notices",
      linkId: id,
      metadata: { eventType: "notice_permission_changed", canPublishSchoolNotices: allow },
      eventKey: `notice_perm:${id}:${Date.now()}`
    });
    return res.json({ success: true, userId: id, canPublishSchoolNotices: allow });
  } catch (err) {
    return sendPgRouteError(res, err);
  }
});
var examNotificationScheduler = setInterval(() => {
  void emitApproachingExamNotifications();
}, 3e4);
if (typeof examNotificationScheduler.unref === "function") {
  examNotificationScheduler.unref();
}
app.patch("/api/notifications/:id/read", requireAuth, async (req, res) => {
  if (isPostgresMode()) {
    try {
      const { id: id2 } = req.params;
      const caller2 = req.user;
      const repos = runtimeStorage.getRepositories();
      const linkedChildIds2 = caller2.role === "parent" ? await repos.userAuth.getLinkedChildIds(caller2.id) : [];
      const notif2 = await repos.notifications.findById(id2, void 0, {
        userId: caller2.id,
        role: caller2.role,
        linkedChildIds: linkedChildIds2
      });
      if (!notif2) {
        return res.status(404).json({ error: "Notification not found" });
      }
      await repos.notifications.markReadForUser(id2, caller2.id, void 0, {
        role: caller2.role,
        linkedChildIds: linkedChildIds2
      });
      return res.json({
        success: true,
        notification: {
          ...notif2,
          read: true
        }
      });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { id } = req.params;
  const caller = req.user;
  const notif = (appNotifications || []).find((n) => n.id === id);
  if (!notif) {
    return res.status(404).json({ error: "Notification not found" });
  }
  const linkedChildIds = getParentLinkedChildIds(caller);
  if (!isNotificationVisibleToUser(caller, notif, linkedChildIds)) {
    return res.status(403).json({ error: "Access denied: you are not authorized to update this notification." });
  }
  markNotificationReadForUser(notif, caller.id);
  saveStateToDisk();
  return res.json({
    success: true,
    notification: {
      ...notif,
      read: isNotificationReadByUser(notif, caller.id)
    }
  });
});
app.post("/api/notifications/read-all", requireAuth, async (req, res) => {
  if (isPostgresMode()) {
    try {
      const caller2 = req.user;
      const repos = runtimeStorage.getRepositories();
      const linkedChildIds2 = caller2.role === "parent" ? await repos.userAuth.getLinkedChildIds(caller2.id) : [];
      const visible = await repos.notifications.listVisibleForUser(
        { userId: caller2.id, role: caller2.role, linkedChildIds: linkedChildIds2 },
        { page: 1, limit: 1e3 }
      );
      await repos.notifications.markAllReadForUser(
        caller2.id,
        visible.items.map((n) => n.id)
      );
      return res.json({ success: true });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const caller = req.user;
  const linkedChildIds = getParentLinkedChildIds(caller);
  (appNotifications || []).forEach((n) => {
    if (isNotificationVisibleToUser(caller, n, linkedChildIds)) {
      markNotificationReadForUser(n, caller.id);
    }
  });
  saveStateToDisk();
  res.json({ success: true });
});
app.post("/api/notifications", requireAuth, requireRole("teacher", "superadmin"), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const { title: title2, message: message2, category: category2, targetRole: targetRole2, targetUserId: targetUserId2, linkTab: linkTab2, linkId: linkId2, metadata: metadata2 } = req.body;
      if (!title2 || !message2) {
        return res.status(400).json({ error: "Title and message are required" });
      }
      const repos = runtimeStorage.getRepositories();
      const cleanTargetUid2 = typeof targetUserId2 === "string" && targetUserId2.trim().length > 0 ? targetUserId2.trim() : void 0;
      if (req.user.role === "teacher" && cleanTargetUid2) {
        const targetUser = await repos.userAuth.findById(cleanTargetUid2);
        if (!targetUser) return res.status(404).json({ error: "Target user not found." });
        if (targetUser.role === "student" && !canTeacherAccessClass(req.user, targetUser.classId)) {
          return res.status(403).json({ error: "Teachers cannot send targeted notifications to students outside assigned classes." });
        }
      }
      const newNotif2 = {
        id: `notif-${Date.now()}-${crypto4.randomBytes(2).toString("hex")}`,
        title: title2,
        message: message2,
        category: category2 || "announcement",
        targetRole: targetRole2 || "all",
        targetUserId: cleanTargetUid2,
        linkTab: linkTab2 || "exams",
        linkId: linkId2,
        metadata: metadata2 || {},
        legacyReadAll: false,
        createdAt: (/* @__PURE__ */ new Date()).toISOString()
      };
      await repos.notifications.createIfNotExists(newNotif2);
      return res.status(201).json({ success: true, notification: { ...newNotif2, read: false, readBy: [] } });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { title, message, category, targetRole, targetUserId, linkTab, linkId, metadata } = req.body;
  if (!title || !message) {
    return res.status(400).json({ error: "Title and message are required" });
  }
  const cleanTargetUid = typeof targetUserId === "string" && targetUserId.trim().length > 0 ? targetUserId.trim() : void 0;
  if (req.user.role === "teacher" && cleanTargetUid) {
    const targetUser = users.find((u) => u.id === cleanTargetUid);
    if (!targetUser) {
      return res.status(404).json({ error: "Target user not found." });
    }
    if (targetUser.role === "student" && !canTeacherAccessClass(req.user, targetUser.classId)) {
      return res.status(403).json({ error: "Teachers cannot send targeted notifications to students outside assigned classes." });
    }
  }
  const newNotif = {
    id: `notif-${Date.now()}`,
    title,
    message,
    category: category || "announcement",
    targetRole: targetRole || "all",
    targetUserId: cleanTargetUid,
    linkTab: linkTab || "exams",
    linkId,
    metadata: metadata || {},
    timestamp: (/* @__PURE__ */ new Date()).toISOString(),
    read: false,
    readBy: []
  };
  appNotifications.unshift(newNotif);
  saveStateToDisk();
  res.status(201).json({ success: true, notification: newNotif });
});
app.post("/api/student/cheating-event", requireAuth, requireRole("student"), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const { examId: examId2, reason: reason2, eventId: eventId2 } = req.body;
      const student2 = req.user;
      const repos = runtimeStorage.getRepositories();
      const exam2 = await repos.exams.findById(examId2);
      if (!exam2) return res.status(404).json({ error: "Exam not found" });
      const { matchesClass, matchesDiv } = doesExamMatchStudent(exam2, student2);
      if (exam2.status !== "published" || !matchesClass || !matchesDiv) {
        return res.status(403).json({ error: "Not authorized to access this exam.", locked: true });
      }
      const existingSub = await repos.attemptsAndSubmissions.findActiveSubmission(exam2.id, student2.id);
      if (existingSub) {
        return res.status(403).json({ error: "Exam already submitted.", locked: true });
      }
      const now2 = /* @__PURE__ */ new Date();
      if (now2 < new Date(exam2.startTime) || now2 > new Date(exam2.endTime)) {
        return res.status(403).json({ error: "Examination window is not active.", locked: true });
      }
      const attempt2 = await repos.attemptsAndSubmissions.createOrGetAttempt({
        id: `att-${Date.now()}-${crypto4.randomBytes(3).toString("hex")}`,
        examId: exam2.id,
        studentId: student2.id,
        startedAt: now2.toISOString(),
        savedAnswers: {},
        serverViolationCount: 0,
        processedEventIds: [],
        status: "in_progress",
        rescheduled: false
      });
      if (attempt2.status === "completed" || attempt2.status === "expired") {
        return res.status(403).json({ error: "Cannot log proctoring event on a closed or expired attempt.", locked: true, attemptStatus: attempt2.status });
      }
      const timing2 = getAttemptTiming(exam2, attempt2, Date.now());
      if (timing2.isBeyondGrace) {
        return res.status(403).json({ error: "Examination timer has expired.", locked: true, expired: true });
      }
      const rawEventKey2 = eventId2 || req.headers["idempotency-key"] || req.body?.idempotencyKey;
      const cleanEventId2 = typeof rawEventKey2 === "string" && rawEventKey2.trim().length > 0 ? rawEventKey2.trim() : `evt-${Date.now()}-${crypto4.randomBytes(3).toString("hex")}`;
      const result = await repos.attemptsAndSubmissions.recordProctoringEvent({
        auditId: `cht-${Date.now()}-${crypto4.randomBytes(2).toString("hex")}`,
        examId: exam2.id,
        studentId: student2.id,
        eventId: cleanEventId2,
        studentName: student2.name,
        studentRollNo: student2.rollNo || "NRES-ST-001",
        examTitle: exam2.title,
        reason: reason2 || "Window focus loss"
      });
      return res.json({
        message: result.duplicate ? "Duplicate proctoring event acknowledged without inflation" : "Proctoring event recorded",
        duplicate: result.duplicate,
        actionTaken: result.actionTaken,
        violationCount: result.violationCount
      });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { examId, violationCount, reason, eventId } = req.body;
  const student = req.user;
  const exam = exams.find((e) => e.id === examId);
  const eligibility = canStudentTakeExam(student, exam);
  if (!eligibility.allowed) {
    return res.status(eligibility.status).json({ error: eligibility.error, locked: eligibility.status === 403 });
  }
  let attempt = getActiveExamAttempt(exam.id, student.id);
  if (!attempt) {
    attempt = {
      id: `att-${Date.now()}-${crypto4.randomBytes(3).toString("hex")}`,
      examId: exam.id,
      studentId: student.id,
      startedAt: (/* @__PURE__ */ new Date()).toISOString(),
      savedAnswers: {},
      serverViolationCount: 0,
      processedEventIds: [],
      status: "in_progress"
    };
    examAttempts.push(attempt);
  }
  if (attempt.status === "completed" || attempt.status === "expired") {
    return res.status(403).json({
      error: "Cannot log proctoring event on a closed or expired attempt.",
      locked: true,
      attemptStatus: attempt.status
    });
  }
  const timing = getAttemptTiming(exam, attempt, Date.now());
  if (timing.isBeyondGrace) {
    return res.status(403).json({
      error: "Examination timer has expired.",
      locked: true,
      expired: true
    });
  }
  const rawEventKey = eventId || req.headers["idempotency-key"] || req.body?.idempotencyKey;
  const cleanEventId = typeof rawEventKey === "string" && rawEventKey.trim().length > 0 ? rawEventKey.trim() : "";
  if (!Array.isArray(attempt.processedEventIds)) {
    attempt.processedEventIds = [];
  }
  if (cleanEventId && attempt.processedEventIds.includes(cleanEventId)) {
    const currentCount = Number(attempt.serverViolationCount) || 0;
    const currentAction = currentCount >= 3 ? "Flagged & Force-Submitted" : currentCount === 2 ? "Warning 2" : "Warning 1";
    return res.json({
      message: "Duplicate proctoring event acknowledged without inflation",
      duplicate: true,
      actionTaken: currentAction,
      violationCount: currentCount
    });
  }
  const attemptAuditCount = getExamCheatingAuditsForAttempt(student.id, exam.id, attempt.id).length;
  const previousCount = Math.max(Number(attempt.serverViolationCount) || 0, attemptAuditCount);
  const requestedCount = Number(violationCount);
  const nextViolationCount = Math.max(
    previousCount + 1,
    Number.isFinite(requestedCount) ? Math.floor(requestedCount) : 1
  );
  attempt.serverViolationCount = nextViolationCount;
  if (cleanEventId) {
    attempt.processedEventIds.push(cleanEventId);
    if (attempt.processedEventIds.length > 100) {
      attempt.processedEventIds.shift();
    }
  }
  const action = nextViolationCount >= 3 ? "Flagged & Force-Submitted" : nextViolationCount === 2 ? "Warning 2" : "Warning 1";
  cheatingAudits.unshift({
    id: `cht-${Date.now()}-${crypto4.randomBytes(2).toString("hex")}`,
    attemptId: attempt.id,
    superseded: false,
    eventId: cleanEventId || null,
    timestamp: (/* @__PURE__ */ new Date()).toISOString(),
    studentId: student.id,
    studentName: student.name,
    studentRollNo: student.rollNo || "NRES-ST-001",
    examId: exam.id,
    examTitle: exam.title,
    violationCount: nextViolationCount,
    actionTaken: action,
    details: reason || `Window blur focus switch detected (#${nextViolationCount})`
  });
  if (cheatingAudits.length > 500) cheatingAudits.pop();
  saveStateToDisk();
  res.json({
    message: "Window blur audit recorded",
    actionTaken: action,
    violationCount: nextViolationCount
  });
});
app.get("/api/tickets", requireAuth, async (req, res) => {
  if (isPostgresMode()) {
    try {
      const user2 = req.user;
      if (user2.role !== "parent" && user2.role !== "teacher" && user2.role !== "superadmin") {
        return res.status(403).json({ error: "Not authorized to view support tickets" });
      }
      const list2 = await runtimeStorage.getRepositories().communications.listSupportTickets(
        user2.role === "parent" ? { parentId: user2.id } : user2.role === "teacher" ? { recipientId: user2.id } : {},
        void 0,
        { id: user2.id, role: user2.role }
      );
      const { items: items2, pagination: pagination2 } = paginateArray(list2, req);
      return res.json({ tickets: items2, pagination: pagination2, total: pagination2.total });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const user = req.user;
  let list = supportTickets;
  if (user.role === "parent") {
    list = supportTickets.filter((t) => t.parentId === user.id);
  } else if (user.role === "teacher") {
    list = supportTickets.filter((t) => t.recipientId === user.id);
  } else if (user.role !== "superadmin") {
    return res.status(403).json({ error: "Not authorized to view support tickets" });
  }
  const { items, pagination } = paginateArray(list, req);
  res.json({ tickets: items, pagination, total: pagination.total });
});
app.post("/api/tickets", requireAuth, requireRole("parent", "superadmin"), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const { studentId: studentId2, recipientId: recipientId2, subject: subject2, category: category2, message: message2, priority: priority2 } = req.body;
      const repos = runtimeStorage.getRepositories();
      const parent2 = req.user.role === "parent" ? req.user : req.body.parentId ? await repos.userAuth.findById(String(req.body.parentId)) : null;
      if (!parent2 || parent2.role !== "parent") {
        return res.status(400).json({ error: "Parent account is required to open a support ticket" });
      }
      const student2 = studentId2 ? await repos.userAuth.findById(String(studentId2)) : null;
      const parentChildIds = await repos.userAuth.getLinkedChildIds(parent2.id);
      if (!student2 || student2.role !== "student" || !parentChildIds.includes(student2.id)) {
        return res.status(403).json({ error: "You may only open tickets for your linked children" });
      }
      const cleanRecipientId2 = typeof recipientId2 === "string" ? recipientId2.trim() : "";
      if (!cleanRecipientId2) {
        return res.status(400).json({ error: "Assigned subject teacher recipientId is required." });
      }
      const rawRecipient = await repos.userAuth.findById(cleanRecipientId2);
      const recipient2 = rawRecipient ? await hydratePgUserForAuth(rawRecipient) : null;
      if (!recipient2) {
        return res.status(404).json({ error: "Selected teacher recipient was not found." });
      }
      if (recipient2.role !== "teacher") {
        return res.status(400).json({ error: "Inquiries must be directed to your child's assigned subject teachers, not management." });
      }
      if (!canTeacherAccessClass(recipient2, student2.classId)) {
        return res.status(403).json({ error: "Selected teacher is not assigned to your child's class." });
      }
      if (!subject2 || !message2) {
        return res.status(400).json({ error: "Subject and message are required" });
      }
      const [allCls, allDiv] = await Promise.all([
        repos.academicStructure.listClasses(),
        repos.academicStructure.listDivisions()
      ]);
      const cls2 = allCls.find((c) => c.id === student2.classId);
      const div2 = allDiv.find((d) => d.id === student2.divisionId);
      const created = await repos.communications.createSupportTicket(
        {
          id: `tkt-${Date.now().toString().slice(-4)}-${crypto4.randomBytes(2).toString("hex")}`,
          parentId: parent2.id,
          studentId: student2.id,
          recipientId: recipient2.id,
          subject: subject2,
          category: category2 || "Subject Academic Query",
          message: message2,
          status: "Open",
          priority: priority2 || "medium",
          createdAt: (/* @__PURE__ */ new Date()).toISOString(),
          updatedAt: (/* @__PURE__ */ new Date()).toISOString()
        },
        void 0,
        { id: req.user.id, role: req.user.role, linkedChildIds: parentChildIds }
      );
      return res.status(201).json({
        message: "Support query submitted successfully",
        ticket: {
          ...created,
          parentName: parent2.name,
          studentName: student2.name,
          studentClass: `${cls2?.name || "N/A"} - ${div2?.name || "N/A"}`,
          recipientName: recipient2.name,
          recipientRole: "teacher",
          replies: []
        }
      });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { studentId, recipientId, subject, category, message, priority } = req.body;
  const parent = req.user.role === "parent" ? req.user : users.find((u) => u.id === req.body.parentId && u.role === "parent");
  if (!parent) {
    return res.status(400).json({ error: "Parent account is required to open a support ticket" });
  }
  const student = users.find((u) => u.id === studentId && u.role === "student");
  if (!student || !canParentAccessStudent(parent, student)) {
    return res.status(403).json({ error: "You may only open tickets for your linked children" });
  }
  const cleanRecipientId = typeof recipientId === "string" ? recipientId.trim() : "";
  if (!cleanRecipientId) {
    return res.status(400).json({ error: "Assigned subject teacher recipientId is required." });
  }
  const recipient = users.find((u) => u.id === cleanRecipientId);
  if (!recipient) {
    return res.status(404).json({ error: "Selected teacher recipient was not found." });
  }
  if (recipient.role !== "teacher") {
    return res.status(400).json({ error: "Inquiries must be directed to your child's assigned subject teachers, not management." });
  }
  if (!canTeacherAccessClass(recipient, student.classId)) {
    return res.status(403).json({ error: "Selected teacher is not assigned to your child's class." });
  }
  if (!subject || !message) {
    return res.status(400).json({ error: "Subject and message are required" });
  }
  const isDuplicate = supportTickets.some(
    (t) => t.parentId === parent.id && t.studentId === student.id && t.subject.trim().toLowerCase() === subject.trim().toLowerCase() && t.message.trim().toLowerCase() === message.trim().toLowerCase() && t.status === "Open"
  );
  if (isDuplicate) {
    return res.status(409).json({ error: "A ticket with this exact subject and message is already open. Please wait for faculty response." });
  }
  const cls = classes.find((c) => c.id === student.classId);
  const div = divisions.find((d) => d.id === student.divisionId);
  const newTicket = {
    id: `tkt-${Date.now().toString().slice(-4)}`,
    parentId: parent.id,
    parentName: parent.name,
    studentId: student.id,
    studentName: student.name,
    studentClass: `${cls?.name || "N/A"} - ${div?.name || "N/A"}`,
    recipientId: recipient.id,
    recipientName: recipient.name,
    recipientRole: "teacher",
    subject,
    category: category || "Subject Academic Query",
    message,
    status: "Open",
    priority: priority || "medium",
    createdAt: (/* @__PURE__ */ new Date()).toISOString(),
    updatedAt: (/* @__PURE__ */ new Date()).toISOString(),
    replies: []
  };
  supportTickets.unshift(newTicket);
  saveStateToDisk();
  res.status(201).json({ message: "Support query submitted successfully", ticket: newTicket });
});
app.delete("/api/tickets/:id", requireAuth, async (req, res) => {
  if (isPostgresMode()) {
    try {
      const { id: id2 } = req.params;
      const ticketRepo = runtimeStorage.getRepositories().communications.supportTickets;
      const existing = await ticketRepo.findById(id2, void 0, { id: req.user.id, role: req.user.role });
      if (!existing) {
        return res.status(404).json({ error: "Ticket query not found" });
      }
      await ticketRepo.deleteSupportTicket(id2, void 0, { id: req.user.id, role: req.user.role });
      return res.json({ message: "Query record permanently deleted", ticket: existing });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { id } = req.params;
  const index = supportTickets.findIndex((t) => t.id === id);
  if (index === -1) {
    return res.status(404).json({ error: "Ticket query not found" });
  }
  const ticket = supportTickets[index];
  const user = req.user;
  const canDelete = user.role === "superadmin" || user.role === "parent" && ticket.parentId === user.id || user.role === "teacher" && ticket.recipientId === user.id;
  if (!canDelete) {
    return res.status(403).json({ error: "Not authorized to delete this ticket" });
  }
  const deleted = supportTickets.splice(index, 1)[0];
  saveStateToDisk();
  res.json({ message: "Query record permanently deleted", ticket: deleted });
});
app.post("/api/tickets/:id/reply", requireAuth, async (req, res) => {
  if (isPostgresMode()) {
    try {
      const { id: id2 } = req.params;
      const { message: message2 } = req.body;
      const sender2 = req.user;
      if (!message2) return res.status(400).json({ error: "Message cannot be empty" });
      const repos = runtimeStorage.getRepositories();
      const reply2 = {
        id: `rep-${Date.now()}-${crypto4.randomBytes(2).toString("hex")}`,
        senderId: sender2.id,
        senderName: sender2.name,
        senderRole: sender2.role,
        message: message2,
        timestamp: (/* @__PURE__ */ new Date()).toISOString()
      };
      await repos.communications.addTicketReply(id2, reply2, void 0, { id: sender2.id, role: sender2.role });
      const updated = await repos.communications.supportTickets.findById(id2, void 0, { id: sender2.id, role: sender2.role });
      return res.status(201).json({ message: "Reply added", ticket: updated });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { id } = req.params;
  const { message } = req.body;
  const sender = req.user;
  const ticket = supportTickets.find((t) => t.id === id);
  if (!ticket) return res.status(404).json({ error: "Ticket not found" });
  if (!message) return res.status(400).json({ error: "Message cannot be empty" });
  const canReply = sender.role === "superadmin" || sender.role === "parent" && ticket.parentId === sender.id || sender.role === "teacher" && ticket.recipientId === sender.id;
  if (!canReply) {
    return res.status(403).json({ error: "Not authorized to reply to this ticket" });
  }
  const reply = {
    id: `rep-${Date.now()}`,
    senderId: sender.id,
    senderName: sender.name,
    senderRole: sender.role,
    message,
    timestamp: (/* @__PURE__ */ new Date()).toISOString()
  };
  ticket.replies = ticket.replies || [];
  ticket.replies.push(reply);
  ticket.updatedAt = (/* @__PURE__ */ new Date()).toISOString();
  if ((sender.role === "teacher" || sender.role === "superadmin") && ticket.status === "Open") {
    ticket.status = "In Progress";
  }
  saveStateToDisk();
  res.status(201).json({ message: "Reply added", ticket });
});
app.patch("/api/tickets/:id/status", requireAuth, requireRole("teacher", "superadmin"), async (req, res) => {
  if (isPostgresMode()) {
    try {
      const { id: id2 } = req.params;
      const { status: status2 } = req.body;
      const normStatus2 = typeof status2 === "string" ? status2.toLowerCase() === "resolved" ? "Resolved" : status2.toLowerCase() === "in progress" ? "In Progress" : status2.toLowerCase() === "open" ? "Open" : status2 : status2;
      if (!["Open", "In Progress", "Resolved"].includes(normStatus2)) {
        return res.status(400).json({ error: "Invalid status. Must be Open, In Progress, or Resolved" });
      }
      const updated = await runtimeStorage.getRepositories().communications.supportTickets.updateTicketStatus(
        id2,
        normStatus2,
        void 0,
        { id: req.user.id, role: req.user.role }
      );
      if (!updated) return res.status(404).json({ error: "Ticket not found" });
      return res.json({ message: `Ticket status updated to ${normStatus2}`, ticket: updated });
    } catch (err) {
      return sendPgRouteError(res, err);
    }
  }
  const { id } = req.params;
  const { status } = req.body;
  const ticket = supportTickets.find((t) => t.id === id);
  if (!ticket) return res.status(404).json({ error: "Ticket not found" });
  if (req.user.role === "teacher" && ticket.recipientId !== req.user.id) {
    return res.status(403).json({ error: "Not authorized to update the status of a ticket assigned to another faculty member." });
  }
  const normStatus = typeof status === "string" ? status.toLowerCase() === "resolved" ? "Resolved" : status.toLowerCase() === "in progress" ? "In Progress" : status.toLowerCase() === "open" ? "Open" : status : status;
  if (!["Open", "In Progress", "Resolved"].includes(normStatus)) {
    return res.status(400).json({ error: "Invalid status. Must be Open, In Progress, or Resolved" });
  }
  ticket.status = normStatus;
  ticket.updatedAt = (/* @__PURE__ */ new Date()).toISOString();
  saveStateToDisk();
  res.json({ message: "Status updated", ticket });
});
app.post("/api/system/reset-demo", requireAuth, requireRole("superadmin"), (req, res) => {
  if (isPostgresMode()) {
    return res.status(400).json({ error: "Demo state reset is disabled in PostgreSQL mode." });
  }
  res.json({ message: "System state active" });
});
app.get("/api/database/status", requireAuth, requireRole("superadmin"), async (req, res) => {
  const storageHealth = await runtimeStorage.healthCheck();
  const configured = storageHealth.mode === "postgres";
  const host = configured ? storageHealth.host : getDatabaseHost();
  res.json({
    configured,
    storageMode: storageHealth.mode,
    connected: storageHealth.ok,
    engine: configured ? "postgres_adapter" : "local_json_adapter",
    host: host || "Local Container Storage",
    healthy: storageHealth.ok,
    stats: {
      users: users.length,
      exams: exams.length,
      submissions: submissions.length,
      questions: questionBank.length,
      notices: schoolNotices.length
    }
  });
});
app.post("/api/database/connect", (req, res) => {
  return res.status(403).json({
    error: "Runtime database configuration is disabled in production. Database connection is managed via environment variables (DATABASE_URL) only."
  });
});
app.post("/api/database/sync", requireAuth, requireRole("superadmin"), async (req, res) => {
  opsMetrics.recordSecurityEvent("admin_action");
  opsLogger.security({
    event: "ADMIN_DB_ACTION",
    action: "database_sync",
    requestId: req.requestId || null,
    userId: req.user?.id || null,
    role: req.user?.role || null
  });
  try {
    if (!isDatabaseConfigured()) {
      return res.status(400).json({ error: "No PostgreSQL database is currently configured." });
    }
    const payload = getSystemStatePayload();
    const ok = await saveStateToPostgres(payload);
    if (!ok) {
      return res.status(500).json({ error: "Failed to write state snapshot to Supabase." });
    }
    res.json({
      success: true,
      message: "Successfully synchronized all system data to Supabase Cloud PostgreSQL!",
      timestamp: (/* @__PURE__ */ new Date()).toISOString()
    });
  } catch (err) {
    res.status(500).json({ error: process.env.NODE_ENV === "production" ? "Failed to sync with database" : err.message || "Failed to sync with database" });
  }
});
app.post("/api/database/run-migrations", requireAuth, requireRole("superadmin"), async (req, res) => {
  opsMetrics.recordSecurityEvent("admin_action");
  opsLogger.security({
    event: "ADMIN_DB_ACTION",
    action: "database_run_migrations",
    requestId: req.requestId || null,
    userId: req.user?.id || null,
    role: req.user?.role || null
  });
  try {
    if (!isDatabaseConfigured()) {
      return res.status(400).json({ error: "Cannot run migrations without DATABASE_URL configured." });
    }
    const result = await runAllMigrations();
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: process.env.NODE_ENV === "production" ? "Migration execution failed" : err.message || "Migration execution failed" });
  }
});
app.get("/api/admin/ops/metrics", requireAuth, requireRole("superadmin"), async (_req, res) => {
  try {
    const storageHealth = await runtimeStorage.healthCheck();
    let fileCount = 0;
    let totalBytes = 0;
    try {
      if (fs4.existsSync(UPLOAD_DIR)) {
        for (const entry of fs4.readdirSync(UPLOAD_DIR)) {
          const full = path4.join(UPLOAD_DIR, entry);
          const st = fs4.statSync(full);
          if (st.isFile()) {
            fileCount += 1;
            totalBytes += st.size;
          }
        }
      }
    } catch {
    }
    let backupStatus = {
      configured: false,
      lastBackupAt: null,
      status: "not_recorded"
    };
    try {
      const statusFile = path4.resolve(process.cwd(), "backups", "last-backup-status.json");
      if (fs4.existsSync(statusFile)) {
        const parsed = JSON.parse(fs4.readFileSync(statusFile, "utf-8"));
        backupStatus = {
          configured: true,
          lastBackupAt: parsed.lastBackupAt ?? parsed.createdAt ?? null,
          status: String(parsed.status || (parsed.ok ? "ok" : "failed")),
          sizeBytes: typeof parsed.sizeBytes === "number" ? parsed.sizeBytes : null,
          sha256Prefix: typeof parsed.sha256 === "string" ? parsed.sha256.slice(0, 12) : null
        };
      }
    } catch {
      backupStatus = { configured: false, lastBackupAt: null, status: "unreadable" };
    }
    const snapshot = opsMetrics.getSnapshot(
      {
        mode: storageHealth.mode,
        initialized: runtimeStorage.isInitialized(),
        healthy: storageHealth.ok,
        latencyMs: storageHealth.latencyMs,
        pool: runtimeStorage.getPoolStats()
      },
      {
        uploadStorage: { fileCount, totalBytes },
        backupStatus
      }
    );
    res.json(snapshot);
  } catch {
    res.status(500).json({ error: "Failed to collect operational metrics" });
  }
});
app.get(["/livez", "/api/health/live"], (_req, res) => {
  if (isShuttingDown) {
    return res.status(503).json({ status: "shutting_down" });
  }
  return res.status(200).json({
    status: "alive",
    uptimeSeconds: Math.round(process.uptime())
  });
});
app.get(["/readyz", "/api/health/ready", "/healthz", "/api/health"], async (_req, res) => {
  if (isShuttingDown) {
    return res.status(503).json({ status: "unhealthy", error: "Server is shutting down" });
  }
  if (!runtimeStorage.isInitialized()) {
    return res.status(503).json({ status: "unhealthy", storageMode: "uninitialized", error: "Storage not initialized" });
  }
  try {
    const storageHealth = await runtimeStorage.healthCheck();
    if (storageHealth.ok) {
      return res.status(200).json({
        status: "ok",
        storageMode: storageHealth.mode,
        initialized: true
      });
    }
    return res.status(503).json({ status: "unhealthy", storageMode: storageHealth.mode, error: "Database check failed" });
  } catch {
    return res.status(503).json({ status: "unhealthy", error: "Database unavailable" });
  }
});
app.all("/api/*", (req, res) => {
  res.status(404).json({ error: `API endpoint ${req.method} ${req.path} not found` });
});
app.use((err, req, res, next) => {
  const requestId = req.requestId || `err_${Date.now()}`;
  const statusCode = Number.isInteger(err?.status) && err.status >= 400 && err.status < 600 ? err.status : 500;
  opsLogger.error({
    event: "GLOBAL_ERROR_HANDLER",
    requestId,
    method: req.method,
    path: req.path,
    error: sanitizeLogText(err?.message || "Internal Server Error"),
    status: statusCode
  });
  if (res.headersSent) {
    return next(err);
  }
  const clientError = process.env.NODE_ENV === "production" && statusCode >= 500 ? "Internal Server Error" : sanitizeLogText(err?.message || "Internal Server Error");
  res.status(statusCode).json({
    error: clientError,
    requestId
  });
});
process.on("uncaughtException", (err) => {
  opsLogger.error({
    event: "UNCAUGHT_EXCEPTION",
    error: sanitizeLogText(err.message),
    stack: sanitizeLogText(err.stack || "")
  });
  try {
    if (runtimeStorage.isInitialized() && runtimeStorage.getMode() === "json") {
      saveStateToDisk();
    }
  } catch {
  }
  process.exit(1);
});
process.on("unhandledRejection", (reason) => {
  opsLogger.error({
    event: "UNHANDLED_REJECTION",
    reason: sanitizeLogText(reason?.message || String(reason)),
    stack: reason?.stack ? sanitizeLogText(String(reason.stack)) : void 0
  });
  try {
    if (runtimeStorage.isInitialized() && runtimeStorage.getMode() === "json") {
      saveStateToDisk();
    }
  } catch {
  }
  process.exit(1);
});
async function startServer() {
  try {
    await runtimeStorage.initialize({
      env: process.env,
      stateFilePath: STATE_FILE,
      jsonHooks: {
        getSnapshot: getSystemStatePayload,
        restoreSnapshot: applyLoadedState,
        persistToDisk: saveStateToDisk
      }
    });
    app.locals.runtimeStorage = runtimeStorage;
    app.locals.storageAdapter = runtimeStorage.getAdapter();
  } catch (err) {
    console.error(JSON.stringify({
      event: "STORAGE_INITIALIZATION_FAILED",
      error: err?.message || "Storage initialization failed"
    }));
    process.exit(1);
  }
  const distPath = path4.join(process.cwd(), "dist");
  const distIndexPath = path4.join(distPath, "index.html");
  let distExists = fs4.existsSync(distIndexPath);
  if (!distExists && process.env.NODE_ENV === "production") {
    console.log("[Server] Production environment detected but dist/index.html not found. Building with Vite...");
    try {
      await viteBuild();
      distExists = fs4.existsSync(distIndexPath);
      console.log(`[Server] Vite build completed. distExists: ${distExists}`);
    } catch (buildErr) {
      console.error("[Server] On-startup Vite build failed:", buildErr);
    }
  }
  if (distExists) {
    console.log(`[Server] Serving production static files from: ${distPath}`);
    app.use(express.static(distPath));
    app.get("*", (req, res, next) => {
      if (req.path.startsWith("/api")) {
        return next();
      }
      if (fs4.existsSync(distIndexPath)) {
        res.sendFile(distIndexPath, (err) => {
          if (err && !res.headersSent) {
            console.error("[Server] Failed to send index.html:", err);
            res.status(500).send("Application loading error. Please refresh.");
          }
        });
      } else {
        res.status(503).send("Application is initializing, please refresh shortly.");
      }
    });
  } else {
    console.log("[Server] Mounting Vite development / on-demand middleware...");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa"
    });
    app.use(vite.middlewares);
  }
  const server = app.listen(PORT, "0.0.0.0", () => {
    opsLogger.info({
      event: "SERVER_STARTED",
      port: PORT,
      storageMode: runtimeStorage.isInitialized() ? runtimeStorage.getMode() : "uninitialized"
    });
  });
  server.requestTimeout = 0;
  server.headersTimeout = 12e4;
  server.keepAliveTimeout = 65e3;
  const gracefulShutdown = (signal) => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    opsLogger.info({ event: "SHUTDOWN_SIGNAL_RECEIVED", signal, inFlightRequests });
    if (runtimeStorage.isInitialized() && runtimeStorage.getMode() === "json") {
      saveStateToDisk();
    }
    server.close(async () => {
      opsLogger.info({ event: "SERVER_HTTP_CLOSED" });
      try {
        await runtimeStorage.shutdown();
      } catch {
      }
      try {
        if (pool) {
          await pool.end();
        }
      } catch (e) {
      }
      process.exit(0);
    });
    setTimeout(() => {
      opsLogger.error({ event: "FORCED_SHUTDOWN_TIMEOUT" });
      process.exit(1);
    }, 1e4).unref();
  };
  process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
  process.on("SIGINT", () => gracefulShutdown("SIGINT"));
}
startServer();
export {
  GeminiServicePool,
  geminiPool
};
