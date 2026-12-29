import "./setup.js";
import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { type ConnectionOptions, PrinterConnection } from "../src/connection.js";
import { MAX_DEPTH } from "../src/merge.js";
import { captureRawErrors, describeRawErrors, makeChecker } from "../src/rawErrors.js";
import { parseJson } from "../src/json.js";
import { summarize } from "../src/summary.js";
import {
  ACCESS_CODE,
  fixture,
  SERIAL,
  startFakePrinter,
  testConfig,
  until,
} from "./support/fakePrinter.js";

const cleanups: (() => Promise<void>)[] = [];
after(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
});

async function connected(options: ConnectionOptions) {
  const printer = await startFakePrinter();
  cleanups.push(() => printer.close());
  const connection = new PrinterConnection(testConfig(), { ...printer.options, ...options });
  cleanups.push(() => connection.close());
  return { printer, connection, first: await connection.getSnapshot() };
}

describe("keeping the raw error fields", () => {
  it("happens only when asked for, and changes nothing else that is kept", async () => {
    const off = await connected({});
    const on = await connected({ rawErrors: true });
    assert.ok(!("rawErrors" in off.first));
    assert.deepEqual(on.first.print, off.first.print);
    assert.ok(!("err" in on.first.print));
    assert.deepEqual(Object.keys(on.first.rawErrors!.fields).sort(), [
      "err",
      "fail_reason",
      "gcode_state",
      "hms",
      "mc_print_error_code",
      "print_error",
    ]);
  });

  it("keeps the latest value of each field, and every name, across updates", async () => {
    const { printer, connection } = await connected({ rawErrors: true });
    await printer.sendReport({ print: { err: "5", subtask_name: "second job" } });
    await printer.sendReport({ print: { command: "other", err: "6" } });
    await printer.sendReport({ print: { mc_percent: 77 } });
    let snapshot = await connection.getSnapshot();
    while (snapshot.print.mc_percent !== 77) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      snapshot = await connection.getSnapshot();
    }
    const { fields, names, namesLost, address } = snapshot.rawErrors!;
    assert.equal(fields.err, "5");
    assert.equal(fields.gcode_state, "RUNNING");
    const { subtask_name, gcode_file } = fixture("h2d").pushall.print;
    assert.deepEqual(names, ["second job", gcode_file, subtask_name]);
    assert.deepEqual([namesLost, address], [false, "127.0.0.1"]);

    printer.dropClients();
    await until(() => !connection.connected, "the connection dropped");
    const { rawErrors } = await connection.getSnapshot();
    assert.ok(!rawErrors!.names.includes("second job"), "it is forgotten with the connection");
  });

  it("ignores messages that are too large or nested too deeply", async () => {
    const { printer, connection } = await connected({ rawErrors: true });
    let deep: object = {};
    for (let level = 0; level < MAX_DEPTH; level++) deep = { deep };
    await printer.sendReport({ print: { err: "deep", hms: [deep] } });
    await printer.sendReport({ print: { err: "large", note: "x".repeat(1024 * 1024) } });
    await printer.sendReport({ print: { err2: "last" } });
    const latest = async () => (await connection.getSnapshot()).rawErrors!.fields;
    while (!("err2" in (await latest()))) await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal((await latest()).err, "0");
  });

  it("takes a message for both the status and the raw fields, or for neither", async () => {
    const { printer, connection } = await connected({ rawErrors: true });
    // Fine in itself, but next to something that is nested too deeply to go through.
    const nested = `${"[".repeat(200_000)}${"]".repeat(200_000)}`;
    await printer.sendReport(`{"print":{"err":"5","layer_num":77},"other":${nested}}`);
    await printer.sendReport({ print: { err2: "last" } });
    let snapshot = await connection.getSnapshot();
    while (!("err2" in snapshot.rawErrors!.fields)) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      snapshot = await connection.getSnapshot();
    }
    const both = [snapshot.print.layer_num === 77, snapshot.rawErrors!.fields.err === "5"];
    assert.ok(both[0] === both[1], `status updated: ${both[0]}, raw fields updated: ${both[1]}`);
  });
});

describe("the names that are kept to check against", () => {
  const capture = (names: unknown[]) =>
    names.reduce<ReturnType<typeof captureRawErrors> | undefined>(
      (before, subtask_name) => captureRawErrors(before, { subtask_name }, undefined),
      undefined,
    )!;

  it("are limited in number, the most recent first, and it remembers that some are gone", () => {
    const jobs = Array.from({ length: 33 }, (_, index) => `job ${index}`);
    const fits = capture([...jobs.slice(0, 32), "job 5", "", null]);
    assert.deepEqual([fits.names.length, fits.names[0], fits.namesLost], [32, "job 5", false]);
    const over = capture(jobs);
    assert.deepEqual([over.names.length, over.names[0], over.namesLost], [32, "job 32", true]);
    assert.equal(captureRawErrors(over, { subtask_name: "job 32" }, undefined).namesLost, true);
  });

  it("are limited in length, and must be a text or a number", () => {
    const kept = capture(["x".repeat(1024), 12345]);
    assert.deepEqual([kept.names, kept.namesLost], [["12345", "x".repeat(1024)], false]);
    for (const name of ["x".repeat(1025), "é".repeat(513), ["job"], { a: 1 }, true]) {
      const { names, namesLost } = capture([name]);
      assert.deepEqual([names, namesLost], [[], true], JSON.stringify(name).slice(0, 20));
    }
  });
});

describe("what may be shown", () => {
  const checker = (names: string[] = [], more = {}) =>
    makeChecker({
      accessCode: ACCESS_CODE,
      serial: SERIAL,
      addresses: ["printer.example", "192.0.2.10", undefined],
      names,
      namesLost: false,
      ...more,
    });

  it("shows numbers, hex digits and short words, and replaces every other text", () => {
    const { text } = checker();
    for (const fine of ["", "0", "0300C00F", "a".repeat(40), "IDLE", "01.04.20.00", "a_b:c-d"]) {
      assert.equal(text(fine), fine);
    }
    for (const other of ["two words", "x".repeat(25), "naïve", "a/b", 'a"b', "a\nb", "\u001b[2J"]) {
      assert.equal(text(other), `[text, ${other.length} characters]`);
    }
  });

  it("replaces a harmless-looking text that holds a private value, however it is written", () => {
    const { text } = checker([
      "Big_Vase",
      "/data/my_gift.gcode.3mf",
      "ＷＩＤＥ",
      "ÉCLAIR9",
      "0",
      "cat",
    ]);
    for (const hidden of [
      ACCESS_CODE,
      `x${ACCESS_CODE}`,
      SERIAL.toLowerCase(),
      "192.0.2.10:8883",
      "PRINTER.example",
      "big_vase",
      "a-BIG_VASE-b",
      "my_gift.gcode.3mf",
      "my_gift",
      "wide",
    ]) {
      assert.match(text(hidden), /^\[text, \d+ characters\]$/, hidden);
    }
    // Private values of fewer than 4 characters aren't looked for.
    for (const fine of ["0", "50348044", "cat", "category"]) assert.equal(text(fine), fine);
  });

  it("shows only numbers once names were lost", () => {
    const { text } = checker([], { namesLost: true });
    for (const fine of ["", "50348044", "-1", "24.5"]) assert.equal(text(fine), fine);
    for (const word of ["IDLE", "0300C00F", "1e5"]) assert.match(text(word), /^\[text/);
  });

  it("keeps the access code and serial number out of numbers too", () => {
    const { json } = checker();
    assert.equal(json(Number(ACCESS_CODE)), "[number, hidden]");
    assert.equal(json(parseJson(`1${ACCESS_CODE}.00000000000000000001`)), "[number, hidden]");
    assert.equal(json(1798000000), 1798000000);
  });

  it("always gives valid JSON, with every field", () => {
    const payload = `{"print":{"print_error":1e-400,"err":"two words","hms":[
      {"attr":1.0,"id":12345678901234567890,"__proto__":{"ok":null}},
      {"field one":1,"field two":2,"${SERIAL}":true,"[text, 9 characters]":[["\\"\\u001b"]]}]}}`;
    const { print } = parseJson(payload) as any;
    const text = describeRawErrors(captureRawErrors(undefined, print, undefined), checker());
    assert.match(text, /"print_error": 1e-400,/);
    assert.match(text, /"id": 12345678901234567890,/);
    const [first, second] = JSON.parse(/\n(\{\n.*\n\})\n/s.exec(text)![1]!).hms;
    assert.deepEqual(Object.keys(first), ["attr", "id", "__proto__"]);
    assert.deepEqual(second, {
      "[text, 9 characters]": 1,
      "[text, 9 characters] (2)": 2,
      "[text, 14 characters]": true,
      "[text, 20 characters]": [["[text, 2 characters]"]],
    });
  });

  it("also covers every text from the printer in the summary", () => {
    const { pushall, get_version } = fixture("h2d");
    pushall.print.gcode_state = "PLANTED STATE";
    pushall.print.device.ext_tool = { mount: 1, type: "PLANTED TOOL" };
    for (const tray of pushall.print.ams.ams[0].tray) tray.tray_sub_brands = "PLANTED SPOOL";
    for (const tray of pushall.print.vir_slot) tray.tray_type = "PLANTED TYPE";
    for (const module of get_version.info.module) module.sw_ver = "PLANTED VERSION";
    pushall.print.subtask_name = "PLANTED JOB";
    const snapshot = {
      print: pushall.print,
      info: get_version.info,
      missing: [],
      updatedAt: new Date(),
      stale: false,
    };
    assert.equal(summarize(snapshot).match(/planted/gi)!.length >= 6, true);
    const shared = summarize(snapshot, checker().text);
    assert.doesNotMatch(shared, /planted/i);
    assert.match(shared, /Model: +Bambu Lab H2D/);
    assert.match(shared, /Tool head: +unknown tool \(\[text, 12 characters\]\)/);
    get_version.info.module[0].product_name = "PLANTED MODEL";
    for (const module of get_version.info.module) module.product_name = "PLANTED MODEL";
    assert.doesNotMatch(summarize(snapshot, checker().text), /planted/i);
  });
});
