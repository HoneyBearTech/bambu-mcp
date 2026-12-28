import "./setup.js";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { loadConfig } from "../src/config.js";
import { redact, registerSecret } from "../src/log.js";
import { repo } from "./support/child.js";

const good = {
  BAMBU_HOST: "192.0.2.10",
  BAMBU_SERIAL: "FAKESERIAL0001",
  BAMBU_ACCESS_CODE: "11223344",
};

describe("settings", () => {
  it("reads the three required settings, with safe defaults for the rest", () => {
    assert.deepEqual(loadConfig(good), {
      host: "192.0.2.10",
      serial: "FAKESERIAL0001",
      accessCode: "11223344",
      timeoutMs: 10_000,
      skipTlsVerify: false,
    });
  });

  it("names every missing setting", () => {
    assert.throws(() => loadConfig({}), /BAMBU_HOST, BAMBU_SERIAL, BAMBU_ACCESS_CODE/);
    assert.throws(
      () => loadConfig({ ...good, BAMBU_SERIAL: " " }),
      /Missing setting: BAMBU_SERIAL\./,
    );
  });

  it("refuses values that can't be right, without repeating them", () => {
    const refuses = (settings: NodeJS.ProcessEnv, pattern: RegExp) =>
      assert.throws(
        () => loadConfig({ ...good, ...settings }),
        (error: Error) => {
          assert.match(error.message, pattern);
          for (const value of Object.values(settings)) assert.ok(!error.message.includes(value!));
          return true;
        },
      );
    refuses({ BAMBU_HOST: "http://192.0.2.10" }, /BAMBU_HOST/);
    refuses({ BAMBU_HOST: "192.0.2.10:8883" }, /BAMBU_HOST/);
    refuses({ BAMBU_SERIAL: "FAKE/#" }, /BAMBU_SERIAL/);
    refuses({ BAMBU_TIMEOUT_SECONDS: "0.5" }, /BAMBU_TIMEOUT_SECONDS/);
    refuses({ BAMBU_TIMEOUT_SECONDS: "soon" }, /BAMBU_TIMEOUT_SECONDS/);
    assert.equal(loadConfig({ ...good, BAMBU_HOST: "2001:db8::1" }).host, "2001:db8::1");
    assert.equal(loadConfig({ ...good, BAMBU_HOST: "printer.example" }).host, "printer.example");
  });

  it("switches the certificate check off only for the word true", () => {
    const skips = (value: string) =>
      loadConfig({ ...good, BAMBU_INSECURE_SKIP_TLS_VERIFY: value }).skipTlsVerify;
    assert.equal(skips("true"), true);
    for (const value of ["", "false", "1", "yes", "0", "truee"]) assert.equal(skips(value), false);
  });

  it("hides the access code wherever it turns up", () => {
    loadConfig(good);
    registerSecret('a"b');
    assert.equal(redact("code=11223344!"), "code=[hidden]!");
    assert.equal(redact(JSON.stringify({ x: 'a"b' })), '{"x":"[hidden]"}');
  });
});

describe("the .env file", () => {
  /** Loads a real .env through a throwaway copy of env.ts, and shows the resulting settings. */
  const load = (envFile: string, given: NodeJS.ProcessEnv, show: string[]) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bambu-mcp-test-env-"));
    try {
      fs.mkdirSync(path.join(dir, "src"));
      fs.copyFileSync(path.join(repo, "src", "env.ts"), path.join(dir, "src", "env.ts"));
      fs.writeFileSync(path.join(dir, "package.json"), '{"type":"module"}');
      fs.writeFileSync(path.join(dir, ".env"), envFile);
      fs.symlinkSync(path.join(repo, "node_modules"), path.join(dir, "node_modules"));
      const env: NodeJS.ProcessEnv = { ...process.env, ...given };
      delete env.BAMBU_MCP_SKIP_DOTENV; // this copy must really load its own .env
      const result = spawnSync(
        process.execPath,
        [
          "--import",
          "tsx",
          "--input-type=module",
          "-e",
          `await import(${JSON.stringify(path.join(dir, "src", "env.ts"))}); process.stdout.write(${JSON.stringify(show)}.map((name) => process.env[name]).join())`,
        ],
        // Started from elsewhere, as a chat app does.
        { cwd: repo, env, encoding: "utf8" },
      );
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stderr, "");
      return result.stdout;
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  it("is read from the project folder, without printing anything", () => {
    const file = "BAMBU_HOST=from-file\nBAMBU_SERIAL=from-file\nOTHER_SETTING=from-file\n";
    const shown = ["BAMBU_HOST", "BAMBU_SERIAL", "OTHER_SETTING"];
    // Only this server's own settings are taken from the file.
    assert.equal(load(file, { BAMBU_SERIAL: "from-app" }, shown), "from-file,from-app,");
  });

  for (const prefix of ["DOTENV_", "DOTENV_CONFIG_"]) {
    it(`never beats the chat app's settings or prints, whatever ${prefix}* says`, () => {
      const switches = {
        [`${prefix}OVERRIDE`]: "true",
        [`${prefix}DEBUG`]: "true",
        [`${prefix}QUIET`]: "false",
        [`${prefix}PATH`]: "/nonexistent/.env",
      };
      const name = "BAMBU_INSECURE_SKIP_TLS_VERIFY";
      const shown = [name, "BAMBU_HOST"];
      const file = `${name}=true\nBAMBU_HOST=from-file\n`;
      assert.equal(load(file, { ...switches, [name]: "false" }, shown), "false,from-file");
      assert.equal(load(file, { ...switches, [name]: "" }, shown), ",from-file");
    });
  }
});
