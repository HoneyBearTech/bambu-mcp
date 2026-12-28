import "./setup.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, describe, it } from "node:test";
import { APP_VERSION } from "../src/version.js";
import { printerSettings, repo, start } from "./support/child.js";
import {
  ACCESS_CODE,
  type FakePrinter,
  fixture,
  startFakePrinter,
  until,
  unusedPort,
} from "./support/fakePrinter.js";

const TOOLS = ["get_ams_status", "get_printer_errors", "get_printer_info", "get_printer_status"];
const SERVER = "test/support/runServer.ts";

const cleanups: (() => unknown)[] = [];
after(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
});

function startServer(script: string, settings: NodeJS.ProcessEnv = {}) {
  const server = start(script, settings);
  cleanups.push(() => server.child.kill("SIGKILL"));
  return server;
}

async function printerWith(status?: object): Promise<FakePrinter> {
  const printer = await startFakePrinter(status ? { status } : {});
  cleanups.push(() => printer.close());
  return printer;
}

const read = (result: any) => JSON.parse(result.content[0].text);

function assertCleanOutput(server: ReturnType<typeof start>, secret = ACCESS_CODE): void {
  for (const line of server.lines()) {
    assert.equal(JSON.parse(line).jsonrpc, "2.0", `not a protocol message: ${line}`);
  }
  assert.ok(!server.output.stdout.includes(secret), "the access code is on stdout");
  assert.ok(!server.output.stderr.includes(secret), "the access code is on stderr");
}

describe("the server, started as a chat app does", () => {
  it("lists exactly four read-only tools, with no settings and no printer", async () => {
    // The real entry point, not the test wrapper.
    const server = startServer("src/index.ts");
    const { serverInfo } = await server.initialize();
    assert.deepEqual(
      { name: serverInfo.name, version: serverInfo.version },
      { name: "bambu", version: APP_VERSION },
    );
    const { tools } = await server.request("tools/list");
    assert.deepEqual(tools.map((tool: any) => tool.name).sort(), TOOLS);
    for (const tool of tools) {
      assert.equal(tool.annotations.readOnlyHint, true);
      assert.deepEqual(tool.inputSchema.properties ?? {}, {}, `${tool.name} takes no input`);
    }
    const result = await server.callTool("get_printer_status");
    assert.equal(result.isError, true);
    assert.match(read(result).error, /Missing settings: BAMBU_HOST/);
    server.child.stdin.end();
    assert.deepEqual(await server.exited, { code: 0, signal: null });
    assertCleanOutput(server);
  });

  it("answers all four tools from the printer's status", async () => {
    const status = fixture("h2d").pushall;
    status.print.hms = [{ attr: 50331904, code: 65543 }];
    status.print.print_error = 117473286;
    status.print.subtask_name = `job ${ACCESS_CODE}`;
    const printer = await printerWith(status);
    const server = startServer(SERVER, printerSettings(printer));
    await server.initialize();

    const now = read(await server.callTool("get_printer_status"));
    assert.equal(now.state, "printing");
    assert.equal(now.nozzles.length, 2);
    assert.equal(now.activeErrors, 2);
    assert.equal(now.jobName, "job [hidden]", "even a job named after the access code is safe");
    assert.equal(now.warning, undefined);

    assert.equal(read(await server.callTool("get_ams_status")).units.length, 2);

    const { errors } = read(await server.callTool("get_printer_errors"));
    assert.deepEqual(
      errors.map((error: any) => [error.code, error.link]),
      [
        ["0700-8006", "https://wiki.bambulab.com/en/hms/error-code"],
        [
          "0300-0100-0001-0007",
          "https://e.bambulab.com/index.php?e=0300010000010007&d=094&s=device_hms&lang=en",
        ],
      ],
    );

    const info = read(await server.callTool("get_printer_info"));
    assert.equal(info.model, "Bambu Lab H2D");
    assert.equal(info.firmware, "01.01.01.00");
    assert.equal(info.developerMode, false);
    assert.equal(info.connection.connected, true);
    assert.equal(info.connection.certificateCheck, "on");

    assert.equal(printer.connectionsSeen, 1);
    assertCleanOutput(server);
  });

  it("says the printer can't be reached when it is off", async () => {
    const server = startServer(SERVER, printerSettings({ port: await unusedPort(), ca: "" }));
    await server.initialize();
    for (const name of ["get_printer_status", "get_ams_status", "get_printer_errors"]) {
      const result = await server.callTool(name);
      assert.equal(result.isError, true);
      assert.match(read(result).error, /can't be reached/);
    }
    const { connection } = read(await server.callTool("get_printer_info"));
    assert.equal(connection.connected, false);
    assert.match(connection.problem, /can't be reached/);
    assertCleanOutput(server);
  });

  it("never shows the access code when the printer refuses it", async () => {
    const printer = await printerWith();
    const wrong = "55554444";
    const server = startServer(SERVER, {
      ...printerSettings(printer, { BAMBU_ACCESS_CODE: wrong }),
      // The MQTT library's debug log shows the login message unless src/env.ts switches it off.
      DEBUG: "*",
      NODE_DEBUG: "tls,net",
    });
    await server.initialize();
    const result = await server.callTool("get_printer_status");
    assert.match(read(result).error, /refused the access code/);
    server.child.stdin.end();
    await server.exited;
    assert.equal(printer.logins[0]!.password, wrong);
    assertCleanOutput(server, wrong);
  });

  it("warns in every answer when the certificate check is switched off", async () => {
    const printer = await printerWith();
    const server = startServer(
      SERVER,
      printerSettings(printer, { BAMBU_INSECURE_SKIP_TLS_VERIFY: "true" }),
    );
    await server.initialize();
    for (const name of TOOLS) {
      assert.match(read(await server.callTool(name)).warning, /certificate check is switched off/);
    }
    const info = read(await server.callTool("get_printer_info"));
    assert.equal(info.connection.certificateCheck, "switched off");
    await printer.close();
    const failed = await server.callTool("get_printer_status");
    assert.equal(failed.isError, true);
    assert.match(read(failed).warning, /switched off/, "failures carry the warning too");
    assertCleanOutput(server);
  });

  for (const [how, stop] of [
    ["its input ends", (child) => child.stdin.end()],
    ["it gets SIGINT", (child) => child.kill("SIGINT")],
    ["it gets SIGTERM", (child) => child.kill("SIGTERM")],
  ] as [string, (child: ReturnType<typeof start>["child"]) => void][]) {
    it(`says goodbye to the printer and exits when ${how}`, async () => {
      const printer = await printerWith();
      const server = startServer(SERVER, printerSettings(printer));
      await server.initialize();
      await server.callTool("get_printer_status");
      assert.equal(printer.clientCount(), 1);
      stop(server.child);
      assert.deepEqual(await server.exited, { code: 0, signal: null });
      await until(() => printer.clientCount() === 0, "the connection slot is free");
      assert.equal(printer.goodbyes, 1);
    });
  }
});

describe("the source code", () => {
  it("never writes to stdout from the server's code", () => {
    // checkPrinter.ts is a command of its own, for a person to read.
    const files = fs
      .readdirSync(path.join(repo, "src"))
      .filter((name) => name !== "checkPrinter.ts");
    for (const name of files) {
      const source = fs.readFileSync(path.join(repo, "src", name), "utf8");
      assert.doesNotMatch(source, /console\.|stdout\.write/, name);
    }
  });
});
