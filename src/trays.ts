import type { RawPrint, RawTray } from "./fields.js";
import { isObject, type JsonObject } from "./json.js";

// Whether an AMS slot holds a spool is reported in three ways, not always
// together: the slot's own `state`, the AMS block's presence bits, and the
// filament details. Whichever came last is right, so this is settled when an
// update is merged and remembered with the slot.

/** Not a string key, so nothing the printer sends can set or change it. */
const HAS_SPOOL = Symbol("has spool");
type Tray = RawTray & { [HAS_SPOOL]?: boolean };

const FILAMENT_FIELDS = ["tray_type", "tray_color", "tray_sub_brands", "tray_info_idx"] as const;

/** Flag fields are hex strings that can be longer than 32 bits. */
export function hexBits(value: unknown): bigint | null {
  return typeof value === "string" && /^[0-9a-fA-F]{1,32}$/.test(value)
    ? BigInt(`0x${value}`)
    : null;
}

export function hexBit(value: unknown, bit: number): boolean | null {
  const bits = hexBits(value);
  return bits === null ? null : ((bits >> BigInt(bit)) & 1n) === 1n;
}

/** An entry's id as a number, or null when it can't be the id of a real part. */
export function idNumber(entry: { readonly id?: unknown }): number | null {
  const id = typeof entry.id === "string" && entry.id ? Number(entry.id) : entry.id;
  return typeof id === "number" && Number.isInteger(id) && id >= 0 && id <= 255 ? id : null;
}

/** Is this AMS unit plugged in? Bits 0-3 are AMS units 0-3, bits 4-11 AMS HT units 128-135. */
export function unitExists(existBits: unknown, unitId: number): boolean | null {
  return hexBit(existBits, unitId >= 128 ? 4 + (unitId - 128) : unitId);
}

/** Every id an AMS unit can have. */
export const POSSIBLE_UNITS: readonly number[] = [
  0, 1, 2, 3, 128, 129, 130, 131, 132, 133, 134, 135,
];

/** An AMS HT has a single slot. */
export function slotsOf(unitId: number): readonly number[] {
  return unitId >= 128 ? [0] : [0, 1, 2, 3];
}

/** Do the presence bits say there is a spool in this slot? */
export function slotOccupied(presenceBits: unknown, unitId: number, slot: number): boolean | null {
  return hexBit(presenceBits, unitId >= 128 ? 16 + (unitId - 128) + slot : unitId * 4 + slot);
}

/** What one report says about a slot, or null when it says nothing. */
function reportedPresence(
  tray: RawTray | undefined,
  presenceBits: unknown,
  unitId: number,
  slot: number,
): boolean | null {
  // Bit 0 of `state` is set while there is a spool in the slot.
  const state = typeof tray?.state === "string" ? Number(tray.state) : tray?.state;
  if (typeof state === "number" && Number.isInteger(state)) return (state & 1) === 1;
  const bit = slotOccupied(presenceBits, unitId, slot);
  if (bit !== null) return bit;
  if (!tray) return null;
  const hasDetails = FILAMENT_FIELDS.some((field) => {
    const value = tray[field];
    return typeof value === "string" && /[^0\s]/.test(value);
  });
  if (hasDetails) return true;
  // Older firmware reports an emptied slot as nothing but its id.
  return Object.keys(tray).length === 1 ? false : null;
}

/** Whether a slot holds a spool, from a merged status or straight from a single report. */
export function hasSpool(
  tray: RawTray,
  presenceBits: unknown,
  unitId: number,
  slot: number,
): boolean {
  return (tray as Tray)[HAS_SPOOL] ?? reportedPresence(tray, presenceBits, unitId, slot) ?? false;
}

/** The entries of a list that have a usable id. */
export function byId<Entry extends { readonly id?: unknown }>(
  list: readonly Entry[] | undefined,
): Map<number, Entry> {
  const result = new Map<number, Entry>();
  for (const entry of Array.isArray(list) ? (list as readonly Entry[]) : []) {
    const id = isObject(entry) ? idNumber(entry) : null;
    if (id !== null) result.set(id, entry);
  }
  return result;
}

/** What one report says about each slot. A unit's list of slots is only gone through once. */
function presenceReader(news: RawPrint["ams"]) {
  const units = byId(news?.ams);
  const trays = new Map<number, Map<number, RawTray>>();
  return (unitId: number, slot: number): boolean | null => {
    let unitTrays = trays.get(unitId);
    if (!unitTrays) {
      unitTrays = byId<RawTray>(units.get(unitId)?.tray);
      trays.set(unitId, unitTrays);
    }
    return reportedPresence(unitTrays.get(slot), news?.tray_exist_bits, unitId, slot);
  };
}

/** Tells which AMS units, and which spools in them, an update says are not there. */
export function goneFromAms(update: JsonObject): (unitId: number, slot: number | null) => boolean {
  const news = (update as RawPrint).ams;
  const presence = presenceReader(news);
  return (unitId, slot) =>
    unitExists(news?.ams_exist_bits, unitId) === false ||
    (slot !== null && presence(unitId, slot) === false);
}

/**
 * Settles which AMS units and spools are there after `update` was merged into
 * `merged`. A removed spool's details are dropped, so they can't come back.
 */
export function settleAms(merged: JsonObject, update: JsonObject): JsonObject {
  const { ams } = merged;
  const news = (update as RawPrint).ams;
  if (!isObject(ams) || !Array.isArray(ams.ams) || !isObject(news)) return merged;

  const presence = presenceReader(news);
  const units = ams.ams.flatMap((unit: unknown) => {
    const unitId = isObject(unit) ? idNumber(unit) : null;
    if (!isObject(unit) || unitId === null) return [unit];
    if (unitExists(news.ams_exist_bits, unitId) === false) return [];
    if (!Array.isArray(unit.tray)) return [unit];
    const tray = unit.tray.map((entry: unknown) => {
      const slot = isObject(entry) ? idNumber(entry) : null;
      if (!isObject(entry) || slot === null) return entry;
      const reported = presence(unitId, slot);
      if (reported === null) return entry;
      return reported ? { ...entry, [HAS_SPOOL]: true } : { id: entry.id, [HAS_SPOOL]: false };
    });
    return [{ ...unit, tray }];
  });
  return { ...merged, ams: { ...ams, ams: units } };
}
