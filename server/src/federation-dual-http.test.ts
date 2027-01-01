// Opt in with the disposable Docker container's private IPv4. No production
// credentials, DNS override, bypassed TLS checks or mocked federation requests.
import { Database } from "bun:sqlite";
import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { isIPv4 } from "node:net";

const ip = process.env.FEDERATION_E2E_IP;
const child = `
import { bootServer } from "./src/server.ts";
import { writeFileSync } from "node:fs";
const server = bootServer({ hostname: "127.0.0.1", port: 0 });
writeFileSync(process.env.HOME + "/port", String(server.port));
`;

test.skipIf(!ip)("two real HTTPS hubs pair, deliver MCP and REST tasks and return both forms of reply", async () => {
  if (!ip || !isIPv4(ip) || !/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip)) throw Error("private test IPv4 required");
  const dir = mkdtempSync(join(tmpdir(),"federation-e2e-"));
  const cert = join(dir,"cert.pem"), key = join(dir,"key.pem");
  const children: ReturnType<typeof Bun.spawn>[] = [], proxies: ReturnType<typeof Bun.serve>[] = [];
  let directories = 0, fault = 0, followed = 0;
  async function start(alias: string) {
    const home = join(dir,alias);
    mkdirSync(home);
    let base = "";
    const proxy = Bun.serve({
      hostname:ip, port:0, tls:{cert:Bun.file(cert),key:Bun.file(key)},
      async fetch(req, server) {
        const path = new URL(req.url).pathname;
        if (path === "/api/federation/v1/directory") directories++;
        if (path === "/trap") followed++;
        if (alias === "target" && path === "/api/federation/v1/tasks" && fault) {
          if (fault === 302) return Response.redirect(new URL("/trap",req.url).href,302);
          if (fault === 504) await Bun.sleep(9500);
          return Response.json({ok:true},{status:fault});
        }
        if (!base || server.requestIP(req)?.address !== ip || !["/.well-known/anet-hub.json","/api/federation/handshake",
          "/api/federation/v1/tasks","/api/federation/v1/replies","/api/federation/v1/directory"].includes(path)) return new Response(null,{status:403});
        const headers = new Headers(req.headers);
        for (const h of ["host","connection","transfer-encoding","content-length"]) headers.delete(h);
        return fetch(base + path,{method:req.method,headers,body:req.method === "POST" ? await req.arrayBuffer() : undefined,redirect:"error"});
      },
    });
    proxies.push(proxy);
    const proc = Bun.spawn([process.execPath,"-e",child], {
      cwd: join(import.meta.dir,".."),stdout:"ignore",stderr:"ignore",
      env:{PATH:process.env.PATH,HOME:home,TMPDIR:home,NODE_ENV:"test",COMMHUB_DATA_DIR:home,
        COMMHUB_MCP_SERVER_POOL:"1",COMMHUB_DB:join(home,"hub.db"),DATABASE_URL:"",COMMHUB_UPLOADS_DIR:join(home,"uploads"),
        COMMHUB_FEDERATION_KEY:randomBytes(32).toString("hex"),COMMHUB_FEDERATION_MESSAGING:"1",
        COMMHUB_PUBLIC_URL:"https://" + ip + ":" + proxy.port,COMMHUB_FEDERATION_ALLOW_PRIVATE_CIDRS:ip+"/32",
        NODE_EXTRA_CA_CERTS:cert},
    });
    children.push(proc);
    for(let i=0; i<500 && !existsSync(join(home,"port")); i++) {
      if (proc.exitCode != null) throw Error("test Hub stopped");
      await Bun.sleep(50);
    }
    base = "http://127.0.0.1:" + readFileSync(join(home,"port"),"utf8");
    let user = "", node = "";
    async function api(path: string, data?: object, method = data ? "POST" : "GET", token = user) {
      const r = await fetch(base+path,{ method,headers:{"Content-Type":"application/json",...(token ? {Authorization:"Bearer "+token} : {})},
        body:data ? JSON.stringify(data) : undefined });
      if (!r.ok) throw Error(path + " HTTP " + r.status + " " + (await r.json() as any).error);
      return await r.json() as any;
    }
    const owner = await api("/api/auth/register",{ username:alias+"Owner",password:randomBytes(24).toString("hex") });
    user = owner.token;
    node = (await api("/api/auth/node-token",{network_id:owner.network_id,node_name:alias,node_id:"id_"+alias})).token;
    async function tool(name: string, args: object) {
      const r = await fetch(base+"/mcp",{method:"POST",headers:{
        Authorization:"Bearer "+node,"Content-Type":"application/json",Accept:"application/json, text/event-stream","MCP-Protocol-Version":"2025-03-26"},
        body:JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/call",params:{name,arguments:args}})});
      if (name==="send_task" || name==="send_reply" || name==="report_completion")
        expect(r.headers.get("content-type")).toContain("application/json");
      if (name==="get_inbox") expect(r.headers.get("content-type")).toContain("text/event-stream");
      const raw = await r.text();
      if (!raw.trim()) throw Error("empty "+name+" "+r.status);
      const res = JSON.parse(raw.split("\n").filter(line=>line.startsWith("data:")).at(-1)?.slice(5) ?? raw);
      if (!res.result?.content?.[0]?.text) throw Error("MCP "+name+" HTTP "+r.status);
      const result = JSON.parse(res.result.content[0].text);
      if (!result.ok) throw Error(name+" "+result.error);
      return result;
    }
    return { api, tool, net:owner.network_id, nodeGet:(path:string)=>api(path,undefined,"GET",node),
      asNode:(path:string)=>api(path,{},"POST",node), info:await api("/.well-known/anet-hub.json"),
      rest:(task:string)=>api("/api/task",{alias:"target@hub_b",task},"POST",node) };
  }
  try {
    execFileSync("openssl",["req","-x509","-newkey","rsa:2048","-nodes","-days","1","-subj","/CN=test",
      "-addext","subjectAltName=IP:"+ip,"-keyout",key,"-out",cert],{stdio:"ignore"});
    const a = await start("sender"), b = await start("target");
    const invite = await b.api("/api/federation/invites",{peer_name:"hub_a",peer_fingerprint:a.info.fingerprint});
    const peers = "/api/federation/peers/";
    await a.api(peers+"accept",{code:invite.code,peer_name:"hub_b",fingerprint:b.info.fingerprint});
    await a.api(peers+b.info.hub_id+"/routes",{direction:"outbound",allowed_senders:["sender"]},"PUT");
    await expect(a.rest("blocked")).rejects.toThrow("403");
    await b.api(peers+a.info.hub_id+"/routes",{direction:"inbound",exposed_aliases:["target"]},"PUT");
    const directory = "/api/federation/directory?network_id="+a.net;
    await expect(a.api(directory,undefined,"GET","")).rejects.toThrow("401");
    await expect(a.nodeGet(directory)).rejects.toThrow("403 user_token_required");
    await b.api("/api/auth/node-token",{network_id:b.net,node_name:"hidden",node_id:"id_hidden"});
    const view = await a.api(directory);
    expect(view).toEqual({ok:true,enabled:true,peers:[{peer_hub_id:b.info.hub_id,peer_name:"hub_b",status:"enabled",
      fetched_at:expect.any(String),error:null,nodes:[{alias:"target",qualified_alias:"target@hub_b",
        status:"offline"}]}]});
    expect(await a.api(directory)).toEqual(view);
    const reader = await a.api("/api/auth/register",{username:"reader",password:randomBytes(24).toString("hex")});
    const restricted = () => a.api(directory,undefined,"GET",reader.token);
    await expect(restricted()).rejects.toThrow("403");
    await a.api("/api/networks/"+a.net+"/members",{user_id:reader.user.user_id,agent_access:"granted"});
    expect(await restricted()).toEqual({ok:true,enabled:true,peers:[]});
    expect(directories).toBe(1);
    await b.api(peers+a.info.hub_id+"/routes",{direction:"inbound",exposed_aliases:[]},"PUT");
    expect((await a.api(directory+"&refresh=1")).peers[0].nodes).toEqual([]);
    expect(directories).toBe(2);
    await b.api(peers+a.info.hub_id+"/routes",{direction:"inbound",exposed_aliases:["target"]},"PUT");
    await expect(a.tool("send_task",{alias:"target@hub_b",task:"blocked",attachments:[{}]})).rejects.toThrow("federation_text_only");
    const marker = randomBytes(16).toString("hex");
    for (const mode of ["send_reply","report_completion"]) {
      const sent = mode==="send_reply" ? await a.tool("send_task",{alias:"target@hub_b",task:mode+marker}) : await a.rest(mode+marker);
      expect(sent.ok).toBe(true);
      const inbox = await b.tool("get_inbox",{alias:"target"});
      const item = inbox.messages.find((m:any)=>m.content.includes(mode));
      expect(item?.content).toContain("<untrusted-cross-hub-");
      expect(item?.meta).toMatchObject({origin_type:"federated",origin_hub_id:a.info.hub_id,origin_peer_name:"hub_a",origin_alias:"sender",remote_task_id:sent.task_id});
      await expect(b.tool("list_network_secrets",{})).rejects.toThrow("federation_restricted");
      for (const path of ["/api/providers","/api/secrets","/api/federation/invites","/api/nodes/id_target/rules"])
        await expect(b.asNode(path)).rejects.toThrow("403 federation_restricted");
      const answer = "done "+mode+marker;
      await b.tool(mode,mode==="send_reply" ? {in_reply_to:item.task_id,text:answer} : {alias:"target",task:item.task_id,result:answer});
      const back = await a.tool("get_inbox",{alias:"sender"});
      const reply = back.messages.find((m:any)=>m.content.includes(answer) && m.from_session==="target@hub_b" && m.meta.remote_task_id===sent.task_id);
      expect(reply?.content).toContain("<untrusted-cross-hub-");
      await expect(a.tool("list_network_secrets",{})).rejects.toThrow("federation_restricted");
      await a.tool("ack_inbox",{alias:"sender",message_id:reply.id});
    }
    for (const [code,expected] of [[500,"502 peer_rejected"],[302,"502 peer_rejected"],[200,"502 invalid_peer_ack"],
                                    [429,"429 peer_rejected"],[504,"504 peer_timeout"]] as const) {
      fault = code;
      await expect(a.rest("fault "+code)).rejects.toThrow(expected);
    }
    expect(followed).toBe(0);
    for (const status of ["suspended","revoked"]) {
      await a.api(peers+b.info.hub_id,{status},"PATCH");
      expect((await a.api(directory)).peers).toEqual([]);
    }
    for (const [alias,ops] of [["sender",["send_task","receive_reply"]],["target",["receive_task","send_reply"]]] as const) {
      const store = new Database(join(dir,alias,"hub.db"),{readonly:true});
      try {
        const rows = store.query("SELECT action,detail FROM audit_log WHERE target_type='federation'").all() as {action:string;detail:string}[];
        for (const op of ops) {
          const ok = rows.filter(r=>r.action==="federation."+op && JSON.parse(r.detail).result==="ok");
          expect(ok.length).toBe(2);
          expect(ok.every(r=>JSON.parse(r.detail).task_id && JSON.parse(r.detail).peer_id)).toBe(true);
        }
        if (alias==="sender") expect(rows.some(r=>r.action==="federation.send_task" && JSON.parse(r.detail).result==="failed")).toBe(true);
        expect(rows.some(r=>r.detail.includes(marker) || r.detail.includes(invite.code))).toBe(false);
      } finally { store.close(); }
    }
  } finally {
    for (const proxy of proxies) proxy.stop(true);
    for (const proc of children) { proc.kill(); await proc.exited; }
    rmSync(dir,{recursive:true,force:true});
  }
}, 90000);
