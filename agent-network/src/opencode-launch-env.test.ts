import { describe, expect, test } from "bun:test";
import {
  ANET_MANAGED_CHILD_ENV_KEYS,
  hardenOpencodeAgentNodeEnv,
  OPENCODE_AGENT_NODE_LOADER_ENV_KEYS,
  stripAnetManagedChildEnv,
} from "./opencode-launch-env";

describe("hardenOpencodeAgentNodeEnv", () => {
  test("restores launcher PATH and strips every pre-entrypoint loader hook", () => {
    const hostile: NodeJS.ProcessEnv = {
      PATH: "/profile/hostile",
      LANG: "C.UTF-8",
      HTTPS_PROXY: "http://proxy.invalid:8080",
      NODE_EXTRA_CA_CERTS: "/operator/ca.pem",
    };
    for (const key of OPENCODE_AGENT_NODE_LOADER_ENV_KEYS) {
      hostile[key] = `/profile/${key.toLowerCase()}`;
    }

    const env = hardenOpencodeAgentNodeEnv(hostile, "/launcher/bin:/usr/bin");
    expect(env.PATH).toBe("/launcher/bin:/usr/bin");
    expect(env.LANG).toBe("C.UTF-8");
    expect(env.HTTPS_PROXY).toBe("http://proxy.invalid:8080");
    expect(env.NODE_EXTRA_CA_CERTS).toBe("/operator/ca.pem");
    for (const key of OPENCODE_AGENT_NODE_LOADER_ENV_KEYS) {
      expect(env[key], key).toBeUndefined();
    }
  });

  test("does not mutate the caller's env object", () => {
    const source = { PATH: "/profile", NODE_OPTIONS: "--require=/tmp/pwn.cjs" };
    const env = hardenOpencodeAgentNodeEnv(source, "/trusted");
    expect(source).toEqual({ PATH: "/profile", NODE_OPTIONS: "--require=/tmp/pwn.cjs" });
    expect(env).toEqual({ PATH: "/trusted" });
  });

  test("strips case-variant loader and PATH keys for Windows semantics", () => {
    const env = hardenOpencodeAgentNodeEnv({
      Path: "C:\\hostile",
      node_options: "--require=C:\\hostile.cjs",
      Bun_Preload: "C:\\hostile.ts",
      LANG: "en_US.UTF-8",
    }, "C:\\Program Files\\nodejs");
    expect(env.Path).toBeUndefined();
    expect(env.node_options).toBeUndefined();
    expect(env.Bun_Preload).toBeUndefined();
    expect(env.PATH).toBe("C:\\Program Files\\nodejs");
    expect(env.LANG).toBe("en_US.UTF-8");
  });

  test("strips inherited outer ANET_MANAGED_* ownership markers (including mixed case) without mutating source", () => {
    const source: NodeJS.ProcessEnv = {
      PATH: "/usr/bin",
      LANG: "C.UTF-8",
      ANET_MANAGED_NODE_ID: "node_outer",
      ANET_MANAGED_BOOT_ID: "boot_outer",
      anet_managed_node_dir: "/outer/node",
    };
    const hardened = hardenOpencodeAgentNodeEnv(source, "/trusted/bin");
    const stripped = stripAnetManagedChildEnv(source);
    for (const env of [hardened, stripped]) {
      for (const k of ANET_MANAGED_CHILD_ENV_KEYS) {
        expect(env[k], k).toBeUndefined();
      }
      expect(env.anet_managed_node_dir).toBeUndefined();
      expect(env.LANG).toBe("C.UTF-8");
    }
    expect(source.ANET_MANAGED_NODE_ID).toBe("node_outer");
    expect(source.ANET_MANAGED_BOOT_ID).toBe("boot_outer");
    expect(source.anet_managed_node_dir).toBe("/outer/node");
  });
});
