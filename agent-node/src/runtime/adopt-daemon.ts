import { existsSync, lstatSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { minimalEnv } from "./create-node-daemon.js";
import { loadNodeSecrets, parseSecretsEnv } from "../node-secrets.js";
import { CommHubError } from "../reply-reliability.js";
import { proveSameHubByToken, verifyAdoptionLocalIdentity, verifyAdoptionProcess, verifyRegistrationIdentity, withProvenHub, type AdoptionIdentityOptions, type AdoptionLocalIdentity } from "./adopt-local-identity.js";
import { readAdoptionPid, readAdoptionProc, type AdoptionProc } from "./adopt-proc.js";
import { adoptedChild, forgetAdoptedChild, readWorkdirRegistry, writeAdoptedChild } from "./adopt-registry.js";
import { readCodexScope } from "./adopt-codex-scope.js";
import { collectCodexPanes } from "./adopt-codex-tmux.js";
import { configHash } from "./adopt-launch-evidence.js";
import { readOpenCodeBridgePid, verifyOpenCodeBridge } from "./adopt-opencode-v2.js";
import { optionalCodexStartInputs } from "./adopt-codex-start-inputs.js";

/**
 * 把内部拒绝原因折成**可以回给 Hub** 的短码（见 #1987）。
 *
 * 规则：只放行 `adopt_* / daemon_has_* / copresence_* / cannot_adopt_* / workdir_*`，
 * 基段允许小写字母、数字与下划线（`copresence_adopt_v2` 属于这一类），
 * 冒号后只允许大写字母、数字、下划线、逗号（用于 `adopt_env_not_reproducible:HOME,TMUX`）。
 * 其它一律折叠成 `adopt_local_verification_failed` —— 绝不把路径或 OS 错误原文带出去。
 */
export function publicAdoptError(message: unknown): string {
  return typeof message === "string"
    && /^(adopt_|daemon_has_|copresence_|cannot_adopt_|workdir_)[a-z0-9_]+(:[A-Z0-9_,]+)?$/.test(message)
    ? message
    : "adopt_local_verification_failed";
}

export interface AdoptDaemonDeps extends AdoptionIdentityOptions {
  workDir: string;
  callCommHub: (tool: string, args: Record<string, unknown>) => Promise<any>;
  readProc?: (pid: number) => AdoptionProc | null;
  warn: (message: string) => void;
  /** Test seam for proveSameHubByToken. */
  fetchImpl?: typeof fetch;
}
export function reproducibleEnvironment(identity: AdoptionLocalIdentity, deps: AdoptDaemonDeps): NodeJS.ProcessEnv {
  const cfg = identity.config;
  const env = minimalEnv({}, "linux", { HOME: deps.home, LANG: deps.daemonEnv.LANG });
  const local: Record<string, string> = {};
  const path = join(identity.nodeDir, ".env");
  try {
    const st = lstatSync(path);
    if (!st.isFile() || st.isSymbolicLink() || st.uid !== deps.uid || (st.mode & 0o077)) throw Error("adopt_env_file_unsafe");
    const parsed = parseSecretsEnv(readFileSync(path, "utf8"));
    if (parsed.problems.length) throw Error("adopt_env_file_invalid");
    Object.assign(local, parsed.values);
  } catch (e: any) { if (e.code !== "ENOENT") throw e; }
  if (cfg.env !== undefined) {
    if (!cfg.env || typeof cfg.env !== "object" || Array.isArray(cfg.env)) throw Error("adopt_config_env_invalid");
    for (const [key, value] of Object.entries(cfg.env)) {
      if (typeof value === "string") env[key] = value.replace(/^~/, deps.home);
      else if (value && typeof value === "object" && typeof (value as any)._envRef === "string") {
        const ref = (value as any)._envRef;
        if (local[ref] === undefined) throw Error(`adopt_env_not_reproducible:${key}`);
        env[key] = local[ref];
      } else throw Error("adopt_config_env_invalid");
    }
  }
  loadNodeSecrets(identity.nodeDir, env);
  Object.assign(env, { COMMHUB_ALIAS: identity.alias, COMMHUB_NODE_ID: identity.nodeId,
    COMMHUB_URL: deps.hubUrl, ANET_CONFIG_UPDATE_CAPABLE: "1" });
  if (typeof cfg.token === "string") env.COMMHUB_TOKEN = cfg.token;
  return env;
}
const running = new Map<string, Promise<void>>();
export function handleAdoptDoorbell(event: { request_id: string }, deps: AdoptDaemonDeps): Promise<void> {
  const key = `${deps.workDir}\0${event.request_id}`;
  const existing = running.get(key); if (existing) return existing;
  const promise = adopt(event.request_id, deps).finally(() => running.delete(key));
  running.set(key, promise); return promise;
}
async function adopt(requestId: string, deps: AdoptDaemonDeps): Promise<void> {
  const req = await deps.callCommHub("get_adopt_request", { request_id: requestId });
  if (!req?.ok) return;
  let registered = false;
  let alias = "";
  let staleStopped: {path:string; ino:number; mtimeMs:number} | undefined;
  const registration = process.platform === "win32" || process.platform === "darwin";
  try {
    if (process.platform !== "linux" && !registration) throw Error("adopt_platform_unsupported");
    if (req.request_id !== requestId) throw Error("adopt_request_mismatch");
    if (registration) {
      // Old MCP schemas strip the ACK field. Require explicit pull negotiation;
      // receiving an ordinary lifecycle/default mode does not prove support.
      if (req.registration_only_supported !== true) throw Error("adopt_registration_protocol_required");
      const identity = verifyRegistrationIdentity(req, { ...deps, home: deps.home || process.env.USERPROFILE || "" });
      await proveSameHubByToken(identity, req, deps.hubUrl, deps.fetchImpl);
      const checked = verifyRegistrationIdentity(req, { ...deps, home: deps.home || process.env.USERPROFILE || "" }, identity.configPath);
      if (!isDeepStrictEqual(identity, checked)) throw Error("adopt_identity_changed");
      alias = identity.alias;
      writeAdoptedChild(deps.workDir, alias, { adopted: true, request_id: requestId, node_id: identity.nodeId,
        workdir: identity.workdir, nodeDir: identity.nodeDir, configPath: identity.configPath, binding_mode: "registration_only" });
    } else {
    let provenHub: string | undefined;
    try {
      verifyAdoptionLocalIdentity(req, { ...deps, allowCodexV2: true, allowOpenCodeV2: true });
    } catch (e: any) {
      if (e?.message !== "adopt_hub_mismatch") throw e;
      const located = verifyAdoptionLocalIdentity(req, { ...deps, allowCodexV2: true, allowOpenCodeV2: true, ignoreHub: true });
      provenHub = await proveSameHubByToken(located, req, deps.hubUrl, deps.fetchImpl);
    }
    // Everything below (re-verification, registry) runs against the proven URL set.
    deps = withProvenHub(deps, { proven_hub: provenHub });
    const hubField = provenHub ? { proven_hub: provenHub } : {};
    const identity = verifyAdoptionLocalIdentity(req, { ...deps, allowCodexV2: true, allowOpenCodeV2: true });
    alias = identity.alias;
    if (identity.config.opencodeMode === "copresence") {
      // Phase 1: registration only (source reads / fork). No signal, spawn or config write.
      const readProc = deps.readProc ?? readAdoptionProc;
      const pid = readOpenCodeBridgePid(identity.nodeDir, deps.uid);
      const before = readProc(pid);
      verifyOpenCodeBridge(identity, before, deps.uid);
      // No await between final verification and atomic registry persistence.
      const checked = verifyAdoptionLocalIdentity(req, { ...deps, allowOpenCodeV2: true });
      if (!isDeepStrictEqual(identity, checked) || readOpenCodeBridgePid(identity.nodeDir, deps.uid) !== pid) throw Error("adopt_identity_changed");
      if (!isDeepStrictEqual(before, readProc(pid))) throw Error("adopt_process_changed");
      writeAdoptedChild(deps.workDir, alias, { adopted: true, request_id: requestId, ...hubField, node_id: identity.nodeId,
        nodeDir: identity.nodeDir, workdir: identity.workdir, launch_mode: "tmux",
        opencode_v2: { version: 1, config_hash: configHash(identity) } });
    } else if (identity.config.codexCopresence) {
      const scope = readCodexScope(identity, deps.uid);
      collectCodexPanes(scope);
      const checked = verifyAdoptionLocalIdentity(req, { ...deps, allowCodexV2: true });
      if (!isDeepStrictEqual(identity, checked) || !isDeepStrictEqual(scope, readCodexScope(checked, deps.uid))) throw Error("adopt_identity_changed");
      const receipt=join(identity.nodeDir,".hub-stopped");
      if(existsSync(receipt)) {
        const st=lstatSync(receipt);
        if(!st.isFile() || st.isSymbolicLink() || st.uid!==deps.uid || (st.mode&0o022)) throw Error("adopt_codex_marker_unsafe");
        staleStopped={path:receipt,ino:st.ino,mtimeMs:st.mtimeMs};
      }
      writeAdoptedChild(deps.workDir, alias, { adopted: true, request_id: requestId, ...hubField, node_id: identity.nodeId,
        nodeDir: identity.nodeDir, workdir: identity.workdir, launch_mode: "tmux",
        codex_v2: { version: 1, layout:scope.layout, socket: scope.socket, marker: scope.marker, config_hash: configHash(identity),
          start_inputs: optionalCodexStartInputs(identity, scope, requestId) } });
    } else {
    const readProc = deps.readProc ?? readAdoptionProc;
    const pid = readAdoptionPid(identity.nodeDir);
    const before = pid ? readProc(pid) : null;
    const expectedEnv = reproducibleEnvironment(identity, deps);
    const procOpts = { uid: deps.uid, home: deps.home,
      defaultTmuxSocket: expectedEnv.ANET_TMUX_SOCKET || `/tmp/tmux-${deps.uid}/default`, reproducibleEnv: expectedEnv };
    const mode = before ? verifyAdoptionProcess(identity, before, procOpts) : "tmux";
    // No await between final verification and atomic registry persistence.
    const checked = verifyAdoptionLocalIdentity(req, deps);
    if (!isDeepStrictEqual(identity, checked) || readAdoptionPid(identity.nodeDir) !== pid ||
        !isDeepStrictEqual(expectedEnv, reproducibleEnvironment(checked, deps))) throw Error("adopt_identity_changed");
    const after = pid ? readProc(pid) : null;
    if (!isDeepStrictEqual(before, after)) throw Error("adopt_process_changed");
    writeAdoptedChild(deps.workDir, alias, { adopted: true, request_id: requestId, ...hubField,
      node_id: identity.nodeId, nodeDir: identity.nodeDir, workdir: identity.workdir, launch_mode: mode });
    }
    }
    registered = true;
  } catch (e: any) {
    // Do not expose filesystem paths or secrets from parser/OS error messages.
    // #1987 —— 白名单的基段必须允许**数字**：`copresence_adopt_v2` 就是最常见的一条拒绝原因，
    // 而旧正则 `[a-z_]+` 不匹配末尾的 `2` ⇒ 真实原因被吞掉、只剩通用码
    // `adopt_local_verification_failed`，运维只能靠猜（2026-10-27 实测就是这样）。
    const message = publicAdoptError(e?.message);
    await deps.callCommHub("ack_adopt_request", { request_id: requestId, status: "refused", error: message });
    return;
  }
  if (registered) {
    // Unknown transport outcome keeps the local evidence. It grants no authority:
    // lifecycle commands still require a current Hub binding before any action.
    try {
      const ack = await deps.callCommHub("ack_adopt_request", { request_id: requestId, status: "adopted",
        ...(registration ? { binding_mode: "registration_only" } : {}) });
      if (!ack?.ok) {
        forgetAdoptedChild(deps.workDir, alias, requestId);
        throw new Error("adopt_ack_rejected");
      }
      const current=adoptedChild(deps.workDir,alias);
      if(current?.request_id===requestId && current.codex_v2 && staleStopped) {
        const marker=staleStopped.path;
        if(existsSync(marker)) {
          const st=lstatSync(marker);
          if(!st.isFile() || st.isSymbolicLink() || st.uid!==deps.uid || (st.mode&0o022)) throw Error("adopt_codex_marker_unsafe");
          // A stop may have completed while the adoption ack was in flight.
          // Never unlink its newly written receipt, only the pre-ack old file.
          if(st.ino===staleStopped.ino && st.mtimeMs===staleStopped.mtimeMs) unlinkSync(marker);
        }
      }
    } catch (error) {
      // callCommHub throws structured application refusals rather than returning
      // ok:false. Revoke's doorbell may already have run before our local write.
      // Only definite refusal rolls back; transport failure has unknown outcome.
      if (error instanceof CommHubError && error.appLevel) forgetAdoptedChild(deps.workDir, alias, requestId);
      throw error;
    }
  }
}
export async function handleUnadoptDoorbell(event: { request_id: string; node_id: string }, deps: AdoptDaemonDeps): Promise<void> {
  const live = await deps.callCommHub("list_my_children", {});
  if (!live?.ok || !Array.isArray(live.children)) return;
  if (live.children.some((c: any) => c.child_node_id === event.node_id && c.managed === "adopted")) return;
  for (const alias of Object.keys(readWorkdirRegistry(deps.workDir))) {
    const entry = adoptedChild(deps.workDir, alias);
    if (entry?.node_id === event.node_id) forgetAdoptedChild(deps.workDir, alias, event.request_id);
  }
}
