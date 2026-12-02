import { readWindowsAcl, parseWindowsAclProbe } from "../../agent-node/src/shared/private-file.js";
import assert from "node:assert/strict";

assert(process.release.name === "node" && !("bun" in process.versions) && process.platform === "win32");

const start = performance.now();
const probe = readWindowsAcl(process.argv[2]!);
const parsed = "raw" in probe ? parseWindowsAclProbe(probe.raw) : probe;
const code = "snapshot" in parsed ? parsed.snapshot.driveFormat.trim() ? "OK" : "DRIVE_EMPTY" : parsed.diagnostic ?? "OTHER";
console.log(JSON.stringify({ runtime: "NODE", ms: Math.round(performance.now() - start), code, bytes: "raw" in probe ? Buffer.byteLength(probe.raw) : 0 }));
