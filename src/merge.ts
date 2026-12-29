import {
  isListShape,
  isObjectShape,
  type ObjectShape,
  PRINT_FIELDS,
  type Shape,
} from "./fields.js";
import { isObject, type JsonObject } from "./json.js";
import { ERROR_FIELDS, noteCuts, SECTION_OF, type Section } from "./sections.js";
import { idNumber, settleAms } from "./trays.js";

// Real reports are about 7 levels deep, with around 100 fields, lists of a few
// dozen entries and 20 kB in all. The limits only stop a broken or hostile
// device from exhausting the server.
export const MAX_DEPTH = 32;
export const MAX_LIST_LENGTH = 256;
export const MAX_KEYS = 512;
export const MAX_STATUS_BYTES = 2 * 1024 * 1024;
/** Only applied once the status is too large. The answers show at most 200 characters of a text. */
const MAX_COMPACT_TEXT = 256;

/** Counts what the limits left out of one update, and which sections it belonged to. */
interface Tally {
  dropped: number;
  sections: Set<Section>;
}

/** Runs one step on a top-level field, and marks the field's section if that left anything out. */
function tracked<T>(name: string, tally: Tally, step: () => T): T {
  const before = tally.dropped;
  const result = step();
  const section = SECTION_OF.get(name);
  if (section && tally.dropped > before) tally.sections.add(section);
  return result;
}

function checkDepth(value: unknown, depth: number): void {
  if (depth > MAX_DEPTH) throw new Error("the report is nested too deeply");
  if (typeof value !== "object" || value === null) return;
  for (const child of Object.values(value)) checkDepth(child, depth + 1);
}

/** Entries' ids are sometimes numbers and sometimes strings: 0, "0" and "00" are the same entry. */
function idOf(entry: unknown): string | undefined {
  if (!isObject(entry)) return undefined;
  const id = idNumber(entry) ?? entry.id;
  return typeof id === "string" || typeof id === "number" ? String(id) : undefined;
}

function firstEntries(list: unknown[], tally: Tally): unknown[] {
  tally.dropped += Math.max(0, list.length - MAX_LIST_LENGTH);
  return list.slice(0, MAX_LIST_LENGTH);
}

function mergeListById(
  previous: unknown[],
  update: unknown[],
  shape: Shape,
  tally: Tally,
): unknown[] {
  // A Map keeps the order in which the entries first appeared.
  const byId = new Map<string, JsonObject>();
  for (const entry of previous) {
    const id = idOf(entry);
    if (id !== undefined && isObject(entry)) byId.set(id, entry);
  }
  for (const entry of firstEntries(update, tally)) {
    const id = idOf(entry);
    if (id === undefined || !isObject(entry)) continue;
    if (!byId.has(id) && byId.size >= MAX_LIST_LENGTH) {
      tally.dropped += 1;
      continue;
    }
    byId.set(id, mergeObject(byId.get(id) ?? {}, entry, shape, tally));
  }
  return [...byId.values()];
}

/** The merged value of one field. New values are copied, so the limits hold for all of them. */
function mergeValue(
  existing: unknown,
  value: unknown,
  shape: Shape | undefined,
  tally: Tally,
): unknown {
  if (isObject(value)) {
    return mergeObject(isObject(existing) ? existing : {}, value, shape, tally);
  }
  if (!Array.isArray(value)) return value;
  const [entryShape, merge] = isListShape(shape) ? shape : [];
  if (entryShape && merge === "by id") {
    return mergeListById(Array.isArray(existing) ? existing : [], value, entryShape, tally);
  }
  return firstEntries(value, tally).map((entry) => mergeValue(undefined, entry, entryShape, tally));
}

function mergeObject(
  previous: JsonObject,
  update: JsonObject,
  shape: Shape | undefined,
  tally: Tally,
): JsonObject {
  const fields: ObjectShape = isObjectShape(shape) ? shape : {};
  const isRead = (name: string) => Object.hasOwn(fields, name);
  const result: JsonObject = { ...previous };
  let count = Object.keys(result).length;
  const merge = (name: string) => {
    const known = Object.hasOwn(result, name);
    if (!known) count += 1;
    const existing = known ? result[name] : undefined;
    result[name] = mergeValue(
      existing,
      update[name],
      isRead(name) ? fields[name] : undefined,
      tally,
    );
  };

  // The fields the tools read come first and always fit, however much else was sent before them.
  const names = Object.keys(update).filter((name) => name !== "__proto__");
  for (const name of names) if (isRead(name)) merge(name);
  if (count > MAX_KEYS) {
    const unread = Object.keys(result).filter((name) => !isRead(name));
    for (const name of unread.slice(MAX_KEYS - count)) {
      delete result[name];
      count -= 1;
      tally.dropped += 1;
    }
  }
  for (const name of names) {
    if (isRead(name)) continue;
    if (count < MAX_KEYS || Object.hasOwn(result, name)) merge(name);
    else tally.dropped += 1;
  }
  return result;
}

/**
 * The start of a text, in memory of its own. What slice() gives can point into
 * the original, which then stays in memory as a whole. Decoding bytes always
 * makes a new string, and UTF-16 keeps every character as it was.
 */
function startOf(text: string): string {
  return Buffer.from(text.slice(0, MAX_COMPACT_TEXT), "utf16le").toString("utf16le");
}

/** Only what the tools read of a value, with long texts cut. */
function compact(value: unknown, shape: Shape, tally: Tally): unknown {
  if (Array.isArray(value) && isListShape(shape)) {
    return value.map((entry) => compact(entry, shape[0], tally));
  }
  if (isObject(value) && isObjectShape(shape)) {
    // A copy, not a new object: it keeps the notes that settleAms made.
    const result = { ...value };
    for (const [name, child] of Object.entries(value)) {
      const childShape = Object.hasOwn(shape, name) ? shape[name] : undefined;
      if (childShape) {
        result[name] = compact(child, childShape, tally);
      } else {
        delete result[name];
        tally.dropped += 1;
      }
    }
    return result;
  }
  if (typeof value === "object" && value !== null) {
    // An object or list where a single value belongs, or the other way round.
    tally.dropped += 1;
    return null;
  }
  if (typeof value === "string" && value.length > MAX_COMPACT_TEXT) {
    tally.dropped += 1;
    return startOf(value);
  }
  return value;
}

function sizeOf(name: string, value: unknown): number {
  return Buffer.byteLength(JSON.stringify({ [name]: value }));
}

/**
 * Makes a status that is too large fit, giving up the least useful data first:
 * what no tool reads, then whole fields, starting with the one that holds the most
 * older data. The errors are never given up. Once compacted, they and the
 * single values always fit.
 */
function fit(report: JsonObject, update: JsonObject, shape: ObjectShape, tally: Tally): JsonObject {
  const sizes = new Map(Object.entries(report).map(([name, value]) => [name, sizeOf(name, value)]));
  let total = [...sizes.values()].reduce((sum, size) => sum + size, 0);
  if (total <= MAX_STATUS_BYTES) return report;

  const result = { ...report };
  const largestFirst = (names: string[]) =>
    names.sort((a, b) => (sizes.get(b) ?? 0) - (sizes.get(a) ?? 0));
  const resize = (name: string, size: number) => {
    total += size - (sizes.get(name) ?? 0);
    sizes.set(name, size);
  };

  const others = Object.keys(result).filter((name) => !ERROR_FIELDS.has(name));
  const errors = Object.keys(result).filter((name) => ERROR_FIELDS.has(name));
  for (const name of [...largestFirst(others), ...errors]) {
    if (total <= MAX_STATUS_BYTES) return result;
    const fieldShape = shape[name];
    if (!fieldShape) continue;
    result[name] = tracked(name, tally, () => compact(result[name], fieldShape, tally));
    resize(name, sizeOf(name, result[name]));
  }

  // Not simply what isn't in this update: a field that grew over many updates is
  // the problem even when this one adds to it.
  const cached = (name: string) =>
    (sizes.get(name) ?? 0) - (Object.hasOwn(update, name) ? sizeOf(name, update[name]) : 0);
  const structured = others
    .filter((name) => typeof result[name] === "object")
    .map((name) => ({ name, cachedBytes: cached(name) }))
    .sort((a, b) => b.cachedBytes - a.cachedBytes);
  for (const { name } of structured) {
    if (total <= MAX_STATUS_BYTES) return result;
    delete result[name];
    resize(name, 0);
    tracked(name, tally, () => {
      tally.dropped += 1;
    });
  }
  return result;
}

/**
 * Applies an update to the last known status and returns a new object. Fields
 * the update doesn't mention keep their value, and top-level fields that no tool
 * reads aren't kept. Throws when the update can't be a real report. `onDrop`
 * hears how many entries the limits left out; `cutShort` tells where.
 */
export function mergeReport(
  previous: JsonObject,
  update: JsonObject,
  onDrop: (count: number) => void = () => {},
  shape: ObjectShape = PRINT_FIELDS,
): JsonObject {
  checkDepth(update, 0);
  const tally: Tally = { dropped: 0, sections: new Set() };
  const merged: JsonObject = { ...previous };
  for (const name of Object.keys(merged)) if (!Object.hasOwn(shape, name)) delete merged[name];
  for (const [name, value] of Object.entries(update)) {
    if (!Object.hasOwn(shape, name)) continue;
    merged[name] = tracked(name, tally, () => mergeValue(merged[name], value, shape[name], tally));
  }
  const result = fit(settleAms(merged, update), update, shape, tally);
  if (tally.dropped > 0) onDrop(tally.dropped);
  return noteCuts(result, update, tally.sections);
}
