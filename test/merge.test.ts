import "./setup.js";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import v8 from "node:v8";
import vm from "node:vm";
import { isObject } from "../src/json.js";
import { MAX_DEPTH } from "../src/json.js";
import { MAX_LIST_LENGTH, mergeReport, pick } from "../src/merge.js";
import {
  INFO_FIELDS,
  isListShape,
  isObjectShape,
  PRINT_FIELDS,
  type Shape,
} from "../src/fields.js";
import { cutShort, hasStatus, missingSections, SECTION_OF } from "../src/sections.js";
import { parseAms, parseErrors, parseInfo, parseStatus, readErrors } from "../src/status.js";
import { MAX_KEPT_TEXT } from "../src/values.js";
import { fixture } from "./support/fakePrinter.js";

const full = () => fixture("h2d").pushall.print;
const junk = (count: number, from = 0) =>
  Object.fromEntries(Array.from({ length: count }, (_, index) => [`junk${from + index}`, 1]));
const cuts = (report: any) => [...cutShort(report).sections];
/** Longer than the server accepts in one message. */
const LONG = 2 * 1024 * 1024;
const alert = { attr: 0x03000100, code: 0x00010007 };

describe("merging updates", () => {
  it("keeps every field the update doesn't mention, except those no tool reads", () => {
    const before = mergeReport({}, full()) as any;
    const after = mergeReport(before, {
      mc_percent: 50,
      device: { cham_temp: 9, bed: { state: 1 } },
      upload: { progress: 9 },
    });
    assert.deepEqual(after, { ...before, mc_percent: 50 });
    assert.deepEqual(Object.keys(before.device.extruder.info[0]).sort(), ["id", "snow", "temp"]);
    assert.ok(!("upload" in before) && !("fan" in before.device));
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
      return { ...junk(512), ...Object.fromEntries(fields) };
    };
    for (const name of ["h2d", "h2d-external-spool"] as const) {
      const report = { ...fixture(name).pushall.print, hms: [alert] };
      let dropped = 0;
      const after = mergeReport({}, pad(report) as any, (count) => {
        dropped = count;
      });
      assert.deepEqual(parseStatus(after), parseStatus(report));
      assert.deepEqual(parseAms(after), parseAms(report));
      assert.deepEqual(parseErrors(after), parseErrors(report));
      assert.deepEqual(missingSections(after), []);
      assert.equal(dropped, 0, "nothing that matters was cut");
      assert.deepEqual(cuts(after), []);
      assert.deepEqual(after, mergeReport({}, report));
    }
  });

  it("keeps nothing but what the tools read, however much is sent", () => {
    let report = {};
    let slowest = 0;
    for (let round = 0; round < 30; round++) {
      const update = { ...junk(70_000, round * 70_000), device: junk(1_000, round * 1_000) };
      const started = Date.now();
      report = mergeReport(report, update);
      slowest = Math.max(slowest, Date.now() - started);
    }
    assert.ok(slowest < 5_000, `one merge took ${slowest} ms`);
    assert.deepEqual(report, { device: {} });
    const wrong = {
      stage: { _id: { a: 1 } },
      mc_percent: [1],
      device: "x",
      hms: { a: 1 },
      ams: [1],
    };
    assert.deepEqual(mergeReport({}, wrong), {
      stage: { _id: null },
      mc_percent: null,
      device: null,
      hms: null,
      ams: null,
    });
  });

  const size = (report: object) => Buffer.byteLength(JSON.stringify(report));

  v8.setFlagsFromString("--expose-gc");
  const gc = vm.runInNewContext("gc") as () => void;
  const heap = () => {
    gc();
    return process.memoryUsage().heapUsed;
  };

  it("doesn't keep the memory of nested data that no tool reads", () => {
    // Within every limit on lists: 5 fields of 256 lists with 256 empty objects.
    const lists = Array(256).fill(Array(256).fill({}));
    const message = (name: string) =>
      JSON.stringify({
        device: Object.fromEntries([1, 2, 3, 4, 5].map((index) => [`${name}${index}`, lists])),
      });
    // A function of its own, so that no parsed message is still on the stack.
    const receive = () => {
      let report = mergeReport({}, full());
      for (const name of ["cam", "airduct"]) {
        assert.ok(message(name).length > 950_000);
        report = mergeReport(report, JSON.parse(message(name)));
      }
      const module = [{ name: "ota", sw_ver: "1", junk: "x".repeat(950_000) }];
      return { report, info: pick(JSON.parse(JSON.stringify({ module })), INFO_FIELDS) };
    };
    const before = heap();
    const { report, info } = receive();
    const grown = heap() - before;
    // Keeping it takes over 40 MB.
    assert.ok(grown < 5_000_000, `the heap grew by ${grown} bytes`);
    assert.deepEqual(info, { module: [{ name: "ota", sw_ver: "1" }] });
    assert.deepEqual(report, mergeReport({}, full()));
  });

  it("reads the same from the firmware reply as before it is picked", () => {
    for (const name of ["h2d", "h2d-external-spool"] as const) {
      const { info } = fixture(name).get_version;
      assert.deepEqual(parseInfo({}, pick(info, INFO_FIELDS)), parseInfo({}, info));
    }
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
    assert.ok(size(report) < 1_500_000, `${size(report)} bytes`);
    assert.deepEqual(Object.keys(report).sort(), Object.keys(PRINT_FIELDS).sort());
    const { ams, hms, device } = report as any;
    assert.deepEqual([ams.ams.length, hms.length, device.extruder.info.length], [12, 256, 2]);
  });

  it("doesn't keep the memory of long texts it has cut", () => {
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
    const grown = heap() - before;
    assert.ok(size(report) < 100_000);
    const slots = parseAms(report).units.flatMap((unit) => unit.slots);
    assert.equal(slots.filter((slot) => slot.spool?.name?.length === 200).length, 24);
    // Holding on to the 24 originals takes over 21 MB.
    assert.ok(grown < 8_000_000, `the heap grew by ${grown} bytes`);
  });

  it("doesn't keep the memory of the padding around a value", () => {
    const pad = " ".repeat(800_000);
    // Long enough not to be copied by itself.
    const fields = {
      tag_uid: "1123456789ABCDEF",
      tray_color: "FF0000FF-and-more",
      tray_info_idx: "GFL99-and-more-text",
      tray_sub_brands: "PLA Basic, and more",
      tray_type: "PLA, and more text",
    };
    const slots = (message: (unit: number, id: number) => object) => {
      let report = {};
      for (let slot = 0; slot < 16; slot++) {
        // Parsed from text, as messages are.
        const update = JSON.stringify(message(slot >> 2, slot % 4));
        report = mergeReport(report, JSON.parse(update));
      }
      return report;
    };
    for (const [name, value] of Object.entries(fields)) {
      for (const padded of [value + pad, pad + value, `${pad}${value}${pad.slice(0, 9)}`]) {
        const before = heap();
        const report = slots((id, slot) => ({
          ams: { ams: [{ id, tray: [{ id: slot, [name]: padded }] }] },
        })) as any;
        const grown = heap() - before;
        // Holding on to the 16 originals takes almost 13 MB.
        assert.ok(grown < 4_000_000, `${name}: the heap grew by ${grown} bytes`);
        const kept = report.ams.ams[3].tray[3][name];
        // Of a tag, only whether it is all zeros matters.
        if (name === "tag_uid") assert.match(kept, /[^0]/);
        else assert.equal(kept.trim(), value);
      }
    }
    // The same goes for the firmware reply.
    const before = heap();
    const replies = Array.from({ length: 16 }, () => {
      const module = [{ name: "ota-and-more-text", sw_ver: `01.02.03.04-and-more${pad}` }];
      return pick(JSON.parse(JSON.stringify({ module })), INFO_FIELDS);
    });
    const grown = heap() - before;
    assert.equal(parseInfo({}, replies[15]).firmware, null);
    assert.ok(grown < 4_000_000, `the heap grew by ${grown} bytes`);
  });

  it("cuts a text without changing the characters it keeps", () => {
    const text = `é\u{1f600}${"ü".repeat(300)}`;
    const after = mergeReport({}, { vt_tray: { id: 254, tray_type: text } }) as any;
    assert.equal(after.vt_tray.tray_type, text.slice(0, MAX_KEPT_TEXT));
    assert.deepEqual(cuts(after), ["AMS"]);
    const fits = mergeReport({}, { vt_tray: { id: 254, tray_type: "x".repeat(MAX_KEPT_TEXT) } });
    assert.deepEqual(cuts(fits), []);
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
      const others = send(cut, { device: { extruder, nozzle: { info: [right] } } });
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
      assert.ok(isCut(send(cut, { ams }), "AMS"), "an ordinary AMS report");
      assert.ok(isCut(send(cut, { ams, vir_slot: [left] }), "AMS"), "only one of the two");
      assert.ok(!isCut(send(cut, { vir_slot: [left] }, { vir_slot: [right] }), "AMS"));
    });

    it("stays so until every other part that was given up comes again", () => {
      const { device } = full();
      const long = "x".repeat(LONG);
      const section = "nozzles and tool head";
      const cut = send({}, { device: { ...device, ext_tool: { mount: 1, type: long } } });
      const { ext_tool, ...rest } = device;
      assert.ok(isCut(cut, section));
      assert.ok(isCut(send(cut, { device: rest }), section), "the tool head wasn't sent");
      assert.ok(!isCut(send(cut, { device }), section));
    });

    it("tells the print error from the list of alerts", () => {
      const cut = send({}, { hms: [], print_error: "9".repeat(LONG) });
      assert.ok(isCut(cut, "error list"));
      assert.ok(isCut(send(cut, { hms: [alert] }), "error list"));
      assert.ok(!isCut(send(cut, { print_error: 0 }), "error list"));
      const list = send({}, { hms: Array.from({ length: 300 }, () => alert) });
      assert.ok(isCut(send(list, { print_error: 0 }), "error list"));
      assert.equal(readErrors(send(list, { print_error: 0 })).entriesSent, 300);
      assert.ok(!isCut(send(list, { hms: [] }), "error list"));
    });

    it("ends with a full report, also when the lost spool or unit is gone by then", () => {
      const long = "x".repeat(LONG);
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

  describe("a value that is far too long", () => {
    const zeros = "0".repeat(254);

    it("is still read as the same number", () => {
      const report = mergeReport(full(), {
        mc_percent: `${zeros}087`,
        print_error: `${zeros}123`,
        device: { extruder: { info: [{ id: 0, temp: `${zeros}245` }] } },
      });
      const status = parseStatus(report);
      assert.equal(status.progressPercent, 87);
      assert.deepEqual(status.nozzles[0]!.temperature, { currentC: 245, targetC: 0 });
      assert.equal(parseErrors(report)[0]!.code, "0000-007B");
      assert.deepEqual(cuts(report), []);
    });

    it("is still the same external spool", () => {
      const spools = (id: unknown) =>
        parseAms(mergeReport({}, { vt_tray: { id, tray_type: "PLA" } })).externalSpools.map(
          (spool) => spool.id,
        );
      assert.deepEqual(spools(`${zeros}254`), [254]);
      assert.deepEqual(spools(`${zeros}255`), [255]);
      assert.deepEqual(spools(`${zeros.slice(1)}2551`), []);
      const { vt_tray } = mergeReport({}, { vt_tray: { id: "254" } }) as any;
      assert.equal(vt_tray.id, 254);
    });

    /** Every single value that the tools read, as the path to it. */
    const leaves = (shape: Shape, path: string[] = []): { path: string[]; kind: string }[] => {
      if (isObjectShape(shape)) {
        return Object.entries(shape).flatMap(([name, child]) => leaves(child, [...path, name]));
      }
      return isListShape(shape) ? leaves(shape[0], [...path, "0"]) : [{ path, kind: shape }];
    };
    /** Long ways to write a value, and long values that mean nothing. */
    const longer = (value: string) => [
      "0".repeat(300) + value,
      " ".repeat(300) + value,
      value + " ".repeat(300),
      `${value}.${"0".repeat(300)}`,
      "0".repeat(300),
      "9".repeat(300),
      " ".repeat(300),
      "x".repeat(300),
      `\u0000${"\u{1f600} ".repeat(150)}`,
    ];
    /** Calls `check` with a copy of `report` for every field and every way to write it. */
    const vary = (report: any, shape: Shape, check: (changed: any, about: string) => void) => {
      let count = 0;
      for (const { path, kind } of leaves(shape)) {
        const parent = (root: any) =>
          path.slice(0, -1).reduce((value, name) => value?.[name], root);
        const last = path.at(-1)!;
        const original = parent(report)?.[last];
        if (original === undefined) continue;
        count += 1;
        for (const [index, text] of longer(String(original)).entries()) {
          // An entry with another id would be another entry.
          if (kind === "id" && path.at(-2) === "0" && index >= 4) continue;
          const changed = structuredClone(report);
          parent(changed)[last] = text;
          check(changed, `${path.join(".")}, case ${index}`);
        }
      }
      return count;
    };

    it("is unknown when it can't be right, long or not", () => {
      const limits: Record<string, number> = {
        whole: Number.MAX_SAFE_INTEGER,
        uint16: 0xffff,
        uint32: 0xffffffff,
      };
      const base = { ...full(), hms: [alert], print_error: 0 };
      base.vt_tray = { ...base.ams.ams[0].tray[0], id: "254" };
      let count = 0;
      for (const { path, kind } of leaves(PRINT_FIELDS)) {
        const limit = limits[kind];
        if (limit === undefined) continue;
        count += 1;
        const change = (value: unknown) => {
          const changed = structuredClone(base);
          path.slice(0, -1).reduce((parent: any, name) => parent[name], changed)[path.at(-1)!] =
            value;
          return mergeReport({}, changed);
        };
        const kept = (report: any) => path.reduce((parent: any, name) => parent[name], report);
        const section = SECTION_OF.get(path[0]!);
        const wrong = [
          limit + 1,
          `${limit + 1}`,
          -1,
          "-1",
          1.5,
          "odd",
          "9".repeat(300),
          "x".repeat(300),
          "1e-400",
          `0.${"0".repeat(330)}1`,
          `${limit}.00000001`,
          "1.0",
          "1e0",
          "+1",
          "0x1",
        ];
        for (const value of [...wrong, 1e300, Number.POSITIVE_INFINITY]) {
          const report = change(value);
          assert.equal(kept(report), null, `${path.join(".")}: ${value}`);
          assert.deepEqual(cuts(report), section ? [section] : [], `${path.join(".")}: ${value}`);
        }
        for (const value of [limit, `${limit}`, 0, "0".repeat(300) + limit, ` ${limit} `]) {
          const report = change(value);
          // Of a slot without a spool, only the id is kept.
          const emptied = path.join(".") === "ams.ams.0.tray.0.state" && value === 0;
          assert.equal(kept(report) ?? "nothing", emptied ? "nothing" : Number(value));
          assert.deepEqual(cuts(report), [], `${path.join(".")}: ${value}`);
        }
      }
      assert.equal(count, 19);
      for (const value of ["xyz", "f".repeat(33), "0x3", "+3", "3.0", 1.5, -1, 2 ** 53]) {
        const report = mergeReport({}, { ams: { ...base.ams, ams_exist_bits: value } }) as any;
        assert.equal(report.ams.ams_exist_bits, null);
        assert.deepEqual(cuts(report), ["AMS"]);
      }
    });

    it("is never rounded to a stage, an amount left or a flag", () => {
      const odd = ["1e-400", `0.${"0".repeat(330)}1`, "4.00000000000000000001", "+4", "0x4", 4.5];
      for (const value of odd) {
        const update = {
          stage: { _id: value },
          stg_cur: value,
          mc_print_stage: value,
          vir_slot: [{ id: 254, tray_type: "PLA", tag_uid: "1", remain: value }],
        };
        for (const report of [mergeReport({}, update), update as any]) {
          assert.equal(parseStatus(report).stage, null, String(value));
          assert.equal(parseAms(report).externalSpools[0]!.spool!.remainingPercent, null);
        }
      }
      const none = mergeReport({}, { stg_cur: -1, vt_tray: { id: 254, remain: -1 } });
      assert.equal(parseStatus(none).stage, "idle");
      assert.deepEqual(cuts(none), []);
      const door = (stat: unknown) => parseStatus(mergeReport({}, { stat })).door;
      assert.equal(door(`${"0".repeat(300)}800000`), "open");
      assert.equal(door(" 7FFFFF "), "closed");
    });

    it("reads the same from every field as the parser does from the original", () => {
      const all = {
        ...full(),
        stage: { _id: 4 },
        print_error: 117473286,
        hms: [alert],
        fun: "20000000",
      };
      all.vt_tray = { ...all.ams.ams[0].tray[0], id: "254" };
      all.vir_slot[0] = all.vt_tray;
      // Without what the newer fields hide.
      const { device, vir_slot, stage, ...older } = all;
      const { stg_cur, ...oldest } = older;
      const seen = [all, older, oldest].map((report) =>
        vary(report, PRINT_FIELDS, (changed, about) => {
          const merged = mergeReport({}, changed);
          assert.deepEqual(parseStatus(merged), parseStatus(changed), about);
          assert.deepEqual(parseAms(merged), parseAms(changed), about);
          assert.deepEqual(readErrors(merged), readErrors(changed), about);
          assert.deepEqual(parseInfo(merged, undefined), parseInfo(changed, undefined), about);
          assert.ok(size(merged) < 10_000, about);
        }),
      );
      assert.equal(seen[0], leaves(PRINT_FIELDS).length, "the sample has every field");
      const { info } = fixture("h2d").get_version;
      info.module.sort((a: any) => (a.name === "ota" ? -1 : 1));
      const fields = vary(info, INFO_FIELDS, (changed, about) => {
        assert.deepEqual(parseInfo({}, pick(changed, INFO_FIELDS)), parseInfo({}, changed), about);
      });
      assert.equal(fields, 3);
    });
  });

  it("never passes an unreadable error for no error", () => {
    const odd = [
      "1e-400",
      `0.${"0".repeat(330)}1`,
      "4294967295.00000001",
      "0x7B",
      "+1",
      "-0",
      "9".repeat(300),
      2 ** 32,
      "4294967296",
      -1,
      1.5,
      "odd",
      "",
      null,
      true,
      {},
      [],
    ];
    const isUnknown = (update: object, faults = 0) => {
      for (const report of [mergeReport(full(), update as any), { ...full(), ...update }]) {
        const errors = readErrors(report);
        assert.equal(errors.truncated, true, JSON.stringify(update).slice(0, 80));
        assert.equal(errors.faults.length, faults);
      }
    };
    for (const value of odd) {
      isUnknown({ hms: [{ attr: 50331904, code: value }] });
      isUnknown({ hms: [{ attr: value, code: 65543 }, alert] }, 1);
      isUnknown({ print_error: value });
    }
    isUnknown({ hms: [{ attr: 50331904 }] });
    isUnknown({ hms: [{ attr: 50331904, code: 0 }] });
    isUnknown({ hms: [null, 5] });
    const cut = mergeReport(full(), { hms: [{ attr: 1, code: -1 }], print_error: -1 });
    assert.equal(readErrors(mergeReport(cut, { hms: [] })).truncated, true);
    assert.equal(readErrors(mergeReport(cut, { print_error: 0 })).truncated, true);
    assert.equal(readErrors(mergeReport(cut, { hms: [], print_error: 0 })).truncated, false);
    const empty = mergeReport(full(), { hms: [{ attr: 0, code: 0 }], print_error: "0" });
    assert.deepEqual([readErrors(empty).truncated, parseErrors(empty)], [false, []]);
  });

  it("never makes a code or name valid by cutting it", () => {
    for (const width of [200, 256, 300]) {
      const hide = (value: string) => `${value.padEnd(width)}X`;
      const update = {
        gcode_state: hide("IDLE"),
        device: {
          ext_tool: { mount: 1, type: hide("LB00") },
          nozzle: { info: [{ id: 0, type: hide("HS01") }] },
        },
        vir_slot: [{ id: 254, tray_color: hide("FF0000FF") }],
      };
      const module = [
        { name: hide("ota"), sw_ver: "wrong" },
        { name: " ota ", sw_ver: "01.02", product_name: "H2D" },
      ];
      for (const report of [mergeReport(full(), update), { ...full(), ...update }] as any[]) {
        const status = parseStatus(report);
        assert.deepEqual([status.state, status.toolHead], [null, null]);
        assert.deepEqual(parseAms(report).externalSpools[0]!.spool, null);
      }
      assert.equal(parseStatus(mergeReport(full(), update)).nozzles[0]!.type, null);
      for (const info of [{ module }, pick({ module }, INFO_FIELDS)]) {
        assert.equal(parseInfo({}, info).firmware, "01.02");
      }
      const padded = { vir_slot: [{ id: 254, tray_color: "FF0000FF".padEnd(width) }] };
      for (const report of [mergeReport({}, padded), padded]) {
        assert.equal(parseAms(report).externalSpools[0]!.spool!.color, "#FF0000FF");
      }
    }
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
    for (const id of ["00", " 0 "]) {
      const padded = mergeReport(full(), { device: { extruder: { info: [{ id, temp: 222 }] } } });
      assert.equal(parseStatus(padded).nozzles[0]!.temperature!.currentC, 222);
    }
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
    assert.deepEqual(mergeReport({}, { ...odd, device: odd }), { device: {} });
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
