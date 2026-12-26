# Phase 9 · 任务 B：`legacy-unset` 存量权限收敛方案

**分支**：`docs/phase4-recheck`　**起点提交**：`872b5cf`
**方案性质**：**设计 + 安全语义实测**（探针 `.audit/phase4/p9-legacy-probe.ts`，18 项断言全 PASS）
**是否已执行**：❌ **未执行** —— 本方案涉及真实账号权限，按约定**必须等待显式授权**。

---

## 一、问题定义

`lib/permissions.ts` 的四态模型里，**只有 `legacy-unset` 是一个 fail-open 判定**：

| 状态 | 库里值 | `hasPermission()` |
|---|---|---|
| `legacy-unset` | `'[]'`（trim 后）或列 NULL | **true（全部权限）** |
| `explicit-none` | `'["__none__"]'` | false |
| `granted` | 具体权限数组 | 精确匹配 |
| `invalid` | 坏 JSON / 非数组 / 全未知项 | false |

保留 `legacy-unset = 全部权限` 的**理由是零破坏**：0007 迁移以 `DEFAULT '[]' NOT NULL` 引入该列，所有历史管理员行内值都是 `'[]'`；若直接改判为「无权限」，**所有存量管理员会在一次发布里集体失权**。

代价是这个 fail-open 长期存在：任何被写成 `'[]'` 的管理员账号，实际拥有全部管理权限。

---

## 二、来源查清（已核对，不是推测）

| 事实 | 证据 |
|---|---|
| 该列**只由 0007 迁移**引入 | `drizzle/migrations/0007_mushy_betty_brant.sql`：`ALTER TABLE users ADD permissions text DEFAULT '[]' NOT NULL` |
| 全仓库**没有第二个迁移**写 `permissions` | `Select-String drizzle/migrations/*.sql -Pattern 'permissions'` → 仅 0007 |
| 注册时**不写**该列 | `app/api/register/route.ts:48` 的 insert 只写 email/name/passwordHash/quotaBytes → 落到 schema 默认 `'[]'` |
| 提升为管理员时**必写哨兵或显式权限** | `app/api/admin/users/[id]/route.ts:166` 用 `serializePermissionAssignment(granted)`（S-2 已修） |
| 权限编辑接口写**哨兵或显式权限** | `app/api/admin/users/[id]/permissions/route.ts:94` 用 `serializePermissionAssignment(next)` |

**推论**：`legacy-unset` 行 = 「历史上从未被任何显式权限操作触碰过的账号」。新注册账号（`role=user`）也在此态，但被 `role !== "admin"` 前置拦截，**与权限判定无关**。

---

## 三、安全语义实测（探针结论，全部 PASS）

探针用**内存 SQLite + 生产纯函数**（`parsePermissionState` / `serializePermissionAssignment`）验证，判据与生产同源。

### 3.1 关键发现 ①：`legacy-unset` 与 role 无关

```
u1  main@x.com    role=admin  legacy-unset
u2  old-a@x.com   role=admin  legacy-unset
u9  user1@x.com   role=user   legacy-unset   ← 普通用户也落在这一态
```

**因此收敛必须按 role 分流**。若无条件把所有 `legacy-unset` 写成哨兵：

- 会把**每一个普通用户**的默认值改掉（多余的批量写入，且普通用户的权限列被无意义地变更）；
- 仍不会影响普通用户的判定（role 前置拦截），但会让「谁被改过」失去可解释性。

### 3.2 关键发现 ②：SQL 盘点口径比代码判定**更窄**，会漏行

`parsePermissionState` 的顺序是**先 JS trim → 再 `JSON.parse`**（`lib/permissions.ts:149,154`）。因此带空白的 `"\t[]\t"` 被判 **`legacy-unset`**。

而 SQLite 的 `trim()` **只削空格，不削 `\t`/`\n`**：

```
JS  盘点：[u1, u2, u9, u12, u13]
SQL 盘点：[u1, u2, u9]            ← 漏掉 u12/u13
```

**结论**：盘点**必须以 `parsePermissionState`（JS）为准**。SQL 的 `trim(...) = '[]'` 只能当粗筛；更不能用 `LIKE '%[]%'`（会误伤）。

### 3.3 关键发现 ③：收敛 SQL 逐行限量、不误伤其它三态

实测：收敛集合精确等于 `legacy-unset ∩ role=admin ∩ 非主管理员`，执行后

```
PASS  只改了收敛目标的 3 行
PASS  没有误伤主管理员 / 普通用户 / granted / explicit-none / invalid
PASS  主管理员 u1 的列值未被改动
PASS  普通用户 u9 的列值未被改动
PASS  收敛后 admin 行的 legacy-unset 清零
PASS  仍为 legacy-unset 的只剩主管理员与普通用户（有意保留）
```

### 3.4 关键发现 ④：回滚可逐字还原

```
PASS  3 行全部逐字还原
PASS  回滚后 u2 复原为 legacy-unset
```

前值来自收敛前的逐行读取（生产路径下即审计日志的 `before`，见 `app/api/admin/users/[id]/permissions/route.ts:105`）。

---

## 四、收敛规则设计

### 4.1 收敛目标集合（**按 role 分流，三条件同时满足**）

```
permissions 判为 legacy-unset（用 parsePermissionState，不是 SQL trim）
AND role = 'admin'
AND email 不是主管理员（MAIN_ADMIN_EMAIL）
```

**为什么排除主管理员**：`hasPermission()` 第一步 `isMainAdmin(email)` 就返回 true，与该列**完全无关**。改它没有任何收益，只会改变会话载荷里的原始字符串，属无谓风险。

**为什么排除普通用户**：role 前置已拦截，改动无收益。

### 4.2 写入值

```
'["__none__"]'   （serializePermissionAssignment([]) 的结果，即 explicit-none）
```

**为什么不直接写成「全部权限的显式数组」**：那会把 fail-open 变成一个**看起来正常、实则全权**的配置，问题被藏起来而不是解决。写成哨兵则使「这个账号当前没有任何管理权限」**显式可见**，并由主管理员按需重新分配 —— 这是把隐式继承改为显式授予。

### 4.3 一次收敛对现存管理员的影响（必须如实告知）

| 影响 | 说明 |
|---|---|
| 权限从「全部」变为「无」 | 这是**有意**的方向：把隐式全权改为显式无权限 |
| 后台立即失权 | 服务端 `requirePermission` 每次查库 → **立即生效**，无需重新登录 |
| 界面延迟 | 客户端菜单来自 JWT 快照 → 需**重新登录**才刷新显示（服务端已已拒绝，只是界面还显示） |
| 可逆 | 逐行前值已记录，可逐字还原（§3.4 实测） |

**这是「管理员功能中断」的真实风险**，因此本方案**不自动执行**，需在授权下按 §5 的流程分批做。

---

## 五、迁移流程（授权后才执行；本文件不执行）

### 5.1 迁移前检查（只读）

1. **盘点**：以 `parsePermissionState` 逐行判定，输出收敛目标集合（id + email + role + 当前值），**人工核对**后再继续。
2. **主管理员确认**：确认 `MAIN_ADMIN_EMAIL` 账号在集合外。
3. **备份**：收敛前对 `users` 表做全量备份（含 `id,email,role,permissions`），并记录 SHA256。
4. **快照收敛前状态**：对每个目标行记录 `before` 原值（用于回滚）。

### 5.2 执行

- **逐行更新**，每条 UPDATE 都带 `WHERE id = ? AND role = 'admin'`（防止并发中角色被改后仍被写入）。
- 写审计日志：每个账号一条 `user.permissions.update`，payload 含 `before` / `after` / `beforeState='legacy-unset'` / `afterState='explicit-none'`（复用生产既有的审计动作，不新增）。
- **不用一条 `UPDATE ... WHERE permissions = '[]'`**：那会绕过 §3.2 的 JS 口径差异，漏掉带空白行（实测已验证 SQL 口径更窄）。

### 5.3 迁移后验证

1. 复算盘点：**期望 admin 行的 `legacy-unset` 计数 = 0**（该 SQL 期望返回 0 行）。
2. 抽检：随机抽 3 个收敛账号，用 `parsePermissionState` 确认判为 `explicit-none`。
3. 功能验证：主管理员登录后，逐账号按需重新分配权限，账号重新登录后后台恢复可见。
4. 非目标行校验：主管理员与普通用户的列值**逐字未变**（§3.3 已实测该断言成立）。

### 5.4 回滚

```
对每个已收敛账号：UPDATE users SET permissions = <记录的原值> WHERE id = ? AND role = 'admin'
```

回滚后复算盘点，**期望这些账号重新变为 `legacy-unset`**（§3.4 已实测成立）。

---

## 六、备选方案对比

| 方案 | 做法 | 评价 |
|---|---|---|
| **A. 逐账号显式收敛（本方案）** | 主管理员逐个重新保存 → 落成 `explicit-none`/`granted` | ✅ **推荐**。不需要数据迁移；每次变更都有审计日志；可逆 |
| B. 一次性批量改判 | 直接把所有 `legacy-unset` 写成哨兵 | ⚠ 一次发布集体失权，无人事先知情；与「不得擅自批量修改真实账号」冲突 |
| C. 把 `legacy-unset` 直接改判为 false | 只改代码，不动数据 | ❌ 会让**所有存量管理员立即失权**，且没有任何提示 —— 比 B 更危险 |
| D. 保持现状 | 不动 | ⚠ fail-open 长期存在，但零风险；可作为「暂不收敛」的显式选择 |

**方案 A 的额外价值**：它**不需要任何数据库迁移**。收敛动作就在既有的「权限编辑」流程里 —— `app/api/admin/users/[id]/permissions/route.ts` 已经会写哨兵。因此本方案落地为**流程与可见性改进**，而非 schema 变更。

---

## 七、建议：让 `legacy-unset` 在界面上可见（低风险、可立即做）

当前管理界面对 `legacy-unset` 的展示不够警示。建议（属任务 E 候选，需评估后再定）：

1. 用户列表与权限弹窗对 `legacy-unset` 打**黄标**：「未配置 · 当前等同全部权限」；
2. 弹窗展示**实际生效权限**（`parsePermissionState` 的结果），而不是数组字面值 —— 否则主管理员看到一个全权账号显示「无权限」，点一次保存就把它锁死；
3. 提供**逐账号收敛入口**，每次操作写审计日志。

> 第 2 点属既有要求（此前审计已识别）。此处只作方案记录，实施见任务 E。

---

## 八、待决策项

| # | 决策 | 影响 |
|---|---|---|
| B-1 | **是否授权执行收敛**（方案 A，逐账号） | 未授权则维持 fail-open，零风险 |
| B-2 | 收敛后是否**立即**通知受影响的账号 | 影响体验与协作 |
| B-3 | 收敛是**一刀切**还是**逐个确认** | 前者快但有集体失权风险；后者慢但可控 |
| B-4 | 是否需要在收敛前先给受影响账号**分配合理权限**（而非先归零再分配） | 可避免「先失权后补权」的空窗 |

**在这些决策作出之前，不执行任何真实账号的修改。**

---

## 九、证据索引

| 证据 | 路径 |
|---|---|
| 收敛语义探针（18 项全 PASS） | `.audit/phase4/p9-legacy-probe.ts` |
| 四态模型与判定 | `lib/permissions.ts:144,202` |
| 列来源迁移 | `drizzle/migrations/0007_mushy_betty_brant.sql` |
| 注册路径（不写该列） | `app/api/register/route.ts:48` |
| 提升路径（写哨兵） | `app/api/admin/users/[id]/route.ts:166` |
| 权限编辑路径（写哨兵 + 审计） | `app/api/admin/users/[id]/permissions/route.ts:94,98` |
