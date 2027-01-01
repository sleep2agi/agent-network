import { describe, expect, test } from "bun:test";
import { BOOLEAN_FLAGS, parseCliOptions, positionalArgs } from "./cli-args";

const formerlyMissingBooleanFlags = [
  "accept-dev-channels",
  "dev-open",
  "dry-run",
  "enterprise",
  "follow",
  "no-auto-self",
  "no-yolo",
  "resume-latest",
  "self",
  "f",
  // #1736 —— 同一类 bug 的第二批。--force 的后果尤其重:
  // cli.ts 取 args[1] 当节点名,吞掉之后落到默认名 daemon,
  // 于是「命令成功了,但作用在别的机器上」。
  "force",
  "yes",
];

describe("CLI argument parsing", () => {
  test("fork request ID is a value flag and leaves the node alias intact", () => {
    const argv = ["--fork-recovery-request-id", "str_0123456789ab", "node-a", "--fork-on-resume-failure", "--yes"];
    expect(parseCliOptions(argv)["fork-recovery-request-id"]).toBe("str_0123456789ab");
    expect(positionalArgs(argv)).toEqual(["node-a"]);
  });
  test("pins the complete presence-only flag set", () => {
    expect([...BOOLEAN_FLAGS].sort()).toEqual([
      "--accept-dev-channels",
      "--all",
      "--allow-shared-codex-login",
      "--bridge-only",
      "--copresence",
      "--dangerously-allow-full-access",
      "--dev-open",
      "--dry-run",
      "--enterprise",
      "--external-appserver",
      "--f",
      "--follow",
      "--force",
      "--fork-on-resume-failure",
      "--grok-headless",
      "--hub-only",
      "--new-session",
      "--no-auto-self",
      "--no-codex-login",
      "--no-yolo",
      "--opencode-new-server",
      "--opencode-unsafe-tools",
      "--pick",
      "--resume-latest",
      "--revoke-cli-tokens",
      "--self",
      "--skip-recovery-backup",
      "--tmux",
      "--yes",
      "--yes-danger-full-access",
    ]);
  });

  for (const flag of formerlyMissingBooleanFlags) {
    test(`--${flag} does not swallow a following positional operand`, () => {
      const argv = [`--${flag}`, "node-a"];
      expect(parseCliOptions(argv)[flag]).toBe("true");
      expect(positionalArgs(argv)).toEqual(["node-a"]);
    });

    test(`--${flag} works after a positional operand`, () => {
      const argv = ["node-a", `--${flag}`];
      expect(parseCliOptions(argv)[flag]).toBe("true");
      expect(positionalArgs(argv)).toEqual(["node-a"]);
    });
  }

  test("presence-only flags do not accept an explicit true or false value", () => {
    expect(parseCliOptions(["--dry-run", "false"])["dry-run"]).toBe("true");
    expect(positionalArgs(["--dry-run", "false"])).toEqual(["false"]);
  });

  test("value flags, repeatable flags, and multiple positionals retain their behavior", () => {
    const argv = [
      "node-a",
      "--runtime", "codex-sdk",
      "--channel", "server:commhub",
      "--channel", "feishu:ops",
      "--env", "A=1",
      "--dry-run",
      "node-b",
    ];
    const parsed = parseCliOptions(argv);
    expect(parsed.runtime).toBe("codex-sdk");
    expect(parsed["dry-run"]).toBe("true");
    expect(parsed._channels).toEqual(["server:commhub", "feishu:ops"]);
    expect(parsed._envs).toEqual(["A=1"]);
    expect(positionalArgs(argv)).toEqual(["node-a", "node-b"]);
  });

  test("#536 --pick never swallows the node name", () => {
    const argv = ["resume", "--pick", "my-node"];
    expect(parseCliOptions(argv).pick).toBe("true");
    expect(positionalArgs(argv)).toEqual(["resume", "my-node"]);
  });

  test("key=value remains unsupported and is treated as the complete key", () => {
    expect(parseCliOptions(["--runtime=codex-sdk"])).toEqual({
      _channels: [],
      _envs: [],
      "runtime=codex-sdk": "true",
    });
    expect(positionalArgs(["--runtime=codex-sdk"])).toEqual([]);
  });
});
