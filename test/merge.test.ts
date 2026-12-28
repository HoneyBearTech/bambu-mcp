import "./setup.js";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mergeReport } from "../src/merge.js";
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
    assert.deepEqual(tray[1], { id: "1" });
    assert.equal(tray.length, 4);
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
