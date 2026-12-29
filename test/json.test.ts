import "./setup.js";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isObject, parseJson } from "../src/json.js";
import { mergeReport } from "../src/merge.js";
import { parseInfo, parseStatus, readErrors } from "../src/status.js";

const one = (source: string) => (parseJson(`{"n":${source}}`) as any).n;

describe("reading numbers", () => {
  it("keeps ordinary numbers, also when they are written in another way", () => {
    for (const source of [
      "0",
      "-0",
      "0.0e9",
      "24.5",
      "24.6",
      "0.1",
      "1.0",
      "1.50",
      "15e-1",
      "1E3",
    ]) {
      assert.equal(one(source), Number(source), source);
    }
    assert.equal(one("4294967295"), 0xffffffff);
    assert.equal(one("9007199254740991"), Number.MAX_SAFE_INTEGER);
  });

  it("keeps the written form of a number that would be rounded", () => {
    for (const source of [
      "196618.00000000001",
      "1e-400",
      "-1e-400",
      "1e400",
      "9007199254740993",
      "12345678901234567890",
      `0.${"0".repeat(500_000)}1`,
    ]) {
      assert.ok(JSON.isRawJSON(one(source)), source.slice(0, 30));
      assert.equal(one(source).rawJSON, source);
      assert.ok(!isObject(one(source)));
    }
  });

  it("can't be fooled by a text or object that looks like one", () => {
    assert.ok(isObject(one('{"rawJSON":"1"}')));
    assert.equal(one('"1e-400"'), "1e-400");
  });
});

describe("a number that would be rounded, in a report", () => {
  const merge = (fields: string) =>
    mergeReport({}, (parseJson(`{"print":{${fields}}}`) as any).print);

  it("is an unreadable error, never none and never another code", () => {
    for (const fields of [
      '"print_error":0,"hms":[{"attr":83886592,"code":196618.00000000001}]',
      '"print_error":1e-400,"hms":[{"attr":83886592,"code":196618}]',
      '"print_error":0,"hms":[{"attr":1e-400,"code":1e-400}]',
      '"print_error":9007199254740993,"hms":[]',
    ]) {
      const { faults, truncated } = readErrors(merge(fields));
      assert.deepEqual([faults, truncated], [[], true], fields);
    }
  });

  it("is unknown for whole numbers, flags and ids", () => {
    const status = parseStatus(merge('"layer_num":3.00000000000000001,"mc_percent":1e-400'));
    assert.deepEqual([status.layer, status.progressPercent], [null, null]);
    // As a text, these digits would be read as flags.
    const { developerMode } = parseInfo(merge('"fun":12345678901234567890'), undefined);
    assert.equal(developerMode, null);
    const nozzles = merge('"device":{"extruder":{"info":[{"id":1e-400,"temp":47}]}}');
    assert.deepEqual(parseStatus(nozzles).nozzles, []);
  });

  it("is still fine for a temperature", () => {
    const { bed } = parseStatus(
      merge('"bed_temper":24.500000000000000000001,"bed_target_temper":60.6'),
    );
    assert.deepEqual(bed, { currentC: 24.5, targetC: 60.6 });
  });
});
