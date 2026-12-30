# S-2 独立风险分析：`lib/permissions.ts` 的 fail-open 缺陷

> ⚠️ **本文是「修复前」的分析快照，描述的是 2026-12-26 14:07 之前的代码状态**
> （S-2 修复的首个代码改动发生在 14:07:21）。
> 本文提出的三步法随后被实施为**四态模型 + 显式哨兵**，且采用了「**存量零破坏**」的收敛方式
> （不需要数据迁移，主管理员在界面上逐个保存即收敛）。
> **实施细节、红绿验证与回归结果见 `S2_FIX_IMPLEMENTATION_REPORT.md`。**
> 本文保留原文，用于对照「问题是什么」与「最终怎么修」。

- 分析对象：`lib/permissions.ts` → `parsePermissions()` / `hasPermission()`
- 分析时间：2026-12-26 13:55 – 14:15 (+08:00)
- 性质：**只读分析 + 用生产代码实测行为矩阵**，**本轮不修改任何代码**
- 授权依据：第四阶段复审授权第二节「S-2 单独处理……本轮不擅自扩大修改范围，先提交独立修复建议」

---

## 0. 结论速览

| 问题 | 回答 |
|---|---|
| 空权限数组的实际行为 | **= 全部权限**（5/5 项全部允许） |
| JSON 解析失败的实际行为 | **= 全部权限**（5/5 项全部允许），且**无任何日志或告警** |
| 是否存在可被**普通用户**利用的权限提升路径 | ❌ **不存在**。`role !== 'admin'` 的判定早于权限解析，普通用户无论 permissions 内容为何都拿到 **0/5** |
| 是否存在可被**已提升账号/主管理员误操作**触发的路径 | ✅ **存在 3 条**，其中 2 条通过**正常管理界面**即可触发 |
| 最严重的一条 | **UI 显示「无权限」，后端实际授予全部权限** —— 显示与执行不一致 |
| 建议 | **独立立项修复**，采用「三步法」（见 §5），并**先做存量账号权限盘点** |
| 是否阻塞本次合并 | ❌ **不阻塞**（普通用户无法利用；不引入新缺陷；且修复需人工确认每个存量账号的应得权限，属权限治理决策而非代码推导） |

---

## 1. 代码事实

### 1.1 `parsePermissions()`（`lib/permissions.ts`）

```ts
export function parsePermissions(raw: string | null | undefined): Permission[] {
  try {
    const arr: unknown = JSON.parse(raw ?? "[]");
    if (!Array.isArray(arr)) return [];
    const out = new Set<Permission>();
    for (const p of arr) {
      if (typeof p !== "string") continue;
      const legacy = LEGACY_MAP[p];
      if (legacy) { legacy.forEach((x) => out.add(x)); }
      else if ((PERMISSIONS as readonly string[]).includes(p)) { out.add(p as Permission); }
    }
    return [...out];
  } catch {
    return [];            // ← 解析失败 → 空数组
  }
}
```

### 1.2 `hasPermission()`

```ts
export function hasPermission(user, permission): boolean {
  if (isMainAdmin(user.email)) return true;          // ① 主管理员短路
  if (user.role !== "admin") return false;            // ② 非 admin 直接拒绝
  const perms = parsePermissions(user.permissions);
  if (perms.length === 0) return true;                // ③ ★ fail-open：空 = 全部权限
  if (perms.includes(permission)) return true;
  if (permission.endsWith("_read")) {
    const write = `${permission.slice(0, -"_read".length)}_write`;
    if (perms.includes(write)) return true;           // ④ 写隐含读
  }
  return false;
}
```

**关键在第 ③ 行**：判定顺序是「非空数组 → 精确匹配」，而**空数组被解释为「全部权限」**。

---

## 2. 实测行为矩阵

用**生产代码里的纯函数**直接跑出来（非阅读推断）。脚本：`.audit/phase4/s2-behavior-probe.ts`，输出：`.audit/phase4/s2-behavior-probe.txt`。

### 2.1 `parsePermissions` 对各种输入的解析结果

| 输入 | 解析结果 | 长度 |
|---|---|---|
| `NULL` / `undefined` | `[]` | 0 |
| `""`（空字符串） | `[]` | 0 |
| `"[]"`（**schema 默认值** / 显式清空） | `[]` | 0 |
| `"null"`（JSON null） | `[]` | 0 |
| `"{}"`（JSON 对象） | `[]` | 0 |
| `"not-json"`（**损坏**） | `[]` | 0 |
| `"manage_nodes_read"`（裸字符串，非合法 JSON 数组） | `[]` | 0 |
| `["manage_nodes_read"]` | `[manage_nodes_read]` | 1 |
| `["manage_nodes_read","not_a_permission"]` | `[manage_nodes_read]` | 1（未知项被静默丢弃） |
| `["manage_nodes"]`（旧版模块级权限） | `[manage_nodes_read, manage_nodes_write]` | 2（LEGACY_MAP 正常展开） |

> ⚠️ 注意 `LEGACY_MAP` 只在**值是 JSON 数组**时生效。裸字符串 `"manage_nodes"` 会被 `!Array.isArray(arr)` 拦下并返回 `[]`，于是**同样落进 fail-open 分支**。

### 2.2 `hasPermission` 的判定矩阵

| 账号形态 | 实际获得权限数 | 说明 |
|---|---|---|
| `role=user`，`permissions='["manage_nodes_read"]'` | **0/5** | 普通用户一律拒绝 |
| `role=user`，`permissions='[]'` | **0/5** | 同上 |
| `role=user`，`permissions=损坏` | **0/5** | 同上 |
| `role=admin`，`permissions='[]'` | **5/5 全部** | ★ **S-2 核心** |
| `role=admin`，`permissions=损坏` | **5/5 全部** | ★ 静默全权 |
| `role=admin`，`permissions=NULL` | **5/5 全部** | ★ 静默全权 |
| `role=admin`，`permissions='["manage_nodes_read"]'` | **1/5** | 精确匹配正常 |
| `role=admin`，`email=cymcmx@outlook.com`，`permissions='[]'` | **5/5 全部** | 主管理员旁路（不受 S-2 影响） |

**对照结论**：

> **同一个 `permissions='[]'`，在 `role='user'` 下是「零权限」，在 `role='admin'` 下是「全部权限」。**
> 缺陷只在 `role='admin'` 分支生效。

---

## 3. 是否存在可被普通用户利用的权限提升路径

### 3.1 普通用户：❌ 无法直接利用

| 环节 | 事实 | 证据 |
|---|---|---|
| 注册时能否自设 role | ❌ 不能。`app/api/register/route.ts` 只 insert `email / name / passwordHash / quotaBytes` | 代码 |
| `role` 列约束 | `text("role").notNull().default("user")` | `drizzle/schema.ts` |
| `permissions` 列约束 | `text("permissions").notNull().default("[]")` | 同上 |
| 普通用户调管理接口 | ❌ 被第 ② 行 `role !== 'admin'` 直接拒绝 | 实测 0/5 |
| 开放 API（`requireApiUser`） | ⚠️ 不检查 role，但它面向**用户自有资源**，不涉及任何管理接口 | `lib/authz.ts` |

**结论**：一个已注册但未提升的普通用户，**无法通过任何自身可控的输入把自己变成能调用管理接口的账号**。S-2 **不是**一个「未授权用户 → 管理员」的提权漏洞。

### 3.2 但存在 3 条**需要管理员级前置动作**的路径

#### 路径 A：**「提升为管理员」= 授予超级管理员**（可预期性缺陷）

`app/api/admin/users/[id]/route.ts`：

```ts
const role = action === "promote" ? "admin" : "user";
await db.update(users).set({ role }).where(eq(users.id, params.id)).run();
```

**只写 `role`，不写 `permissions`。** 而新注册用户的 `permissions` 默认就是 `'[]'`。

于是：

```
新用户注册   → role='user',  permissions='[]'
主管理员提升 → role='admin', permissions 仍为 '[]'
hasPermission → perms.length===0 → true  →  5/5 全部权限
```

**主管理员以为「提升为一个普通管理员」，实际给的是「除主管理员专属接口外的全部权限」**，包括 `manage_users_write`（可继续提升/封禁他人）、`manage_nodes_write`（可改节点配置与默认节点）。

实测佐证：

```
被提升为 admin 且 permissions 仍为 '[]' 的账号，拥有权限数 = 5/5
同账号若显式限定为 ['manage_nodes_read']，拥有权限数 = 1/5
```

#### 路径 B：**「清空权限」= 授予全部权限**（管理界面可直接触发）

`app/admin/users/page.tsx` 的权限弹窗为每个模块提供 `["none", "无权限"] / ["read", "只读"] / ["write", "读写"]` 三档：

```ts
const next: Permission[] = [];
for (const mod of PERMISSION_MODULES) {
  const lv = permLevels[mod.key];
  if (lv === "read" || lv === "write") next.push(mod.read);
  if (lv === "write") next.push(mod.write);
}
if (permWallpaper) next.push("use_custom_wallpaper");
// → next = [] 时，JSON.stringify([]) = "[]"
```

**把两个模块都设为「无权限」并保存 → 库里写入 `"[]"` → 按 S-2 语义，该账号获得全部 5 项权限。操作者意图与实际效果完全相反。**

#### 路径 C：**权限列损坏 = 静默全权**（无告警）

`parsePermissions` 的 `catch { return [] }` 意味着任何非 JSON 内容都被当作「未配置」→ 全权限。**没有任何日志、告警或审计记录**。这意味着：一次数据库写入异常、一个手工 SQL 误操作，都可能让某个管理员账号静默获得全部权限，而**没有任何人会知道**。

### 3.3 路径 B 的加重情节：**UI 显示与后端执行不一致**

`GET /api/admin/users` 返回 `permissions: parsePermissions(u.permissions)` → 对 `'[]'` 返回 `[]`。
前端 `moduleLevel(perms, mod)`：

```ts
if (perms.includes(mod.write)) return "write";
if (perms.includes(mod.read))  return "read";
return "none";                 // ← 空数组 → 显示「无权限」
```

于是 **UI 上这个账号显示为「无权限」，后端却授予它全部权限**。

| 视角 | 对 `permissions='[]'` 的 admin 账号的认知 |
|---|---|
| 管理界面（`moduleLevel`） | 「无权限」（两个模块都是） |
| 后端鉴权（`hasPermission`） | **全部权限** |
| 主管理员的心智模型 | 「我已经收回了这个人的权限」 |

**这是本次分析中最值得强调的一条**：错误配置不仅没生效，而且**界面显示与实际执行相反**，导致主管理员完全无法察觉。这是一个「静默的、方向相反的」授权事故。

---

## 4. 风险评级

| 维度 | 评估 |
|---|---|
| 可被未授权攻击者利用 | ❌ 否（需管理员级前置动作） |
| 可被**无意操作**触发 | ✅ 是（路径 B，正常管理界面即可） |
| 后果 | 权限被静默放大：目标账号获得 `manage_users_write`（可提升/封禁他人）、`manage_nodes_write`（可改节点与默认节点）、`manage_users_read`（可读全部人员与审计日志） |
| 可检测性 | ❌ **极差**：UI 显示「无权限」，无日志、无告警、无审计提示 |
| 与 S-1 的关系 | S-1 是「只读管理员能写计量表」；S-2 是「本该无权限的账号拥有全部权限」。**两者叠加时，S-1 的越权写入面会被 S-2 进一步放大**（因为本应被完全限制的账号反而拿到了写权限） |
| 引入时间 | **既有缺陷**。`lib/permissions.ts` 不在 D5 / Class B 两个分支的变更文件中，与第三阶段无关 |
| 综合定性 | **中危（可利用性低、发生概率高、可检测性差）** |

---

## 5. 建议的 fail-closed 修复方案

### 5.1 为什么不能直接改一行

`users.permissions` 列的 schema 是：

```ts
permissions: text("permissions").notNull().default("[]")
```

**所有存量、从未显式配置过权限的 admin 账号，行内值就是 `"[]"`。**

因此若直接把第 ③ 行改成 `if (perms.length === 0) return false;`，**所有老管理员会立即失去全部管理权限**——包括只读运维账号，且不会有任何提示。这是一个会造成运营中断的**破坏性变更**，必须先处理存量数据。

### 5.2 推荐：三步法（按序执行，每步都可独立验证）

#### 第 1 步：在数据层区分「未设置」与「显式无权限」（零兼容性影响）

- 约定新哨兵值 `["__none__"]` 表示「显式无权限」；
- `parsePermissions` 解析出该哨兵 → 返回「显式无权限」标记；
- 前端「无权限」选项改为写入 `["__none__"]` 而不是 `[]`；
- **存量数据不变，语义不变，主管理员不受影响** → 兼容性影响 = 0。

#### 第 2 步：存量账号权限盘点与补写（第 3 步的前置条件）

```sql
-- 盘点：所有「权限未配置」的 admin 账号
SELECT id, email, role, permissions FROM users
WHERE role = 'admin' AND permissions = '[]';
```

对每个账号，按**实际职责**把 `permissions` 显式写成最小集合（例如只读运维 → `["manage_nodes_read"]`）。

> 主管理员账号（`cymcmx@outlook.com`）**不需要改**：`isMainAdmin()` 在 `hasPermission` 最前面短路返回 true，与 permissions 无关。

**这一步是人工的权限治理决策，不能由代码自动推导** —— 这也是本轮只提交建议、不擅自修改的根本原因。

#### 第 3 步：切换语义并加防护

- `hasPermission`：`permissions` 仍为 `'[]'`（未盘点完的存量）时按 **无权限** 处理，并**写一条审计/告警日志**（「发现未盘点的管理员账号，已按无权限处理」）；
- 解析失败（列损坏）同样按 **无权限** 处理 + 告警日志（fail-closed）；
- 新增不变式测试：任何 `role='admin'` 且权限集合为空的账号，**必须不拥有任何权限**。

### 5.3 兼容性影响清单

| 影响面 | 影响 | 处置 |
|---|---|---|
| 存量老管理员（`permissions='[]'`） | 切语义后**立即失去全部管理权限** | **第 2 步必须先完成盘点补写**，否则造成运营中断 |
| 主管理员 `cymcmx@outlook.com` | **不受影响**（`isMainAdmin()` 最前短路） | 无需改动 |
| `promote` 流程（路径 A） | 被提升者若 `permissions` 仍为 `'[]'`，新语义下将**没有权限** | 建议 `promote` 时**同时写入显式最小权限**，或在 UI 强提示「请为新管理员分配权限」 |
| `demote` 流程 | 不受影响（`role='user'` 一律 0/5） | 无需改动 |
| 非 admin 账号 | **不受影响**（第 ② 行判定更早） | 无需改动 |
| 前端权限 UI | 「无权限」与「未设置」需区分；`moduleLevel` 对哨兵值应返回 "none" | 需小改 |
| `use_custom_wallpaper` | 同样走 `hasPermission` | 随主语义一起切换 |
| 回滚成本 | 第 1/2 步只增不减（不删数据），第 3 步回滚 = 改回一行判定 | **无需回滚数据库** |

### 5.4 建议的排期与理由

**建议独立立项，不与 S-1 / S-6 合并修复。** 理由：

1. **本次授权明确只覆盖 S-1 与 S-6**，S-2 属于「单独处理」；
2. S-2 的修复**依赖存量账号盘点**，而盘点是**权限治理决策**，需要主管理员逐个确认「这个人应该有什么权限」——不是代码能自动完成的；
3. 风险面完全不同：S-1 是一行权限判定，S-2 会触及**全部存量管理员账号的权限语义**，一次做错会让运营失去后台访问；
4. S-2 **不阻塞**本次合并（见 §6）。

---

## 6. 是否阻塞本次合并

### ❌ 不阻塞。理由逐条：

| # | 理由 |
|---|---|
| 1 | **普通用户无法利用**（实测 0/5），不存在未授权提权路径 |
| 2 | 触发路径 A/B 都**要求先有管理员级动作**（提升账号 / 主管理员改权限），属于「授权链内部」的问题，不是「越权」 |
| 3 | S-2 是**既有缺陷**，不因本次合并而扩大——两个分支都没碰 `lib/permissions.ts` |
| 4 | 修复需要**人工盘点存量账号权限**，这是一个独立的运营动作，不适合在代码修复里搭车 |
| 5 | 与 S-1 的叠加效应（S-2 放大的越权写入面）已由 **S-1 修复**直接关闭——只读管理员不再能写计量表 |
| 6 | 修复本身有**破坏性风险**（老账号失权），仓促合并修复比暂缓更危险 |

### 但必须**显式记录为待办**，理由：

路径 B 通过**正常管理界面**即可触发，且**界面显示与实际执行相反**——这意味着即使不修，运营时也必须知道「不要把权限清空成无」。建议在 `B2_OPERATIONS_SOP.md` 增补一条操作约束，或在修复前**先向主管理员口头/书面提示**。

---

## 7. 附：证据文件

| 文件 | 内容 |
|---|---|
| `.audit/phase4/s2-behavior-probe.ts` | 行为矩阵探针脚本（直接调用生产代码的纯函数，**未修改任何生产代码**） |
| `.audit/phase4/s2-behavior-probe.txt` | 实测输出（§2 两张表的原始数据） |
| `lib/permissions.ts` | 被分析的生产代码 |
| `lib/authz.ts` | `requirePermission` 的真实判定顺序（401/403 的来源） |
| `app/api/register/route.ts` | 注册流程（证明普通用户无法自设 role/permissions） |
| `app/api/admin/users/[id]/route.ts` | `promote` 只写 role 的证据 |
| `app/admin/users/page.tsx` | UI「无权限」选项写入 `[]` 的证据 |
| `app/api/admin/users/route.ts` | UI 拿到 `permissions` 的解析方式（`parsePermissions` → `[]`） |
| `drizzle/schema.ts` | `permissions` 列定义（`notNull().default("[]")`）——兼容性风险的关键 |

---

## 关联文档

- `S1_S6_FIX_RECHECK_REPORT.md` —— S-1 / S-6 修复与复审主报告
- `README.md` —— 本目录索引与最终结论
