export type JsonObject = Record<string, unknown>;

export function isObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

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

function mergeListById(previous: unknown[], update: unknown[], path: string): unknown[] {
  const result = [...previous];
  for (const entry of update) {
    const id = idOf(entry);
    if (id === undefined || !isObject(entry)) continue;
    const index = result.findIndex((existing) => idOf(existing) === id);
    const existing = result[index];
    if (!isObject(existing)) result.push(entry);
    // A slot reported as nothing but its id has been emptied.
    else if (path === "ams.ams.tray" && Object.keys(entry).length === 1) result[index] = entry;
    else result[index] = mergeReport(existing, entry, path);
  }
  return result;
}

/**
 * Applies an update to the last known status and returns a new object. Fields
 * the update doesn't mention keep their value.
 */
export function mergeReport(previous: JsonObject, update: JsonObject, path = ""): JsonObject {
  const result: JsonObject = { ...previous };
  for (const [key, value] of Object.entries(update)) {
    if (key === "__proto__") continue;
    const existing = result[key];
    const childPath = path ? `${path}.${key}` : key;
    if (isObject(existing) && isObject(value)) {
      result[key] = mergeReport(existing, value, childPath);
    } else if (
      Array.isArray(existing) &&
      Array.isArray(value) &&
      LISTS_MERGED_BY_ID.has(childPath)
    ) {
      result[key] = mergeListById(existing, value, childPath);
    } else {
      result[key] = value;
    }
  }
  return result;
}
