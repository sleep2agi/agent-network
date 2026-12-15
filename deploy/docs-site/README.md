# anet.sh 文档站部署

## 日常发布

合入 `main` 的 `docs-site/**` 和工作流本身的改动会触发 [deploy-anet-sh](../../.github/workflows/deploy-anet-sh.yml)。Vercel 没有直接挂 Git 集成。先看这次提交对应的 Actions 运行结果，再核对页面内容。需要补发时，优先从 Actions 选择 `main` 手动运行该工作流。

工作流只允许从 `main` 发布。它会比对当前提交、最新远端历史和与站点相关的改动，在 runner 上预构建，用 `--prebuilt` 上传。远端构建会重复计费，见 #1163。

## 项目关联与凭据

`VERCEL_PROJECT_ID` 和 `VERCEL_ORG_ID` 与 [vercel-project.json](./vercel-project.json) 对应。仓库 Actions 使用自己的 `VERCEL_TOKEN`。缺失时工作流会发 warning 并跳过，绿色状态也可能没有发布。

[prepare-project.mjs](./prepare-project.mjs) 核对项目、团队、名称和 VitePress 配置，只在新工作区生成构建所需的 `docs-site/.vercel/project.json`。保留 `.vercel/` 的忽略规则。不要复制其他工作区的 `.vercel` 目录、拉取生产环境变量或把令牌写进命令、文件和日志。

| 项目校验阶段的提示 | 处理办法 |
| --- | --- |
| 项目或团队与仓库记录不符 | 对照公开的项目配置校准两个 ID，勿改绑到同名项目 |
| HTTP 401 | 由部署凭据管理员核对 CI 令牌是否仍有效 |
| HTTP 403 或 404 | 核对令牌可访问的团队、项目和权限 |
| HTTP 429 或网络错误 | 检查限流或网络恢复，再从最新 main 重跑 |
| 构建默认值有变 | 核对 VitePress 项目设置，确认变更后再更新校验逻辑 |

## 手动兜底

先确认没有同站点发布正在执行。以下命令在仓库根目录的 Bash 子进程中运行，使用 Node.js 24 和由凭据系统注入的上述三个变量。只从最新的干净 `main` 工作树构建。安装依赖和构建时移除部署令牌。

```bash
(
  set -euo pipefail
  git fetch --no-tags origin main
  sha=$(git rev-parse FETCH_HEAD)
  tmp=$(mktemp -d)
  git worktree add --detach "$tmp/site" "$sha"
  cd "$tmp/site"
  node deploy/docs-site/prepare-project.test.mjs
  node deploy/docs-site/prepare-project.mjs
  cd docs-site
  cli="$tmp/cli/node_modules/.bin/vercel"
  (
    unset VERCEL_TOKEN VERCEL_ORG_ID VERCEL_PROJECT_ID
    npm ci
    npm install --prefix "$tmp/cli" --ignore-scripts --no-audit --no-fund vercel@68.9.0
    "$cli" build --prod
  )
  test -s .vercel/output/config.json
  test -s .vercel/output/static/download.html
  test -s .vercel/output/static/en/download.html
  test -d .vercel/output/functions/api/desktop-downloads.func
  test -d .vercel/output/functions/api/desktop-update-latest.func
  cmp docs/public/desktop/update/fallback.json .vercel/output/static/desktop/update/fallback.json
  git fetch --no-tags origin main
  test "$(git rev-parse HEAD)" = "$sha"
  git merge-base --is-ancestor "$sha" FETCH_HEAD
  test "$(git rev-parse FETCH_HEAD)" = "$sha"
  test -z "$(git status --porcelain)"
  "$cli" deploy --prebuilt --prod --yes --logs \
    --meta "githubCommitSha=$sha" --meta githubCommitRef=main
  cd ..
  python3 .github/scripts/check-docs-site-drift.py
)
```

如果远端 main 已前进，重新核对最新提交再构建。上传成功后检查部署目标为 `www.anet.sh`，并核实部署阶段没有远端拉取代码、安装依赖或执行构建。部分 CLI 版本会省略预构建提示。核验后清理自己创建的临时工作树。

## 线上验证与回滚

- 访问 `https://www.anet.sh/` 下的中英文实际页面，匹配本次新增内容。使用无 `.html` 后缀的路径。HTTP 200 和 CDN 的 `age` 无法判定版本。
- 部署后内容检查有传播延时，工作流中的 drift 告警需要跟进。修改下载页时，还要核对版本接口可用和不可用两种状态下的安装包。
- 如需回滚，先核对上一次正常的生产部署属于同一项目，提交仍在 `origin/main` 历史内。用 `vercel ls` 确认目标，再用 `vercel promote <已核验的部署 URL>` 恢复已有产物，复查线上内容。

以上流程仅覆盖已有授权账号的发布。从空机恢复登录、凭据和站点仍需按 AGENTS.md §19 在隔离环境演练并记录证据。
