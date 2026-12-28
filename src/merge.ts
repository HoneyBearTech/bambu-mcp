import { isObject, type JsonObject } from "./json.js";
import { STATUS_FIELDS } from "./sections.js";
import { settleAms } from "./trays.js";

// Real reports are about 7 levels deep, with around 100 fields, lists of a few
// dozen entries and 20 kB in all. The limits only stop a broken or hostile
// device from exhausting the server.
export const MAX_DEPTH = 32;
export const MAX_LIST_LENGTH = 256;
export const MAX_KEYS = 512;
export const MAX_STATUS_BYTES = 2 * 1024 * 1024;

// Lists whose entries describe separate parts of the printer. An update may
// name only the part that changed, so these merge entry by entry on `id`.
// Every other list (error codes, stages, lights...) is a complete statement of
// the current situation and is replaced: merging would keep cleared errors.
const LISTS_MERGED_BY_ID = new Set([
  "device.extruder.info",
  "device.nozzle.info",
  "ams.ams",
  "ams.ams.tray",
  "vir_slot",
]);

/** Counts what the limits left out of one update. */
interface Tally {
  dropped: number;
}

/** Entries' ids are sometimes numbers and sometimes strings ("0"). */
function idOf(entry: unknown): string | undefined {
  if (!isObject(entry)) return undefined;
  return typeof entry.id === "string" || typeof entry.id === "number"
    ? String(entry.id)
    : undefined;
}

function firstEntries(list: unknown[], tally: Tally): unknown[] {
  tally.dropped += Math.max(0, list.length - MAX_LIST_LENGTH);
  return list.slice(0, MAX_LIST_LENGTH);
}

function mergeListById(
  previous: unknown[],
  update: unknown[],
  path: string,
  depth: number,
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
    byId.set(id, mergeObject(byId.get(id) ?? {}, entry, path, depth + 1, tally));
  }
  return [...byId.values()];
}

/** The merged value of one field. New values are copied, so the limits hold for all of them. */
function mergeValue(
  existing: unknown,
  value: unknown,
  path: string,
  depth: number,
  tally: Tally,
): unknown {
  if (depth > MAX_DEPTH) throw new Error("the report is nested too deeply");
  if (isObject(value)) {
    return mergeObject(isObject(existing) ? existing : {}, value, path, depth, tally);
  }
  if (!Array.isArray(value)) return value;
  if (LISTS_MERGED_BY_ID.has(path)) {
    return mergeListById(Array.isArray(existing) ? existing : [], value, path, depth, tally);
  }
  return firstEntries(value, tally).map((entry) =>
    mergeValue(undefined, entry, `${path}[]`, depth + 1, tally),
  );
}

function mergeObject(
  previous: JsonObject,
  update: JsonObject,
  path: string,
  depth: number,
  tally: Tally,
): JsonObject {
  const result: JsonObject = { ...previous };
  let keys = Object.keys(result).length;
  for (const [key, value] of Object.entries(update)) {
    if (key === "__proto__") continue;
    const known = Object.hasOwn(result, key);
    if (!known) {
      // The fields the tools read always fit, however much else was sent first.
      if (keys >= MAX_KEYS && !(path === "" && STATUS_FIELDS.has(key))) {
        tally.dropped += 1;
        continue;
      }
      keys += 1;
    }
    const childPath = path ? `${path}.${key}` : key;
    result[key] = mergeValue(known ? result[key] : undefined, value, childPath, depth + 1, tally);
  }
  return result;
}

function sizeOf(report: JsonObject): number {
  return Buffer.byteLength(JSON.stringify(report));
}

/**
 * Applies an update to the last known status and returns a new object. Fields
 * the update doesn't mention keep their value. Throws when the update can't be
 * a real report. `onDrop` hears how many entries the limits left out.
 */
export function mergeReport(
  previous: JsonObject,
  update: JsonObject,
  onDrop: (count: number) => void = () => {},
): JsonObject {
  const tally: Tally = { dropped: 0 };
  let result = settleAms(mergeObject(previous, update, "", 0, tally), update);
  if (sizeOf(result) > MAX_STATUS_BYTES) {
    const fields = Object.entries(result);
    const needed = fields.filter(([name]) => STATUS_FIELDS.has(name));
    tally.dropped += fields.length - needed.length;
    result = Object.fromEntries(needed);
    if (sizeOf(result) > MAX_STATUS_BYTES) throw new Error("the status is too large to keep");
  }
  if (tally.dropped > 0) onDrop(tally.dropped);
  return result;
}
