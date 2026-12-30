# Phase 9.2 · 独立最终审计报告

**分支**：`feature/phase9-1-quota-bypass-fix`（隔离分支，从 `d7ae75e` 切出，承接 Phase 9.1 的 `2ab682b`）
**审计性质**：**独立攻击**，不重复 Phase 9 / Phase 9.1 的测试；目标是寻找**尚未发现的**真实缺陷。
**生产接触**：0 次（未修改 `main`、未推送、未合并、未部署、未修改真实账号、未执行生产迁移、未调用真实 B2 写入/删除）。
**状态标注**：`implemented` / `tested` / `independently_verified` / `production_verified` / `blocked`。

---

## 〇、审计方法

| 手段 | 说明 |
|---|---|
| 出口穷举 | 枚举 `app/api/**` 全部 49 个 route.ts + `lib/webdav/handler.ts`，用 `getObject` / `getStream` / `new Response(body)` 三类特征定位**所有输出真实文件字节**的路径 |
| 真实链路复现 | 每个结论都在**真实 route handler + 真实 node:sqlite + 真实 drizzle + 假 S3** 上复现，不以代码阅读代替证据 |
| 并发攻击 | 并发请求、并发创建、并发归还、失败回调、重复归还、跨 UTC 零点 |
| 静态护栏 | 把「不可达但脆弱」的路径变成**有测试守护的不可达** |
| 反向证明 | 每项修复都用红绿脚本证明护栏仍咬得住缺陷（M6–M8） |

---

## 一、本轮发现的真实缺陷

### D-1（高）· 直传预签名 URL 可重复下载 → 每日限额对直传路径无效

**证据**（`test/phase9-2-quota-abuse.test.ts` A-1，真实链路）：

```
ok 1 - A-1 直传：同一个预签名 URL 可被多次完整下载，而应用只扣了一次额度
  上游实际被读取了 5 次（应用侧一次都没向 B2 发过请求），而应用只扣了一次 → 限额被绕过
```

**机理**：

1. `app/api/download/[id]/route.ts` 的直传分支在**签发 URL 时**按 `row.size` 扣一次额度，然后返回 302；
2. 客户端拿到预签名 URL 后**直接向 B2 取数**，应用完全不在数据路径上；
3. **S3/B2 预签名 URL 在有效期内可被无限次使用**（签名覆盖的是「对象 + 过期时间」，不是「一次性令牌」）；
4. 本项目的预签名有效期是 **600 秒**（`storage.presignGet(row.r2Key, 600, …)`）→ 10 分钟窗口内，同一条 URL 可被反复下载。

**后果**：B2 侧实际消耗 = N × 文件大小，应用侧只计 1 × 文件大小。**每日下载限额对直传路径形同虚设**。

**性质**：**继承性设计缺口**（直传路径自 Phase 3/4 引入时即存在），不是 Phase 9.1 的回归。

**为什么本轮不擅自修**：修法涉及「性能 vs 可控性」的产品取舍（见 §四 D-1 候选方案），且直传是本项目的性能优化核心，**改变它需要业务决策**。按执行纪律「遇到真实缺陷，先保留红态证据，再做最小修复」——此处「最小修复」不存在，因为任何修法都会改变直传的行为特征。

**候选方案**（待决策）：

| 方案 | 做法 | 代价 |
|---|---|---|
| **A1（推荐）** | 缩短预签名有效期（600s → 60s）并对**签发次数**单独限额 | 窗口变小但仍可重复；签发次数限流可把损失压到 N×60s 内的重复量 |
| A2 | 直传改为「一次性」：应用记录 URL 使用状态 | B2 预签名无法真正一次性化（应用不参与数据路径），只能靠 Worker 侧记录「该 URL 已用」并**拒绝二次签发同一 key**——需额外状态 |
| A3 | 直传完全改为中转 | 带宽成本回到 Worker，B2 免费档流量口径不变，但失去性能优势 |
| A4 | 接受现状，把「直传不计入可限额口径」写进文档 | 零改动，但限额的真实保护范围必须被明确告知 |

### D-2（中）· 配额「预扣」与「归还」使用不同的 UTC 日键 → 跨零点错配

**红态证据**：

```
not ok 2 - A-2 归还必须落在与预扣相同的 UTC 日键上
    昨天的用量必须被归还（归还必须落在与预扣相同的日键上）
    actual: 500
```

**机理**：修复前 `reserveDownloadQuota` 与 `releaseDownloadQuota` 各自用**调用时刻**的 `utcDayKey()`。请求在 23:59:59 预扣（落在日 D）、在 00:00:01 失败归还（落在日 D+1）→ **归还写到 D+1 的行**，D 的用量永远不归零。

**两个后果**：

1. **误扣**：昨天预扣的额度不归还 → 用户被无故占用额度（跨零点那一秒的失败请求）；
2. **轻微绕过**：归还落到 D+1 后，`MAX(0, bytes - amount)` 会把 **D+1 里其它请求的用量一起减掉** → 用户当日配额被凭空放大。

**修复**：`implemented` + `independently_verified`
- `reserveDownloadQuota` 的返回值新增 `day`（它实际使用的日键）；
- 全部 6 个归还调用点改为传 `reserve.day`（`lib/webdav/handler.ts`、`app/api/download/[id]`、`app/api/open/download/[id]`、`app/api/s/[token]/download`、`app/api/preview/[id]`）；
- **不需要数据库迁移**。

**护栏**：
- A-6（静态）：所有出口的归还调用**必须**显式传入预扣时的日键；
- A-7（静态）：归还之后必须最终 `return`/`throw`，或进入「重新预扣」路径（直传失败降级中转）→ 保证同一请求只归还一次。

### D-3（低-中）· 上游 body 提前结束时预扣不归还

**机理**：`lib/download-response.ts` 的 `buildRangeResponseFromFullBody` 在上游 body 提前结束时 `controller.error(new Error("上游响应提前结束，分段不完整"))`。**流内错误无法回传给路由层**，因此路由层已经预扣的额度不会归还。

**后果**：网络抖动导致下载中断时，用户只收到部分数据却被扣了整段额度 → **误扣**（不是绕过）。反复触发可让用户配额迅速耗尽而实际下载很少。

**为何本轮未修**：修复需要把「流内实际传输字节数」回传给路由层，属于**下载核心链路**的结构性改造，风险高于本轮可接受范围。**记录为 Phase 10 候选**（可与方向 A 的事务计数一并设计）。

### D-4（低）· 开放 API 登录的 email 归一化与注册/Web 登录不一致

**红态证据**：

```
not ok 1 - B-1 开放 API 登录必须与注册/Web 登录使用同一套 email 归一化
    开放 API 登录必须接受与注册等价的 email 写法，实际 401 {"error":"invalid_credentials"}
```

**机理**：`app/api/open/login/route.ts` 用 `body?.email?.trim()`（**不小写化**），而注册（`app/api/register/route.ts:32`）与 Web 登录（`lib/auth.ts` 的 `authorize`）都做了 `.toLowerCase().trim()`。

**后果**：同一账号用大写写法在网页能登录、在开放 API 却 401 → 桌面客户端用户困惑。（不是安全绕过：查不到就是查不到。）

**修复**：`implemented` + `independently_verified` —— `open/login` 改为 `(body?.email ?? "").toLowerCase().trim()`。

### D-5（低）· 并发注册同一 email 时唯一约束冲突变成 500

**红态证据**：

```
not ok 2 - B-2 并发注册同一 email 必须返回 409 而不是 500
    error: 'UNIQUE constraint failed: users.email'
```

**机理**：`register` 是「先查后写」（`SELECT … WHERE email = ?` → 无 → `INSERT`）。并发注册同一 email 时双方都查不到 → 第二个 INSERT 撞 `users.email` 唯一约束 → 未捕获的 SQLite 异常 → **500**。

**后果**：数据不会被写脏（唯一约束兜底 ✓），但**错误码错误**——正常路径是 409 `email_exists`，竞态路径却是 500，排障方向完全不同。

**同源对照**：`app/api/open/login/route.ts` 的 apiToken 生成**已**有同样的防护（catch → 换 token 重试），说明本项目的既有实践就是「唯一约束冲突必须翻译成可读错误码」。

**修复**：`implemented` + `independently_verified` —— insert 包 try/catch，识别 `UNIQUE constraint failed: users.email` → 409 `email_exists`；其它异常继续抛出。

### D-6（低，加固缺口）· 归还不具备幂等性

**事实记录**（A-5）：

```
await releaseDownloadQuota(db, userId, 100);   // 用量 500 → 400
await releaseDownloadQuota(db, userId, 100);   // 用量 400 → 300  ← 抹掉了别的请求的 100
```

**当前是否可利用**：**不可达**。所有出口的归还都在互斥分支内，且归还之后必然 `return`（A-7 静态护栏锁定）。

**为何仍要记录**：一旦将来有人在同一请求里调用两次归还，就会凭空抹掉其它请求的用量 → 配额被放大 → 限额被绕过。**彻底修复需要「归还与具体那一次预扣绑定且幂等」**，即预扣明细 / 归还令牌 → **需要数据库迁移** → 并入 Phase 10 方案。

### D-7（已排除）· 攻击后被证伪的假设

为避免「看起来查过就算审过」的假审计，以下假设**经攻击后被证伪**，一并记录：

| 假设 | 攻击方式 | 结论 |
|---|---|---|
| 注册可用大写变体创建第二个主管理员 | `CYMCmX@Outlook.com` 注册 | ❌ **不成立**：`register` 已 `.toLowerCase().trim()`，无法注册主管理员变体 |
| WebDAV COPY 会消耗下载带宽 → 绕过限额 | 读 `onCopy` 实现 | ❌ **不成立**：用的是 **B2 服务端复制（同 bucket）**，B2 对同 bucket 复制不消耗下载带宽 |
| 上游 403 被映射成 404「文件不存在」 | 读 `lib/upstream-error.ts` | ❌ **已修复**：403 → **503 `upstream_denied`**，且能识别 "cap exceeded" → `quota_cap_exceeded` |
| 下载响应缺 ETag / 无 If-Range | 读 `lib/download-response.ts` | ❌ **已实现**：`buildRangeAwareResponse` 透传 ETag、`checkIfRange` 强比较校验、`rangePreconditionFailed` 回 412 |
| 假 S3 的后缀区间语义错误 | 读 `test/helpers/fake-s3.ts` | ❌ **已修复**：`bytes=-N` 已正确返回末 N 字节；越界已按真实 B2 返回 200 全量 |
| 损坏的 permissions 值会导致客户端比服务端更松 | 推演 client vs server 判定 | ❌ **不成立**：两端都判 `invalid` → 都拒绝 → 一致 |
| 权限撤销后旧 JWT 仍能通过 API | 端到端撤销 + 旧快照重放 | ❌ **不成立**：API 每次查库 → 立即 403（Phase 9.1 R-8 已锁定） |

---

## 二、误接受 / 绕过 与 误拒绝 / 兼容性的分离结论

| 类别 | 结论 |
|---|---|
| **误接受 / 绕过** | **D-1（高）**：直传路径的限额可被同一预签名 URL 重复下载绕过（继承性设计缺口，未修，需业务决策）。**D-2 的轻微绕过面**：跨零点归还会减掉新一天其它请求的用量（已修）。**D-6**：归还无幂等保护（当前不可达，需迁移加固）。 |
| **误拒绝 / 兼容性回归** | **D-3**：上游提前结束不归还 → 用户被多扣（未修，需结构性改造）。**D-4**：开放 API 大写 email 401（已修）。**D-5**：并发注册 500（已修）。**D-2 的误扣面**：跨零点失败请求的昨天用量不归零（已修）。 |
| **本轮修复是否引入兼容性回归** | ❌ 无。存量账号 `download_quota_bytes = null` 仍完全不限（零写入）；显式 `'[]'` 的 legacy-unset 语义未动；主管理员豁免语义未动；`reserveDownloadQuota` 的新增字段是**追加**，不改变既有语义。 |

---

## 三、并发一致性审计结论

| 场景 | 结论 | 证据 |
|---|---|---|
| 并发创建分享 | ✅ 修复后恰好一条（Phase 9.1 F-3 条件式 INSERT） | `phase9-1-quota-bypass.test.ts` F-3 |
| 并发请求额度 | ✅ 必然只有一个越过配额线（单条原子语句，无读-改-写窗口） | 既有 `download-quota.test.ts` + 本轮 A-4 |
| 上游失败 | ✅ 不扣费（归还） | Phase 9.1 G-1 |
| 重复回调 | ✅ 分享的 `reserveShareDownload` 在取上游之前原子占用，失败时归还槽位 | 既有 `share-limits.test.ts` |
| 请求中途失败 | ⚠️ **D-3**：流内错误无法回传 → 不归还（误扣） | 本轮 D-3 |
| 多次归还 | ⚠️ **D-6**：无幂等保护，当前不可达（A-7 护栏锁定） | 本轮 D-6 |
| 状态变化与事务边界 | ✅ 归还的日键错配已修（D-2）；条件式 INSERT 不跨事务 | 本轮 D-2 + Phase 9.1 F-3 |

**替身语义的诚实说明**：`test/helpers/d1.ts` 用**同步 node:sqlite** 近似了 D1 的单写者串行语义（仅在 `batch()` 上加显式串行链，普通写靠 JS 单线程天然串行）。真 D1 的写是全局串行的，本地替身与真 D1 **并非完全等价**。因此「并发下恰好一条」这一结论的**真 D1 依据是「单语句原子」的设计保证**，而非本地实测。**这一点无法在本机验证**（无生产 D1 访问授权），标记为 `not_run`。

---

## 四、D-1（直传重复下载）的候选方案与影响分析

| 方案 | 做法 | 对用户体验 | 对额度保护 | 实施风险 |
|---|---|---|---|---|
| **A1（推荐）** | 预签名有效期 600s → 60s；同时对「直传签发次数」单独限额（按用户/按日） | 直传链接有效期变短，长时间下载场景需续签（可接受） | 把重复窗口压到 1 分钟 + 签发次数上限，损失有界 | 低（改两个常量 + 增加一次计数） |
| A2 | 应用侧记录「该 key 的直传 URL 已签发/已用」，拒绝二次签发 | 同一文件只能取一次直传链接，需重新进入页面 | 强 | 中（需要状态存储；且 Worker 不在数据路径上，无法阻止客户端重复用同一 URL） |
| A3 | 直传全部改中转 | 下载速度下降、Worker 带宽成本上升 | 强 | 高（推翻已有性能优化） |
| A4 | 接受现状并明确文档化「直传不计入可限额口径」 | 无变化 | 弱（但至少不再误以为限额覆盖直传） | 零 |

**建议**：采用 A1，并在界面上把「每日下载限额」明确标注为**中转路径计量**；若业务确实要求覆盖直传，再评估 A2/A3。

---

## 五、Phase 10 两项功能的实施风险

详见 `PHASE10_IMPLEMENTATION_PLAN.md`。摘要：

| 方向 | 主要风险 | 迁移影响 | 前置条件 |
|---|---|---|---|
| **A · Class B 事务数限额** | **计量口径未定**（哪些请求算一次事务）；B2 对 HEAD 的计费规则需核实；直传重复下载（D-1）使事务计数无法覆盖直传 | 一条 `ALTER TABLE download_quota_usage ADD COLUMN transactions integer NOT NULL DEFAULT 0`；存量零影响 | ① 口径表钉死 ② 阈值决策 |
| **B · 分享创建上限** | **「现存分享数」口径可被「创建→过期→再建」绕过** → 必须用**滚动窗口内创建次数**（`shares.created_at` 已存在，无需新列即可实现）；存量老分享落进窗口的基线问题 | `ALTER TABLE users ADD COLUMN share_create_limit integer`（可空）；存量零影响 | ① 阈值与窗口长度决策 ② 存量基线策略 |

**结论**：两项**均不应在本轮实施**——都需要业务决策，且涉及生产迁移（须授权）。B 的技术路径更成熟（复用 Phase 9.1 的条件式 INSERT 范式）；A 的价值更高但被口径问题卡住。

---

## 六、Windows 与真 Linux 验证

| 环境 | 结果 | 状态 |
|---|---|---|
| **Windows** 类型检查 | `tsconfig.json` exit 0；`test/tsconfig.json` exit 0 | `independently_verified` |
| **Windows** 全量测试 | **337/337 通过**（phase9.1 的 326 + 本轮 11） | `independently_verified` |
| **真 Linux**（WSL `ple-nvme`，Ubuntu 24.04.5 / kernel 6.18.58.1-WSL2，node v22.20.0 / npm 10.9.3） | `npm ci` exit 0；`tsc --noEmit`（双 tsconfig）exit 0；**337/337 通过**；`next build` exit 0；`opennext build` exit 0（生成 `.open-next/worker.js`，2278 字节） | `independently_verified` |
| **真 D1 并发语义** | 替身与真 D1 不完全等价 | `not_run`（无生产访问授权） |
| **生产** | **零接触** | `not_run` |

---

## 七、仍未验证的路径（明确列出，不含糊）

| 路径 | 为什么未验证 |
|---|---|
| 真 D1 上的并发写入语义 | 无生产 D1 访问授权；本地替身用同步 node:sqlite 近似 |
| 真 B2 上的 Class B 事务计费口径 | B2 控制台本机不可达（curl 403 / 浏览器超时），无公开用量 API |
| 真实 B2 对 HEAD 的计费 | 同上；且必须**避免**为核实而消耗额度 |
| 直传预签名 URL 在**真实 B2** 上的重复使用行为 | 本轮用假 S3 复刻（S3 标准语义），真 B2 行为需线上核实；核实不得消耗写入额度 |
| Worker 运行时（Cloudflare）上的流式行为 | 本地 Node 与 Worker runtime 差异（如 `TransformStream` 背压、128MB 内存上限） |
| 生产账号 / 生产数据的任何行为 | 全程零接触 |

---

## 八、红绿验证

脚本：`.audit/phase4/p92-redgreen.ps1`

| 轮次 | 缺陷态 | 失败用例数 | 恢复后逐字自检 |
|---|---|---|---|
| M6 | 归还改用「释放时刻」的日键（D-2 的真实缺陷态） | 1 | ✅ |
| M7 | 开放 API 登录去掉小写化（D-4） | 1 | ✅ |
| M8 | 注册去掉 try/catch（D-5） | 1 | ✅ |

四道护栏全部生效：基线无 `DEFECT-M` 校验、恢复后立刻逐字自检、跑完残留 grep、每轮至少一个用例失败否则非零退出。

---

## 九、状态总表

| 编号 | 缺陷 | 状态 |
|---|---|---|
| D-1 | 直传预签名 URL 可重复下载 → 直传路径限额无效 | **待业务决策**（候选方案见 §四；本轮未修） |
| D-2 | 预扣/归还的 UTC 日键错配 | `implemented` + `independently_verified`（Windows + 真 Linux） |
| D-3 | 上游 body 提前结束不归还 | `not_run`（需结构性改造，见 Phase 10） |
| D-4 | 开放 API 登录 email 未小写化 | `implemented` + `independently_verified` |
| D-5 | 并发注册唯一约束冲突 → 500 | `implemented` + `independently_verified` |
| D-6 | 归还无幂等保护 | `not_run`（当前不可达，A-7 护栏锁定；彻底修复需迁移） |
| D-7 | 7 项假设经攻击被证伪 | `independently_verified`（避免假审计） |

---

## 十、交付与哈希清单复算

**提交**：`feature/phase9-1-quota-bypass-fix` 上的 Phase 9.2 提交（标题 `feat(phase9.2): 独立最终审计 …`，哈希见 `git log -1`；本文件内不写自身提交哈希，避免自引用失效）。未合并、未推送、未部署。
**清单**：`SHA256SUMS_PHASE9_2.txt`（13 项可入库文件 + 2 项 `.audit/` 本地脚本）

在**独立 worktree 的全新检出**上逐项复算的结果（`git worktree add --detach` + `verify-phase9-fresh.ps1`）：

| 清单 | 复算提交 | checked | mismatch | missing（均为 `.audit/` 本地证据，按设计不入库） | 含 CRLF 文件 |
|---|---|---|---|---|---|
| `SHA256SUMS_PHASE9_2.txt`（本轮） | 本轮提交（`git log -1`） | **13** | **0** | 2（`p92-redgreen.ps1`、`wsl-linux-run.sh`） | **0** |
| `SHA256SUMS_PHASE9_1.txt`（Phase 9.1，未被覆盖） | `2ab682b` | **12** | **0** | 4（4 个 `.audit` 脚本） | **0** |
| `SHA256SUMS.txt`（Phase 9，未被覆盖） | `d7ae75e` | **12** | **0** | 2（`p9-*-probe.ts`） | **0** |

**历史证据未被覆盖**：Phase 9 与 Phase 9.1 的清单在其对应提交上仍 100% 可复算；本轮只新增文件，未改动 Phase 9/9.1 清单覆盖的任何交付物。

**红绿缺陷标记残留检查**：`git grep -l "DEFECT-M" -- app lib test components` 无结果。

---

## 十一、生产接触记录

- 生产数据库迁移：**0 次**
- 生产账号 / 权限修改：**0 次**
- 真实 B2 写入 / 删除：**0 次**（额度消耗 0）
- 生产部署 / 推送 / 合并：**0 次**
- `main` 分支修改：**0 次**（`ba7ec71` = `origin/main`，未动）

**本轮完成后保持隔离，等待下一步指示。**
