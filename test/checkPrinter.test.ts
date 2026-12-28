import "./setup.js";
import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { printerSettings, start } from "./support/child.js";
import { ACCESS_CODE, startFakePrinter, until, unusedPort } from "./support/fakePrinter.js";

const cleanups: (() => unknown)[] = [];
after(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
});

async function run(settings: NodeJS.ProcessEnv, script = "test/support/runCheck.ts") {
  const check = start(script, settings);
  cleanups.push(() => check.child.kill("SIGKILL"));
  const { code } = await check.exited;
  const all = check.output.stdout + check.output.stderr;
  assert.ok(!all.includes(settings.BAMBU_ACCESS_CODE ?? ACCESS_CODE), "the access code is shown");
  return { code, ...check.output };
}

describe("npm run check-printer", () => {
  it("prints a summary, disconnects and exits with 0", async () => {
    const printer = await startFakePrinter();
    cleanups.push(() => printer.close());
    const { code, stdout } = await run(printerSettings(printer));
    assert.equal(code, 0);
    assert.match(stdout, /^Connected to the printer\./);
    assert.match(stdout, /Model: +Bambu Lab H2D/);
    assert.match(stdout, /Nozzle \(right\): 245 °C \(target 245 °C\)/);
    assert.match(stdout, /Nozzle \(left\): +47 °C \(heater off\)/);
    assert.match(stdout, /Slot 2: PLA Basic, #FFFFFFFF, 31% left/);
    assert.match(stdout, /Errors: +none/);
    assert.doesNotMatch(stdout, /WARNING/);
    assert.equal(printer.connectionsSeen, 1);
    await until(() => printer.clientCount() === 0, "it disconnected");
    assert.equal(printer.goodbyes, 1);
  });

  it("fails with a clear message when the printer is off", async () => {
    const { code, stdout, stderr } = await run(
      printerSettings({ port: await unusedPort(), ca: "" }),
    );
    assert.equal(code, 1);
    assert.equal(stdout, "");
    assert.match(stderr, /^Check failed: The printer can't be reached/);
  });

  it("fails within the time limit when the printer sends nothing", async () => {
    const printer = await startFakePrinter({ status: null });
    cleanups.push(() => printer.close());
    const { code, stderr } = await run(printerSettings(printer, { BAMBU_TIMEOUT_SECONDS: "1" }));
    assert.equal(code, 1);
    assert.match(stderr, /sent no status in time/);
  });

  it("fails without showing the access code when the printer refuses it", async () => {
    const printer = await startFakePrinter();
    cleanups.push(() => printer.close());
    const { code, stderr } = await run(printerSettings(printer, { BAMBU_ACCESS_CODE: "55554444" }));
    assert.equal(code, 1);
    assert.match(stderr, /refused the access code/);
  });

  it("warns when the certificate check is switched off", async () => {
    const printer = await startFakePrinter({ commonName: "SOMETHING-ELSE" });
    cleanups.push(() => printer.close());
    const { code, stdout } = await run(
      printerSettings(printer, { BAMBU_INSECURE_SKIP_TLS_VERIFY: "true" }),
    );
    assert.equal(code, 0);
    assert.match(stdout, /^WARNING: the printer's certificate check is switched off/);
  });

  it("names the missing settings, run as the real command", async () => {
    const { code, stderr } = await run({}, "src/checkPrinter.ts");
    assert.equal(code, 1);
    assert.match(stderr, /Missing settings: BAMBU_HOST, BAMBU_SERIAL, BAMBU_ACCESS_CODE/);
  });
});
