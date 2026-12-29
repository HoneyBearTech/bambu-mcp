import {
  type Ids,
  isListShape,
  isObjectShape,
  type ObjectShape,
  PRINT_FIELDS,
  type Shape,
} from "./fields.js";
import { isObject, type JsonObject } from "./json.js";
import {
  entryIn,
  fieldIn,
  Losses,
  type Place,
  shownId,
  topLevel,
  unreadIn,
  wholeListIn,
} from "./losses.js";
import { ERROR_FIELDS, noteCuts, stillLost } from "./sections.js";
import { settleAms } from "./trays.js";

// Real reports are about 7 levels deep, with around 100 fields, lists of a few
// dozen entries and 20 kB in all. The limits only stop a broken or hostile
// device from exhausting the server.
export const MAX_DEPTH = 32;
export const MAX_LIST_LENGTH = 256;
export const MAX_KEYS = 512;
export const MAX_STATUS_BYTES = 2 * 1024 * 1024;
/** Only applied once the status is too large. The answers show at most 200 characters of a text. */
const MAX_COMPACT_TEXT = 256;

function checkDepth(value: unknown, depth: number): void {
  if (depth > MAX_DEPTH) throw new Error("the report is nested too deeply");
  if (typeof value !== "object" || value === null) return;
  for (const child of Object.values(value)) checkDepth(child, depth + 1);
}

/**
 * Entries with an id that no tool shows aren't kept: they could only crowd out
 * the real ones. Ids are sometimes numbers and sometimes strings: 0, "0" and "00" are the same,
 * and the number is what is kept.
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
  const byId = new Map<number, JsonObject>();
  for (const entry of previous) {
    const id = shownId(entry, ids, place);
    if (id !== null && isObject(entry)) byId.set(id, entry);
  }
  losses.restated(
    entryIn(place, null),
    () => [...byId.keys()].map(String),
    () => new Set(update.map((entry) => String(shownId(entry, ids, place)))),
  );
  for (const entry of update.slice(0, MAX_LIST_LENGTH)) {
    const id = shownId(entry, ids, place);
    if (id === null || !isObject(entry)) continue;
    byId.set(
      id,
      mergeObject(byId.get(id) ?? {}, { ...entry, id }, shape, entryIn(place, id), losses),
    );
  }
  for (const entry of update.slice(MAX_LIST_LENGTH)) {
    losses.dropped += 1;
    losses.addAll(entry, shape, entryIn(place, shownId(entry, ids, place)));
  }
  return [...byId.values()];
}

/** The merged value of one field. New values are copied, so the limits hold for all of them. */
function mergeValue(
  existing: unknown,
  value: unknown,
  shape: Shape | undefined,
  place: Place,
  losses: Losses,
): unknown {
  losses.arrived(place, value);
  if (isObject(value)) {
    return mergeObject(isObject(existing) ? existing : {}, value, shape, place, losses);
  }
  if (!Array.isArray(value)) return value;
  const [entryShape, ids] = isListShape(shape) ? shape : [];
  if (entryShape && ids) {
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

function mergeObject(
  previous: JsonObject,
  update: JsonObject,
  shape: Shape | undefined,
  place: Place,
  losses: Losses,
): JsonObject {
  const fields: ObjectShape = isObjectShape(shape) ? shape : {};
  const unread = unreadIn(place);
  if (!place.collective) {
    losses.restated(
      unread,
      () => Object.keys(previous).filter((name) => Object.hasOwn(fields, name)),
      () => new Set(Object.keys(update)),
    );
  }
  const result: JsonObject = { ...previous };
  let count = Object.keys(result).length;
  const merge = (name: string) => {
    const known = Object.hasOwn(result, name);
    if (!known) count += 1;
    const existing = known ? result[name] : undefined;
    result[name] = Object.hasOwn(fields, name)
      ? mergeValue(existing, update[name], fields[name], fieldIn(place, name), losses)
      : mergeValue(existing, update[name], undefined, unread, losses);
  };

  // The fields the tools read come first and always fit, however much else was sent before them.
  const names = Object.keys(update).filter((name) => name !== "__proto__");
  for (const name of names) if (Object.hasOwn(fields, name)) merge(name);
  if (count > MAX_KEYS) {
    const extra = Object.keys(result).filter((name) => !Object.hasOwn(fields, name));
    for (const name of extra.slice(MAX_KEYS - count)) {
      delete result[name];
      count -= 1;
      losses.drop(unread);
    }
  }
  for (const name of names) {
    if (Object.hasOwn(fields, name)) continue;
    if (count < MAX_KEYS || Object.hasOwn(result, name)) merge(name);
    else losses.drop(unread);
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
function compact(value: unknown, shape: Shape, place: Place, losses: Losses): unknown {
  if (Array.isArray(value) && isListShape(shape)) {
    const [entryShape, ids] = shape;
    return value.map((entry) => {
      const inside = ids ? entryIn(place, shownId(entry, ids, place)) : wholeListIn(place);
      return compact(entry, entryShape, inside, losses);
    });
  }
  if (isObject(value) && isObjectShape(shape)) {
    // A copy, not a new object: it keeps the notes that settleAms made.
    const result = { ...value };
    for (const [name, child] of Object.entries(value)) {
      const childShape = Object.hasOwn(shape, name) ? shape[name] : undefined;
      if (childShape) {
        result[name] = compact(child, childShape, fieldIn(place, name), losses);
      } else {
        delete result[name];
        losses.drop(unreadIn(place));
      }
    }
    return result;
  }
  if (typeof value === "object" && value !== null) {
    // An object or list where a single value belongs, or the other way round.
    losses.drop(place);
    return null;
  }
  if (typeof value === "string" && value.length > MAX_COMPACT_TEXT) {
    losses.drop(place);
    return startOf(value);
  }
  return value;
}

function sizeOf(name: string, value: unknown): number {
  return Buffer.byteLength(JSON.stringify({ [name]: value }));
}

/**
 * Makes a status that is too large fit, by giving up what no tool reads and the
 * ends of long texts: the largest fields first, and the errors only if that isn't
 * enough. That always is: there are under 1,000 values that the tools read, of
 * at most 256 characters each.
 */
function fit(report: JsonObject, shape: ObjectShape, losses: Losses): JsonObject {
  const fields = Object.entries(report).map(([name, value]) => ({
    name,
    size: sizeOf(name, value),
  }));
  let total = fields.reduce((sum, { size }) => sum + size, 0);
  if (total <= MAX_STATUS_BYTES) return report;

  const result = { ...report };
  const isError = (name: string) => Number(ERROR_FIELDS.has(name));
  fields.sort((a, b) => isError(a.name) - isError(b.name) || b.size - a.size);
  for (const { name, size } of fields) {
    const fieldShape = shape[name];
    if (!fieldShape) continue;
    result[name] = compact(result[name], fieldShape, topLevel(name), losses);
    total += sizeOf(name, result[name]) - size;
    if (total <= MAX_STATUS_BYTES) break;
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
  const losses = new Losses(stillLost(previous, update));
  const merged: JsonObject = { ...previous };
  for (const name of Object.keys(merged)) if (!Object.hasOwn(shape, name)) delete merged[name];
  for (const [name, value] of Object.entries(update)) {
    if (!Object.hasOwn(shape, name)) continue;
    merged[name] = mergeValue(merged[name], value, shape[name], topLevel(name), losses);
  }
  const result = fit(settleAms(merged, update), shape, losses);
  if (losses.dropped > 0) onDrop(losses.dropped);
  return noteCuts(result, update, losses.paths);
}
