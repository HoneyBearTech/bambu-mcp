import "../setup.js";
import { runServer } from "../../src/server.js";

// The real server, pointed at the fake printer's port and certificate authority.
await runServer({ port: Number(process.env.BAMBU_TEST_PORT), ca: [process.env.BAMBU_TEST_CA!] });
