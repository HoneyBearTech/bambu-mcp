export type JsonObject = Record<string, unknown>;

export function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Real reports are about 7 levels deep with lists of a few dozen entries. The
// limits only stop a broken or hostile device from exhausting the server.
export const MAX_DEPTH = 32;
export const MAX_LIST_LENGTH = 256;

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

/** Entries' ids are sometimes numbers and sometimes strings ("0"). */
function idOf(entry: unknown): string | undefined {
  if (!isObject(entry)) return undefined;
  return typeof entry.id === "string" || typeof entry.id === "number"
    ? String(entry.id)
    : undefined;
}

/** True when an AMS slot's `state` says there is no spool in it: bit 0 is clear. */
export function saysNoSpool(tray: JsonObject): boolean {
  const state = typeof tray.state === "string" ? Number(tray.state) : tray.state;
  return typeof state === "number" && Number.isInteger(state) && (state & 1) === 0;
}

function mergeListById(
  previous: unknown[],
  update: unknown[],
  path: string,
  depth: number,
): unknown[] {
  // A Map keeps the order in which the entries first appeared.
  const byId = new Map<string, JsonObject>();
  for (const entry of previous) {
    const id = idOf(entry);
    if (id !== undefined && isObject(entry)) byId.set(id, entry);
  }
  for (const entry of update.slice(0, MAX_LIST_LENGTH)) {
    const id = idOf(entry);
    if (id === undefined || !isObject(entry)) continue;
    if (!byId.has(id) && byId.size >= MAX_LIST_LENGTH) continue;
    // Start over for an emptied slot, so the old spool's details can't come back.
    // Older firmware sends no state, and reports such a slot as nothing but its id.
    const startOver =
      path === "ams.ams.tray" && (saysNoSpool(entry) || Object.keys(entry).length === 1);
    byId.set(id, mergeReport(startOver ? {} : (byId.get(id) ?? {}), entry, path, depth + 1));
  }
  return [...byId.values()];
}

/** The merged value of one field. New values are copied, so the limits hold for all of them. */
function mergeValue(existing: unknown, value: unknown, path: string, depth: number): unknown {
  if (depth > MAX_DEPTH) throw new Error("the report is nested too deeply");
  if (isObject(value)) {
    return mergeReport(isObject(existing) ? existing : {}, value, path, depth);
  }
  if (!Array.isArray(value)) return value;
  if (LISTS_MERGED_BY_ID.has(path)) {
    return mergeListById(Array.isArray(existing) ? existing : [], value, path, depth);
  }
  return value
    .slice(0, MAX_LIST_LENGTH)
    .map((entry) => mergeValue(undefined, entry, `${path}[]`, depth + 1));
}

/**
 * Applies an update to the last known status and returns a new object. Fields
 * the update doesn't mention keep their value. Throws when the update is
 * nested too deeply to be a real report.
 */
export function mergeReport(
  previous: JsonObject,
  update: JsonObject,
  path = "",
  depth = 0,
): JsonObject {
  const result: JsonObject = { ...previous };
  for (const [key, value] of Object.entries(update)) {
    if (key === "__proto__") continue;
    result[key] = mergeValue(result[key], value, path ? `${path}.${key}` : key, depth + 1);
  }
  return result;
}
