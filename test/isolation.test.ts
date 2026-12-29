import "./setup.js";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import tls from "node:tls";
import { describe, it } from "node:test";

const BLOCKED = /Network access is disabled in tests/;
// 192.0.2.x and 2001:db8:: are reserved for documentation: no real device has them.
const OUTSIDE = "192.0.2.10";

// The canary. If any of these fail, the suite could reach a real printer.
describe("test isolation", () => {
  it("blocks net and tls connections to other computers, however they are written", () => {
    assert.throws(() => net.connect(8883, OUTSIDE), BLOCKED);
    assert.throws(() => net.connect({ port: 8883, host: OUTSIDE }), BLOCKED);
    assert.throws(() => net.createConnection({ port: 8883, host: "2001:db8::1" }), BLOCKED);
    assert.throws(() => new net.Socket().connect(8883, OUTSIDE), BLOCKED);
    assert.throws(() => tls.connect(8883, OUTSIDE), BLOCKED);
    assert.throws(() => tls.connect({ port: 8883, host: OUTSIDE }), BLOCKED);
    assert.throws(() => tls.connect({ port: 8883, host: "printer.example" }), BLOCKED);
    assert.throws(() => net.connect(8883, "127.0.0.1.example.com"), BLOCKED);
  });

  it("blocks http, https and fetch too", async () => {
    const attempt = (request: () => http.ClientRequest) =>
      new Promise((resolve, reject) => {
        request().on("response", resolve).on("error", reject);
      });
    await assert.rejects(
      attempt(() => http.get(`http://${OUTSIDE}/`)),
      BLOCKED,
    );
    await assert.rejects(
      attempt(() => https.get(`https://${OUTSIDE}/`)),
      BLOCKED,
    );
    // fetch wraps the reason it failed.
    await assert.rejects(fetch("https://example.com/"), (error: any) => {
      assert.match(String(error.cause?.message), BLOCKED);
      return true;
    });
  });

  it("allows connections that stay on this computer", async () => {
    const server = net.createServer((socket) => socket.end("hello"));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as net.AddressInfo;
    const received = await new Promise<string>((resolve, reject) => {
      net
        .connect(port, "127.0.0.1")
        .on("data", (data) => resolve(String(data)))
        .on("error", reject);
    });
    server.close();
    assert.equal(received, "hello");
  });

  it("reads no .env and has no printer settings", () => {
    assert.equal(process.env.BAMBU_MCP_SKIP_DOTENV, "1");
    const settings = Object.keys(process.env).filter((key) => key.startsWith("BAMBU_"));
    assert.deepEqual(settings, ["BAMBU_MCP_SKIP_DOTENV"]);
  });

  it("also guards the servers the tests start", () => {
    const setup = path.join(import.meta.dirname, "setup.ts");
    const result = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "--import",
        setup,
        "--input-type=module",
        "-e",
        `import net from "node:net"; net.connect(8883, "${OUTSIDE}");`,
      ],
      { encoding: "utf8" },
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, BLOCKED);
  });
});
