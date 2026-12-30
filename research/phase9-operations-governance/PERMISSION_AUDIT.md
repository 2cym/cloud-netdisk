# Phase 9 · 任务 A：权限模型完整审计

**分支**：`docs/phase4-recheck`　**起点提交**：`872b5cf`
**审计方式**：沿调用链逐层核对**实际代码**，不依赖历史汇报；关键行为用探针实测（`.audit/phase4/p9-perm-probe.ts`）。
**生产接触**：0 次。

> 审计只读。本文件不包含任何修复；修复见任务 E 与 `TEST_REPORT.md`。

---

## 一、权限体系全貌

### 1.1 权限枚举（`lib/permissions.ts:32`）

| 权限 | 说明 |
|---|---|
| `manage_users_read` | 人员管理（只读） |
| `manage_users_write` | 人员管理（读写） |
| `manage_nodes_read` | 存储节点（只读） |
| `manage_nodes_write` | 存储节点（读写） |
| `use_custom_wallpaper` | 自定义壁纸权限 |

所有者集合共 **5 个**。存储形态：`users.permissions` TEXT，内容是 **JSON 字符串数组**。

### 1.2 角色（`lib/roles.ts`）

| 概念 | 定义 | 关键性质 |
|---|---|---|
| `Role` | `"user" \| "admin"` | 只此两种 |
| `MAIN_ADMIN_EMAIL` | `cymcmx@outlook.com` | **硬编码**，不可封禁/降级/删除 |
| `ADMIN_EMAILS` | `{MAIN_ADMIN_EMAIL}` | 邮箱白名单：命中即管理员，**即使数据库 `role` 被误改为 user** |
| `isAdminRole(role, email)` | `role === "admin" \|\| 白名单命中` | 二者取或 |
| `effectiveRole()` | 归一化为 `admin` / `user`，供 JWT 快照 | 前端与后端同源 |

### 1.3 角色与权限的关系

**角色是权限的必要条件，不是充分条件**（`lib/permissions.ts:207`）：

```
非 admin 角色 → 一律 false（早于任何权限解析）
```

即 `role=user` 的用户即使 `permissions` 里塞了 `manage_nodes_write` 也一律拒绝 —— **探针 A-2 已逐项验证 5 种输入全部拒绝**。这是防止「权限数据异常导致普通用户提权」的关键前置。

### 1.4 权限的四态模型（`parsePermissionState`，`lib/permissions.ts:144`）

| 状态 | 库里的值 | 判定 | 语义 |
|---|---|---|---|
| `legacy-unset` | `'[]'`（或列为 NULL） | **全部权限** | 0007 迁移回填的默认值，向后兼容 |
| `explicit-none` | `'["__none__"]'` | 无任何权限 | 显式哨兵 |
| `granted` | `'["manage_nodes_read", …]'` | 精确匹配 | 正常配置 |
| `invalid` | 坏 JSON / 非数组 / 全未知项 | **无任何权限（fail-closed）** | 数据损坏 |

判定优先级：**哨兵优先**（`["__none__","manage_nodes_write"]` 也判 `explicit-none`，取保守方向）→ 空数组判 `legacy-unset` → 非空但全未知项判 `invalid`。

### 1.5 `hasPermission()` 判定逻辑（`lib/permissions.ts:202`）

```
1. isMainAdmin(email)            → true（硬编码主管理员恒通过）
2. role !== "admin"              → false（早于权限解析；白名单邮箱已在 effectiveRole 里归一）
3. state = parsePermissionState  → 四态分派：
     explicit-none → false
     invalid       → false（fail-closed）
     legacy-unset  → true  ← 本阶段核心问题
     granted       → 精确匹配 + write 隐含 read
```

**write → read 隐含**（`lib/permissions.ts:220`）：`permission.endsWith("_read")` 时，检查对应的 `_write` 是否在集合里。探针 A-4 已验证：有 `manage_nodes_write` 即隐含 `manage_nodes_read`，但**不跨模块**（不会隐含 `manage_users_read`）。

---

## 二、实际调用链审计

### 2.1 服务端鉴权入口（`lib/authz.ts`）

| 函数 | 用途 | 是否以数据库为准 |
|---|---|---|
| `requireAdmin()` | 仅校验管理员角色 | ✅ 每次查库 |
| `requirePermission(p)` | 角色 + 细粒度权限 | ✅ 每次查库 |
| `requireApiUser(req)` | 开放 API：Bearer token 优先，回落 Cookie | ✅ 每次查库 |

三者共同点：**以数据库当前记录为准**，不走 JWT 快照 —— 因此后台降级/封禁对 API **立即生效**（`lib/authz.ts:43` 注释与实际一致，已核对 `loadUser()` 每次 `select`）。

**错误返回用显式联合类型而非 throw**（`lib/authz.ts:12`）：因为 App Router 的 route handler 抛出 Response 会被 rethrow 成 500 而非 401/403。这是正确的实现。

### 2.2 管理 API 的权限门（逐个核对）

| 路由 | 方法 | 用到的门 | 是否叠加 `isMainAdmin` |
|---|---|---|---|
| `admin/users` | GET | `manage_users_read` | ❌（任意管理员可读列表） |
| `admin/users/[id]` | POST | `manage_users_write` | ❌（但主管理员自身受 `main_admin_protected` 保护） |
| `admin/users/[id]/permissions` | GET/POST | `manage_users_write` | ✅ `super_admin_only` |
| `admin/nodes` | GET | `manage_nodes_read` | ❌ |
| `admin/nodes` | POST | `manage_nodes_write` | ❌ |
| `admin/usage/class-b` | GET / HEAD | `manage_nodes_read` | ❌ |
| `admin/usage/class-b` | POST | `manage_nodes_write` | ❌ |
| `admin/audit` | GET | `manage_users_read` | ✅ `super_admin_only` |
| `admin/shares` | GET | `requireAdmin()` | ✅ `super_admin_only` |
| `open/files`、`open/trash`、`open/upload` | 各方法 | `requireApiUser` | — 面向普通用户的开放 API，按文件归属过滤 |

**结论：管理 API 的读写分离一致**。此前审计发现的 S-1（`class-b` POST 误用 `_read`）与 S-3（`class-b` HEAD 完全无鉴权）**均已修复**（`app/api/admin/usage/class-b/route.ts:27`、`:112` 有明确的修复记录注释）。

### 2.3 客户端展示（与服务端同源）

| 位置 | 判定入口 | 说明 |
|---|---|---|
| `app/admin/layout.tsx:47` | `can(p) = p===null ? mainAdmin : hasPermission(sessUser,p)` | 菜单过滤；`permission=null` 的菜单（全站分享、审计日志）仅主管理员可见 |
| `app/admin/users/page.tsx:64` | `hasPermission(...)` | 按钮显隐 |
| `app/admin/nodes/page.tsx:76` | `hasPermission(...)` | 写操作按钮显隐 |
| `app/settings/page.tsx:47` | `hasPermission(...)` | 自定义壁纸入口 |
| `lib/wallpaper.tsx:232` | `hasPermission(...)` | 壁纸权限，注释明示「与服务端同一套判定」 |

`app/admin/layout.tsx` 的会话数据来自 **JWT**（`useSession()`），而服务端来自**数据库**。二者的差异性是本阶段唯一实质风险，见 §3 A-1。

### 2.4 会话载荷（`lib/auth.ts`）

`sessionPermissionsPayload(email, raw)`：主管理员 → 全部权限字符串；其余 → **数据库原始字符串保真透传**（`lib/permissions.ts:178`）。

设计意图正确：**携带原始字符串而非有损解析后的数组**，使客户端与服务端用同一份数据判定，避免「显示有权限、后端无权限」这类相反事故。

---

## 三、发现（按严重度）

### A-1（中）· JWT 缺失 `permissions` 时兜底为 `"[]"` → 客户端 fail-open 为全部权限

**位置**：`lib/auth.ts:71` 与 `lib/auth.ts:100`

```ts
token.permissions = (user.permissions as string | undefined) ?? serializePermissions([]);
session.user.permissions = (token.permissions as string | undefined) ?? serializePermissions([]);
```

`serializePermissions([])` 返回 `"[]"`，而 `"[]"` 在 `hasPermission()` 里被读成 **`legacy-unset` = 全部权限**。

**实测证据**（探针 `.audit/phase4/p9-perm-probe.ts` §A-1，全部 PASS）：

```
会话载荷兜底值 = []
  require(manage_users_read     ) -> 允许 ← 全部权限！
  require(manage_users_write    ) -> 允许 ← 全部权限！
  require(manage_nodes_read     ) -> 允许 ← 全部权限！
  require(manage_nodes_write    ) -> 允许 ← 全部权限！
  require(use_custom_wallpaper  ) -> 允许 ← 全部权限！
PASS  A-1 JWT 无 permissions 的 admin 拿到全部权限（fail-open 确认）
```

**影响面**：**仅客户端**。服务端 `requirePermission` 每次查库（§2.1），不受影响。因此实际后果是**界面显示与后端执行相反**：JWT 里缺 `permissions` 的管理员会看到全部管理菜单与写按钮，点下去才被 403。

**可达路径**：JWT 里 `permissions` 为假值（空串/undefined）时触发。`sessionPermissionsPayload` 对 `raw === null` 返回 `"[]"`，因此一个 `permissions` 列被写成 NULL 的账号（理论上列是 NOT NULL，但若历史数据或直连修改出现 NULL）会走这条兜底。真实场景概率低，但方向是 **fail-open**，与全站「数据异常则保守拒绝」的原则相反。

**与 S-2 的关系**：S-2 的核心（空数组=全部权限）已在服务端收敛为四态模型；**A-1 是同一根因在会话兜底路径上的残留**，未被 S-2 的修复覆盖。

### A-2（低，实为防护）· 非 admin 角色绝对拒绝 —— 已验证无提权

探针 §A-2 逐项验证：`role=user` 的账号在 `"[]"`、`["manage_nodes_write"]`、`not-json`、`"null"`、`""` 五种权限数据下 **全部拒绝**（拒绝数 = 5/5）。

**这是正确的防护**，记录在此以免后续有人误以为「权限数据异常会提权」。

### A-3（无影响）· `legacy-unset` 是当前唯一「fail-open」判定

四态中仅 `legacy-unset → true`。其来源已查清：**只有 0007 迁移**引入该列（`ALTER TABLE users ADD permissions text DEFAULT '[]' NOT NULL`），全仓库没有第二个迁移写 `permissions`（已核对 `drizzle/migrations/*.sql`）。

### A-4（无影响）· 无「先查后写」的权限判定

`hasPermission` 是纯函数，`requirePermission` 每次查库后立即判定，不存在读-改-写窗口。

### A-5（提示）· `admin/users` GET 允许任意管理员读列表

`app/api/admin/users/route.ts:12` 用的是 `manage_users_read`，不叠加 `isMainAdmin`。即**拥有 `manage_users_read` 的普通管理员能看到全部用户列表**（含 `isMainAdmin` 标记，但 `app/api/admin/users/route.ts:64` 只暴露 `isMainAdmin` 布尔，不暴露敏感字段）。属设计选择，非缺陷；记录以便运营决策时知情。

### A-6（提示）· 权限编辑接口与审计日志均限主管理员

`admin/users/[id]/permissions`（GET+POST）与 `admin/audit`（GET）都在 `requirePermission` 之上叠加 `super_admin_only`。即**管理员的权限只能由主管理员分配**，且分配动作会写审计日志（`AUDIT_ACTIONS.userPermissionsUpdate`，含 `before`/`after`/`beforeState`/`afterState`，`app/api/admin/users/[id]/permissions/route.ts:98`）。

---

## 四、空数组 / 解析失败 / 缺失字段的完整处理表

| 输入 | `parsePermissions` | `parsePermissionState` | `hasPermission`（admin 角色） |
|---|---|---|---|
| `NULL` | `[]` | `legacy-unset` | **true（全部）** |
| `undefined` | `[]` | `legacy-unset` | **true（全部）** |
| `""` | `[]` | `invalid` | false |
| `"[]"` | `[]` | `legacy-unset` | **true（全部）** |
| `'["__none__"]'` | `[]` | `explicit-none` | false |
| `'["__none__","x"]'` | `[]` | `explicit-none` | false |
| `'["manage_nodes_read"]'` | `["manage_nodes_read"]` | `granted` | 仅 read |
| `'["unknown_only"]'` | `[]` | `invalid` | false |
| `"not-json"` | `[]`（catch） | `invalid` | false |
| `"null"` | `[]`（JSON null 非数组） | `invalid` | false |
| `"{}"` | `[]`（非数组） | `invalid` | false |
| `'["manage_nodes"]'`（旧版模块级） | 展开为 read+write 对 | `granted` | read+write |

**所有 11 行均由探针 §A-3 实测验证（PASS）**，非阅读推断。

---

## 五、`manage_nodes_read` / `manage_nodes_write` 使用点

| 权限 | 使用位置 |
|---|---|
| `manage_nodes_read` | `admin/nodes` GET；`admin/usage/class-b` GET/HEAD；`admin/layout.tsx` 菜单；`admin/nodes/page.tsx` 展示 |
| `manage_nodes_write` | `admin/nodes` POST（新建节点，**含设默认节点**）；`admin/usage/class-b` POST（**写官方计量表 + 告警**） |

**写权限的实际能力边界**（任务 C 的依据）：
1. **新建存储节点**（含 key/secret 写入、`isDefault` 置位 → 改变新建文件的落点）；
2. **写 B2 官方计量表**（`b2_official_counters`，按 day 主键**覆盖式**）、写告警状态与告警事件。
3. 注意：**没有**「改已有节点 / 删节点」的接口（`admin/nodes` 只有 GET 与 POST）—— 这一事实对任务 C 的最小权限设计有直接影响。

---

## 六、fail-open 汇总

| 编号 | 位置 | 判定 | 影响层 | 严重度 |
|---|---|---|---|---|
| A-1 | `lib/auth.ts:71,100` | JWT 缺 permissions → `"[]"` → 全部权限 | **仅客户端** | 中 |
| —（原）S-2 | `hasPermission` 空数组 | 已收敛为四态：`explicit-none`/`invalid` 均拒绝 | 服务端+客户端 | 已修复 |
| —（原）S-1 | `class-b` POST | 已从 `_read` 改为 `_write` | 服务端 | 已修复 |
| —（原）S-3 | `class-b` HEAD | 已补 `manage_nodes_read` | 服务端 | 已修复 |
| `legacy-unset` | `hasPermission` | 空数组=全部权限（**有意保留的兼容**） | 服务端+客户端 | 见任务 B |

---

## 七、审计结论

1. **服务端鉴权链是健全的**：以数据库为准、fail-closed、读写分离一致、错误码用联合类型而非 throw。
2. **唯一残留的 fail-open 是 `legacy-unset` 兼容判定**，它出现在两处：服务端 `hasPermission`（有意保留）与客户端 JWT 兜底（A-1，无意保留）。
3. **A-1 是本阶段最值得修的一处**：它方向与全站原则相反，且属于 S-2 修复未覆盖的同类残留。
4. **`legacy-unset` 的来源完全清楚**（仅 0007 回填），因此任务 B 的收敛可以做到「不需要数据迁移、逐个账号显式落定」。

---

## 八、证据索引

| 证据 | 路径 |
|---|---|
| 权限行为探针（30 项断言全 PASS） | `.audit/phase4/p9-perm-probe.ts` |
| 权限定义与四态模型 | `lib/permissions.ts` |
| 角色定义 | `lib/roles.ts` |
| 服务端鉴权 | `lib/authz.ts` |
| 会话载荷与 JWT 兜底（A-1） | `lib/auth.ts:60,71,88,100` |
| 各管理 API 的权限门 | `app/api/admin/**/route.ts` |
| 客户端展示判定 | `app/admin/layout.tsx`、`app/admin/nodes/page.tsx`、`app/admin/users/page.tsx`、`app/settings/page.tsx`、`lib/wallpaper.tsx` |
| 权限列来源 | `drizzle/migrations/0007_mushy_betty_brant.sql` |
