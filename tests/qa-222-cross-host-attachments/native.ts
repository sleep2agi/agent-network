// Run the same receiver on a native filesystem against a disposable, loopback-only Hub.
// The Docker case separately enforces that no filesystems are shared by the two roles.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "qa222 native "));
const home = join(root, "server");
const receiver = join(root, "机组 receiver");
for (const dir of [home, receiver]) mkdirSync(dir, { mode: 0o700 });
delete process.env.DATABASE_URL;
delete process.env.COMMHUB_TEST_PG_URL;
Object.assign(process.env, {
  NODE_ENV: "test", HOME: home, USERPROFILE: home,
  COMMHUB_DB: join(home, "hub.db"), COMMHUB_UPLOADS_DIR: join(home, "uploads"),
});

let exit = 1;
try {
  const { bootServer } = await import("../../server/src/server.js");
  const { db } = await import("../../server/src/db.js");
  const hub = bootServer({ port: 0, hostname: "127.0.0.1" });
  try {
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "isolated.ts")], {
      cwd: receiver, stdout: "inherit", stderr: "inherit",
      env: { ...process.env, HOME: receiver, USERPROFILE: receiver, QA222_LOCAL_PORT: String(hub.port) },
    });
    const timer = setTimeout(() => child.kill(), 45_000);
    try { exit = await child.exited; } finally { clearTimeout(timer); }
  } finally {
    hub.stop(true);
    db.close();
  }
} finally {
  rmSync(root, { force: true, recursive: true, maxRetries: 3 });
}
// Hub patrols are process-scoped.
process.exit(exit);
