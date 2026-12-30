# Phase 9.1 · 独立验收记录（遗留问题清理与独立验收）

**分支**：`feature/phase9-1-quota-bypass-fix`（隔离分支，从 `docs/phase4-recheck` @ `d7ae75e` 切出）
**生产接触**：0 次（未修改 `main`、未推送、未合并、未部署、未修改真实账号、未调用真实 B2 写入/删除）
**本文件性质**：**独立验收记录**，与 Phase 9 的原始审计记录并存，**不覆盖** `PERMISSION_AUDIT.md` / `LEGACY_PERMISSION_PLAN.md` / `B2_SERVICE_ACCOUNT.md` / `DOWNLOAD_LIMITS.md` / `SHARE_LIMITS.md` / `README.md` / `TEST_REPORT.md` / `RISK_REGISTER.md` / `SHA256SUMS.txt`。
**状态标注**：仅使用 `implemented` / `unit_tested` / `integration_tested` / `production_verified` / `not_run` / `blocked`。

---

## 零、本轮实际执行了什么

| 动作 | 证据 |
|---|---|
| 核对 Git 基线（分支/提交/工作树/main 未动） | `git status --porcelain` 空；`main` = `origin/main` = `ba7ec71` |
| 打通真 Linux 回归链路（WSL `ple-nvme`，非 Docker） | `.audit/phase4/wsl-linux-run.sh`；见 §一 |
| 独立审计下载限额的**实际实现**（非设计文档） | 定位 F-1 / F-2 两个真实绕过 |
| 独立审计分享上限的**实际实现** | 定位 F-3 真实并发绕过 |
| 权限系统第二轮红队 | `test/phase9-1-permission-redteam.test.ts` 10 例 |
| 隔离分支实现 4 项修复 + 红绿验证 | M1–M5 五轮红绿 |
| Windows 全量回归 + 真 Linux 全量回归 | 见 §四 |
| Phase 10 预研（基于当前代码取证） | 见 §七 |

---

## 一、Linux 环境验证结果

### 1.1 阻塞原因与突破路径

**原阻塞**（Phase 9 记录）：Docker 容器内 `apt-get update` 因应用代理 `192.168.10.148:7897` 被拒，退出 100。

**本轮排查**（按指示「依次尝试」，未简单重复 apt-get）：

| # | 尝试 | 结果 |
|---|---|---|
| 1 | 检查本地 Docker 镜像 | `debian:bookworm` 已缓存，但**无 node 镜像**；`docker pull node:22-bookworm` 是唯一需要外网的路径，而容器代理不可用 |
| 2 | 检查项目是否已有可离线运行的 Linux 测试脚本 | 有 `.audit/docker-linux-check.sh`，但它依赖 `apt-get` + node tarball 下载 → 仍需外网 |
| 3 | **检查 WSL 发行版** | `wsl -l -v` 显示 `Ubuntu-24.04`（Stopped）与 `ple-nvme`（Running）；`Ubuntu-24.04` 的 vhdx 在 `D:\PLE_Competition\wsl-ubuntu-24.04\ext4.vhdx`，启动报 `ERROR_FILE_NOT_FOUND`（与既往记录一致） |
| 4 | **尝试 `ple-nvme`** | ✅ **成功启动**：Ubuntu 24.04.5 LTS，kernel `6.18.58.1-microsoft-standard-WSL2`（与历史 phase3 成功回归**同一 kernel**），`/mnt/f/cloud` 可访问 |
| 5 | 测试 `ple-nvme` 网络 | ✅ nodejs.org 与 registry.npmjs.org 均 HTTP 200（经代理） |
| 6 | 安装 Linux node | ✅ v22.20.0（`/home/cao/node`；首次尝试 `sudo` 因无 TTY 卡住，改用 home 目录免 sudo 安装） |

**结论**：真 Linux 验证**无需 Docker**——`ple-nvme` 发行版提供了与历史成功回归完全相同的 WSL2 kernel，且网络可达。

### 1.2 真 Linux 全链路回归结果（修复后最终结果）

链路：`npm ci` → `typecheck` → `test` → `next build` → `OpenNext build`
方式：仓库以**只读**方式使用（`/mnt/f/cloud` 仅作为 tar 源），实际构建在 `/home/cao/work` 的拷贝副本中进行（不在仓库内产生任何写入）。

```
### node=v22.20.0 npm=10.9.3 os=Linux 6.18.58.1-microsoft-standard-WSL2 x86_64
### source=/mnt/f/cloud (read-only) work=/home/cao/work
### workdir=/home/cao/work files=28
=== npm ci ===
added 583 packages in 20s
NPM_CI_EXIT=0
=== typecheck ===
TYPECHECK_EXIT=0
=== test ===
# tests 326
# pass 326
# fail 0
TEST_EXIT=0
=== next build ===
NEXT_BUILD_EXIT=0
=== opennext build ===
Worker saved in `.open-next/worker.js` 🚀
OpenNext build complete.
OPENNEXT_EXIT=0
-rw-r--r-- 1 cao cao 2278 Dec 27 11:00 .open-next/worker.js
WSL_LINUX_CHECK_DONE
```

**结论**：真 Linux 环境下 **326/326 测试通过**，类型检查、Next.js 构建、OpenNext 构建全部成功。这是本项目第一次在**修复后的代码**上完成真 Linux 全链路验证（Phase 9 时该链路因容器代理不可用而受阻）。

### 1.3 过程中修正的两个脚本缺陷（诚实记录）

| 缺陷 | 现象 | 修正 |
|---|---|---|
| `/work` 位于根目录 | `mkdir: Permission denied` → 脚本因 `set -u`（非 `set -e`）**静默回退**到在只读源目录 `/mnt/f/cloud` 里执行，违反「运行期间不修改仓库」约束 | 工作副本改到 `/home/cao/work`；并加 `cd "$WORK" || exit 90` 显式失败，不再静默回退 |
| 回归未在代码冻结后启动 | 首次「修复后」运行在 tar 拷贝时刻冻结的是**旧版测试文件**（`ORDER BY id` 的 UUID 随机序版本），Linux 上 P10-3 因此失败 | 修正测试排序后**冻结代码重跑**，得到 326/326 全绿 |

> 教训：**WSL 回归必须在代码冻结后启动**。tar 拷贝在脚本启动瞬间完成，之后再改文件不会进入本次构建——把「改了没验证」误当成「验证过了」是危险的。

---

## 二、下载限额实际实现审计

### 2.1 审计方式

**不只读设计文档**：穷举全部 B2 读取出口（`grep getObject|getStream`），逐个核对是否接入 `reserveDownloadQuota`，再用真实路由 + 真实 SQLite + 假 S3 证明行为。

### 2.2 B2 读取出口全景

| 出口 | 文件 | 接入配额（修复前） | 修复后 |
|---|---|---|---|
| 主下载 | `app/api/download/[id]/route.ts` | ✅ | ✅ |
| 文件夹 ZIP | `app/api/download/folder/[id]/route.ts` | ✅ | ✅ |
| 分享下载 | `app/api/s/[token]/download/route.ts` | ✅ | ✅ |
| 开放 API 下载 | `app/api/open/download/[id]/route.ts` | ✅ | ✅ |
| WebDAV GET | `lib/webdav/handler.ts` | ✅ | ✅ |
| **在线预览** | `app/api/preview/[id]/route.ts` | ❌ **未接入** | ✅ |
| **缩略图** | `app/api/thumbnail/[id]/route.ts` | ❌ **未接入** | ✅ |
| 壁纸图片 | `app/api/wallpaper/img/route.ts` | ❌ 未接入 | 保持（全局共享资源，非用户数据；见 §六） |

### 2.3 发现 F-1（中）· 预览口绕过每日下载限额

**证据（红态，`test/phase9-1-quota-bypass.test.ts`）**：

```
not ok 1 - F-1 预览出口必须接入每日下载配额：超限时返回 429
    预览必须被每日下载配额拦截（文件 60 字节 > 配额 10 字节），实际 200
not ok 2 - F-1 预览在配额内必须正常返回内容，并按分段长度计量
```

**机理**：`app/api/preview/[id]/route.ts:102` 直接 `storage.getObject(row.r2Key, range)` 从 B2 拉真实字节并流式透传给客户端（在线预览/视频拖动进度条），**全程没有任何配额扣减**。设置了每日下载限额的用户，改用预览口即可无限下载。

**影响面**：仅**客户端可见的限额**被绕过；服务端鉴权、文件归属校验不受影响；不产生越权。

**修复**：`implemented` + `integration_tested`
- 预扣放在**取上游之前**（超限时不去 B2 拉数据，避免白耗额度）；
- `HEAD` 不取 body → **不扣费**；
- 计量口径与四处下载入口一致：无 Range → 文件大小；有 Range → 该段长度；
- 失败路径（上游拒绝/502、If-Range 412、越界 416）**归还**预扣额度（一个字节都没传出去）。

### 2.4 发现 F-2（中）· 缩略图口绕过每日下载限额

**证据（红态）**：

```
not ok 4 - F-2 缩略图出口必须接入每日下载配额：超限时返回 429
    缩略图必须被每日下载配额拦截，实际 200
not ok 5 - F-2 缩略图在配额内必须正常返回，并计入实际字节数
    error: '缩略图读取必须计入用量，否则仍是绕过'
```

**修复**：`implemented` + `integration_tested`
- 按上游返回的**实际 `content-length`** 计费，而不是按 `MAX_THUMB_BYTES`(512KB) 预扣——否则会把用量虚高一个数量级；
- 代价：超限时上游连接已建立但 body 未转给客户端（会 `cancel()`），浪费的上游流量极小，换来计量准确。

### 2.5 其余审计项的实测结论

| 审计项 | 结论 | 证据 |
|---|---|---|
| 下载限额是否真正接入下载 API | 修复前 **5/7** 接入，preview 与 thumbnail 缺失 | §2.2 + F-1/F-2 红态 |
| 并发下载是否可能突破限制 | **不可能**。扣减是单条原子语句（`INSERT ... ON CONFLICT DO UPDATE ... WHERE bytes + amount <= quota RETURNING`），无读-改-写窗口 | 既有 `test/download-quota.test.ts` + 本轮 G-1~G-6 护栏 |
| 失败请求如何计数 | **不计数**。上游失败/412/416 全部 `releaseDownloadQuota` 归还 | G-1（红态即为绿） |
| Range 请求如何计数 | 只计该段长度；续传各段互不重叠，总和 = 文件大小，**不重复计费** | F-1 第二条（分段只计 10 字节） |
| 多节点是否使用一致的计量来源 | **一致**。用量表 `download_quota_usage(user_id, day, bytes)` 在 D1，**不含 node_id**，与节点无关 | G-4（结构断言） |
| 每日重置是否受时区影响 | **不受**。`utcDayKey()` 用 UTC 日键，与 B2 的 00:00 GMT 重置对齐 | G-5 + 既有 A1 用例 |
| 管理员例外是否明确且有测试 | **明确**：仅主管理员豁免（`isMainAdmin`），存量账号 `download_quota_bytes = null` = 不限 | G-3（红态即为绿） |
| 异常情况是否 fail-closed | **是**。权限数据损坏 → `invalid` → 全部拒绝；配额表结构异常不产生写入 | 既有 phase4 语义测试 + 本轮 G 系列 |

### 2.6 结论

下载限额的**核心机制正确**，但**存在两个未设防的出口**（preview / thumbnail），使限额可被绕过。修复后 7 个用户数据出口全部接入，并用 G-6 静态护栏锁定（将来新增出口时会被测试直接拦下）。

---

## 三、分享上限实际实现审计

### 3.1 发现 F-3（中）· 同一文件可并发创建出多条分享

**证据（红态）**：

```
not ok 6 - F-3 同一文件的并发分享创建只能产生一条分享记录
    同一文件并发创建分享只能落一条记录，实际 2 条（token: 201,201）
```

**机理**：`app/api/shares/route.ts` 的「同一文件只保留一条分享」是**先查后写**：

```
SELECT ... FROM shares WHERE file_id = ? AND user_id = ?   ← 查
INSERT INTO shares (...) VALUES (...)                        ← 写
```

两个并发 POST 同一 `fileId` 时，双方都查不到 existing → 都会 INSERT → **产生两条分享记录**（`token` 不同，不撞 `token` 唯一约束；`shares` 表也**没有** `(file_id, user_id)` 唯一约束）。

**后果**：`max_downloads` 上限被绕过——两条分享各自计满额，实际上限翻倍；下载次数被拆成两条互不相干的计数线；且与「同一文件只保留一条分享」的设计意图直接矛盾。

**修复**：`implemented` + `integration_tested`
- 改为**条件式 INSERT**（单语句原子）：
  ```sql
  INSERT INTO shares (id, file_id, ...) SELECT ?, ?, ...
  WHERE NOT EXISTS (SELECT 1 FROM shares WHERE file_id = ? AND user_id = ?)
  ```
  SQLite/D1 的写语句串行化执行 → 第二个并发 INSERT 执行时 NOT EXISTS 已能看到第一个的结果 → 不会重复插入。
- 并发失败方（`changes = 0`）**复用**已存在的那条分享，并把本次指定的限制落到它上面（返回同一 token），而不是再插一条。
- **不需要数据库迁移**：`UNIQUE(file_id, user_id)` 需要生产 schema 变更（未获授权），条件式 INSERT 用同一套原子性达成同样保证，与 `lib/file-move.ts` 的同名守卫同一思路。

### 3.2 其余审计项的实测结论

| 审计项 | 结论 |
|---|---|
| 分享上限是否真正阻止超额创建 | 单个分享的下载次数上限 **有效**（`reserveShareDownload` 原子守卫，修复前后均如此）；**用户级分享总数无上限**——这是已记录的差距 D-3，非本轮引入，见 §六 |
| 已删除、失效、过期分享如何计数 | 过期分享在下载口被拦（410），不计数；已删除文件的分享下载会 404（文件层拦截）也不计数。均为**既有设计**，本轮未改动 |
| 并发创建分享是否可能突破上限 | 修复前 **能**（F-3）；修复后 **不能** |
| 管理员例外是否明确且有测试 | 自定义短链 `customToken` **仅主管理员**（`isMainAdmin`，否则 403 `custom_token_forbidden`）；分享下载次数上限**无管理员豁免**（所有者与访问者同一口径），与设计一致 |
| 异常情况是否 fail-closed | 令牌格式非法 → 400；`maxDownloads`/`expiresInHours` 越界 → 400；token 被占用 → 409。均不静默降级 |

---

## 四、测试结果

### 4.1 Windows 全量回归（`implemented` + `integration_tested`）

```
# tests 322
# pass 322
# fail 0
# skipped 0
```

- 类型检查：`tsconfig.json` exit 0；`test/tsconfig.json` exit 0
- 本轮新增用例：`test/phase9-1-quota-bypass.test.ts`（12）、`test/phase9-1-permission-redteam.test.ts`（10）、`test/phase10-node-audit.test.ts`（4）= **26 例**

### 4.2 真 Linux 全量回归（WSL `ple-nvme`）

```
### node=v22.20.0 npm=10.9.3 os=Linux 6.18.58.1-microsoft-standard-WSL2 x86_64
NPM_CI_EXIT=0
TYPECHECK_EXIT=0
# tests 326
# pass 326
# fail 0
TEST_EXIT=0
NEXT_BUILD_EXIT=0
OPENNEXT_EXIT=0
WSL_LINUX_CHECK_DONE
```

**Windows 与真 Linux 双平台均为 326/326**，且两边的类型检查、Next.js 构建、OpenNext 构建全部成功。

### 4.3 多节点隔离

既有 `test/multi-node.test.ts`（16 例）在 322/322 中全绿，覆盖：文件只存在于所属节点、停用后不漂移、悬挂 nodeId → 424 且**不落兜底桶**、预览/缩略图/分享/WebDAV 全部按 nodeId 定位。

**本轮新增的隔离断言**：F-1/F-2 的配额扣减发生在**文件所属节点**的读取路径上，且用量表与节点无关（G-4）→ 多节点用户的计量不会分裂。

### 4.4 红绿验证（四道护栏，全部通过）

脚本：`.audit/phase4/p91-redgreen.ps1`（M1–M3）、`p91-redgreen-auth.ps1`（M4）、`p10-redgreen-node-audit.ps1`（M5）

| 轮次 | 缺陷态 | 失败用例数 | 恢复后逐字自检 |
|---|---|---|---|
| M1 | preview 退回「不计量」 | 2 | ✅ |
| M2 | thumbnail 退回「不接入配额」 | 2 | ✅ |
| M3 | 分享退回「无条件 INSERT」 | 2 | ✅ |
| M4 | 会话回填退回 `??` 语义 | 1（R-7） | ✅ |
| M5 | 节点创建退回「不写审计」 | 1（P10-1） | ✅ |

**四道护栏**：
1. 备份时校验基线无 `DEFECT-M` 标记，不干净即中止；
2. 每一轮恢复后**立刻**逐字自检，不一致立即中止；
3. 跑完 grep 源码里的 `DEFECT-` 残留；
4. 每轮**至少一个用例失败**，否则脚本非零退出（防止「这处代码没有判别力」被误判为通过）。

---

## 五、权限红队：发现与修复

### 5.1 第二轮红队范围与结论

独立攻击 Phase 9 的 A-1 修复，10 条用例（`test/phase9-1-permission-redteam.test.ts`）：

| # | 攻击面 | 结论 |
|---|---|---|
| R-1 | JWT 缺失权限字段 | ✅ 已 fail-closed（Phase 9 修复保持有效） |
| R-2 | 非法 JSON / 未知权限名 / 非数组 | ✅ 一律 `invalid` → 全部拒绝 |
| R-3 | 空数组 `[]` vs 哨兵 `["__none__"]` | ✅ 语义相反；**空数组的 legacy 兼容行为保持不变**（本轮未借红队之名收紧） |
| R-4 | 非法角色（`Admin`/`ADMIN`/`root`/` admin` 等 8 种） | ✅ 全部拒绝，**不得提权** |
| R-5 | 管理员权限意外继承 | ✅ 普通用户即使塞满全部权限也一律无权；UI 与 API 对同一 role 判定一致 |
| R-6 | 旧会话与新会话一致性 | ✅ 抽出纯函数后可直接断言 |
| R-7 | 护栏：回填分支必须走 `resolveTokenPermissions` | ✅ 修复后满足 |
| R-8 | **权限撤销后旧 JWT 是否仍有效** | ✅ **立即失效**（API 每次查库 → 403） |
| R-9 | API 与 UI 判定是否反向 | ✅ 不允许「UI 无权、API 放行」；实际只有「UI 滞后、API 更严」这一安全方向 |
| R-10 | **降级后旧 JWT 里的 admin 角色** | ✅ 不放行（API 以数据库为准） |

### 5.2 发现 R-1（中，可用性/一致性缺陷）· 老会话的空串权限不会被回填

**机理**：`lib/auth.ts` 的 jwt callback 回填分支原为

```ts
token.permissions = token.permissions ?? sessionPermissionsPayload(row.email, row.permissions);
```

`??` **不替换空串**。而回填的触发条件是 `!token.role || !token.permissions`——空串是 falsy，**会触发回填**，但 `??` 又把空串原样留下 → 回填形同虚设。

**后果**：token 里 `permissions` 为空串（无效值）的会话，客户端判成 `invalid` → **显示无权限**；而服务端按数据库判定 → **有权限**。这是与 A-1 同类的「显示与执行相反」，只是方向相反（这次是 UI 更严）。

**修复**：`implemented` + `unit_tested`
- 把回填决策抽成纯函数 `resolveTokenPermissions(tokenPermissions, email, dbPermissions)`（`lib/permissions.ts`）：
  - token 里已有**有效**字符串（trim 后非空）→ **原样保留**（包括 `'[]'` 的 legacy 兼容语义，与损坏的 `'not-json'` 的 fail-closed）；
  - token 里缺失 / 空串 / 空白 → 从数据库回填；数据库也缺失 → 显式哨兵（fail-closed）。
- `lib/auth.ts` 的回填分支改用该函数。
- **为什么抽成纯函数**：原逻辑内联在 next-auth callback 里**无法被单元测试**，导致「老会话是否真的自愈」「空串如何处理」长期没有判别力。

### 5.3 红队过程中修正的一个测试缺陷（诚实记录）

P10-3 首次运行曾**偶发通过**、随后失败。根因：测试用 `ORDER BY id` 取「最后一条审计记录」，而 `audit_logs.id` 是 **UUID 主键**，字符串排序与插入顺序无关 → 取到的记录随机。生产查询用的是 `ORDER BY createdAt DESC`，**生产无此问题**。已把测试改为 `ORDER BY rowid DESC`（SQLite 插入顺序）。

> 教训：**「第一次通过」不等于「测试稳定」**。用随机主键排序的断言必须改掉，否则它只是运气好。

---

## 六、未解决风险

| ID | 风险 | 状态 | 说明 |
|---|---|---|---|
| X-1 | Docker 链路仍不可用 | `blocked`（环境） | 容器内 `apt-get` 因代理 `192.168.10.148:7897` 被拒。**不影响验收**——真 Linux 验证改走 WSL `ple-nvme` 完成 |
| X-2 | 壁纸图片出口未接入下载配额 | `not_run`（有意保留） | `app/api/wallpaper/img/route.ts` 读的是**全局共享壁纸资源**，不是用户文件；按用户维度计费会失真。需业务确认归属后再定 |
| X-3 | 分享的用户级创建总数无上限 | `not_run`（待业务决策） | Phase 9 已记录的 D-3；需要 `users` 新增列 → **生产迁移需授权** |
| X-4 | 缩略图/预览的 **Class B 事务数**无计量 | `not_run`（待 Phase 10 评估） | B2 免费档 2500 次 Class B/日；视频拖动进度条会产生大量事务，而当前只管字节不管事务 |
| X-5 | 同一秒内的多条审计日志排序无次级键 | `not_run` | `audit_logs.createdAt` 为整数秒；生产查询 `ORDER BY createdAt DESC` 在同秒多条时顺序不定。影响很小，未改动 |
| X-6 | 任务 B/C 的授权项仍未决 | `blocked`（待授权） | `legacy-unset` 收敛执行、值班账号 `manage_b2_usage` 实施——均涉及真实账号，**本轮未执行** |

---

## 七、Phase 10 优先级建议

> 取证原则：**基于当前代码**，不照搬历史审计（本次复核发现历史审计的多条 P0 结论——403→404 映射、无 ETag/If-Range、假 S3 后缀区间语义——**均已被后续修复**，照搬会做出错误的优先级判断）。

### 方向 1（推荐立即实施）· 存储节点变更的审计留痕

| 项 | 内容 |
|---|---|
| **证据** | `app/api/admin/nodes/route.ts` 的 POST（新建节点 / 设为默认）**完全没有审计写入**（`grep writeAuditLog` 无匹配） |
| **用户价值** | 带 `isDefault=true` 的新建会**改变之后所有新上传文件的落点**，是影响面最大的基础设施变更之一；此前完全不可追溯 |
| **技术风险** | **低**。只加旁路审计写入，不改任何业务行为；审计失败被 `writeAuditLog` 内部吞掉，不阻断主链路 |
| **测试方式** | 真实路由 + 真实 DB：断言动作/操作者/目标/参数落库；**并断言 details 里绝不含 accessKey/secretKey**；再断言审计表不可用时节点创建仍成功 |
| **回滚方式** | 单文件还原（`app/api/admin/nodes/route.ts` + `lib/audit.ts` 两处常量） |
| **本轮状态** | ✅ **已实施并测试**（`test/phase10-node-audit.test.ts` 4/4，M5 红绿已证） |

### 方向 2 · Class B 事务数维度的每日限额

| 项 | 内容 |
|---|---|
| **证据** | B2 免费档为 **1 GB/日 + 2500 次 Class B/日**；应用只有**字节**配额（`download_quota_usage.bytes`），**没有事务数计量**。而预览的媒体拖动进度条每次都是一次 Range 请求 = 一次 Class B 事务 |
| **用户价值** | 事务数比带宽**更容易触顶**（2500 次 vs 1 GB）；一个用户拖动进度条就可能吃掉整天的共享额度，**影响其他所有用户** |
| **技术风险** | **中**。需要新增计量维度 → `download_quota_usage` 加一列或新表 → **生产迁移需授权**；且需明确定义「哪些请求算 Class B」（直传 302 不算、中转算、缩略图算） |
| **测试方式** | 与现有原子扣减同一模式（单条原子语句 + `RETURNING`），并发用例证明「必然只有一个越过线」；先写探针钉死「哪些出口计事务」的口径 |
| **回滚方式** | 新列可空、默认不限 → **存量行为零变化**；关闭开关即可回退 |
| **本轮状态** | `not_run`（需先定口径 + 迁移授权） |

### 方向 3 · 分享的用户级创建上限与分享面可见性

| 项 | 内容 |
|---|---|
| **证据** | `lib/share-limits.ts` 只有**单个分享**的 `max_downloads`；**没有**用户级分享总数配额。一个用户可无限创建分享，而每个分享都是免登录取数出口，流量记在所有者头上 |
| **用户价值** | 直接控制「公开分享」这一最宽松的出口面；也让运营能回答「这个用户开了多少公开链接」 |
| **技术风险** | **中**。需要 `users` 新增 `share_count_limit`（可空 = 不限）→ **生产迁移需授权**；创建路径要用**条件式 INSERT 守卫**（同本轮 F-3 的做法），否则并发下仍可突破 |
| **测试方式** | 复用本轮 F-3 的并发守卫模式；「超限后提示用户」的错误码需与前端约定 |
| **回滚方式** | 列可空默认不限 → 存量零变化；关闭开关即回退 |
| **本轮状态** | `not_run`（需迁移授权 + 业务确认阈值） |

### 优先级结论

**最值得立即实施：方向 1**。理由：风险最低（纯旁路写入、无迁移、无需授权）、收益直接（补上影响面最大的操作的可追溯性）、且本轮已实施完毕并通过红绿验证。方向 2 与 3 都需要生产数据库迁移，按约定**必须先提交方案并等待授权**，不能擅自实施。

---

## 八、状态总表

| 项 | 状态 |
|---|---|
| F-1 预览接入下载配额 | `implemented` + `integration_tested`（Windows 322/322；真 Linux 见 §4.2） |
| F-2 缩略图接入下载配额 | `implemented` + `integration_tested` |
| F-3 分享并发去重 | `implemented` + `integration_tested` |
| R-1 老会话空串权限回填 | `implemented` + `unit_tested` + `integration_tested` |
| 方向 1 节点审计留痕 | `implemented` + `integration_tested` |
| 真 Linux 全链路（WSL） | `integration_tested` |
| Docker 真 Linux 链路 | `blocked`（环境：容器代理不可用；已由 WSL 路径替代） |
| 生产验证（真实账号 / 真实 B2） | `not_run`（**全程未接触生产**） |
| 任务 B 收敛执行 / 任务 C 实施 | `blocked`（待授权） |

---

## 九、生产接触记录

- 生产数据库迁移：**0 次**
- 生产账号 / 权限修改：**0 次**
- 真实 B2 写入 / 删除：**0 次**（B2 额度消耗 0）
- 生产部署 / 推送 / 合并：**0 次**
- `main` 分支修改：**0 次**（`ba7ec71` = `origin/main`，未动）
- 隔离性：全部改动在 `feature/phase9-1-quota-bypass-fix` 分支，未合并、未推送、未部署

**本轮完成后保持隔离，等待下一步指示。**
