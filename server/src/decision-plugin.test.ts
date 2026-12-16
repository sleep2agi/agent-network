import "./require-explicit-test-db";
import { beforeAll, afterAll, test, expect } from "bun:test";
import { db } from "./db.js";
import { register, createNetworkTokenForNode } from "./auth.js";
import { handleDecisions, decisionHandshake, decisionPluginPath } from "./decision-plugin/index.js";
import { saveInstance, readInstance } from "./decision-plugin/config.js";
import { decide, parseAdvice, type Input } from "./decision-plugin/engines.js";
import { bootServer } from "./server.js";

let server: ReturnType<typeof bootServer>, owner: string, member: string, node: string, outsider: string, net: string, uid: string;
const sentinel = "fixture-do-not-echo-6344";
async function call(method: string, body?: any, token = owner) {
  const res = await fetch("http://127.0.0.1:" + server.port + decisionPluginPath + "?network_id=" + net, {
    method, headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  expect(text).not.toContain(sentinel);
  return { status: res.status, ...JSON.parse(text) };
}

beforeAll(() => {
  process.env.ANET_HUB_SECRET_VAULT_KEY = "34".repeat(32);
  const a = register("owner_decision", "Demo-Pass-6344!"), b = register("member_decision", "Demo-Pass-6344!"), c = register("other_decision", "Demo-Pass-6344!");
  owner = a.token!; member = b.token!; outsider = c.token!; net = a.network_id!; uid = a.user!.user_id;
  db.run("INSERT INTO network_members(network_id,user_id,role) VALUES(?1,?2,'member')", [net,b.user!.user_id]);
  node = createNetworkTokenForNode(uid,net,"test-agent","decision-node").token!;
  for (const [id, tag] of [["a","Android"],["b","Server"],["c","Design"]]) {
    db.run("INSERT INTO nodes(node_id,alias,node_name,network_id,tags) VALUES(?1,?2,?2,?3,?4)",[id,"private-"+id,net,JSON.stringify([tag])]);
  }
  db.run("INSERT INTO chat_groups(group_id,network_id,name) VALUES('decision-group',?1,'Team')", [net]);
  db.run("INSERT INTO chat_group_members(group_id,network_id,user_id) VALUES('decision-group',?1,?2)", [net,uid]);
  for (const [id,status] of [["skill_test","published"],["skill_pending","pending"]]) {
    db.run("INSERT INTO skillhub_skills(skill_id,network_id,slug,name,description,content,content_hash,version,status,source_type,source_alias,created_at,updated_at) VALUES(?1,?2,?1,'Android','Debug','Never send this skill document',?1,'1.0.0',?3,'node','test',datetime('now'),datetime('now'))",[id,net,status]);
  }
  server = bootServer({ port: 0, hostname: "127.0.0.1" });
});
afterAll(() => server?.stop(true));

test("HTTP install is inert, network admin controls separate switches, off rejects even fresh callers, uninstall erases dedicated secrets", async () => {
  expect(decisionHandshake(net,uid)).toEqual({ decision_access:"admin", decision_revision:null });
  expect(decisionHandshake(net,"not-in-this-network")).toEqual({});
  const install = { action: "install", revision: null };
  expect((await call("PUT",install,member)).status).toBe(403);
  expect((await call("PUT",install,node)).status).toBe(403);
  expect((await call("GET",undefined,outsider)).status).toBeGreaterThanOrEqual(400);
  const installed = await call("PUT",install);
  expect(installed.settings).toMatchObject({ installed:true,enabled:false,features:{ group:false,skill:false,review:false,assignment:false } });
  expect((await call("PUT",install)).status).toBe(409);
  const toggle = (revision: string, enabled: boolean, scene?: string) => call("PUT",{ action:"toggle",revision,enabled,scene });
  const skill = await toggle(installed.settings.revision,true,"skill");
  expect(skill.active).toBeNull();
  const live = await toggle(skill.settings.revision,true);
  const revision = live.active.revision;
  expect(decisionHandshake(net,uid)).toEqual({ decision_access:"admin",decision_revision:revision,decisions:live.active });
  const viewer = register("viewer_decision", "Demo-Pass-6344!");
  db.run("INSERT INTO network_members(network_id,user_id,role) VALUES(?1,?2,'viewer')", [net,viewer.user!.user_id]);
  expect(decisionHandshake(net,viewer.user!.user_id)).toEqual({});
  expect((await call("GET",undefined,viewer.token!)).status).toBe(403);
  const q = { scene:"skill", text:"Android", revision };
  expect((await call("GET",undefined,member)).settings).toBeUndefined();
  expect((await call("POST",q,member)).candidate.id).toBe("skill_test");
  expect((await call("POST",{ ...q,scene:"review" })).status).toBe(409);
  expect((await call("POST",{ ...q,text:"password=secret" })).status).toBe(400);
  const stop = await toggle(revision,false);
  expect(stop.active).toBeNull();
  expect((await call("POST",q)).status).toBe(409);
  const saved = await call("PUT",{ action:"configure",revision:stop.settings.revision,engine:"jev",credential:sentinel });
  expect(saved.settings.configured.jev).toBe(true);
  expect(JSON.stringify(readInstance(net))).not.toContain(sentinel);
  const resumed = await toggle(saved.settings.revision,true);
  expect(resumed.active.features.skill).toBe(true);
  expect((await call("POST",{...q, revision:resumed.active.revision})).error).toBe("confirm_provider");
  const removed = await call("PUT",{ action:"uninstall",revision:resumed.active.revision });
  expect(removed.settings.installed).toBe(false);
  expect(readInstance(net).credentials).toEqual({});
  expect(decisionHandshake(net,uid)).toEqual({ decision_access:"admin", decision_revision:null });
});

test("group membership, local matching and independent review; disabling while a vendor is working discards its result", async () => {
  const update = (action:string,extra = {}) => saveInstance(net,{ action,revision:readInstance(net).revision,...extra });
  update("install");
  for (const scene of ["assignment","review","group"]) update("toggle",{scene,enabled:true});
  update("toggle",{enabled:true});
  const ask = async (scene:string, extra = {}, send?: typeof fetch) => {
    const req = new Request("http://localhost/",{method:"POST",body:JSON.stringify({revision:readInstance(net).revision,scene,text:"Android",...extra})});
    const res = await handleDecisions(req,{networkId:net,userId:uid,tokenId:null},{online:() => true,send});
    return await res.json() as any;
  };
  expect((await ask("group",{group_id:"wrong"})).error).toBe("permission_denied");
  expect((await ask("group",{group_id:"decision-group"})).candidate.id).toBe("a");
  expect((await ask("assignment")).candidate.id).toBe("a");
  db.run("UPDATE nodes SET inbox_allowlist=?1 WHERE node_id='a'", [JSON.stringify(["!strict","user:nobody"])]);
  expect((await ask("assignment")).candidate).toBeNull();
  db.run("UPDATE nodes SET inbox_allowlist=NULL WHERE node_id='a'");
  const review = await ask("review",{evidence:"Server only", exclude:"private-a"});
  expect(review.verdict).toBe("missing");
  expect(review.candidate).toBeNull();
  update("configure",{engine:"jev",credential:sentinel});
  const changed = await ask("assignment",{confirm_engine:"jev"},(async (_url,init) => {
    expect(String(init?.body)).not.toContain("private-");
    update("toggle",{enabled:false});
    return Response.json({answers:{fit:{noul:0.99},best:{choice:"c0",probabilities:{c0:0.8,c1:0.1,c2:0.1}}}});
  }) as typeof fetch);
  expect(changed.error).toBe("plugin_changed");
  update("uninstall");
});

test("Jev and Gemini use separate typed endpoints; uncertain and invented choices cannot select a target", async () => {
  const input: Input = { scene:"review", text:"Check docs", evidence:"Guide", options:["doc","app"].map(detail=>({ detail,label:"private",id:"hidden" })) };
  const answers = {meets:{noul:0.5},fit:{noul:0.95},best:{choice:"c0",probabilities:{c0:0.9,c1:0.1}}};
  for (const engine of ["jev","gemini"] as const) {
    let url = "", sent = "";
    const result = await decide({engine,project:"demo-6344",credential:sentinel},input,new AbortController().signal,(async (u,init) => {
      url=String(u); sent=String(init?.body);
      return Response.json({ answers });
    }) as typeof fetch);
    expect(url).toBe(engine==="jev"?"https://api.typesafe.ai/v1/systemone":"https://aiplatform.googleapis.com/v1beta1/projects/demo-6344/locations/global/decisions");
    expect(JSON.parse(sent)[engine==="jev"?"state":"input"]).toContain("Guide");
    expect(sent).not.toContain("hidden"); expect(sent).not.toContain("private");
    expect(result).toEqual({pick:0,verdict:"unclear"});
  }
  expect(parseAdvice(input,{...answers,fit:{noul:0.2}}).pick).toBeUndefined();
  expect(()=>parseAdvice(input,{...answers,best:{...answers.best,choice:"invented"}})).toThrow();
});

test("switching off interrupts both transports and returns a revision conflict even if the provider rejects on abort", async () => {
  for (const engine of ["jev","gemini"] as const) {
    const update = (action:string,extra = {}) => saveInstance(net,{ action,revision:readInstance(net).revision,...extra });
    update("install");
    try {
      update("configure",{ engine, credential:sentinel, project:"demo-6344" });
      update("toggle",{ scene:"assignment",enabled:true });
      const { revision } = update("toggle",{ enabled:true });
      const body = { scene:"assignment", text:"Android", revision, confirm_engine:engine };
      let started!: () => void;
      const ready = new Promise<void>(resolve => { started=resolve; });
      let calls = 0, stopped = 0;
      const send = (async (_url,init) => {
        calls++;
        return new Promise<Response>((_,reject) => {
          init?.signal?.addEventListener("abort", () => { stopped++; reject(Error("transport aborted")); }, { once:true });
          started();
        });
      }) as typeof fetch;
      const ask = () => handleDecisions(new Request("http://localhost/",{ method:"POST",body:JSON.stringify(body) }),
        { networkId:net,userId:uid,tokenId:null }, { online:()=>true, send });
      const pending = ask();
      await Promise.race([ready, pending.then(() => { throw Error("expected an active provider"); })]);
      expect((await call("PUT",{ action:"toggle",revision,enabled:false })).active).toBeNull();
      const result = await pending;
      expect(stopped).toBe(1);
      expect(result.status).toBe(409);
      expect(await result.json()).toEqual({ ok:false, network_id:net, error:"plugin_changed" });
      expect((await ask()).status).toBe(409);
      expect(calls).toBe(1);
    } finally { update("uninstall"); }
  }
});
