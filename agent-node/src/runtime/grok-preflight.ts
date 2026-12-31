/* ACP 和 CLI 共用 chooseGrokBinary。daemon 的受控 PATH 与交互 shell 不同，
 * 创建预检只能看到传给子进程的配置，不能假定继承启动者的 GROK_BINARY。 */
/** execFile 抛出来的东西里,我们真正用得上的那几格。 */
export type GrokPreflightError = {
  readonly code?: string;
  readonly status?: number | null;
  readonly stderr?: string;
};

const HINT_INSTALL = "没装的话按 docs/grok-build-cli-preview.md 装";

/** 把预检失败翻译成一句**说得出下一步**的话。`pathEnv` 原样回显 —— 
 *  「PATH 里没有」这种话,不把 PATH 印出来等于没说。 */
export function grokPreflightMessage(e: GrokPreflightError, pathEnv: string): string {
  const path = pathEnv || "(空)";
  if (e.code === "ENOENT") {
    return [
      "grok CLI 不在 PATH 上 —— 这**不等于**没装。",
      "  检查 ~/.local/bin/grok 和 ~/.grok/bin/grok（Windows 为 grok.exe），确认目标可执行且目录可信。",
      "  检查配置 pin、链接目标和目录所有者，不要向组或其他用户开放写权限。",
      "  daemon 子节点继承受控 PATH，请检查 daemonExtraPath；只改交互 shell 不会改变它。",
      `  ${HINT_INSTALL}。`,
      `  当前 PATH: ${path}`,
    ].join("\n");
  }
  if (e.code === "EACCES") {
    return [
      "grok CLI 找到了,但不可执行(EACCES)。",
      '  chmod +x "$(command -v grok)"',
      `  当前 PATH: ${path}`,
    ].join("\n");
  }
  const tail = (e.stderr || "").trim().slice(0, 200);
  return [
    `grok CLI 在,但 \`grok --version\` 没跑成功${typeof e.status === "number" ? `(exit ${e.status})` : ""}。`,
    "  这不是找不到,是它自己起不来 —— 先手动跑一次 `grok --version` 看它说什么。",
    ...(tail ? [`  它的 stderr: ${tail}`] : []),
  ].join("\n");
}
