# Phase 10-C · 对 Phase 10-B（分享创建上限）的独立自查

**分支**：`feature/phase9-1-quota-bypass-fix`（隔离分支，承接 Phase 10-B @ `83c8504`）
**性质**：对上一轮**自己实施的代码**做对抗式自查（攻击者视角），并就地修复找到的真实缺陷。
**生产接触**：0 次。未推送、未合并、未部署、未改生产数据/账号、未应用迁移。

---

## 一、自查方式

1. **入口穷举**：`git grep "insert(shares)\|INSERT INTO shares"` —— 全仓只有
   `app/api/shares/route.ts` 一处创建入口 → 不存在绕过上限的第二条创建路径。
2. **逐分支复审**：逐条检查 `POST /api/shares` 的 6 条分支（已有分享复用 / 预占成功 /
   预占被拒 / 插入被守卫挡下 / 插入异常 / 主管理员豁免）与并发交错场景。
3. **前后端一致性**：检查前端是否按后端错误码给出可读提示。
4. **红绿反向验证**：为每个修复构造缺陷态，必须有用例失败。

---

## 二、发现并修复的缺陷

### E-1（低-中，误拒绝）· 限额刚好用尽 + 同一文件并发 → 复用请求被误拒 429

- **现象**：`share_create_limit = 1`，两个并发请求 **同一文件**：
  - 请求 A 预占成功（count=1）并建出分享 → `201`；
  - 请求 B 预占失败（count 已是 1）→ 直接返回 `429`。
  但**顺序**执行时，第二个请求会命中 `existing` 分支并复用（`200`），
  即「同一操作在并发下被误判为超限」——上限只应拦「新建」，复用不消耗名额。
- **红态证据**（新增 `C-12`，修复前）：
  ```
  not ok 7 - C-12 同文件并发 + 限额 1：并发请求须复用已有分享（200），不得误拒为 429
  ```
- **修复**（`app/api/shares/route.ts`）：预占被拒后，**再查一次**「同文件是否已有分享」；
  有则 `reuseShare`（返回 200、不消耗名额），无才返回 429。
- **修复后**：`C-12` 通过（状态 `[200, 201]`，计数保持 1，shares 表 1 行）。

### E-2（低，前后端不一致）· 前端不识别 `share_create_limit_exceeded` → 只显示「创建分享失败」

- **现象**：`components/ShareDialog.tsx` 的错误码映射只覆盖
  `folder_not_shareable` / `invalid_expiry` / `invalid_max_downloads`，
  新增的 `share_create_limit_exceeded` 落到兜底提示「创建分享失败」——用户不知道是「今天额度用完了」。
- **修复**：新增分支，提示「今日分享创建次数已达上限，次日（UTC 00:00）恢复」。
- **护栏**（新增 `C-13`）：静态断言 `ShareDialog.tsx` 必须包含后端常量
  `SHARE_CREATE_LIMIT_ERROR` 的字面值 → 今后改错误码不改前端就会红。

---

## 三、经攻击后**未发现**问题的点（避免「看起来查过」）

| 攻击面 | 结论 |
|---|---|
| 是否存在第二个创建分享的入口（管理员 / 开放 API / WebDAV） | ❌ 不存在：全仓仅 `app/api/shares/route.ts` 一处 `INSERT INTO shares` |
| 复用已有分享是否消耗名额 | ✅ 不消耗（`existing` 分支不预占；并发竞态路径预占后归还） |
| 删除分享是否回收名额 | ✅ 不回收（独立计数表 `share_create_usage`，C-3 锁定） |
| 分享过期是否回收名额 | ✅ 不回收（同上） |
| 被拒请求是否扣名额 | ✅ 不扣（守卫不满足 → RETURNING 空行，计数不变，C-2 锁定） |
| `limit = 0` | ✅ 禁止创建（429，C-8）；预留为零写入 |
| 主管理员 | ✅ 豁免且不写计数（C-7） |
| 存量默认（`NULL`） | ✅ 不限且零写入（C-1） |
| 管理 API 权限 / 主管理员保护 / 非法值 | ✅ C-9 锁定（普通用户 403、主管理员目标 403、负数 400、清空 NULL） |
| 跨 UTC 零点归还 | ✅ 归还使用预扣返回的 `reservedDay`（C-11 静态锁定，D-2 教训） |

---

## 四、验证

| 项 | 结果 |
|---|---|
| `test/phase10-share-create-limit.test.ts` | **13/13 通过**（新增 C-12、C-13） |
| 红绿验证（`.audit/phase4/p10c-redgreen.ps1`） | **M13 / M14 每轮均有用例失败**，恢复后逐字自检，无 `DEFECT-M` 残留（`RED_GREEN_P10C_OK`） |
| Windows 全量 | **350/350**（Phase 10-B 的 348 + 本轮 2） |
| 真 Linux（WSL `ple-nvme`，node v22.20.0 / npm 10.9.3） | `npm ci` 0；双 tsconfig typecheck 0；**350/350 通过**；`next build` 0；`opennext build` 0（`.open-next/worker.js` 2278 B） |
| 生产 | 零接触 |

---

## 五、状态总表

| 编号 | 项 | 状态 |
|---|---|---|
| E-1 | 限额用尽 + 同文件并发被误拒 429 | `implemented` + `tested`（C-12）+ `independently_verified` |
| E-2 | 前端未识别限额错误码 | `implemented` + `tested`（C-13）+ `independently_verified` |
| E-3 | 其他攻击面（见 §三） | 无缺陷（回归护栏保持绿） |
