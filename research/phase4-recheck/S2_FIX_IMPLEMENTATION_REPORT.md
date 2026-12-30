# S-2 修复实施报告：`lib/permissions.ts` fail-open 缺陷的收敛

- **授权**：第四阶段复审授权后的继续修复指令（「一直修复」）
- **上游**：`S2_PERMISSION_FAIL_OPEN_ANALYSIS.md`（修复前的独立风险分析）
- **分支**：`fix/phase4-s1-s6-permissions` @ `53297fe`（在 S-1/S-6 提交 `8fb9168` 之上叠加）
- **执行时间**：2026-12-26 14:05 – 14:39 (+08:00)
  —— 代码编辑 14:07:21 – 14:20:03；红绿验证 14:15:08，**最终状态复跑 14:38:39**；
  Windows 回归 14:33:18 起；Docker 真 Linux 回归 14:38:28 落盘
- **性质**：真实执行的修复 + 真实执行的红绿验证 + 真实执行的双链路回归
- **生产环境接触**：**0 次**

---

# 结论

S-2 已从「**静默的、方向相反的授权事故**」收敛为「**状态明确、可解释、可逐账号收敛**」：

| 项 | 修复前 | 修复后 |
|---|---|---|
| 清空权限（界面「无权限」） | 静默授予**全部**权限 | 写入**显式无权限**哨兵 → 立即零权限 |
| 权限数据损坏 | 静默授予**全部**权限，无任何日志 | **fail-closed** → 零权限，且界面标红「权限数据异常」 |
| 「提升为管理员」 | 静默变成**授予超级管理员** | **必须显式落定权限**；未指定则显式无权限，并提示补配 |
| 界面显示 vs 后端执行 | **相反**（显示无权限，实为全部权限） | **一致**：弹窗显示实际生效权限，任何账号都不会出现显示与执行相反 |
| 普通用户 | 无法利用（0/5） | 仍然无法利用（0/5） |
| 存量账号 | — | **零破坏**：从未配置过的管理员仍按全部权限对待，可逐个在界面上收敛 |

---

## 1. 核心设计：四态模型

问题出在「`permissions` 是空数组」这一种取值上同时承担了两种语义：

| 旧语义 | 库里的值 | 想要的含义 |
|---|---|---|
| 「从未配置过」（旧版兼容） | `[]` | 全部权限（0007 迁移回填的默认值） |
| 「显式不要任何权限」 | `[]`（界面「无权限」写出来的） | 零权限 |

两者在库里长得一模一样，于是后端只能二选一——旧实现选了「全部权限」，结果**界面显示与后端执行相反**。

修复引入显式哨兵，把两者彻底分开：

| 状态 | 库里的值 | 后端判定 | 界面显示 |
|---|---|---|---|
| `legacy-unset` | `[]` | 全部权限（**兼容存量，零破坏**） | 「未配置 · 等同全部权限」（黄标） |
| `explicit-none` | `["__none__"]` | **零权限** | 「无权限」 |
| `granted` | `["manage_nodes_read", ...]` | 精确匹配 | 按模块显示 无/只读/读写 |
| `invalid` | 非法 JSON / 非数组 / 未知项 | **零权限（fail-closed）** | 「权限数据异常」（红标） |

### 1.1 为什么 `legacy-unset` 仍然按「全部权限」处理

`users.permissions` 列由 `0007_mushy_betty_brant.sql` 引入：

```sql
ALTER TABLE `users` ADD `permissions` text DEFAULT '[]' NOT NULL;
```

**所有从未显式配置过权限的历史管理员，行内值都是 `'[]'`。** 如果直接把「空数组」改判为「零权限」，这些账号会在一次发布里集体失去后台访问——而主管理员事先毫不知情。

本次选择的路径是：

1. **新的写入不再产生歧义**：写路径把「空集合」表达成哨兵；
2. **存量保持不变**：legacy-unset 仍按全部权限判定 → **零破坏**；
3. **让存量的歧义变得可见**：人员列表对 legacy-unset 账号显示黄色徽标「未配置 · 等同全部权限」，权限弹窗给出明确说明；
4. **给主管理员一条收敛路径**：在权限弹窗里保存一次，就落成 `explicit-none` 或 `granted`，歧义消失。

**最终状态不需要任何数据迁移**：当主管理员把每个存量账号都保存过一次后，库里不再有 `'[]'`，`legacy-unset` 分支自然不再被命中，整个体系就是全 fail-closed。

---

## 2. 变更清单

### 2.1 生产代码（8 个文件，+275 / −42）

| 文件 | 变更 | 性质 |
|---|---|---|
| `lib/permissions.ts` | **核心**：新增 `NO_PERMISSION` 哨兵、`PermissionState` 四态、`parsePermissionState()`、`serializePermissionAssignment()`、`sessionPermissionsPayload()`；`hasPermission()` 改为按四态判定 | 权限模型 |
| `app/api/admin/users/[id]/permissions/route.ts` | 写路径改用 `serializePermissionAssignment(next)`（空集合 → 哨兵）；GET 返回 `permissionsState`；审计日志补记前后状态 | 写路径 |
| `app/api/admin/users/[id]/route.ts` | `promote` **必须显式落定权限**：带 `permissions` 则按它落定，不带则落成显式无权限；响应带 `permissionsConfigured` | 提权路径 |
| `app/api/admin/users/route.ts` | 人员列表每行返回 `permissionsState` | 可观测性 |
| `lib/auth.ts` | 会话/JWT **携带数据库原始权限字符串**（非主管理员），不再重新序列化成有损列表 | 同源判定 |
| `app/admin/users/page.tsx` | 角色列新增 legacy-unset 黄标 / invalid 红标；权限弹窗新增两条状态说明；提升后提示补配权限 | 界面 |
| `app/settings/page.tsx` | 客户端壁纸权限判定由 fail-open 写法改为 `hasPermission` | 客户端一致性 |
| `lib/wallpaper.tsx` | 同上 | 客户端一致性 |

### 2.2 测试（2 个文件）

| 文件 | 变更 |
|---|---|
| `test/phase4-permission-semantics.test.ts` | **新增 26 例**（A 纯函数四态 2 例 / B hasPermission 矩阵 6 例 / C 序列化 3 例 / D 集成写路径 4 例 / E 提升路径 3 例 / F 回归 5 例 / G 静态护栏 3 例） |
| `test/helpers/auth-session.ts` | 新增 `actAsUserId()`，可指定任意 users 行作为当前操作者（用于构造任意权限状态的账号） |

### 2.3 未触及

| 范围 | 核对 | 结果 |
|---|---|---|
| 迁移 SQL / 快照链 / `_journal.json` | `git diff --stat -- drizzle/` | **空** ✅ |
| 下载核心（`app/api/download`、`lib/webdav`、`app/api/upload`、`lib/storage*.ts`） | `git diff --stat` | **空** ✅ |
| S-1 的修复（Class B POST 权限） | 未改动该文件；F5 用例专门断言其未被波及 | ✅ |
| RBAC 表结构 | 未新增权限项、未改 schema | ✅ |

### 2.4 仓库级配套变更（非功能性）：根 `.gitattributes`

**问题**：本仓库 `core.autocrlf=true` 且原先没有根 `.gitattributes`。同一份文件在
Windows 工作区可能是 CRLF、在仓库 blob 里是 LF，导致 `SHA256SUMS.txt` 里记录的
**源文件哈希无法在全新检出后复算**——实测 34 项里有 **7 项不符**。

**做法**（提交 `6353ab3`）：新增根 `.gitattributes`，把本轮交付实际改动过的
**12 个源文件** + `.gitattributes` 自身声明为 `text eol=lf`：

```
.gitattributes                   text eol=lf
app/admin/users/page.tsx         text eol=lf
app/settings/page.tsx            text eol=lf
app/api/admin/users/**           text eol=lf
app/api/admin/usage/class-b/route.ts text eol=lf
lib/permissions.ts               text eol=lf
lib/auth.ts                      text eol=lf
lib/wallpaper.tsx                text eol=lf
test/helpers/auth-session.ts     text eol=lf
test/phase4-permission-auth.test.ts     text eol=lf
test/phase4-permission-semantics.test.ts text eol=lf
test/class-b-monitor.test.ts      text eol=lf
test/phase4-combined.test.ts      text eol=lf
```

> `app/api/admin/users/[id]/...` 在 `.gitattributes` 中按 gitignore 规则会被当成
> **字符类**（`[id]` = 单字符 i 或 d），因此统一用 `app/api/admin/users/**` 覆盖。

**影响边界**：只改变这些文件在**工作区**的行尾呈现；**仓库内 blob 内容不变**
（`git ls-files --eol` 显示 blob 本来就是 LF），`git diff` 无变化，无功能影响。

---

## 3. 三个关键设计决策

### 3.1 `serializePermissions` 与 `serializePermissionAssignment` 必须分开

`serializePermissions` 在修复前有**两个**用途，且语义要求相反：

| 用途 | 要求 | 修复后的做法 |
|---|---|---|
| 写 `users.permissions` 列 | 空集合要表达成「显式无权限」 | 新增 `serializePermissionAssignment()`：空集合 → `["__none__"]` |
| 构造会话/JWT 载荷 | **不能**改变语义（否则老账号的载荷会变成「无权限」） | `serializePermissions()` **保持原样**（空 → `"[]"`） |

如果图省事直接改 `serializePermissions`，会造成两个后果：权限写路径仍写 `'[]'`（缺陷没修掉），且**所有存量管理员的 JWT 载荷会从 `"[]"` 变成 `["__none__"]`**，客户端立即判定为无权限——**管理员被自己的会话锁在后台外**。

护栏用例 G1 静态断言写路径必须用 `serializePermissionAssignment`，防止以后再被合并回去。

### 3.2 JWT 必须携带**数据库原始字符串**

旧代码在签发会话时把权限重新序列化：

```ts
permissions: serializePermissions(
  isMainAdmin(row.email) ? [...PERMISSIONS] : parsePermissions(row.permissions),
),
```

`parsePermissions` 是**有损**的——它会把哨兵过滤掉、把「显式无权限」和「从未配置」都压成 `[]`。于是携带 `"[]"` 的客户端无法区分这两种状态，只能靠「空 = 全部权限」这个 fail-open 规则去猜——**这正是界面显示与后端执行相反的根源**。

修复后携带原始字符串：

```ts
permissions: sessionPermissionsPayload(row.email, row.permissions)
// 主管理员 → 全部权限；其余 → 数据库原始字符串原样透传
```

客户端与服务端拿到**同一份数据**，用**同一个** `parsePermissionState()` 解析，判定必然一致。

### 3.3 客户端的 fail-open 写法必须一并收掉

`app/settings/page.tsx` 与 `lib/wallpaper.tsx` 里各有一处：

```ts
perms.length === 0 || perms.includes("use_custom_wallpaper")   // ← 空 = 放行
```

这与服务端的 fail-open 是同一个坑。修复后改为统一调用 `hasPermission()`，客户端与服务端共用一套判定。

### 3.4 权限弹窗必须显示「实际生效的权限」，而不是数组的字面值

这是实现过程中发现的一个**容易造成二次伤害**的坑。

`legacy-unset` 账号的 `permissions` 数组字面值是 `[]`，而 `moduleLevel([])` 返回 `"none"`。如果弹窗照字面值渲染，主管理员会看到「无权限」，点一次保存就会把 `next` 写成空数组 → 哨兵 → **一个原本拥有全部权限的账号被瞬间锁死在后台外**。

修复：弹窗展示的是**实际生效**的权限：

```ts
const effective: Permission[] =
  u.permissionsState === "legacy-unset" ? [...PERMISSIONS] : u.permissions;
```

于是 legacy-unset 账号在弹窗里显示为「读写 / 读写 / 壁纸开」——**与后端实际行为完全一致**。主管理员点保存会把它固化成一份显式的等价权限（行为不变、歧义消失），再自行调整即可。

这同时把「界面显示与后端执行相反」这条从「存量账号仍然存在」变成了「**任何账号都不会出现**」。

---

## 4. 三条触发路径的关闭情况

| 路径 | 修复前 | 修复后 | 关闭方式 |
|---|---|---|---|
| **A. 提升为管理员 = 授予超级管理员** | `promote` 只改 role，`permissions` 保留注册默认 `'[]'` → 5/5 全部权限 | `promote` **必须显式落定权限**：带 `permissions` 则按它落；不带则落成显式无权限（响应 `permissionsConfigured=false` 提示补配） | ✅ 代码层关闭 |
| **B. 清空权限 = 授予全部权限** | 界面「无权限」写 `'[]'` → 5/5 全部权限，而界面显示「无权限」 | 写哨兵 → **零权限**；界面显示与执行一致 | ✅ 代码层关闭 |
| **C. 权限数据损坏 = 静默全权** | 解析失败 → `[]` → 5/5 全部权限，无任何日志 | 解析失败 → `invalid` → **零权限（fail-closed）**，界面标红「权限数据异常」 | ✅ 代码层关闭 |
| **D. 存量账号的显示与执行相反** | 界面显示「无权限」，后端给全部权限 | 权限弹窗显示**实际生效**的权限（读写/读写），与后端完全一致；列表保留黄色徽标说明「从未配置」 | ✅ **已消除**（见 §3.4） |

---

## 5. 红绿验证（真实捕获输出）

证据：`.audit/phase4/s2-red-green-verification.log`
脚本：`.audit/phase4/run-s2-red-green.ps1`（可重跑）

**方法**：把三处生产代码临时改回缺陷态（`explicit-none`/`invalid` 不再拒绝、写路径写 `'[]'`、`promote` 不落权限），运行 S-2 语义测试，记录失败用例；随后恢复并复跑。

### 红（缺陷态）

```
not ok  5 - B3 hasPermission：explicit-none 一律拒绝（S-2 核心修复点）
not ok  6 - B4 hasPermission：权限数据非法一律拒绝（fail-closed）
not ok 12 - D1 权限管理 API：清空权限 → 写入哨兵 → 目标账号立即失去全部管理权限
not ok 16 - E1 promote（未带 permissions）→ 落成显式无权限，绝不静默授予全部权限
not ok 17 - E2 promote（带 permissions）→ 按给定权限落定并立即生效
not ok 18 - E3 demote 不改变 permissions，但 role=user 后一律无权限
not ok 20 - F2 回归：权限数据损坏的账号按无权限处理（fail-closed）
not ok 24 - G1 护栏：写路径必须用 serializePermissionAssignment
not ok 25 - G2 护栏：promote 必须显式落定权限
# tests 26 / # pass 17 / # fail 9
RED_EXIT=1
```

### 绿（修复态）

```
ok 1 … ok 26
# tests 26 / # pass 26 / # fail 0
GREEN_EXIT=0

--- 恢复校验 ---
  三个文件均与修复版本逐字一致：True
```

**判别力说明**：失败的 9 例精确覆盖三条触发路径与两个 fail-closed 分支；其余 17 例（含主管理员、普通用户、legacy-unset 兼容、S-1 联动）**在缺陷态下仍通过**，说明新用例没有制造假阳性，也没有把既有正确行为误判为失败。

### 5.1 最终状态复跑（14:38:39）

仓库根 `.gitattributes` 引入后（见 §2.4），在**最终代码状态**上重跑同一脚本，结论完全一致：

```
时间: 2026-12-26 14:38:39 +08:00
not ok  5 - B3    not ok  6 - B4    not ok 12 - D1
not ok 16 - E1    not ok 17 - E2    not ok 18 - E3
not ok 20 - F2    not ok 24 - G1    not ok 25 - G2
# tests 26 / # pass 17 / # fail 9   RED_EXIT=1
# tests 26 / # pass 26 / # fail 0   GREEN_EXIT=0
  三个文件均与修复版本逐字一致：True
```

> 复跑同时证明：行尾规范化与 `.gitattributes` 的引入**没有改变任何权限判定行为**
> （缺陷态仍然精确失败同样 9 例），且脚本仍能把三个生产文件**逐字还原**（`已恢复=True`）。

---

## 6. 回归

### Windows（Node v22.24.0）

`.audit/phase4/recheck-windows-regression.log`（**14:33:18 起跑**，在最终状态上复跑）：

```
TYPECHECK_EXIT=0
# tests 216
# pass 216
# fail 0
# skipped 0
TEST_EXIT=0
```

### Docker 真 Linux（debian:bookworm + Node v22.20.0）

`.audit/phase4/recheck-linux-integration.log`（**14:38:28 落盘**，在最终状态上复跑）：

```
NPM_CI_EXIT=0
TYPECHECK_EXIT=0
# tests 216 / # pass 216 / # fail 0
TEST_EXIT=0
NEXT_BUILD_EXIT=0
OPENNEXT_EXIT=0
DOCKER_LINUX_CHECK_DONE
```

### 用例数量演进

| 阶段 | 用例数 | 增量 |
|---|---|---|
| 第四阶段审计后（`8553243`） | 172 | — |
| S-1/S-6 修复后（`8fb9168`） | 190 | +18（鉴权矩阵） |
| **S-2 修复后** | **216** | **+26（权限语义）** |

**既有 190 个用例无一失败、无一被跳过。**

---

## 7. 遗留项：存量账号盘点清单（**不阻塞，但需人工做一次**）

修复后 `legacy-unset`（`'[]'`）仍按全部权限对待。**这不是遗漏，而是刻意的零破坏选择**——直接改判会让所有历史管理员集体失权。主管理员需要逐个把它们收敛。

### 7.1 盘点（只读）

```sql
-- 未配置过的管理员账号（当前仍按全部权限对待）
SELECT id, email, role FROM users
WHERE role = 'admin' AND permissions = '[]';

-- 权限数据异常的账号（当前按零权限处理，需要修复）
SELECT id, email, role, permissions FROM users
WHERE role = 'admin' AND permissions IS NOT NULL AND permissions <> '[]'
  AND json_valid(permissions) = 0;
```

### 7.2 收敛（两种方式，任选）

| 方式 | 操作 | 结果 |
|---|---|---|
| **界面操作（推荐）** | 打开「人员管理」→ 找到带黄色徽标「未配置 · 等同全部权限」的账号 → 点「权限」→ 弹窗显示的是它**当前实际生效**的权限（读写/读写）→ 按实际职责调整 → 保存 | 落成 `granted`；若刻意不给权限，勾成全部「无权限」后保存即落成 `explicit-none` |
| **SQL 直改** | `UPDATE users SET permissions = '["manage_nodes_read"]' WHERE id = '<id>';` | 落成 `granted`；**不要**手写 `'[]'` |

> ⚠️ 手工执行 SQL 时**不要**写 `'[]'`——那仍然是「从未配置」，会继续按全部权限对待。要写显式集合，或写 `'["__none__"]'` 表示显式无权限。

### 7.3 收敛完成的判据

```sql
-- 期望返回 0 行
SELECT id, email FROM users WHERE role = 'admin' AND permissions = '[]';
```

返回 0 行即表示系统内**不再存在歧义状态**，整个权限体系即为全 fail-closed。

---

## 8. 兼容性影响

| 影响面 | 影响 | 处置 |
|---|---|---|
| 存量从未配置过的管理员 | **不受影响**，仍按全部权限 | 在界面上逐个保存即收敛（§7） |
| 主管理员 | **不受影响**（`isMainAdmin()` 最前短路） | 无需改动 |
| 非 admin 账号 | **不受影响**（`role !== 'admin'` 判定更早） | 无需改动 |
| 刚刚被提升的账号 | ⚠️ **行为变化**：现在默认无任何权限，需主管理员补配 | 界面已提示；API 支持在 promote 请求里带 `permissions` 一步完成 |
| 已有 JWT（升级前签发） | 载荷仍是旧的 `"[]"` 形式 → 语义不变 | 重新登录即拿到新载荷；服务端始终以数据库为准，不受影响 |
| 壁纸权限 | 判定方式改变，但结果与后端一致 | 无需操作 |
| 数据库 schema | **不变**（不新增列、不新增权限项、不需要迁移） | 无 |
| 回滚成本 | 只需回退代码，**数据库无需回滚**（新增的哨兵值对旧代码而言只是「未知项」，会被 `parsePermissions` 过滤掉 → 空数组 → 旧语义「全部权限」） | ⚠️ 注意：回滚后哨兵会重新退化为「全部权限」，**回滚等于退回缺陷态** |

---

## 9. 变更后四态行为矩阵（实测）

```
=== parsePermissionState ===
NULL                        -> legacy-unset
undefined                   -> legacy-unset
""                          -> invalid
"[]"                        -> legacy-unset
"[ ]"                       -> legacy-unset
["__none__"]                -> explicit-none
["__none__","manage_nodes_read"] -> explicit-none   （哨兵优先）
["manage_nodes_read"]       -> granted
not-json                    -> invalid
"{}"                        -> invalid
"null"                      -> invalid
"manage_nodes_read"（裸字符串）-> invalid
["bogus_permission"]        -> invalid
["manage_nodes_read","bogus"] -> granted

=== hasPermission ===
role=user（任何 permissions）      -> 0/5 全部拒绝
role=admin + explicit-none        -> 0/5 全部拒绝
role=admin + invalid              -> 0/5 全部拒绝（fail-closed）
role=admin + legacy-unset         -> 5/5 全部允许（存量兼容）
role=admin + granted              -> 精确匹配，写隐含读
主管理员（任何 permissions）        -> 5/5 全部允许
```

> 注：上表来自 `test/phase4-permission-semantics.test.ts` 的 A1 / B1–B6 用例（真实调用生产代码的纯函数）。

---

## 10. 模块状态

| 模块 | 状态 | 理由 |
|---|---|---|
| S-2 权限语义修复 | `integration_tested` | 生产代码实改；四态纯函数 + 真实路由集成测试 26 例；红绿验证证明用例有判别力 |
| 存量账号收敛 | `not_run` | 需主管理员逐账号确认应得权限，属人工操作（清单见 §7） |
| 客户端与服务端判定同源 | `integration_tested` | JWT 携带原始字符串 + 两处客户端 fail-open 收口；F1–F4 回归用例覆盖 |
| 联合迁移 / 快照链 | `integration_tested` | 文件零改动；链 15 条 0 断链；`generate` → `No schema changes` |
| 下载核心 | `integration_tested` | 零 diff；随 216 个用例全绿 |
| 生产环境 | `not_run` | 本轮未接触生产 |

---

## 11. 证据文件

| 文件 | 内容 |
|---|---|
| `.audit/phase4/s2-red-green-verification.log` | **S-2 红绿验证真实捕获输出**（红 9 例失败 / 绿 26 例全过 / 三个文件逐字还原） |
| `.audit/phase4/run-s2-red-green.ps1` | 红绿验证脚本（可重跑；用 .NET 文件 API，规避 `[id]` 通配符） |
| `.audit/phase4/s2-behavior-probe.txt` | **修复前**的行为矩阵实测输出（本次分析的原始依据） |
| `.audit/phase4/s2-behavior-probe.ts` | 修复前的行为矩阵探针脚本 |
| `.audit/phase4/recheck-windows-regression.log` | Windows 全量回归（216/216） |
| `.audit/phase4/recheck-linux-integration.log` | Docker 真 Linux 全链路（216/216 + 3 个构建 EXIT=0） |
| `.audit/phase4/snapshot-chain-verify.txt` | 快照链复核（15 条 0 断链） |
| `test/phase4-permission-semantics.test.ts` | 新增 26 例语义测试 |
| `research/phase4-recheck/SHA256SUMS.txt` | 35 项完整性清单（含 §2.4 的根 `.gitattributes`） |

---

## 12. 清单可复算性复验（全新检出）

**为什么要复验**：`SHA256SUMS.txt` 里记录了本轮改动过的**源文件**哈希。如果不处理
行尾，同一份文件在 Windows 工作区是 CRLF、在仓库 blob 里是 LF，全新检出后哈希必然
不符——清单就成了「看起来有校验、实际不可复算」的摆设。

**做法**（根 `.gitattributes`，见 §2.4）→ 全新检出后逐项复算：

```powershell
git worktree add --detach F:\cloud-wt-verify docs/phase4-recheck
```

在 `F:\cloud-wt-verify` 下按 `SHA256SUMS.txt` 逐项比对：

| 项 | 结果 |
|---|---|
| 入库文件（4 份报告 + 2 份 `.gitattributes` + 14 个源文件） | **20 / 20 全部一致，mismatch = 0** |
| `.audit/phase4/` 原始证据（15 个） | 全新检出中不存在 —— **按设计如此**：该目录被 `.gitignore` 排除（内含 `d1-backup.sql` 明文凭据，绝不可入库），清单中该段已注明「仅存于本机」；其哈希在工作区已复算通过（`checked=35 mismatch=0 missing=0`） |
| 受覆盖文件的 CRLF 计数 | **21 个文件全部为 0**（纯 LF） |

**含义**：清单在任何平台重新检出后都可复算；它不是一次性快照，而是可长期验证的锚点。

---

## 关联文档

- `S2_PERMISSION_FAIL_OPEN_ANALYSIS.md` —— 修复前的独立风险分析（本报告的上游）
- `S1_S6_FIX_RECHECK_REPORT.md` —— S-1 / S-6 修复与复审
- `README.md` —— 本目录索引与最终结论
