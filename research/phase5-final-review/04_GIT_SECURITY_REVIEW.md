# Git 安全审查报告

- 仓库：`2cym/cloud-netdisk`
- 远程：`https://github.com/2cym/cloud-netdisk.git`
- 审查时间：2026-12-29 20:26 ~ 22:10 (GMT+0800)
- 审查对象：分支 `feature/phase9-1-quota-bypass-fix` 的提交 `e7fdecf` 及工作区状态

## 一、结论

**推送前置检查全部通过，无阻断项。**
未发现密钥、令牌、证书、环境变量文件、构建产物或临时文件进入提交。
`main` 与 `origin/main` 全程未被改动。

---

## 二、仓库与分支状态

| 项目 | 值 | 判定 |
|------|-----|------|
| 当前分支 | `feature/phase9-1-quota-bypass-fix` | ✅ 隔离功能分支 |
| 本地 HEAD | `e7fdecfbc5509726db02aeb70d4d61dc8cc4b6db` | ✅ |
| 本地 `main` | `ba7ec712b0f0cf09adb771c1d2a7e69b821cf7eb` | ✅ 未改动 |
| `origin/main` | `ba7ec712b0f0cf09adb771c1d2a7e69b821cf7eb` | ✅ 未改动 |
| 远程分支列表 | 仅 `origin/main` | ✅ 功能分支尚未推送，无分叉风险 |
| 工作树 | 干净 | ✅ |
| 暂存区 | 空 | ✅ |
| stash | 空 | ✅ |

> 功能分支在远程**尚不存在**（`git branch -r` 仅列出 `origin/main`），
> 因此本轮推送**不存在与远程分叉/冲突的可能**，也无需 force push。

---

## 三、提交内容审查

### 3.1 提交文件清单（`e7fdecf`）

```
A	app/api/admin/nodes/[id]/health/route.ts          87 行
A	app/api/me/download-quota/route.ts               60 行
A	research/phase10-a-b2-static-analysis.md        105 行
A	research/phase10-b-security-pre-review.md       143 行
A	test/admin-nodes-health.test.ts                  298 行
A	test/me-download-quota.test.ts                   179 行
                                                  ─────────
6 files changed, 872 insertions(+)
```

- 全部为 **新增（A）**，无修改、无删除、无重命名；
- **无二进制文件**；
- 无 `.next/`、`node_modules/`、`*.exe`、`*.log`、`*.zip` 等构建产物或临时文件。

### 3.2 `git diff` / `git diff --cached`

| 检查 | 结果 |
|------|------|
| `git diff`（工作区 vs 暂存区/HEAD） | 空 —— 无未提交修改 |
| `git diff --cached`（暂存区 vs HEAD） | 空 —— 暂存区干净 |

（审查结束时新增的测试增强与 `research/phase5-final-review/` 目录为本轮审查产物，
将在本轮作为**第二个提交**纳入，详见第五节。）

### 3.3 秘密扫描

对提交内 6 个文件执行两类扫描：

**A. 高置信度密钥/令牌模式**（零命中）

| 模式 | 含义 | 命中 |
|------|------|------|
| `AKIA` + 16 位大写字母/数字 | AWS Access Key ID | 0 |
| `-----BEGIN` … `PRIVATE KEY-----` | 私钥 | 0 |
| `ghp_` + 36 位字母/数字 | GitHub PAT（经典） | 0 |
| `github` + `pat_` 前缀 | GitHub PAT（细粒度） | 0 |
| `sk-` + 32 位字母/数字 | OpenAI 类密钥 | 0 |
| `xox` + 单字母 + `-` | Slack token | 0 |
| `eyJhbGciOiJ` 前缀 | JWT 载荷 | 0 |

**B. 凭据关键词上下文逐条复核**

| 位置 | 命中内容 | 判定 |
|------|---------|------|
| `test/admin-nodes-health.test.ts:48,55` | `password_hash`（列名）、`api_token`（列名） | SQL 的**列名**，非凭据值 |
| `test/admin-nodes-health.test.ts:84` | `AUTH_SECRET: "test-secret"` | 字面量假值 |
| `test/me-download-quota.test.ts:45,52` | `password_hash` / `api_token`（列名） | 同上 |
| `test/me-download-quota.test.ts:59` | `AUTH_SECRET: "test-secret"` | 字面量假值 |

测试中使用的 `sk_ord` / `sk_admin` / `sk_other` 等 `api_token` 值是**自造的假令牌**，
仅用于填充测试库，不对应任何真实账号。

**结论：未发现任何真实密钥、令牌、证书或环境变量文件。**

### 3.4 环境变量与凭据文件

| 检查 | 结果 |
|------|------|
| `.env` / `.env.*` 是否被跟踪 | 否（`.gitignore:6-7` 已忽略） |
| `git ls-files` 中的 `.env` | 0 个 |
| 未追踪文件中的 `.env` / `*.key` / `*.pem` / `*secret*` | 0 个 |
| `node_modules/` | `.gitignore:1` 忽略，未跟踪 |
| `.next/` | `.gitignore:2` 忽略，未跟踪 |

---

## 四、构建依赖变更审查（重点）

用户明确要求「不得通过修改依赖版本来掩盖环境问题」，逐项核对：

| 文件 | index blob hash | 工作区 hash | 结论 |
|------|----------------|------------|------|
| `package.json` | `0deecdd0103e7fb749c78bd1c27be6111635f858` | 同左 | **未修改** |
| `package-lock.json` | `44dd8a568c93dd590cf2d4e1ea39f1b795135599` | 同左 | **未修改** |

Linux 复验的 `npm ci --legacy-peer-deps` 结果：

```
lockfileVersion 源=3 副本=3
包数 源=692 副本=692
added 583 packages, and audited 584 packages in 57s
```

**依赖版本零改动。** `--legacy-peer-deps` 仅改变 peer 冲突的协商方式，
不改变任何被安装的版本；这是仓库**预存在**的 peer 冲突
（`@opennextjs/cloudflare@1.20.15` 要求 `next >= 15.5.28`，项目锁定 `next@14.2.22`），
与平台无关，Windows 端安装时同样遇到。

Windows 端为补装 `@cloudflare/workerd-windows-64@1.20261217.1` 使用了 `--no-save`，
该包**本就已在 `package-lock.json` 中声明**（同为 1.20261217.1），仅补装缺失的平台二进制，
**未修改 package.json / package-lock.json**。

---

## 五、本轮新增产物（待纳入的第二个提交）

独立审查阶段新增了以下文件，**均已确认无秘密、无构建产物**：

| 文件 | 说明 |
|------|------|
| `test/admin-nodes-health.test.ts`（修改） | 新增 H-11 ~ H-13：非主管理员 admin 的 granted / explicit-none / invalid 三分支 |
| `test/me-download-quota.test.ts`（修改） | 新增「用户数据隔离」用例 |
| `research/phase5-final-review/01_LINUX_BUILD_REPORT.md` | Linux 构建复验报告 |
| `research/phase5-final-review/02_FULL_TEST_REPORT.md` | 全量测试报告 |
| `research/phase5-final-review/03_API_INDEPENDENT_REVIEW.md` | 两个 API 的第二轮独立审查报告 |
| `research/phase5-final-review/04_GIT_SECURITY_REVIEW.md` | 本文件 |
| `research/phase5-final-review/05_PUSH_READINESS.md` | 推送准备状态 |
| `research/phase5-final-review/SHA256SUMS_PHASE5_FINAL.txt` | SHA-256 清单 |
| `research/phase5-final-review/.gitattributes` | 钉死该目录行尾为 LF，保证清单可复算 |

**实现代码零改动** —— 红绿验证注入的两处缺陷已逐字还原
（`lib/permissions.ts` blob hash `23c7797d...` 与 index 一致；
`app/api/me/download-quota/route.ts` 与 HEAD 无 diff）。

---

## 六、安全边界核对

| 禁止项 | 状态 | 证据 |
|--------|------|------|
| 合并 main | ✅ 未做 | `main` = `ba7ec71` 未变 |
| 推送 main | ✅ 未做 | 远程分支列表仅 `origin/main`，且本轮明确不执行 push |
| 部署 | ✅ 未做 | 未运行 `deploy` / `preview` / `opennextjs-cloudflare build` |
| 应用生产迁移 | ✅ 未做 | `0017_robust_anthem.sql` 仅只读审查，未连接任何数据库 |
| 真实 B2 写入 | ✅ 未做 | 全部测试用假 S3；未运行 `bench:download` |
| 修改真实账户 | ✅ 未做 | 未连接生产 D1 |
| 触碰 `C:\Users\妈妈\Nectarlink` | ✅ 未做 | 本轮未访问该路径 |
| force push | ✅ 未做 | 本轮不执行 push；未来推送也仅用普通 push |
| 修改历史提交 | ✅ 未做 | `e7fdecf` 及其祖先均未 amend / rebase |
| 传递 GitHub Token | ✅ 未做 | 未向任何代理或聊天窗口传递凭据 |

---

## 七、推送方式建议

远程为 **HTTPS**（`https://github.com/2cym/cloud-netdisk.git`）。
在非交互式 shell 下执行 `git push` 会弹出凭据对话框并最终 `fatal: User cancelled dialog`
（本轮首次尝试的实际结果，见会话记录）。

**建议**（由用户在有凭据的可信环境中执行，本轮不代为执行）：

1. 配置凭据管理器后推送：
   ```powershell
   git config credential.helper manager
   git push origin feature/phase9-1-quota-bypass-fix
   ```
2. 或改用 SSH 远程：
   ```powershell
   git remote set-url origin git@github.com:2cym/cloud-netdisk.git
   git push origin feature/phase9-1-quota-bypass-fix
   ```
3. 或在其它已登录凭据的终端直接推送该分支。

**均为普通 push，非 force。** 远程尚无该分支，不存在分叉。
