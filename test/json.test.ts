import "./setup.js";
import assert from "node:assert/strict";
import { describe, it, mock } from "node:test";
import { checkDepth, isObject, MAX_DEPTH, parseJson } from "../src/json.js";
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

  it("looks at every number only when one could be rounded, and never misses one", () => {
    const parse = mock.method(JSON, "parse");
    const readings = (source: string) => {
      const before = parse.mock.callCount();
      one(source);
      return parse.mock.callCount() - before;
    };
    try {
      for (const source of ["24.6", "4294967295", "123456789012345", "0.1234567890123", "[1,2]"]) {
        assert.equal(readings(source), 1, source);
      }
      for (const source of ["1e3", "1E-400", "1234567890123456", "196618.0000000001"]) {
        assert.equal(readings(source), 2, source);
      }
    } finally {
      parse.mock.restore();
    }
    // Any number that rounds must be found, wherever its point is.
    for (let digits = 1; digits <= 20; digits++) {
      for (let point = 1; point <= digits; point++) {
        const all = `${"9".repeat(digits - 1)}7`;
        const source = point === digits ? all : `${all.slice(0, point)}.${all.slice(point)}`;
        const rounds = !String(Number(source)).startsWith(source);
        assert.equal(JSON.isRawJSON(one(source)), rounds, source);
      }
    }
  });

  it("refuses to look at numbers in something nested very deeply", () => {
    const nested = (levels: number, inner: string) =>
      `{"x":${"[".repeat(levels)}${inner}${"]".repeat(levels)}}`;
    assert.throws(() => parseJson(nested(100_000, "1e-400")), /nested too deeply/);
    assert.doesNotThrow(() => parseJson(nested(MAX_DEPTH, "1e-400")));
  });

  it("counts a kept number as a single value, not as another level", () => {
    const nested = (inner: string) => one("[".repeat(3) + inner + "]".repeat(3));
    for (const inner of ["1", "1e-400"]) {
      assert.doesNotThrow(() => checkDepth(nested(inner), 3), inner);
      assert.throws(() => checkDepth(nested(inner), 2), inner);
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
