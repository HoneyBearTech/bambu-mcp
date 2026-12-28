import "./setup.js";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isObject } from "../src/json.js";
import {
  MAX_DEPTH,
  MAX_KEYS,
  MAX_LIST_LENGTH,
  MAX_STATUS_BYTES,
  mergeReport,
} from "../src/merge.js";
import { missingSections } from "../src/sections.js";
import { parseAms, parseErrors, parseStatus } from "../src/status.js";
import { fixture } from "./support/fakePrinter.js";

const full = () => fixture("h2d").pushall.print;

describe("merging updates", () => {
  it("keeps every field the update doesn't mention", () => {
    const before = full();
    const after = mergeReport(before, { mc_percent: 50, upload: { progress: 9 } });
    assert.deepEqual(after, {
      ...before,
      mc_percent: 50,
      upload: { ...before.upload, progress: 9 },
    });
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

  it("limits the number of fields, but always keeps the ones the tools read", () => {
    const junk = (from: number, count: number) =>
      Object.fromEntries(Array.from({ length: count }, (_, index) => [`junk${from + index}`, 1]));
    let report = {};
    let slowest = 0;
    let dropped = 0;
    for (let round = 0; round < 30; round++) {
      const update = { ...junk(round * 70_000, 70_000), deep: junk(round * 1_000, 1_000) };
      const started = Date.now();
      report = mergeReport(report, update, (count) => {
        dropped += count;
      });
      slowest = Math.max(slowest, Date.now() - started);
    }
    assert.ok(slowest < 5_000, `one merge took ${slowest} ms`);
    assert.equal(Object.keys(report).length, MAX_KEYS);
    assert.ok(dropped > 2_000_000);
    const status = parseStatus(mergeReport(report, full()));
    assert.equal(status.state, "printing");
    assert.equal(status.nozzles.length, 2);
  });

  it("limits the total size, dropping what the tools don't read first", () => {
    const large = (name: string, count: number) =>
      Object.fromEntries(
        Array.from({ length: count }, (_, index) => [`${name}${index}`, "é".repeat(10_000)]),
      );
    let dropped = 0;
    const after = mergeReport(full(), large("junk", 200), (count) => {
      dropped = count;
    });
    assert.ok(Buffer.byteLength(JSON.stringify(after)) < MAX_STATUS_BYTES);
    assert.ok(dropped >= 200);
    assert.equal(parseStatus(after).nozzles.length, 2);
    assert.throws(() => mergeReport(full(), { ipcam: large("x", 200) }), /too large to keep/);
  });

  it("isn't confused by names that every object has", () => {
    const after = mergeReport({}, { constructor: { a: 1 }, toString: 5 } as any);
    assert.ok(isObject(after.constructor));
    assert.deepEqual(Object.keys(after).sort(), ["constructor", "toString"]);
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
    assert.equal(report.ams.ams.length, MAX_LIST_LENGTH);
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
