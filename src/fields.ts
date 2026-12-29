import type { Kind } from "./values.js";

// The one list of fields the tools read from the printer's reports. The parser's
// types come from it, so reading a field that isn't here doesn't compile, and
// the merge keeps nothing else.

const TEXT = "text";
const WORD = "word";
const NUMBER = "number";
const WHOLE = "whole";
const STATE = "state";
const UINT16 = "uint16";
const UINT32 = "uint32";
const BITS = "bits";
const TAG = "tag";
const ID = "id";

/** A list of entries that are told apart by these ids. No tool shows an entry with any other id. */
export type Ids = (id: number, parentId: number | null) => boolean;

/** Every id an AMS unit can have: 0-3 for an AMS, 128-135 for an AMS HT. */
export const UNIT_IDS: readonly number[] = [0, 1, 2, 3, 128, 129, 130, 131, 132, 133, 134, 135];

/** The slots of an AMS unit. An AMS HT has a single one. */
export function slotsOf(unitId: number): readonly number[] {
  return unitId >= 128 ? [0] : [0, 1, 2, 3];
}

export const isUnitId: Ids = (id) => UNIT_IDS.includes(id);
export const isSlotId: Ids = (id, unitId) => slotsOf(unitId ?? 0).includes(id);
/** 0 is the right nozzle, 1 the left one. */
export const isNozzleId: Ids = (id) => id === 0 || id === 1;
/** 254 feeds the left nozzle, 255 the right one. */
export const isExternalSpoolId: Ids = (id) => id === 254 || id === 255;

/**
 * A single value of some kind, an object with named fields, or a list. A list with `ids`
 * describes separate parts of the printer. An update may name only the part that
 * changed, so its entries are merged on `id`. Every other list (such as the
 * error codes) is a complete statement of the current situation and is
 * replaced: merging would keep cleared errors.
 */
export type Shape = Kind | ObjectShape | ListShape;
export type ObjectShape = { readonly [name: string]: Shape };
export type ListShape = readonly [entry: Shape, ids?: Ids];

const TRAY = {
  id: ID,
  remain: STATE,
  state: WHOLE,
  tag_uid: TAG,
  tray_color: WORD,
  tray_info_idx: WORD,
  tray_sub_brands: TEXT,
  tray_type: TEXT,
} as const satisfies ObjectShape;

/** The `print` report. */
export const PRINT_FIELDS = {
  ams: {
    ams: [
      {
        humidity: WHOLE,
        humidity_raw: WHOLE,
        id: ID,
        info: BITS,
        temp: NUMBER,
        tray: [TRAY, isSlotId],
      },
      isUnitId,
    ],
    ams_exist_bits: BITS,
    tray_exist_bits: BITS,
  },
  bed_target_temper: NUMBER,
  bed_temper: NUMBER,
  chamber_temper: NUMBER,
  device: {
    bed: { info: { temp: UINT32 } },
    ctc: { info: { temp: UINT32 } },
    ext_tool: { mount: WHOLE, type: WORD },
    extruder: { info: [{ id: ID, snow: UINT16, temp: UINT32 }, isNozzleId], state: WHOLE },
    nozzle: { info: [{ diameter: NUMBER, id: ID, type: WORD }, isNozzleId] },
  },
  fun: BITS,
  gcode_file: TEXT,
  gcode_state: WORD,
  hms: [{ attr: UINT32, code: UINT32 }],
  layer_num: WHOLE,
  mc_percent: WHOLE,
  mc_print_stage: STATE,
  mc_remaining_time: WHOLE,
  nozzle_diameter: NUMBER,
  nozzle_target_temper: NUMBER,
  nozzle_temper: NUMBER,
  nozzle_type: WORD,
  print_error: UINT32,
  spd_lvl: WHOLE,
  stage: { _id: STATE },
  stat: BITS,
  stg_cur: STATE,
  subtask_name: TEXT,
  total_layer_num: WHOLE,
  vir_slot: [TRAY, isExternalSpoolId],
  vt_tray: TRAY,
} as const satisfies ObjectShape;

/** The `info` reply with the firmware versions. */
export const INFO_FIELDS = {
  module: [{ name: WORD, product_name: TEXT, sw_ver: WORD }],
} as const satisfies ObjectShape;

/**
 * What the parser may read of a report. The objects and lists are what the
 * printer should send, not what it did send. `?.` is safe on whatever is there,
 * a list has to go through a check first, and every value is `unknown`.
 */
export type Raw<S> = S extends Kind
  ? unknown
  : S extends readonly [infer Entry, ...unknown[]]
    ? readonly Raw<Entry>[]
    : { readonly [Name in keyof S]?: Raw<S[Name]> | undefined };

export type RawPrint = Raw<typeof PRINT_FIELDS>;
export type RawInfo = Raw<typeof INFO_FIELDS>;
export type RawTray = Raw<typeof TRAY>;

export function isListShape(shape: Shape | undefined): shape is ListShape {
  return Array.isArray(shape);
}

export function isObjectShape(shape: Shape | undefined): shape is ObjectShape {
  return typeof shape === "object" && !Array.isArray(shape);
}
