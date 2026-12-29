import "./setup.js";
import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { type ConnectionOptions, PrinterConnection } from "../src/connection.js";
import { MAX_DEPTH } from "../src/merge.js";
import { captureRawErrors, describeRawErrors, makeScrubber } from "../src/rawErrors.js";
import { fixture, startFakePrinter, testConfig, until } from "./support/fakePrinter.js";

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
    const { fields, hide } = snapshot.rawErrors!;
    assert.equal(fields.err, "5");
    assert.equal(fields.gcode_state, "RUNNING");
    const names = [fixture("h2d").pushall.print.subtask_name, "second job", "127.0.0.1"];
    for (const name of names) assert.ok(hide.has(name), name);

    printer.dropClients();
    await until(() => !connection.connected, "the connection dropped");
    const { rawErrors } = await connection.getSnapshot();
    assert.ok(!rawErrors!.hide.has("second job"), "it is forgotten with the connection");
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
});

describe("showing the raw error fields", () => {
  const show = (payload: string) =>
    describeRawErrors(captureRawErrors(undefined, payload, JSON.parse(payload).print, undefined));

  it("shows numbers exactly as they were written", () => {
    const text = show(
      '{"print":{"print_error":1e-400,"hms":[{"attr":1.0,"id":12345678901234567890}]}}',
    );
    assert.match(text, /"print_error": 1e-400,/);
    assert.match(text, /"attr": 1\.0,\n +"id": 12345678901234567890\n/);
  });

  it("writes characters that a terminal could act on as codes", () => {
    const text = show(JSON.stringify({ print: { err: "a\u001b[2Jb\u009bc\u202ed\u{e0041}" } }));
    assert.ok(text.includes('"a\\u001b[2Jb\\u009bc\\u202ed\\udb40\\udc41"'), text);
  });
});

describe("the scrubber", () => {
  it("leaves nothing of values that overlap or touch, and hides nothing for empty ones", () => {
    const scrub = makeScrubber(["one two", "two three", "", " "]);
    assert.equal(scrub("a one two three b, ONE TWO"), "a [hidden] b, [hidden]");
    assert.equal(scrub("nothing here"), "nothing here");
    assert.equal(makeScrubber(["hidden", "id"])("hidden id"), "[hidden] [hidden]");
  });

  it("finds names with characters that are escaped in JSON", () => {
    for (const name of ['a "b" \\ c', "tab\there", "bidi\u202ename", "half \ud800 pair", "[.*"]) {
      const text = show(name);
      assert.equal(makeScrubber([name])(text), '"[hidden]"', JSON.stringify(name));
    }
    function show(value: string) {
      const about = describeRawErrors({ fields: { err: value }, hide: new Set() });
      return /"err": (".*")/.exec(about)![1]!;
    }
  });

  it("keeps ordinary words when the address is a name", () => {
    assert.equal(
      makeScrubber(["printer.local"])("the printer at printer.local"),
      "the printer at [hidden]",
    );
  });

  it("doesn't hide very short parts of a file name on their own", () => {
    assert.equal(makeScrubber(["/data/1.gcode"])("1 of 21, /data/1.gcode"), "1 of 21, [hidden]");
  });
});
