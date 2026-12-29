# 两个 API 的第二轮独立审查报告

- 仓库：`2cym/cloud-netdisk`
- 分支：`feature/phase9-1-quota-bypass-fix`
- 被审对象：`app/api/me/download-quota/route.ts`、`app/api/admin/nodes/[id]/health/route.ts`
- 审查时间：2026-12-29 20:26 ~ 22:10 (GMT+0800)
- 审查方式：**只读代码审查 + 判别力红绿验证**，与作者自测分开进行

> **口径声明**
> 本报告是**独立审查**，不复用作者测试的结论作为证据。
> 作者自测的结果单独列在 `02_FULL_TEST_REPORT.md`，两者结论一致，但不互相替代。
> 所有「已验证」的结论均指**在隔离环境（内存 SQLite + 假 S3 + mock fetch）中验证**，
> **不构成生产验证**，也未接触任何真实 B2 资源或生产数据库。

---

## 一、审查结论汇总

| # | 审查项 | `/api/me/download-quota` | `/api/admin/nodes/[id]/health` |
|---|--------|---------------------------|--------------------------------|
| 1 | 权限绕过 | ✅ 无 | ✅ 无 |
| 2 | 用户数据隔离 | ✅ 无泄漏 | ✅ 不适用（管理员接口） |
| 3 | 节点探测隔离 | ✅ 不适用（不触碰节点） | ✅ 不跨节点 |
| 4 | 4xx / 5xx 处理 | ✅ 不适用 | ✅ 语义正确 |
| 5 | 网络错误 | ✅ 不适用（无外部请求） | ✅ 降级为 unhealthy，不 500 |
| 6 | 配额边界 | ✅ 三态正确 | ✅ 不适用 |
| 7 | 并发竞态 | ✅ 只读，无竞态 | ✅ 只读，无竞态 |
| 8 | 异常返回 | ✅ 401 / 字段类型稳定 | ✅ 401/403/404 + 字段类型稳定 |
| 9 | 敏感信息泄漏 | ✅ 无 | ✅ 无 |
| 10 | 测试覆盖缺口 | ⚠️ **发现 1 处缺口，已补齐** | ⚠️ **发现 1 处缺口，已补齐** |

**未发现需要修改实现代码的缺陷。** 两个接口的实现均可判定为正确；
本轮补齐了 4 个测试用例以封堵两处覆盖缺口（详见第四节，含红绿验证证据）。

---

## 二、`/api/me/download-quota` 独立审查

### 2.1 权限绕过

| 检查 | 结论 |
|------|------|
| 未登录 | `session?.user?.id` 为空 → 401 `unauthorized`。**不返回任何配额数据**。 |
| 越权读取他人 | 配额与用量**全部**以 `session.user.id` 为查询键，路由不接受任何用户 id 参数（方法签名只有 `_req`），**无 IDOR 面**。 |
| 封禁用户 | ⚠️ 见 2.5「已知偏离」。 |

### 2.2 用户数据隔离

- `readDownloadQuota(db, userId)` → `SELECT quota FROM users WHERE id = ?`
- `readDownloadUsage(db, userId, today)` → `SELECT bytes FROM download_quota_usage WHERE user_id = ? AND day = ?`

两处均以参数化查询传递 `userId`，**无 SQL 注入面**，且查询键不可被请求方影响。

**响应体只含调用者自己的数据**：`userId` / `day` / `quotaBytes` / `usedToday` / `remainingBytes` /
`isExempt` / `resetInSeconds`，不返回任何其他用户的信息、不返回密钥、不返回存储节点信息。

### 2.3 配额边界（`remainingBytes` 三态）

| 场景 | quotaBytes | usedToday | remainingBytes | isExempt | 判定 |
|------|-----------|-----------|----------------|----------|------|
| 未设限（存量账号） | `null` | 实际值 | `null` | `false` | ✅ |
| 有余量 | `100` | `30` | `70` | `false` | ✅ |
| **刚好用完** | `100` | `100` | **`0`** | `false` | ✅ 关键：`Math.max(0, quota - used)` 保证不出现负数，也不被误判为 null |
| **超用（用量 > 配额）** | `100` | `150` | **`0`** | `false` | ✅ 同上，钳制为 0 |
| 主管理员豁免 | `null` | — | `null` | **`true`** | ✅ |

关键实现（`app/api/me/download-quota/route.ts:48-49`）：

```ts
const remaining = quota === null || isExempt ? null : Math.max(0, quota - used);
```

- `quota === null` → `remaining = null`（不限时**不谎报**为 0）；
- `isExempt` → `remaining = null`（豁免者不受限，不谎报为 0）；
- 其余 → `Math.max(0, ...)`，**绝不出现负数**。

### 2.4 并发竞态

本接口**纯只读**：两次 `SELECT`，无 INSERT/UPDATE/DELETE。
因此**不存在读-改-写窗口**，也无并发配额竞态。

真正的配额扣减竞态在 `lib/download-quota.ts::reserveDownloadQuota`，
用**单条原子语句**完成「判断 + 扣减」（`INSERT ... ON CONFLICT DO UPDATE ... WHERE 守卫 RETURNING`），
守卫不满足时 DO UPDATE 被跳过、RETURNING 空行、原行字节数不变（被拒不扣费）。
该路径由既有 `test/download-quota.test.ts` 的 B2/B10 用例覆盖，与本接口无耦合。

### 2.5 已知偏离（低风险，非本轮引入，**不改**）

**偏离**：`/api/me/download-quota` 使用 **JWT 快照**（`session.user.id` / `session.user.email`），
而项目内既有的 `requireAdmin` / `requirePermission`（`lib/authz.ts`）**一律以数据库为准**
（注释明确写「后台降级/封禁对 API 立即生效」）。

**实际影响**：

1. 配额数值本身是从 DB 读的（`readDownloadQuota` 查库），**配额变更立即生效**，无偏差；
2. 偏差只体现在 `isExempt` 判定上——`isMainAdmin(email)` 依赖登录时快照的邮箱。
   由于主管理员是**硬编码邮箱白名单**且「不可封禁、不可降级、不可删除」，
   其邮箱在会话生命周期内不会变，**该偏差实际不可达**；
3. 封禁用户持旧会话仍可读取**自己**的配额状态（不泄漏他人数据，不涉及写操作）。

**判定**：低风险、实际不可达、且本接口是纯只读的自用面板。
**本轮不修改**——擅自改动会把「以 DB 为准」的一致性改造扩大到一个新接口，
属于超出本轮范围的行为变更。已在报告中留档，供后续统一治理时决定。

### 2.6 异常返回

- 未登录 → 401 + `{ error: "unauthorized" }`
- 正常 → 200 + 固定 7 字段，类型稳定（`quotaBytes`/`remainingBytes` 为 `number | null`，其余为确定类型）
- `quotaBytes` 走 `Number(quota)` 转换；`readDownloadQuota` 内部已保证非负有限（`Number.isFinite(q) && q >= 0`），
  **不会**返回 `NaN` 或负数。

---

## 三、`/api/admin/nodes/[id]/health` 独立审查

### 3.1 权限绕过

鉴权调用 `requirePermission("manage_nodes_read")`（`lib/authz.ts:68`），链路完整：

```
session → userId 缺失 → 401
DB 查不到用户 → 401
isBanned → 403
hasPermission(row, 'manage_nodes_read') → false 则 403
```

- **以 DB 快照为准**，后台降级/封禁立即生效；
- `hasPermission` 的四态模型（`lib/permissions.ts:237`）对**损坏数据 fail-closed**；
- 权限判定**先于**节点查询——被拒请求不会触达节点表，也**不会发起任何网络探测**（H-12/H-13 断言 `fetchCalled === 0`）。

### 3.2 节点探测隔离（多节点）

**关键**：探测目标来自 `WHERE id = params.id` 的**精确单行查询**，而非遍历节点列表：

```ts
const row = await db.select().from(storageNodes).where(eq(storageNodes.id, params.id)).get();
```

- **只探测被查询的那一个节点的 `endpoint`**；
- 不读取、不遍历其它节点；不做「逐个探测找出可用节点」；
- **不做任何跨节点回退**：探测失败就返回 unhealthy，**不会**改用其它节点的 endpoint 重试。

H-9 用**请求计数比对**验证：查 A 再查 B，恰好 2 次探测，URL 依次为
`https://s3.example.com` 与 `https://s.dead.example.com`，**顺序与节点严格对应**。

> 本接口是**只读探测**，不下载对象、不写入对象，因此不涉及「文件只存在于它所属节点」的读取链路。
> 该隔离要求由既有的 `test/multi-node.test.ts`（27 用例）覆盖，含
> 「nodeId 指向不存在的节点 → 明确报错，**绝不静默回退到环境变量兜底桶**」。

### 3.3 4xx / 5xx 与网络错误的处理

| 上游响应 | `reachable` | `detail` | 语义 |
|---------|------------|---------|------|
| 2xx | `true` | `HTTP 200` | 可达 |
| **4xx** | **`true`** | `HTTP 404` | 端点**有响应** → 可达（只探测可达性，不探测权限） |
| **5xx** | **`false`** | `HTTP 500` | 服务端错误 → 视为不健康 |
| 网络错误 | `false` | 原始 `err.message` | 不抛异常，降级为 unhealthy |

**全部路径 HTTP 状态码都是 200**，body 用 `healthy` + `checks` 表达健康状态。
这是**有意的设计**：端点不可达是**运维状态**而非**请求错误**，
返回 200 + `healthy:false` 让后台页面能直接展示「哪个节点挂了」，
而不是让前端把 500 当成接口故障。

`5xx` 判为不健康、`4xx` 判为可达：区分「服务器本身有问题」与「服务器在应答但拒绝该请求」。
这个方向是**保守**的（只有明确的服务端错误才判不健康），且已在 H-6/H-7 中双向锁定。

**网络错误**：`catch` 捕获后 `reachable = false`，`detail` 保留原始错误信息（如 `ECONNREFUSED`）。
**不返回 500**（H-8 显式断言 `status === 200`）。

**超时**：`AbortController` + 5 秒 `setTimeout`，`clearTimeout` 在 `await` 之后调用——
**注意**：`clearTimeout` 不在 `finally` 中，若 `fetch` 抛错（网络错误路径）则定时器不会被清除，
会残留至多 5 秒后自行触发 `abort()`（对一个已失败的请求而言无副作用）。
这是**极轻微的资源卫生问题**，不影响正确性，且在 Workers 环境中无实际危害。**本轮不修改**（改动收益低于风险）。

### 3.4 敏感信息泄漏

响应体只有 `id` / `name` / `healthy` / `checks`。
**不返回** `endpoint` / `accessKey` / `secretKey` / `bucketName`——节点密钥**绝不外泄**。

对比：既有 `GET /api/admin/nodes` 列表接口也遵守「不回传密钥明文」
（由 `test/multi-node.test.ts` 的「节点列表接口不回传密钥明文」用例锁定）。
本接口更严格——连 endpoint 都不回传。

`checks.reachable.detail` 中可能包含 fetch 的原始错误信息（含 URL），
但**仅管理员可见**（`manage_nodes_read`），且该信息本就由管理员自己配置，**不构成越权泄漏**。

### 3.5 并发竞态

本接口**纯只读**：一次 `SELECT` + 一次外部 HEAD 探测，无数据库写入。
**不存在竞态**。探测无副作用，即使并发触发也仅产生多次独立的 HTTP HEAD。

### 3.6 异常返回

| 情况 | 状态码 | body |
|------|--------|------|
| 未登录 | 401 | `{ error: "unauthorized" }` |
| 权限不足 / 被禁 | 403 | `{ error: "forbidden" }` |
| 节点不存在 | 404 | `{ error: "not_found" }` |
| 正常 | 200 | `{ id, name, healthy, checks }` |

`requirePermission` 返回的是**显式联合类型**而非 throw（`lib/authz.ts:12-16` 注释说明了原因：
Next App Router 下抛 Response 会被 rethrow 成 500）。这一点在本接口被正确使用。

---

## 四、发现的测试覆盖缺口与处置（本轮已补齐）

### 4.1 缺口一：`/api/admin/nodes/[id]/health` 未覆盖 `hasPermission` 的三个匹配分支

**问题**：H-1/H-2 只走了「未登录」与「`role='user'` 短路」两条路径。
`lib/permissions.ts` 中真正做权限匹配的三个分支——
`granted`（精确匹配）、`explicit-none`（显式无权限哨兵）、`invalid`（数据损坏）
——**完全没有被本接口的测试触及**。

**为什么危险**：若实现把 `explicit-none` 误判为放行（例如写成 `case "explicit-none": return true`），
**H-1 ~ H-10 会全部照常通过**，测试缺口不会让任何用例失败，这类缺陷可以静默存活很久。
这正是本项目此前踩过的坑（鉴权替身恒为「超级管理员 + 空权限数组」，
导致 401/403 拒绝分支从未被执行过）。

**补齐方式**：新增 3 个用例（H-11 / H-12 / H-13），并按红队经验确保它们真的走到目标分支：

- 受限角色使用**非主管理员邮箱**（绕开 `isMainAdmin()` 的硬编码短路）；
- 使用**非空权限数组**（绕开 legacy-unset `'[]'` 的「空 = 全部权限」兼容分支）；
- 「无管理员权限」用 `role='admin'` + `permissions='["__none__"]'` 表达，**不依赖 `permissions='[]'`**。

| 用例 | 角色 / 权限 | 期望 |
|------|------------|------|
| H-11 | `admin` + `["manage_nodes_read"]` | 200 放行 |
| H-12 | `admin` + `["__none__"]` | 403，且**探测次数 = 0** |
| H-13 | `admin` + `not-json`（损坏） | 403，且**探测次数 = 0** |

### 4.2 缺口二：`/api/me/download-quota` 未验证用户数据隔离

**问题**：原有用例只验证了单个用户自身的配额状态，
**没有验证「接口只返回当前用户自己的数据」**这一隔离性质。

**补齐方式**：新增 1 个用例——库里额外插入 `u-other`（配额 500、已用 200），
以 `u-ord` 身份请求，断言：

- `userId === "u-ord"`（不是他人）；
- `quotaBytes === 100`、`usedToday === 30`、`remainingBytes === 70`（**不是**他人的 500/200/300）；
- **原始响应文本中不含** `u-other` 与 `other@example.com`。

### 4.3 红绿验证（新用例的判别力证明）

按纪律，新增用例必须证明其**能捕获缺陷**，否则可能只是在测别的东西。
方法：临时注入缺陷 → 确认相关用例失败 → 立即还原 → 确认文件逐字一致。

#### 验证一：`explicit-none` 改为 fail-open

```ts
case "explicit-none":
  // DEFECT-M1 (临时注入，仅用于红绿验证，稍后还原)
  return true;
```

结果：

```
ok 1 ~ ok 11   （全部通过）
not ok 12 - H-12 非主管理员 admin + 显式无权限哨兵：403（fail-closed）
ok 13 - H-13 ...
# tests 13 / # pass 12 / # fail 1
```

**恰好 H-12 失败**，其余不受影响 → H-12 精确覆盖 `explicit-none` 分支，有判别力。

#### 验证二：用量改读他人

```ts
// DEFECT-M2 (临时注入，仅用于红绿验证，稍后还原)
const used = await readDownloadUsage(db, "u-other");
```

结果：

```
not ok 2 - 普通用户：有配额时返回已用/配额/剩余/重置倒计时
not ok 3 - 普通用户：配额刚好用完时 remaining 为 0，不是 null
not ok 6 - 用户数据隔离：只返回当前登录用户自己的配额，不泄漏他人数据
# tests 6 / # pass 3 / # fail 3
```

隔离用例如期失败 → 有判别力。

#### 还原确认

| 文件 | 检查 | 结果 |
|------|------|------|
| `lib/permissions.ts` | 残留 `DEFECT-` 标记 | 无 |
| `lib/permissions.ts` | blob hash vs index | `23c7797d...` == `23c7797d...`（**逐字一致**） |
| `app/api/me/download-quota/route.ts` | 残留 `DEFECT-` 标记 | 无 |
| `app/api/me/download-quota/route.ts` | 与 HEAD 的 diff | 无 |

**实现代码零改动**，本轮只增加测试覆盖。

---

## 五、作者自测 vs 独立审查（分开报告）

| 维度 | 作者自测（阶段 5 交付时） | 独立审查（本轮） | 是否一致 |
|------|--------------------------|-----------------|---------|
| `/api/me/download-quota` 权限 | 未登录 401 通过 | 复核：无 IDOR 面，未登录 401 正确 | ✅ 一致 |
| `/api/me/download-quota` 边界 | 4 个用例通过 | 复核三态正确，**补 1 个隔离用例** | ✅ 一致（覆盖增强） |
| `/api/me/download-quota` 数据泄漏 | 未验证 | **确认无泄漏**，新增断言锁定 | ⚠️ 审查新增 |
| `/api/admin/nodes/[id]/health` 权限 | H-1/H-2 通过 | 复核链路完整，**补 3 个分支用例** | ✅ 一致（覆盖增强） |
| `/api/admin/nodes/[id]/health` 多节点 | H-9 通过 | 复核为精确单行查询，无跨节点回退 | ✅ 一致 |
| `/api/admin/nodes/[id]/health` 错误处理 | H-6/H-7/H-8 通过 | 复核语义方向保守且自洽 | ✅ 一致 |
| `/api/admin/nodes/[id]/health` 密钥泄漏 | 未验证 | **确认响应不含 endpoint/密钥** | ⚠️ 审查新增 |
| 实现是否需要修改 | 未提出 | **不需要**（实现正确） | ✅ 一致 |

**关键结论**：作者自测与独立审查**结论完全一致**——两个接口的实现均无需修改。
独立审查的增量价值在于**发现了 2 处测试覆盖缺口并补齐**，
且用红绿验证证明新用例确有判别力（而不是「跑过就算」）。

---

## 六、本报告的边界（不夸大）

- 全部结论基于**隔离环境**（内存 SQLite + 假 S3 + mock fetch），**不是生产验证**；
- 未接触任何真实 B2 资源，**零真实额度消耗**；
- 未连接生产数据库，未执行任何生产迁移；
- 2.5 节的「已知偏离」是**代码事实陈述**，不是「已确认无风险」的断言——
  其「实际不可达」的判断基于主管理员不可降级/不可封禁这一硬编码事实；
- 未对 `requirePermission` / `hasPermission` 本身做改造（既有实现已完备）。
