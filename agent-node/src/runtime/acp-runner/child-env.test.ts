import { describe, expect, it } from "bun:test";
import {
  ACP_CHILD_ENV_KEYS,
  ACP_CHILD_OVERLAY_ENV_KEYS,
  filterAcpExplicitEnv,
  projectAcpChildEnv,
  projectAcpInheritedEnv,
} from "./child-env";

describe("ACP child environment boundary (#1893)", () => {
  it("projects only allowlisted keys and drops config secrets and proxy vars", () => {
    const actual = projectAcpChildEnv({
      PATH: "/usr/local/bin:/usr/bin:/bin",
      LANG: "C.UTF-8",
      TERM: "xterm-256color",
      HOME: "/runtime/home",
      GROK_HOME: "/runtime/home",
      GROK_AUTH_PATH: "/runtime/home/auth.json",
      ANET_GROK_BACKEND_TOOLS_HINT: "off",
      ANET_GROK_TUI_FALLBACK: "1",
      ANET_MANAGED_NODE_ID: "node-1",
      ANET_MANAGED_BOOT_ID: "boot-1",
      ANET_MANAGED_NODE_DIR: "/state/node-1",
      GROK_CODE_XAI_API_KEY: "xai-key",
      DATABASE_URL: "postgres://private",
      COMMHUB_TOKEN: "ntok_private",
      HTTP_PROXY: "http://proxy.example.invalid:8080",
      HTTPS_PROXY: "http://proxy.example.invalid:8080",
      ALL_PROXY: "socks5://proxy.example.invalid:1080",
      NO_PROXY: "localhost",
      AWS_SECRET_ACCESS_KEY: "aws-private",
      XAI_API_KEY: "xai-private",
      CURRENT_TASK_ID: "task-private",
    });

    expect(actual).toEqual({
      PATH: "/usr/local/bin:/usr/bin:/bin",
      LANG: "C.UTF-8",
      TERM: "xterm-256color",
      HOME: "/runtime/home",
      GROK_HOME: "/runtime/home",
      GROK_AUTH_PATH: "/runtime/home/auth.json",
      ANET_GROK_BACKEND_TOOLS_HINT: "off",
      ANET_GROK_TUI_FALLBACK: "1",
      ANET_MANAGED_NODE_ID: "node-1",
      ANET_MANAGED_BOOT_ID: "boot-1",
      ANET_MANAGED_NODE_DIR: "/state/node-1",
      GROK_CODE_XAI_API_KEY: "xai-key",
    });
  });

  it("keeps the overlay list exact and reviewable", () => {
    expect(ACP_CHILD_OVERLAY_ENV_KEYS).toEqual([
      "ANET_GROK_BACKEND_TOOLS_HINT",
      "ANET_GROK_TUI_FALLBACK",
      "ANET_MANAGED_NODE_ID",
      "ANET_MANAGED_BOOT_ID",
      "ANET_MANAGED_NODE_DIR",
      "GROK_CODE_XAI_API_KEY",
    ]);
    for (const key of ACP_CHILD_OVERLAY_ENV_KEYS) {
      expect(ACP_CHILD_ENV_KEYS.has(key)).toBe(true);
    }
  });

  it("inherits only allowlisted keys from process.env, plus hot-managed keys", () => {
    const env = projectAcpInheritedEnv({
      PATH: "/usr/bin:/bin",
      LANG: "C.UTF-8",
      HTTP_PROXY: "http://proxy.example.invalid:8080",
      COMMHUB_TOKEN: "ntok_private",
      GROK_CODE_XAI_API_KEY: "xai-key",
      ANET_GROK_BACKEND_TOOLS_HINT: "off",
    });
    expect(env).toEqual({
      PATH: "/usr/bin:/bin",
      LANG: "C.UTF-8",
      GROK_CODE_XAI_API_KEY: "xai-key",
      ANET_GROK_BACKEND_TOOLS_HINT: "off",
    });
  });

  it("rejects a projected env that differs from the expected one", () => {
    const baseline = projectAcpChildEnv({
      PATH: "/bin",
      HOME: "/runtime/home",
      GROK_HOME: "/runtime/home",
      GROK_AUTH_PATH: "/runtime/home/auth.json",
    });
    expect(() => projectAcpChildEnv({
      ...baseline,
      GROK_AUTH_PATH: "/tmp/unreviewed-auth.json",
    }, baseline)).toThrow("GROK_AUTH_PATH");
    expect(() => projectAcpChildEnv({
      ...baseline,
      ANET_GROK_BACKEND_TOOLS_HINT: "off",
    }, baseline)).toThrow("ANET_GROK_BACKEND_TOOLS_HINT");
  });

  it("filterAcpExplicitEnv drops unallowlisted parentEnv keys spread into opts.env while keeping explicit overrides", () => {
    const parentEnv: NodeJS.ProcessEnv = {
      PATH: "/usr/bin:/bin",
      HOME: "/host/home",
      ANET_NODE_SECRET: "host-secret",
      COMMHUB_TOKEN: "ntok_host",
      HTTP_PROXY: "http://proxy.example.invalid:8080",
      HTTPS_PROXY: "http://proxy.example.invalid:8080",
      XAI_API_KEY: "xai-host",
      GROK_CODE_XAI_API_KEY: "xai-code",
    };
    const filtered = filterAcpExplicitEnv(
      {
        ...parentEnv,
        HOME: "/isolated/home",
        GROK_HOME: "/isolated/home/.grok",
        GROK_AUTH_PATH: "/isolated/home/.grok/auth.json",
        XDG_CONFIG_HOME: "/isolated/xdg",
        ENV_FILE: "/tmp/env.json",
      },
      parentEnv,
    );
    expect(filtered).toEqual({
      PATH: "/usr/bin:/bin",
      HOME: "/isolated/home",
      GROK_HOME: "/isolated/home/.grok",
      GROK_AUTH_PATH: "/isolated/home/.grok/auth.json",
      GROK_CODE_XAI_API_KEY: "xai-code",
      XDG_CONFIG_HOME: "/isolated/xdg",
      ENV_FILE: "/tmp/env.json",
    });
  });
});
