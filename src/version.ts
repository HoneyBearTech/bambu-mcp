import fs from "node:fs";
import path from "node:path";
import { projectRoot } from "./env.js";

// The version in package.json, so the server reports what is really installed.
export const APP_VERSION: string = JSON.parse(
  fs.readFileSync(path.join(projectRoot, "package.json"), "utf8"),
).version;
