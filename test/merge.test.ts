import "./setup.js";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import v8 from "node:v8";
import vm from "node:vm";
import { isObject } from "../src/json.js";
import {
  MAX_DEPTH,
  MAX_KEYS,
  MAX_LIST_LENGTH,
  MAX_STATUS_BYTES,
  mergeReport,
} from "../src/merge.js";
import { isListShape, isObjectShape, PRINT_FIELDS, type Shape } from "../src/fields.js";
import { cutShort, hasStatus, missingSections } from "../src/sections.js";
import { parseAms, parseErrors, parseStatus, readErrors } from "../src/status.js";
import { fixture } from "./support/fakePrinter.js";

const full = () => fixture("h2d").pushall.print;
/** The top-level fields that the tools read. */
const read = (report: object) =>
  Object.fromEntries(Object.entries(report).filter(([name]) => Object.hasOwn(PRINT_FIELDS, name)));
const junk = (count: number, from = 0) =>
  Object.fromEntries(Array.from({ length: count }, (_, index) => [`junk${from + index}`, 1]));
const cuts = (report: any) => [...cutShort(report).sections];
const alert = { attr: 0x03000100, code: 0x00010007 };

describe("merging updates", () => {
  it("keeps every field the update doesn't mention, except those no tool reads", () => {
    const before = full();
    const after = mergeReport(before, {
      mc_percent: 50,
      device: { cham_temp: 9 },
      upload: { progress: 9 },
    });
    assert.deepEqual(after, {
      ...read(before),
      mc_percent: 50,
      device: { ...before.device, cham_temp: 9 },
    });
    assert.ok(!("upload" in after));
  });

  it("doesn't change its inputs", () => {
    const before = full();
    mergeReport(before, { device: { extruder: { info: [{ id: 0, temp: 1 }] } } });
    assert.deepEqual(before, full());
  });

  it("updates one nozzle and leaves the other alone", () => {
    const after = mergeReport(full(), {
      device: {
        extruder: { info: [{ id: 1, temp: (210 << 16) | 100 }] },
        nozzle: { info: [{ id: 0, diameter: 0.6 }] },
      },
    });
    const [right, left] = parseStatus(after).nozzles;
    assert.deepEqual(left!.temperature, { currentC: 100, targetC: 210 });
    assert.equal(left!.diameterMm, 0.4);
    assert.deepEqual(right!.temperature, { currentC: 245, targetC: 245 });
    assert.equal(right!.diameterMm, 0.6);
    assert.equal(right!.filamentFrom!.name, "AMS 2, slot 4");
  });

  it("updates one slot of one AMS and leaves the rest alone", () => {
    const before = parseAms(full()).units;
    // Ids are strings in full reports; a number must find the same unit.
    const after = parseAms(
      mergeReport(full(), { ams: { ams: [{ id: 1, tray: [{ id: "2", remain: 12 }] }] } }),
    ).units;
    assert.equal(after.length, 2);
    assert.deepEqual(after[0], before[0]);
    assert.equal(after[1]!.slots[2]!.spool!.remainingPercent, 12);
    assert.equal(after[1]!.slots[2]!.spool!.type, "PETG-CF");
    assert.deepEqual(after[1]!.slots[3], before[1]!.slots[3]);
    assert.equal(after[1]!.humidityLevel, before[1]!.humidityLevel);
  });

  it("empties a slot that is reported as only its id", () => {
    const after = mergeReport(full(), { ams: { ams: [{ id: "0", tray: [{ id: "1" }] }] } });
    const tray = (after as any).ams.ams[0].tray;
    assert.deepEqual(Object.keys(tray[1]), ["id"]);
    assert.equal(parseAms(after).units[0]!.slots[1]!.empty, true);
    assert.equal(tray.length, 4);
  });

  it("forgets a removed spool, so its details can't come back", () => {
    const slot = (report: any) => parseAms(report).units[0]!.slots[1]!;
    assert.equal(slot(full()).spool!.type, "PLA");
    // What an H2D sends for an empty slot: see h2d-external-spool.json.
    for (const state of [10, 0, "10"]) {
      const update = { ams: { ams: [{ id: "0", tray: [{ id: "1", state }] }] } };
      const removed = mergeReport(full(), update);
      assert.deepEqual(slot(removed), { slot: 2, empty: true, spool: null });
      const reinserted = mergeReport(removed, {
        ams: { ams: [{ id: "0", tray: [{ id: "1", state: 11 }] }] },
      });
      assert.deepEqual(slot(reinserted), { slot: 2, empty: false, spool: null });
    }
  });

  it("believes whatever last said that a spool is there", () => {
    const slot = (report: any) => parseAms(report).units[0]!.slots[1]!;
    const change = (report: any, tray: object[], bits?: string) =>
      mergeReport(report, {
        ams: { ...(bits ? { tray_exist_bits: bits } : {}), ams: [{ id: "0", tray }] },
      });
    const removed = change(full(), [{ id: "1", state: 10 }], "fd");
    assert.equal(slot(removed).empty, true);

    const petg = { type: "PETG", name: null, color: null, remainingPercent: null };
    // The presence bit and new details, without the state.
    const both = change(removed, [{ id: "1", tray_type: "PETG" }], "ff");
    assert.deepEqual(slot(both), { slot: 2, empty: false, spool: petg });
    // Only the details.
    const details = change(removed, [{ id: "1", tray_type: "PETG" }]);
    assert.deepEqual(slot(details), { slot: 2, empty: false, spool: petg });
    // Only the bit: there is a spool, but not the old one's details.
    const bit = change(removed, [], "ff");
    assert.deepEqual(slot(bit), { slot: 2, empty: false, spool: null });
    // The state is newer than the cleared bit.
    const state = change(removed, [{ id: "1", state: 11 }]);
    assert.equal(slot(state).empty, false);

    // And the other way round: a cleared bit is newer than the state in the full report.
    const gone = change(full(), [], "fd");
    assert.deepEqual(slot(gone), { slot: 2, empty: true, spool: null });
    assert.equal(slot(change(gone, [], "ff")).spool, null);
    // An unrelated change says nothing about the spool.
    const warmer = mergeReport(removed, { ams: { ams: [{ id: "0", temp: "30" }] } });
    assert.equal(slot(warmer).empty, true);
  });

  it("doesn't bring back the details of a unit that was unplugged", () => {
    const unplugged = mergeReport(full(), { ams: { ams_exist_bits: "2" } });
    const replugged = mergeReport(unplugged, {
      ams: { ams_exist_bits: "3", ams: [{ id: "0", temp: "20" }] },
    });
    assert.deepEqual(parseAms(replugged).units.find((unit) => unit.id === 0)!.slots, []);
    assert.deepEqual(missingSections(replugged), ["AMS"], "its slots haven't been reported");
  });

  it("keeps the fields the tools read at every level, however much comes before them", () => {
    const pad = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(pad);
      if (!isObject(value)) return value;
      const fields = Object.entries(value).map(([name, child]) => [name, pad(child)]);
      return { ...junk(MAX_KEYS), ...Object.fromEntries(fields) };
    };
    for (const name of ["h2d", "h2d-external-spool"] as const) {
      const report = { ...fixture(name).pushall.print, hms: [alert] };
      let dropped = 0;
      const after = mergeReport({}, pad(read(report)) as any, (count) => {
        dropped = count;
      });
      assert.deepEqual(parseStatus(after), parseStatus(report));
      assert.deepEqual(parseAms(after), parseAms(report));
      assert.deepEqual(parseErrors(after), parseErrors(report));
      assert.deepEqual(missingSections(after), []);
      assert.ok(dropped > 0);
      assert.deepEqual(cuts(after).sort(), ["AMS", "error list", "nozzles and tool head"]);
    }
  });

  it("keeps an alert's codes when 512 other fields come first, and says it was cut", () => {
    const after = mergeReport(full(), { hms: [{ ...junk(MAX_KEYS), ...alert }] });
    assert.equal(parseErrors(after).length, 1);
    assert.equal(Object.keys((after as any).hms[0]).length, MAX_KEYS);
    assert.equal(readErrors(after).truncated, true);
    // Until the printer states the list again, whatever else it reports.
    const later = mergeReport(after, { mc_percent: 9 });
    assert.equal(readErrors(later).truncated, true);
    assert.equal(readErrors(mergeReport(later, { hms: [] })).truncated, false);
  });

  it("makes room for a field the tools read when an object is already full", () => {
    const filled = mergeReport({}, { device: junk(MAX_KEYS) });
    assert.deepEqual(cuts(filled), []);
    const { extruder, nozzle } = full().device;
    const after = mergeReport(filled, { device: { extruder, nozzle } });
    assert.equal(parseStatus(after).nozzles.length, 2);
    assert.equal(Object.keys((after as any).device).length, MAX_KEYS);
    assert.deepEqual(cuts(after), ["nozzles and tool head"]);
    // Cleared by a report that holds all of the section and fits.
    const trimmed = mergeReport({ ...after, device: {} }, { device: { extruder, nozzle } });
    assert.deepEqual(cuts(trimmed), []);
    assert.deepEqual(cuts(mergeReport(after, { device: { extruder: { state: 2 } } })), [
      "nozzles and tool head",
    ]);
  });

  it("stays quick and small with endless new fields", () => {
    let report = {};
    let slowest = 0;
    let dropped = 0;
    for (let round = 0; round < 30; round++) {
      const update = { ...junk(70_000, round * 70_000), device: junk(1_000, round * 1_000) };
      const started = Date.now();
      report = mergeReport(report, update, (count) => {
        dropped += count;
      });
      slowest = Math.max(slowest, Date.now() - started);
    }
    assert.ok(slowest < 5_000, `one merge took ${slowest} ms`);
    assert.deepEqual(Object.keys(report), ["device"]);
    assert.equal(Object.keys((report as any).device).length, MAX_KEYS);
    assert.equal(dropped, 30_000 - MAX_KEYS);
  });

  const large = (count: number, size = 10_000) =>
    Object.fromEntries(
      Array.from({ length: count }, (_, index) => [`large${index}`, "é".repeat(size)]),
    );
  const size = (report: object) => Buffer.byteLength(JSON.stringify(report));

  it("doesn't let data no tool reads crowd out an alert", () => {
    // Three updates of a normal size that fill the cache to just under the limit, if kept.
    let report = mergeReport({}, full());
    const rest = MAX_STATUS_BYTES - size(full()) - 2 * 900_000 - 1_000;
    for (const [name, bytes] of [
      ["ipcam", 900_000],
      ["lights_report", 900_000],
      ["sdcard", rest],
    ] as const) {
      report = mergeReport(report, { [name]: { x: "x".repeat(bytes) } });
    }
    report = mergeReport(report, { hms: Array.from({ length: 200 }, () => alert) });
    assert.equal(parseErrors(report).length, 200);
    assert.equal(parseStatus(report).nozzles.length, 2);
    assert.deepEqual(cuts(report), []);
  });

  it("gives up unread parts of what it holds before anything the tools read", () => {
    let report = mergeReport({}, full());
    const fill = { device: { junk: large(50) }, ams: { junk: large(50) } };
    report = mergeReport(report, fill);
    assert.ok(size(report) > MAX_STATUS_BYTES * 0.9);
    let dropped = 0;
    report = mergeReport(report, { hms: [alert], vt_tray: { junk: large(10) } }, (count) => {
      dropped = count;
    });
    assert.ok(size(report) <= MAX_STATUS_BYTES);
    assert.ok(dropped > 0);
    assert.equal(parseErrors(report).length, 1);
    assert.equal(readErrors(report).truncated, false, "the error list itself is whole");
    assert.equal(cuts(report).length, 1);
    assert.deepEqual(parseStatus(report), parseStatus(full()));
    assert.deepEqual(parseAms(report).units, parseAms(full()).units);
  });

  it("keeps everything the tools read when it is as large as it can be", () => {
    // Takes the most room of all characters: six bytes each.
    const text = "\u0000".repeat(300);
    const largest = (shape: Shape): unknown => {
      if (isObjectShape(shape)) {
        return Object.fromEntries(
          Object.entries(shape).map(([name, child]) => [name, largest(child)]),
        );
      }
      if (!isListShape(shape)) return text;
      const [entryShape, ids] = shape;
      const entry = largest(entryShape) as object;
      return Array.from({ length: 256 }, (_, id) => (ids ? { ...entry, id } : entry));
    };
    let report = {};
    for (const [name, shape] of Object.entries(PRINT_FIELDS)) {
      report = mergeReport(report, { [name]: largest(shape) });
    }
    // More than fits, but of nothing that is read.
    report = mergeReport(report, { stage: { junk: "x".repeat(MAX_STATUS_BYTES) } });
    assert.ok(size(report) <= MAX_STATUS_BYTES, `${size(report)} bytes`);
    assert.deepEqual(Object.keys(report).sort(), Object.keys(PRINT_FIELDS).sort());
    const { ams, hms, device } = report as any;
    assert.deepEqual([ams.ams.length, hms.length, device.extruder.info.length], [12, 256, 2]);
  });

  it("cuts the error list last, and says so", () => {
    const huge = Array.from({ length: 256 }, () => ({ ...alert, x: "x".repeat(10_000) }));
    const report = mergeReport({}, { ...full(), hms: huge });
    assert.ok(size(report) <= MAX_STATUS_BYTES);
    assert.equal(parseErrors(report).length, 256);
    assert.equal(readErrors(report).truncated, true);
  });

  it("doesn't keep the memory of long texts it has cut", () => {
    v8.setFlagsFromString("--expose-gc");
    const gc = vm.runInNewContext("gc") as () => void;
    const heap = () => {
      gc();
      return process.memoryUsage().heapUsed;
    };
    let report = {};
    const before = heap();
    for (let round = 0; round < 48; round++) {
      // The 4 slots of 4 units, and the only slot of 8 AMS HT units.
      const slot = round % 24;
      const [unit, id] = slot < 16 ? [slot >> 2, slot % 4] : [128 + slot - 16, 0];
      const tray = [{ id, tray_sub_brands: `${round}${"x".repeat(900_000)}` }];
      // Parsed from text, as messages are.
      const message = JSON.stringify({ ams: { ams: [{ id: unit, tray }] } });
      report = mergeReport(report, JSON.parse(message));
    }
    // Whatever was still whole is cut too, so all that is left is small.
    report = mergeReport(report, { vt_tray: { id: 255, tray_type: "x".repeat(MAX_STATUS_BYTES) } });
    const grown = heap() - before;
    assert.ok(size(report) < 100_000);
    const slots = parseAms(report).units.flatMap((unit) => unit.slots);
    assert.equal(slots.filter((slot) => slot.spool?.name?.length === 200).length, 24);
    // Holding on to the 24 originals takes over 21 MB.
    assert.ok(grown < 8_000_000, `the heap grew by ${grown} bytes`);
  });

  it("cuts a text without changing the characters it keeps", () => {
    const text = `é\u{1f600}\ud800${"ü".repeat(300)}`;
    const filler = "x".repeat(MAX_STATUS_BYTES);
    const after = mergeReport(
      {},
      { vt_tray: { id: 254, tray_type: text, tag_uid: filler } },
    ) as any;
    assert.equal(after.vt_tray.tray_type, text.slice(0, 256));
  });

  it("isn't slowed down by many names for the same AMS unit", () => {
    const tray = Array.from({ length: 110_000 }, () => ({ id: 0 }));
    const units = Array.from({ length: 256 }, (_, index) => ({
      id: "0".repeat(index + 1),
      tray: [{ id: "0" }],
    }));
    let report = mergeReport({}, { ams: { ams: units } });
    const time = (update: object) => {
      const started = performance.now();
      report = mergeReport(report, update as any);
      return performance.now() - started;
    };
    const once = Math.min(...[1, 2, 3].map(() => time({ ams: { ams: [{ id: "0", tray }] } })));
    assert.ok(once < 500, `one merge took ${once} ms`);
    assert.equal((report as any).ams.ams.length, 1, "they are one unit");
  });

  describe("a section that was cut short", () => {
    const names = (count: number, from = 1_000) =>
      Array.from({ length: count }, (_, index) => ({ id: from + index }));
    const isCut = (report: any, section: string) => cuts(report).includes(section as any);
    const send = (report: any, ...updates: object[]) =>
      updates.reduce((merged: any, update) => mergeReport(merged, update as any), report);

    it("stays so until the same nozzle entry comes again", () => {
      const { extruder, nozzle } = full().device;
      const [right, left] = nozzle.info;
      const cut = send(
        {},
        { device: { extruder, nozzle: { info: [right, ...names(255), left] } } },
      );
      assert.equal(parseStatus(cut).nozzles[1]!.type, null);
      const section = "nozzles and tool head";
      assert.ok(isCut(cut, section));
      // The list is full of other entries, so make room as a new connection would not.
      const room = { ...cut, device: { ...cut.device, nozzle: { info: [right] } } };
      const others = send(room, { device: { extruder, nozzle: { info: [right] } } });
      assert.ok(isCut(others, section), "only the right nozzle came");
      const part = send(others, { device: { nozzle: { info: [{ id: 1, diameter: 0.4 }] } } });
      assert.ok(isCut(part, section), "its type is still missing");
      assert.ok(!isCut(send(part, { device: { nozzle: { info: [left] } } }), section));
    });

    it("stays so until a lost external spool comes again", () => {
      const { ams, vir_slot } = full();
      const [left, right] = vir_slot;
      const cut = send({}, { ams, vir_slot: [...names(256), left, right] });
      assert.ok(isCut(cut, "AMS"));
      const room = { ...cut, vir_slot: [] };
      assert.ok(isCut(send(room, { ams }), "AMS"), "an ordinary AMS report");
      assert.ok(isCut(send(room, { ams, vir_slot: [left] }), "AMS"), "only one of the two");
      assert.ok(!isCut(send(room, { vir_slot: [left] }, { vir_slot: [right] }), "AMS"));
    });

    it("stays so until every other part that was given up comes again", () => {
      const { device } = full();
      const long = "x".repeat(MAX_STATUS_BYTES);
      const section = "nozzles and tool head";
      const cut = send({}, { device: { ...device, ext_tool: { mount: 1, type: long } } });
      const { ext_tool, ...rest } = device;
      assert.ok(isCut(cut, section));
      assert.ok(isCut(send(cut, { device: rest }), section), "the tool head wasn't sent");
      assert.ok(!isCut(send(cut, { device }), section));
    });

    it("tells the print error from the list of alerts", () => {
      const cut = send({}, { hms: [], print_error: "9".repeat(MAX_STATUS_BYTES) });
      assert.ok(isCut(cut, "error list"));
      assert.ok(isCut(send(cut, { hms: [alert] }), "error list"));
      assert.ok(!isCut(send(cut, { print_error: 0 }), "error list"));
      const list = send({}, { hms: Array.from({ length: 300 }, () => alert) });
      assert.ok(isCut(send(list, { print_error: 0 }), "error list"));
      assert.equal(readErrors(send(list, { print_error: 0 })).entriesSent, 300);
      assert.ok(!isCut(send(list, { hms: [] }), "error list"));
    });

    it("ends with a full report, also when the lost spool or unit is gone by then", () => {
      const long = "x".repeat(MAX_STATUS_BYTES);
      const report = (update: object) => ({ ...full(), ...update });
      const tray = [{ id: "1", tray_type: long, tag_uid: "1" }];
      const cut = send({}, full(), { ams: { ams: [{ id: "0", tray }] } });
      assert.deepEqual(cuts(cut).includes("AMS"), true);
      assert.deepEqual(cuts(send(cut, report({}))), []);
      const only = send({}, { ams: { ams: [{ id: "0", tray }] } });
      assert.ok(isCut(only, "AMS"));
      const emptied = { ams: { ams: [{ id: "0", tray: [{ id: "1", state: 10 }] }] } };
      assert.ok(!isCut(send(only, emptied), "AMS"));
      assert.ok(!isCut(send(only, { ams: { ams_exist_bits: "2" } }), "AMS"));
    });

    it("ends with full reports, however odd the list was that was cut", () => {
      const { device, ams, vir_slot } = full();
      const [right, left] = device.nozzle.info;
      const same = Array.from({ length: 254 }, () => right);
      for (const [name, odd] of [
        [
          "nozzles and tool head",
          { device: { nozzle: { info: [...same, left, left, { id: 2 }] } } },
        ],
        ["nozzles and tool head", { device: { extruder: { info: names(300, 2) } } }],
        ["AMS", { ams: { ams: [...names(256), { id: 5, tray: [{ id: 0 }] }] } }],
        ["AMS", { ams: { ams: [{ id: 128, tray: [...names(256), { id: 3, state: 1 }] }] } }],
        ["AMS", { vir_slot: [...names(256), { id: 7 }, { id: " " }] }],
      ] as const) {
        for (const start of [{}, full()]) {
          const cut = send({}, start, odd);
          assert.ok(isCut(cut, name), JSON.stringify(odd).slice(-60));
          assert.ok(isCut(send(cut, { mc_percent: 7 }), name), "nothing about it was sent");
          // With an AMS HT whose presence bits must not be mistaken for those of others.
          const ht = { id: "128", info: "2004", tray: [{ ...ams.ams[0].tray[0], id: "0" }] };
          const units = { ams_exist_bits: "f3", tray_exist_bits: "f00ff", ams: [...ams.ams, ht] };
          const after = send(cut, { ...full(), ams: units });
          assert.deepEqual(cuts(after), []);
          assert.equal(parseStatus(after).nozzles[1]!.type, "HS01");
          assert.equal(parseAms(after).externalSpools.length, vir_slot.length);
        }
      }
    });
  });

  it("keeps ids as numbers, whatever the text they came as", () => {
    const { device } = full();
    const [right, left] = device.extruder.info;
    const long = `${"0".repeat(256)}1`;
    let report = mergeReport({}, full());
    // Together more than 2 MB, which used to have every long text cut, ids included.
    const text = "x".repeat(800_000);
    for (const more of [
      { ext_tool: { type: text } },
      { nozzle: { info: [{ id: 0, type: text }] } },
      { nozzle: { info: [{ id: 1, type: text }] } },
    ]) {
      report = mergeReport(report, {
        device: { extruder: { info: [{ ...left, id: long }] }, ...more },
      });
    }
    const { nozzles } = parseStatus(report);
    assert.deepEqual(
      nozzles.map(({ side, temperature }) => [side, temperature!.currentC]),
      [
        ["right", 245],
        ["left", 47],
      ],
    );
    const spools = mergeReport(
      {},
      {
        device: { extruder: { info: [right] }, nozzle: { info: [{ id: "01" }] } },
        ams: { ams: [{ id: "0128", tray: [{ id: "00" }] }] },
        vir_slot: [{ id: "254" }],
      },
    ) as any;
    assert.equal(spools.device.nozzle.info[0].id, 1);
    assert.equal(spools.ams.ams[0].id, 128);
    assert.equal(spools.ams.ams[0].tray[0].id, 0);
    assert.equal(spools.vir_slot[0].id, 254);
  });

  it("never takes an unreadable id for a real part", () => {
    for (const id of [
      " ",
      "",
      "\t",
      "0x0",
      "0e0",
      "0.0",
      "+0",
      "-0",
      " 0",
      -1,
      0.5,
      null,
      true,
      [0],
      {},
    ]) {
      const about = JSON.stringify(id);
      const odd = {
        device: {
          extruder: { info: [{ id, temp: 222 }] },
          nozzle: { info: [{ id, type: "odd" }] },
        },
        ams: {
          ams: [
            { id, temp: "99", tray: [] },
            { id: "1", tray: [{ id, tray_type: "odd" }] },
          ],
        },
        vir_slot: [{ id, tray_type: "odd" }],
      } as any;
      const after = mergeReport(full(), odd);
      assert.deepEqual(parseStatus(after), parseStatus(full()), about);
      assert.deepEqual(parseAms(after), parseAms(full()), about);
      assert.deepEqual(missingSections(after), [], about);
      // The parser agrees, also without the merge.
      assert.deepEqual(parseStatus({ device: odd.device }).nozzles, [], about);
      assert.deepEqual(parseAms({ ams: { ams: [odd.ams.ams[0]] } }).units, [], about);
      const later = mergeReport(after, { device: { extruder: { info: [{ id: 0, snow: 259 }] } } });
      assert.equal(parseStatus(later).nozzles[0]!.temperature!.currentC, 245, about);
    }
    const padded = mergeReport(full(), {
      device: { extruder: { info: [{ id: "00", temp: 222 }] } },
    });
    assert.equal(parseStatus(padded).nozzles[0]!.temperature!.currentC, 222);
  });

  it("knows whether the error list was really cut", () => {
    const list = (length: number) => Array.from({ length }, () => alert);
    for (const [length, sent] of [
      [255, null],
      [256, null],
      [257, 257],
    ] as const) {
      const errors = readErrors(mergeReport(full(), { hms: list(length) }));
      assert.equal(errors.faults.length, Math.min(length, 256));
      assert.equal(errors.truncated, sent !== null, `${length} entries`);
      assert.equal(errors.entriesSent, sent);
    }
  });

  it("misses the AMS until every slot that holds a spool is reported", () => {
    const ams = (slots: string[], bits: string) => ({
      ...full(),
      ams: {
        ams_exist_bits: "1",
        tray_exist_bits: bits,
        ams: [{ id: "0", tray: slots.map((id) => ({ id, state: 11 })) }],
      },
    });
    const partial = mergeReport({}, ams(["0"], "f"));
    assert.deepEqual(missingSections(partial), ["AMS"]);
    assert.deepEqual(missingSections(mergeReport(partial, ams(["1", "2"], "f"))), ["AMS"]);
    assert.deepEqual(missingSections(mergeReport(partial, ams(["1", "2", "3"], "f"))), []);
    assert.deepEqual(missingSections(mergeReport({}, ams(["0"], "1"))), [], "the rest is empty");
    // Bits of a unit that is no longer plugged in don't matter; those of an AMS HT do.
    assert.deepEqual(missingSections(mergeReport({}, ams(["0"], "f1"))), []);
    const spools = fixture("h2d-external-spool").pushall.print;
    assert.deepEqual(missingSections(mergeReport({}, spools)), []);
    spools.ams.ams.at(-1).tray = [];
    assert.deepEqual(missingSections(mergeReport({}, spools)), ["AMS"]);
  });

  it("only counts a report as status when it holds a value", () => {
    for (const nothing of [
      {},
      { device: { extruder: {} } },
      { device: { extruder: { info: [] } } },
      { ams: { ams: [{ tray: [{}, null] }] } },
      { device: { sequence_id: "7", command: "push_status" } },
      { command: "push_status", sequence_id: "7", msg: 1 },
      { hms: [] },
      { gcode_state: null },
      { unheard_of: 1 },
    ]) {
      assert.equal(hasStatus(nothing), false, JSON.stringify(nothing));
    }
    for (const something of [
      { mc_percent: 0 },
      { subtask_name: "" },
      { device: { extruder: { info: [{ id: 1, temp: 0 }] } } },
      { stg: [1] },
      { wifi_signal: "-50dBm" },
    ]) {
      assert.equal(hasStatus(something), true, JSON.stringify(something));
    }
  });

  it("isn't confused by names that every object has", () => {
    const odd = { constructor: { a: 1 }, toString: 5 } as any;
    assert.deepEqual(Object.keys(mergeReport({}, odd)), []);
    const { device } = mergeReport({}, { device: odd }) as any;
    assert.ok(isObject(device.constructor));
    assert.deepEqual(Object.keys(device).sort(), ["constructor", "toString"]);
  });

  it("keeps the spool when only its state changes and it is still there", () => {
    const update = { ams: { ams: [{ id: "0", tray: [{ id: "1", state: 3 }] }] } };
    assert.equal(parseAms(mergeReport(full(), update)).units[0]!.slots[1]!.spool!.type, "PLA");
  });

  it("refuses reports nested too deeply, wherever the nesting is", () => {
    const nest = (levels: number, wrap: (inner: unknown) => unknown) => {
      let value: unknown = 1;
      for (let level = 0; level < levels; level++) value = wrap(value);
      return value;
    };
    for (const wrap of [
      (inner: unknown) => [inner],
      (inner: unknown) => ({ a: inner }),
      (inner: unknown) => [{ id: 1, tray: inner }],
    ]) {
      assert.throws(() => mergeReport({}, { x: nest(100_000, wrap) }), /nested too deeply/);
    }
    const units = nest(100_000, (inner) => [{ id: 1, tray: inner }]);
    assert.throws(() => mergeReport({}, { ams: { ams: units } }), /nested too deeply/);
    assert.doesNotThrow(() => mergeReport({}, { x: nest(MAX_DEPTH - 1, (inner) => [inner]) }));
  });

  it("limits how long lists can get, over any number of updates", () => {
    const units = (from: number) =>
      Array.from({ length: 5_000 }, (_, index) => ({ id: from + index }));
    let report = mergeReport({}, { hms: units(0), ams: { ams: units(0) } }) as any;
    report = mergeReport(report, { ams: { ams: units(5_000) } });
    assert.equal(report.hms.length, MAX_LIST_LENGTH);
    assert.equal(report.ams.ams.length, 12, "as many as an H2D can have");
  });

  it("adds new units, and drops unplugged ones", () => {
    const added = mergeReport(full(), {
      ams: { ams_exist_bits: "13", ams: [{ id: "128", info: "2004", tray: [] }] },
    });
    assert.deepEqual(
      parseAms(added).units.map((unit) => unit.id),
      [0, 1, 128],
    );
    const removed = mergeReport(added, { ams: { ams_exist_bits: "2" } });
    assert.deepEqual(
      parseAms(removed).units.map((unit) => unit.id),
      [1],
    );
  });

  it("replaces the error list, so cleared errors disappear", () => {
    const alert = (code: number) => ({ attr: 0x03000100, code });
    const one = mergeReport(full(), { hms: [alert(0x00010007), alert(0x00010003)] });
    assert.equal(parseErrors(one).length, 2);
    assert.equal(parseErrors(mergeReport(one, { hms: [alert(0x00010003)] })).length, 1);
    assert.equal(parseErrors(mergeReport(one, { hms: [] })).length, 0);
  });

  it("survives odd updates", () => {
    const odd = JSON.parse(
      '{"__proto__":{"polluted":true},"ams":{"ams":[null,5,{"tray":[]},{"id":"0","tray":[null]}]},"device":null}',
    );
    const after = mergeReport(full(), odd);
    assert.equal((after as any).polluted, undefined);
    assert.equal(parseAms(after).units.length, 2);
    assert.deepEqual(parseStatus(after).nozzles.length, 1, "falls back to the older fields");
  });
});
