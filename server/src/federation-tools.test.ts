import "./require-explicit-test-db";
import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { createNetworkTokenForNode, register } from "./auth";
import { db } from "./db";
import { externalWork } from "./federation-security";
import { createServer } from "./server";

test("external work denies every registered tool except the explicit federation allowlist", async () => {
  const owner = register("fed_tools", randomUUID());
  const net = owner.network_id!, user = owner.user!.user_id;
  const alias = "recipient", node = "fed-tools-node";
  const token = createNetworkTokenForNode(user, net, alias, node).token_id!;
  const id = "fed_in_" + "a".repeat(64);
  db.run(`INSERT INTO tasks(task_id,network_id,to_node_id,to_name,content,status)
    VALUES (?1,?2,?3,?4,'external','delivered')`, [id,net,node,alias]);
  const opts = {enforceNetworkId:net,enforceUserId:user,callerAlias:alias,callerTokenId:token,
    callerTokenIsNetwork:true,includeProtocolTools:true,callerIdentityRejected:false,enableJsonResponse:true};
  const server = createServer(opts);
  // Exercise the shared handlers without the network-token registration wrapper.
  const direct = createServer({...opts,callerTokenIsNetwork:false});
  const previous = process.env.COMMHUB_FEDERATION_MESSAGING;
  try {
    process.env.COMMHUB_FEDERATION_MESSAGING = "1";
    expect(externalWork(db,token)).toBe(true);
    // tools/list is audience-filtered. Invoke actual registered callbacks so
    // validation errors or a hidden tool cannot masquerade as a denial.
    const registry = (server as any)._registeredTools;
    const names = Object.keys(registry);
    console.log("registered MCP tools", names.length);
    const invoke = async (reg: typeof registry, name: string, args: object) => {
      const result = await reg[name].handler(args,{});
      return JSON.parse(result.content[0].text);
    };
    const allow = ["get_inbox","ack_inbox","report_status","report_completion","send_reply","send_peer_reply","send_task"];
    expect(names.length).toBeGreaterThan(80);
    for (const name of allow) expect(names).toContain(name);
    const violations: string[] = [];
    for (const name of names) {
      if (allow.includes(name)) continue;
      const r = await invoke(registry,name,{});
      if (r.ok !== false || r.error !== "federation_restricted") violations.push(name);
    }
    expect(violations).toEqual([]);
    for (const name of ["send_reply","send_peer_reply"]) {
      for (const reg of [registry,(direct as any)._registeredTools]) {
        for (const args of [{},{alias:"local"},{in_reply_to:"local"},{in_reply_to:"fed_in_"}]) {
          expect(await invoke(reg,name,{text:"reply",...args})).toEqual({ok:false,error:"federation_restricted"});
        }
      }
      expect((await invoke(registry,name,{text:"reply",in_reply_to:id})).error).toBe("federation_messaging_disabled");
    }
    expect((await invoke(registry,"send_task",{task:"text",alias:"local"})).error).toBe("federation_restricted");
    expect((await invoke(registry,"send_task",{task:"text",alias:"remote@peer"})).error).toBe("federation_messaging_disabled");
    expect((await invoke(registry,"report_completion",{alias,task:id,result:"reply"})).error).toBe("federation_messaging_disabled");
    expect((await invoke(registry,"get_inbox",{alias,limit:10})).ok).toBe(true);
    expect((await invoke(registry,"ack_inbox",{alias,message_id:"missing"})).error).not.toBe("federation_restricted");
    expect((await invoke(registry,"report_status",{alias,node_id:node,status:"busy",resume_id:randomUUID()})).error).not.toBe("federation_restricted");
    expect(externalWork(db,token)).toBe(true);
  } finally {
    if (previous === undefined) delete process.env.COMMHUB_FEDERATION_MESSAGING;
    else process.env.COMMHUB_FEDERATION_MESSAGING = previous;
    await server.close();
    await direct.close();
  }
},30000);
