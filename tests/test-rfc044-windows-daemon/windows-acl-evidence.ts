import { readWindowsAcl, parseWindowsAclProbe } from "../../agent-node/src/shared/private-file.js";

const start = performance.now();
const probe = readWindowsAcl(process.argv[2]!);
const parsed = "raw" in probe ? parseWindowsAclProbe(probe.raw) : probe;
const code = "snapshot" in parsed ? parsed.snapshot.driveFormat.trim() ? "OK" : "DRIVE_EMPTY" : parsed.diagnostic ?? "OTHER";
console.log(JSON.stringify({ ms: Math.round(performance.now() - start), code, bytes: "raw" in probe ? Buffer.byteLength(probe.raw) : 0 }));
