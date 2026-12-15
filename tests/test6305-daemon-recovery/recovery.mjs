// Run only in the disposable Docker image. No credentials or real runtime.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { watch } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { promisify } from "node:util";

const home = process.env.HOME;
assert.ok(home.startsWith("/tmp/") && process.env.ANET_TMUX_SOCKET === home + "/private.sock");
assert.ok(!process.env.TMUX && !process.env.TMUX_PANE && existsSync("/.dockerenv"));
const cwd = join(home, "host"), cli = join(home, "cli.mjs");
const { recoverOnConnect } = await import(join(home, "connect.mjs"));
const { writeOpencodeRuntimeBinding } = await import(join(home, "binding.mjs"));
const nodes = [], sessions = {}, entries = [];
let authStatus = 401, count = 0, beforeRead, scope = "network", reachability, foreignAuth = false;
const server = createServer((req,res) => {
  const u = new URL(req.url, "http://localhost");
  if (u.pathname === "/api/info") {
    foreignAuth ||= !!req.headers.authorization;
    res.writeHead(authStatus); return res.end();
  }
  if (u.searchParams.get("network_id") !== "net" || req.headers.authorization !== "Bearer ntok_fixture_daemon") {
    res.writeHead(403); return res.end();
  }
  if (u.pathname === "/api/nodes") return res.end(JSON.stringify({ok:true, nodes}));
  if (u.pathname === "/api/status") {
    const n = nodes.find(n => n.node_id === u.searchParams.get("node_id"));
    return res.end(JSON.stringify({ok:true,sessions:[{...n,status:"idle",process_in_flight_count:n.alias === "busy" ? 1 : 0}]}));
  }
  if (u.pathname === "/api/stats/sse") {
    count++;
    beforeRead?.();
    return res.end(JSON.stringify(reachability ?? {ok:true, scope, network_id:"net", sessions, total:Object.values(sessions).reduce((a,b)=>a+b,0)}));
  }
  res.writeHead(404); res.end();
});
await new Promise(r => server.listen(0,"127.0.0.1",r));
after(() => server.close());
const hub = "http://127.0.0.1:" + server.address().port;
const put = (file,obj) => writeFileSync(file,JSON.stringify(obj),{mode:0o600});
function add(alias, workdir, extra = {}) {
  const dir = join(home,workdir,".anet/nodes",alias);
  mkdirSync(dir,{recursive:true});
  const node_id = "n_" + nodes.length, role = alias==="daemon" ? "host_supervisor" : undefined;
  const profile = {node_name:alias, node_id, token:"ntok_fixture_"+alias, network_id:"net", hub, role,
    runtime:"antigravity-acp", flags:{}, env:{}, channels:[], ...extra};
  const config_path = join(dir,"config.json");
  put(config_path,profile);
  put(join(dir,".lifecycle-owner.json"),{schema:1,generation:"old",state:"starting",wrapperPid:99999999,
    processes:[{pid:99999999,role:"wrapper",birth:"old"}]});
  nodes.push({alias,node_id,role,config_path,network_id:"net",hostname:"fixture",lifecycle_state:"active",
    lifecycle_controllable:false,restart_readiness:{path:"manual"},runtime:extra.opencodeMode ? "opencode-sdk" : "antigravity-sdk",
    opencode_mode:extra.opencodeMode,opencode_generation:extra.opencodeGeneration});
  if (!role) entries.push({alias,node_id,workdir});
  return dir;
}
const dir = add("daemon","host");
const list = join(dir,"recovery.json");
function save(rows=entries) { put(list,{version:1,daemon_node_id:"n_0",nodes:rows}); }
const first = add("任务鸽","team one");
add("online","team two"); sessions["net:online"] = 1;
const lost = add("lost","team two"); writeFileSync(join(lost,".pid"),String(process.pid));
const stopped = add("manual","team two"); put(join(stopped,".lifecycle-owner.json"),{schema:1,state:"stopped"});
const refused = add("hubstop","team two"); put(join(refused,".hub-stopped"),{node_id:"n_5",stopped:true});
const pw = join(home,"only-local"); writeFileSync(pw,"fixture-only",{mode:0o600});
const oc = {runtime:"opencode-cli",opencodeGeneration:"v2",opencodeMode:"copresence",session:"ses_abc",flags:{opencodeUnsafeTools:true},
  opencodeSharedServerUrl:hub,opencodeSharedServerPasswordFile:pw};
writeOpencodeRuntimeBinding(add("shared","team three",oc),home);
writeOpencodeRuntimeBinding(add("down","team three",{...oc,opencodeSharedServerUrl:"http://127.0.0.1:1"}),home);
writeOpencodeRuntimeBinding(add("newsession","team three",{...oc,session:undefined}),home);
add("unbound","team three",oc);
writeOpencodeRuntimeBinding(add("noapproval","team three",{...oc,flags:{}}),home);
add("busy","team four");
const race = add("race","team four");
add("moved","team four"); nodes.at(-1).hostname = "other-machine";
add("managed","team four"); nodes.at(-1).lifecycle_daemon_node_id = "n_0";
save();
const run = promisify(execFile);
async function inspect(...args) {
  const {stdout,stderr,code=0} = await run(process.execPath,[cli,"daemon","recover","daemon",...args],
    {cwd,env:{...process.env,HUB_TEST_PRIVATE:"do-not-inherit"},timeout:6000}).catch(e=>e);
  assert.doesNotMatch(stdout + stderr,/ntok_|fixture-only|do-not-inherit/);
  return {code,out:stdout+stderr};
}
test("default is read-only, distinguishes receivers, live processes, stops, dependency and identity",async()=>{
  const {code,out} = await inspect();
  assert.equal(code,1,out);
  for (const [alias,state] of Object.entries({"任务鸽":"missing",online:"connected",lost:"connection_missing",manual:"stopped",
    hubstop:"stopped",shared:"missing",down:"dependency",newsession:"dependency",busy:"busy",moved:"mismatch",managed:"mismatch",
    unbound:"binding",noapproval:"policy"})) {
    assert.ok(out.includes(alias+"  ["+state+"]"),out);
  }
  assert.ok(!foreignAuth && !existsSync(join(first,".pid")));
});
test("rejects ambiguous, injected, escaping and linked projects",async()=>{
  for (const rows of [[...entries,entries[0]],[{...entries[0],workdir:"../tmp"}],[{...entries[0],command:"invalid"}]]) {
    save(rows); const prior = count; assert.equal((await inspect("--apply")).code,1); assert.equal(count,prior);
  }
  symlinkSync(join(home,"team one"),join(home,"linked"));
  save([{...entries[0],workdir:"linked"}]);
  assert.match((await inspect()).out,/\[unknown\]/);
  save();
  assert.equal((await inspect("--apply","--unknown")).code,2);
});
test("old, mis-scoped and partial Hub evidence never authorizes launch",async()=>{
  scope = "global";
  assert.match((await inspect("--apply","--only","任务鸽")).out,/Hub/);
  scope = "network";
  reachability = {ok:true,scope,network_id:"net",sessions:{},total:2};
  assert.match((await inspect("--apply","--only","任务鸽")).out,/Hub/);
  reachability = undefined;
});
test("an open V2 endpoint cannot substitute for the required authentication challenge",async()=>{
  authStatus = 200;
  assert.match((await inspect("--only","shared")).out,/\[dependency\]/);
  authStatus = 401;
});
test("V2 requires a verified private runtime base and never changes a missing binding or grant",async()=>{
  const prior = process.env.ANET_OPENCODE_SAFE_BASE;
  assert.ok(prior);
  try {
    process.env.ANET_OPENCODE_SAFE_BASE = join(home,"nonexistent");
    assert.match((await inspect("--apply","--only","shared")).out,/\[runtime_base\]/);
    assert.ok(!existsSync(process.env.ANET_OPENCODE_SAFE_BASE));
  } finally { process.env.ANET_OPENCODE_SAFE_BASE = prior; }
  for (const [alias,state] of [["unbound","binding"],["noapproval","policy"]]) {
    const path = join(home,"team three",".anet/nodes",alias,"config.json");
    const profile = readFileSync(path,"utf8");
    assert.ok((await inspect("--apply","--only",alias)).out.includes("["+state+"]"));
    assert.equal(readFileSync(path,"utf8"),profile);
    assert.ok((await inspect("--only",alias)).out.includes("["+state+"]"));
  }
});
test("rechecks receiver and local stop after the first snapshot",async()=>{
  writeFileSync(join(home,"bin/agent-node"),'#!/bin/sh\n[ -z "$HUB_TEST_PRIVATE" ] || exit 1\necho started >>started\nexec cat\n',{mode:0o700});
  const n = count;
  beforeRead = () => { if (count === n+2) sessions["net:race"] = 1; };
  assert.match((await inspect("--apply","--only","race")).out,/\[connected\]/);
  delete sessions["net:race"];
  beforeRead = () => { if (count === n+4) put(join(race,".lifecycle-owner.json"),{schema:1,state:"stopping"}); };
  assert.match((await inspect("--apply","--only","race")).out,/\[stopped\]/);
  beforeRead = undefined;
});
test("real tmux starts one bridge in the intended directory, with no parent secrets",async()=>{
  const marker = join(home,"team one","started");
  const attempts = await Promise.all([inspect("--apply","--only","任务鸽"),inspect("--apply","--only","任务鸽")]);
  assert.equal(attempts.filter(a=>a.out.includes("[pending]")).length,1,JSON.stringify(attempts));
  if (!existsSync(marker)) {
    const changes = watch(join(home,"team one"),{signal:AbortSignal.timeout(5000)});
    for await (const change of changes) if (change.filename==="started") break;
  }
  const b = await inspect("--apply","--only","任务鸽");
  assert.match(b.out,/\[connection_missing\]/);
  assert.equal(readFileSync(marker,"utf8"),"started\n");
  sessions["net:任务鸽"] = 1;
  assert.equal((await inspect("--only","任务鸽")).code,0);
});

test("daemon connect is local opt-in only, single-flight and bound to the actual connection",async()=>{
  const bin = join(home,"bin/anet"), lines = [], warnings = [];
  writeFileSync(bin,'#!/bin/sh\nexec node "$HOME/cli.mjs" "$@"\n',{mode:0o700});
  const ctx = {
    workDir:cwd, nodeDir:dir, alias:"daemon", networkId:"net", daemonId:"n_0", hub,
    anetBin:()=>bin, minimalEnv:()=>({HOME:home,PATH:process.env.PATH}),
    log:line=>lines.push(line), warn:line=>warnings.push(line),
  };
  const prior = count;
  await recoverOnConnect(ctx);
  assert.equal(count,prior);
  const enabled = {version:1,daemon_node_id:"n_0",on_connect:true,nodes:[entries[1]]};
  put(list,enabled);
  await recoverOnConnect({...ctx,networkId:"different"});
  assert.equal(count,prior);
  assert.equal(warnings.length,1);
  await Promise.all([recoverOnConnect(ctx),recoverOnConnect(ctx)]);
  assert.equal(count,prior+1);
  assert.equal(lines[0],"[daemon-recover] online=connected");
  await recoverOnConnect({...ctx,anetBin:()=>{ throw Object.assign(Error("fixture-only"),{code:"ENOENT"}); }});
  assert.equal(warnings.length,2);
  assert.doesNotMatch(JSON.stringify({lines,warnings}),/ntok_|fixture-only|do-not-inherit/);
  save();
});
test("a reconnect during failed discovery is not lost, extra signals coalesce",async()=>{
  const prior = count, lines = [];
  put(list,{version:1,daemon_node_id:"n_0",on_connect:true,nodes:[entries[1]]});
  const ctx = {
    workDir:cwd, nodeDir:dir, alias:"daemon", networkId:"net", daemonId:"n_0", hub,
    anetBin:()=>join(home,"bin/anet"), minimalEnv:()=>({HOME:home,PATH:process.env.PATH}),
    log:line=>lines.push(line), warn:()=>{},
  };
  beforeRead = () => {
    if (count === prior+1) {
      scope = "unknown";
      void recoverOnConnect(ctx);
      void recoverOnConnect(ctx);
    } else scope = "network";
  };
  try { await recoverOnConnect(ctx); } finally { beforeRead = undefined; scope = "network"; }
  assert.deepEqual(lines,["[daemon-recover] online=connected"]);
  assert.equal(count,prior+2);
  save();
});
test("an active daemon identity change cancels manual apply",async()=>{
  const path = join(dir,"config.json"), original = JSON.parse(readFileSync(path,"utf8"));
  const prior = count;
  beforeRead = () => { if (count === prior+2) put(path,{...original, network_id:"different"}); };
  try {
    assert.match((await inspect("--apply","--only","shared")).out,/\[changed\]/);
    assert.equal(count,prior+2);
  } finally { beforeRead = undefined; put(path,original); }
});
test("revoking the local opt-in during the recheck cancels launch",async()=>{
  add("revoke","team five");
  const row = entries.at(-1);
  put(list,{version:1,daemon_node_id:"n_0",on_connect:true,nodes:[row]});
  const prior = count, lines=[];
  beforeRead = () => { if (count === prior+2) save([row]); };
  await recoverOnConnect({
    workDir:cwd, nodeDir:dir, alias:"daemon", networkId:"net", daemonId:"n_0", hub,
    anetBin:()=>join(home,"bin/anet"), minimalEnv:()=>({HOME:home,PATH:process.env.PATH}),
    log:line=>lines.push(line), warn:line=>lines.push(line),
  });
  beforeRead = undefined;
  assert.equal(count,prior+2);
  assert.match(lines.join("\n"),/revoke=(unknown|changed)/);
  assert.ok(!existsSync(join(home,"team five","started")));
});
