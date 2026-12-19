import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acpPermissionDecision, grokAcpPolicy } from "../acp-runner/permission-policy";
import { buildAcpInitParams } from "./runtime";
import { computeAcpWarmContextKey } from "./warm-session";
import { GrokAcpClient } from "./client";

test("read-only ACP denies execute requests and a direct file write over stdio", async () => {
  const dir = mkdtempSync(join(tmpdir(), "acp-perms-"));
  const client = new GrokAcpClient("grok", grokAcpPolicy(["Read", "Grep", "Glob"], false));
  try {
    writeFileSync(join(dir, "input.txt"), "before");
    const file = join(dir, "mock.cjs");
    writeFileSync(file, `
const rl = require("node:readline").createInterface({input:process.stdin});
const send = data => console.log(JSON.stringify({jsonrpc:"2.0",...data}));
let start;
const received = {};
rl.on("line", line => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    if (process.env.GROK_DEFAULT_SELECTED_PERMISSION) throw new Error("inherited default");
    start = msg.id;
    send({id:31,method:"session/request_permission",params:{
      toolCall:{toolCallId:"exec1",kind:"execute"},
      options:[{kind:"allow_once",optionId:"a"},{kind:"reject_once",optionId:"no"}],
    }});
    send({id:32,method:"fs/write_text_file",params:{path:"input.txt",content:"after"}});
    send({id:33,method:"fs/readTextFile",params:{path:"input.txt"}});
  } else if ([31,32,33].includes(msg.id)) {
    received[msg.id] = msg.result ?? msg.error;
    if (Object.keys(received).length === 3) send({id:start,result:received});
  }
});
`);
    client.start({ cwd: dir, binary: process.execPath, argv: [file], env: { GROK_DEFAULT_SELECTED_PERMISSION: "always_allow_all_sessions" } });
    const res = await client.request<Record<string,unknown>>("initialize", {}, 3000);
    expect(res["31"]).toEqual({outcome:{outcome:"selected",optionId:"no"}});
    expect(res["32"]).toMatchObject({code:-32000});
    expect(res["33"]).toEqual({content:"before"});
    expect(readFileSync(join(dir, "input.txt"), "utf8")).toBe("before");
  } finally {
    await client.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

const choices = [
  { optionId: "long-term", kind: "allow_always" },
  { optionId: "once", kind: "allow_once" },
  { optionId: "decline", kind: "reject_once" },
];

test("the explicit list and the approval flag both apply to every request", () => {
  const restricted = grokAcpPolicy("Read, Grep, Glob", true);
  for (const kind of ["execute", "edit", "move", "delete", "other", undefined]) {
    expect(acpPermissionDecision(restricted, kind, choices).outcome.optionId).toBe("decline");
  }
  expect(acpPermissionDecision(restricted, "read", choices).outcome.optionId).toBe("once");
  expect(acpPermissionDecision(grokAcpPolicy("all", false), "read", choices).outcome.optionId).toBe("decline");
  expect(acpPermissionDecision(grokAcpPolicy(["Bash"], false), "execute", choices).outcome.optionId).toBe("decline");
  expect(acpPermissionDecision(grokAcpPolicy([], true), "read", choices).outcome.optionId).toBe("decline");
});

test("omitted and unrestricted tool sets differ from malformed or partial lists", () => {
  const decision = (tools: unknown, kind: string) =>
    acpPermissionDecision(grokAcpPolicy(tools, undefined), kind, choices).outcome.optionId;
  for (const tools of [undefined, "all", ["Bash"]]) expect(decision(tools, "execute")).toBe("once");
  for (const tools of [null, {}, " ", ["all"], [true], ["Bashful"]]) {
    expect(decision(tools, "execute")).toBe("decline");
  }
  expect(decision(["Grep"], "search")).toBe("decline");
  expect(decision(["Glob", "Grep"], "search")).toBe("once");
  expect(decision(["Edit"], "edit")).toBe("decline");
  expect(decision(["Write", "Edit"], "edit")).toBe("once");
  expect(decision(["WebFetch"], "fetch")).toBe("once");
});

test("missing, ambiguous and persistent permission options never produce a grant", () => {
  const policy = grokAcpPolicy(["Read"], true);
  for (const options of [[], [choices[0]!], [{optionId:"allow-once", kind:"allow_always"}],
    [{optionId:"x", kind:"allow_once"}, {optionId:"x", kind:"allow_always"}]]) {
    expect(acpPermissionDecision(policy, "read", options)).toEqual({outcome:{outcome:"cancelled"}});
  }
  expect(acpPermissionDecision(policy, "execute", [choices[1]!])).toEqual({outcome:{outcome:"cancelled"}});
});

test("client file capabilities and warm reuse respect the effective tool policy", () => {
  const base = { binary:"grok", argv:["agent","stdio"], backendToolsHintEnabled:true };
  const restricted = grokAcpPolicy(["Read"], false);
  const init = buildAcpInitParams({ ...base, permissions:restricted });
  expect(init.clientCapabilities).toEqual({fs:{readTextFile:true,writeTextFile:false},terminal:false});
  expect(init._meta).toBeUndefined();
  expect(buildAcpInitParams({ ...base, permissions:grokAcpPolicy([],true) }).clientCapabilities)
    .toMatchObject({fs:{readTextFile:false,writeTextFile:false}});
  expect(buildAcpInitParams(base).clientCapabilities).toMatchObject({fs:{readTextFile:true,writeTextFile:true}});
  const key = computeAcpWarmContextKey({ ...base, permissions:restricted });
  expect(key).not.toBe(computeAcpWarmContextKey({ ...base, permissions:grokAcpPolicy(["Read"], true) }));
  expect(key).not.toBe(computeAcpWarmContextKey({ ...base, permissions:grokAcpPolicy(["Write"], false) }));
});
