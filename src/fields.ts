// The one list of fields the tools read from the printer's reports. The parser's
// types come from it, so reading a field that isn't here doesn't compile, and
// the merge uses it to decide what must survive the size limits.

const VALUE = "value";

/**
 * A single value, an object with named fields, or a list. A list marked "by id"
 * describes separate parts of the printer. An update may name only the part that
 * changed, so its entries are merged on `id`. Every other list (such as the
 * error codes) is a complete statement of the current situation and is
 * replaced: merging would keep cleared errors.
 */
export type Shape = typeof VALUE | ObjectShape | ListShape;
export type ObjectShape = { readonly [name: string]: Shape };
export type ListShape = readonly [entry: Shape, merge?: "by id"];

const TRAY = {
  id: VALUE,
  remain: VALUE,
  state: VALUE,
  tag_uid: VALUE,
  tray_color: VALUE,
  tray_info_idx: VALUE,
  tray_sub_brands: VALUE,
  tray_type: VALUE,
} as const satisfies ObjectShape;

/** The `print` report. */
export const PRINT_FIELDS = {
  ams: {
    ams: [
      {
        humidity: VALUE,
        humidity_raw: VALUE,
        id: VALUE,
        info: VALUE,
        temp: VALUE,
        tray: [TRAY, "by id"],
      },
      "by id",
    ],
    ams_exist_bits: VALUE,
    tray_exist_bits: VALUE,
  },
  bed_target_temper: VALUE,
  bed_temper: VALUE,
  chamber_temper: VALUE,
  device: {
    bed: { info: { temp: VALUE } },
    ctc: { info: { temp: VALUE } },
    ext_tool: { mount: VALUE, type: VALUE },
    extruder: { info: [{ id: VALUE, snow: VALUE, temp: VALUE }, "by id"], state: VALUE },
    nozzle: { info: [{ diameter: VALUE, id: VALUE, type: VALUE }, "by id"] },
  },
  fun: VALUE,
  gcode_file: VALUE,
  gcode_state: VALUE,
  hms: [{ attr: VALUE, code: VALUE }],
  layer_num: VALUE,
  mc_percent: VALUE,
  mc_print_stage: VALUE,
  mc_remaining_time: VALUE,
  nozzle_diameter: VALUE,
  nozzle_target_temper: VALUE,
  nozzle_temper: VALUE,
  nozzle_type: VALUE,
  print_error: VALUE,
  spd_lvl: VALUE,
  stage: { _id: VALUE },
  stat: VALUE,
  stg_cur: VALUE,
  subtask_name: VALUE,
  total_layer_num: VALUE,
  vir_slot: [TRAY, "by id"],
  vt_tray: TRAY,
} as const satisfies ObjectShape;

/** The `info` reply with the firmware versions. */
export const INFO_FIELDS = {
  module: [{ name: VALUE, product_name: VALUE, sw_ver: VALUE }],
} as const satisfies ObjectShape;

/**
 * What the parser may read of a report. The objects and lists are what the
 * printer should send, not what it did send. `?.` is safe on whatever is there,
 * a list has to go through a check first, and every value is `unknown`.
 */
export type Raw<S> = S extends typeof VALUE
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
