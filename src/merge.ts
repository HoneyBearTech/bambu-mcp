import { type Ids, isObjectShape, type ObjectShape, PRINT_FIELDS, type Shape } from "./fields.js";
import { isObject, type JsonObject } from "./json.js";
import { entryIn, fieldIn, Losses, type Place, shownId, topLevel, wholeListIn } from "./losses.js";
import { noteCuts, stillLost } from "./sections.js";
import { settleAms } from "./trays.js";

// Only what the tools read is kept: the fields and parts in fields.ts, as single
// values. With these limits, that bounds the memory too, whatever a broken or
// hostile device sends. Real reports are about 7 levels deep, with lists of a few
// dozen entries and short texts.
export const MAX_DEPTH = 32;
export const MAX_LIST_LENGTH = 256;
/** The answers show at most 200 characters of a text. */
export const MAX_KEPT_TEXT = 256;

function checkDepth(value: unknown, depth: number): void {
  if (depth > MAX_DEPTH) throw new Error("the report is nested too deeply");
  if (typeof value !== "object" || value === null) return;
  for (const child of Object.values(value)) checkDepth(child, depth + 1);
}

/**
 * Merges a list of separate parts. Entries with an id that no tool shows aren't
 * kept. Ids come as numbers and as texts, and 0, "0" and "00" are the same: the
 * number is what is kept.
 */
function mergeListById(
  previous: unknown[],
  update: unknown[],
  shape: Shape,
  ids: Ids,
  place: Place,
  losses: Losses,
): unknown[] {
  // A Map keeps the order in which the entries first appeared.
  const byId = new Map<number, unknown>();
  for (const entry of previous) {
    const id = shownId(entry, ids, place);
    if (id !== null) byId.set(id, entry);
  }
  losses.restated(
    entryIn(place, null),
    () => [...byId.keys()].map(String),
    () => new Set(update.map((entry) => String(shownId(entry, ids, place)))),
  );
  for (const entry of update.slice(0, MAX_LIST_LENGTH)) {
    const id = shownId(entry, ids, place);
    if (id === null || !isObject(entry)) continue;
    const sent = { ...entry, id };
    byId.set(id, mergeValue(byId.get(id), sent, shape, entryIn(place, id), losses));
  }
  for (const entry of update.slice(MAX_LIST_LENGTH)) {
    losses.dropped += 1;
    losses.addAll(entry, shape, entryIn(place, shownId(entry, ids, place)));
  }
  return [...byId.values()];
}

/**
 * The start of a text, in memory of its own. What slice() gives can point into
 * the original, which then stays in memory as a whole. Decoding bytes always
 * makes a new string, and UTF-16 keeps every character as it was.
 */
function startOf(text: string): string {
  return Buffer.from(text.slice(0, MAX_KEPT_TEXT), "utf16le").toString("utf16le");
}

/**
 * The merged value of one field. A value of another kind than the tools expect
 * there, such as a list in place of a number, means nothing to them and becomes null.
 */
function mergeValue(
  existing: unknown,
  value: unknown,
  shape: Shape,
  place: Place,
  losses: Losses,
): unknown {
  losses.arrived(place, value);
  if (isObjectShape(shape)) {
    if (!isObject(value)) return null;
    // A copy, not a new object: it keeps the notes that settleAms made.
    const result: JsonObject = isObject(existing) ? { ...existing } : {};
    for (const [name, fieldShape] of Object.entries(shape)) {
      if (!Object.hasOwn(value, name)) continue;
      const field = fieldIn(place, name);
      result[name] = mergeValue(result[name], value[name], fieldShape, field, losses);
    }
    return result;
  }
  if (typeof shape !== "string") {
    if (!Array.isArray(value)) return null;
    const [entryShape, ids] = shape;
    if (ids) {
      const held = Array.isArray(existing) ? existing : [];
      return mergeListById(held, value, entryShape, ids, place, losses);
    }
    const inside = wholeListIn(place);
    if (value.length > MAX_LIST_LENGTH) {
      losses.dropped += value.length - MAX_LIST_LENGTH;
      losses.add(inside);
    }
    return value
      .slice(0, MAX_LIST_LENGTH)
      .map((entry) => mergeValue(undefined, entry, entryShape, inside, losses));
  }
  if (typeof value === "object") return null;
  if (typeof value === "string" && value.length > MAX_KEPT_TEXT) {
    losses.dropped += 1;
    losses.add(place);
    return startOf(value);
  }
  return value;
}

/** What the tools read of a single message. */
export function pick(
  message: JsonObject,
  shape: ObjectShape,
  onDrop: (count: number) => void = () => {},
): JsonObject {
  return merge({}, message, shape, new Losses([]), onDrop);
}

function merge(
  previous: JsonObject,
  update: JsonObject,
  shape: ObjectShape,
  losses: Losses,
  onDrop: (count: number) => void,
): JsonObject {
  checkDepth(update, 0);
  const result: JsonObject = { ...previous };
  for (const [name, fieldShape] of Object.entries(shape)) {
    if (!Object.hasOwn(update, name)) continue;
    result[name] = mergeValue(result[name], update[name], fieldShape, topLevel(name), losses);
  }
  if (losses.dropped > 0) onDrop(losses.dropped);
  return result;
}

/**
 * Applies an update to the last known status (an earlier result, or {}) and
 * returns a new object. Fields the update doesn't mention keep their value, and
 * what no tool reads isn't kept. Throws when the update can't be a real report.
 * `onDrop` hears how many entries and texts were cut; `cutShort` tells where.
 */
export function mergeReport(
  previous: JsonObject,
  update: JsonObject,
  onDrop: (count: number) => void = () => {},
): JsonObject {
  const losses = new Losses(stillLost(previous, update));
  const merged = merge(previous, update, PRINT_FIELDS, losses, onDrop);
  return noteCuts(settleAms(merged, update), update, losses.paths);
}
