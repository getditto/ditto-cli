import { ParamError } from "../query/params.js";
import type {
  LegacyDocument,
  LegacySort,
  LegacyWriteCommand,
  LegacyWriteResult,
} from "./client.js";

/**
 * Flag parsing and request building for `dittosh server legacy` (the pre-DQL
 * store API: find / findbyid / count / write). Pure and unit-tested; the
 * command glue lives in src/cli/groups/server/legacy.ts.
 *
 * Live facts (SaaS and Big Peer 1.59, 2026-12-17):
 * - Queries are the legacy query language; arguments are `$args.name`.
 *   `:name` fails to parse (HTTP 400 "Invalid query: ParseError").
 * - The server rejects unknown body fields (HTTP 400 "unknown field").
 * - A write batch runs in order, one transaction per command, and stops at
 *   the first failure; earlier commands stay committed.
 */

/** JSON-parsed with a string fallback, like `-p` values: `42` → 42, `{"a":1}` → object, `abc` → "abc". */
export function parseLooseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

/** A document id: same rule as `-p` values. `'"42"'` forces the string "42". */
export function parseDocumentId(raw: string, flag: string): unknown {
  if (!raw.trim()) throw new ParamError(`${flag} must not be empty`);
  const id = parseLooseJson(raw);
  if (id === null || typeof id === "boolean") {
    throw new ParamError(`${flag} must be a string, number, or JSON object — got ${raw}`);
  }
  return id;
}

/** `--sort prop` / `--sort prop:desc` (repeatable, in priority order). */
export function parseSort(values: string[] | undefined): LegacySort[] | undefined {
  if (!values?.length) return undefined;
  return values.map((v) => {
    const m = /^(.*?)(?::(asc|desc))?$/i.exec(v.trim());
    const property = m?.[1]?.trim();
    if (!property) throw new ParamError(`--sort expects <property>[:asc|desc], got "${v}"`);
    return { property, direction: (m?.[2]?.toLowerCase() ?? "asc") as "asc" | "desc" };
  });
}

/** `path=value` pairs; the value is JSON-parsed with a string fallback. */
export function parsePathValue(raw: string, flag: string): { path: string; value: unknown } {
  const eq = raw.indexOf("=");
  const path = eq > 0 ? raw.slice(0, eq).trim() : "";
  if (!path) throw new ParamError(`${flag} expects <path>=<value>, got "${raw}"`);
  return { path, value: parseLooseJson(raw.slice(eq + 1)) };
}

const TYPE_OVERRIDES = new Set(["counter", "register", "attachment"]);

/** `--type path=counter|register|attachment` → valueTypeOverrides. */
export function parseTypeOverrides(
  values: string[] | undefined,
): Record<string, string> | undefined {
  if (!values?.length) return undefined;
  const out: Record<string, string> = {};
  for (const raw of values) {
    const { path, value } = parsePathValue(raw, "--type");
    if (typeof value !== "string" || !TYPE_OVERRIDES.has(value)) {
      throw new ParamError(`--type ${path}= must be counter, register, or attachment`);
    }
    out[path] = value;
  }
  return out;
}

export interface UpdateFlags {
  set?: string[];
  increment?: string[];
}

/** The UpdateCommand list from --set / --increment (in that order). */
export function buildUpdateCommands(flags: UpdateFlags): Record<string, unknown>[] {
  const commands: Record<string, unknown>[] = [];
  for (const raw of flags.set ?? []) {
    commands.push({ method: "set", ...parsePathValue(raw, "--set") });
  }
  for (const raw of flags.increment ?? []) {
    const { path, value } = parsePathValue(raw, "--increment");
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new ParamError(`--increment ${path}= must be a number`);
    }
    commands.push({ method: "increment", path, value });
  }
  if (commands.length === 0) {
    throw new ParamError("--update needs at least one --set <path=value> or --increment <path=n>");
  }
  return commands;
}

const METHODS = new Set(["update", "upsert", "remove"]);

/**
 * Client-side check of a raw --commands batch (an array, or `{commands: [...]}`)
 * against the WriteRequest schema, so a typo never half-applies a batch
 * (the server is not atomic). Unknown keys are left for the server to reject.
 */
export function validateWriteCommands(parsed: unknown): LegacyWriteCommand[] {
  const list =
    parsed && typeof parsed === "object" && !Array.isArray(parsed) && "commands" in parsed
      ? (parsed as { commands: unknown }).commands
      : parsed;
  if (!Array.isArray(list) || list.length === 0) {
    throw new ParamError('--commands must be a non-empty JSON array (or {"commands": [...]})');
  }
  return list.map((c, i) => {
    const where = `--commands[${i}]`;
    if (typeof c !== "object" || c === null || Array.isArray(c)) {
      throw new ParamError(`${where} must be an object`);
    }
    const o = c as Record<string, unknown>;
    if (typeof o.method !== "string" || !METHODS.has(o.method)) {
      throw new ParamError(`${where}.method must be update, upsert, or remove`);
    }
    if (typeof o.collection !== "string" || !o.collection.trim()) {
      throw new ParamError(`${where}.collection must be a non-empty string`);
    }
    if (o.method !== "upsert" && (typeof o.query !== "string" || !o.query.trim())) {
      throw new ParamError(`${where}.query must be a non-empty string (${o.method})`);
    }
    if (o.method === "update") {
      if (!Array.isArray(o.commands) || o.commands.length === 0) {
        throw new ParamError(
          `${where}.commands must be a non-empty array of {method, path, value}`,
        );
      }
    }
    if (o.method === "upsert") {
      if (typeof o.value !== "object" || o.value === null || Array.isArray(o.value)) {
        throw new ParamError(`${where}.value must be a JSON object (the document)`);
      }
    }
    return o as LegacyWriteCommand;
  });
}

/** Legacy documents as rows shaped like DQL results: `_id` first, then the fields. */
export function documentsToRows(docs: LegacyDocument[]): Record<string, unknown>[] {
  // Key order puts _id first; the document id wins over a field named _id.
  return docs.map((d) => Object.assign({ _id: d.id }, d.fields, { _id: d.id }));
}

/** Per-command failure counters in WriteCommandResult. */
const FAILURE_COUNTERS = ["error", "permissionDenied", "internalError"] as const;

/** Human lines for results whose counters report failed documents (empty when all is well). */
export function writeFailures(results: LegacyWriteResult[]): string[] {
  const out: string[] = [];
  results.forEach((r, i) => {
    const bits = FAILURE_COUNTERS.filter(
      (k) => typeof r[k] === "number" && (r[k] as number) > 0,
    ).map((k) => `${r[k]} ${k}`);
    if (bits.length) out.push(`command ${i + 1} (${r.method ?? "?"}): ${bits.join(", ")}`);
  });
  return out;
}

/** "transactionId 7" or "transactionIds 7–9" over the results that carry one. */
export function transactionNote(results: LegacyWriteResult[]): string | undefined {
  const ids = results.map((r) => r.transactionId).filter((t): t is number => typeof t === "number");
  if (ids.length === 0) return undefined;
  const lo = Math.min(...ids);
  const hi = Math.max(...ids);
  return lo === hi ? `transactionId ${lo}` : `transactionIds ${lo}–${hi}`;
}
