# Phase 10 收尾与 CI 门禁报告

- 仓库：`2cym/cloud-netdisk`
- 分支：`feature/phase9-1-quota-bypass-fix`
- 时间：2026-12-30 06:56 ~ 07:40 (GMT+0800)
- 状态：本轮新增 **2 处真实缺口**的修复 + 14 个新测试

## 一、两个新发现的缺口

### 缺口一：0017 迁移没有回滚脚本

Phase 10-B 的安全预审（`research/phase10-b-security-pre-review.md`）已经指出这一点，
但当时只是「建议」。本轮发现项目里**已有明确先例**：

```
drizzle/rollback/0013_drop_default_node.sql
drizzle/rollback/0014_drop_b2_monitoring.sql
```

且 `test/default-node.test.ts` 的「场景10 回滚」验证了 0013 的脚本**真的能执行**。

**一个没人跑过的回滚脚本，等于没有回滚脚本**——所以本轮不仅补上脚本，
还按同样方式写测试验证它真的可执行。

### 缺口二：功能分支的 PR 完全没有 CI 门禁

仓库此前的 workflow 只有两个：

| workflow | 触发条件 | 作用 |
|---|---|---|
| `deploy.yml` | `push: branches: [main]` | 真正构建并部署到 Cloudflare |
| `cleanup.yml` | 定时 + 手动 | 调清理接口 |

**没有任何 workflow 在 PR 或功能分支 push 时触发。**
后果是：

- 类型检查不跑、测试不跑、构建不跑；
- 本分支的 391 个测试**从未在任何 CI 上执行过**；
- 「测试通过了」这件事没有任何第三方见证，合并者不自己跑一遍就可能把红灯合进 main。

本轮补上 `pr-gate.yml`，把三道门禁挂到**所有分支**上。

## 二、0017 回滚脚本

新增 `drizzle/rollback/0017_drop_share_create_limit.sql`，与 0013/0014 同风格：
含用法说明、执行顺序原因、对应用层回退要求、以及「不删任何业务数据与 B2 对象」的声明。

```sql
DROP TABLE IF EXISTS `share_create_usage`;
ALTER TABLE `users` DROP COLUMN `share_create_limit`;
```

**顺序不可颠倒**：`share_create_usage` 外键引用 `users.id`，先删列会让外键指向不存在的目标。

### 一个实测得出的重要结论：回滚脚本无法做到幂等

最初的测试断言「回滚脚本幂等（重复执行不报错）」，结果失败。实测查明原因：

| 事实 | 实测结果 |
|------|---------|
| `ALTER TABLE ... DROP COLUMN IF EXISTS` | **SQLite 不支持**（`near "EXISTS": syntax error`） |
| `DROP TABLE IF EXISTS` | 幂等 |
| `ALTER TABLE ... DROP COLUMN` 重复执行 | 报 `no such column: "share_create_limit"` |
| 既有 0013 回滚脚本重复执行 | **同样报** `no such column: "is_default"` |

即：**SQL 层面无法让删列这一步幂等**（没有过程式 SQL 可做条件判断），
且**项目既有的 0013 回滚脚本也是同样行为**——这是全项目范围的既存弱点，不是 0017 独有。

处置（诚实做法，不做 hack）：

1. 脚本注释里**明确警告「本脚本只能执行一次」**，并说明误执行两次时第二次只会在删列那一句失败、
   此时结构已处于回滚后的正确状态、无任何额外影响；
2. 测试断言改为「重复执行**失败且报错可读** + 脚本**必须含该警告**」，
   而不是不切实际的「不报错」；
3. 该弱点记入本报告，供后续统一治理时决定是否重构回滚脚本的写法。

## 三、回滚脚本验证（R-1 ~ R-6）

新增 `test/phase10-migration-rollback.test.ts`，全程内存 SQLite，不接触真实 B2 与生产库。

| 编号 | 断言 |
|------|------|
| R-1 | 回滚脚本存在且非空 |
| R-2 | **脚本可执行**：执行后 `share_create_usage` 表与 `share_create_limit` 列都消失（并先断言前置结构存在，避免空跑） |
| R-3 | 回滚**不丢业务数据**：users / files / shares 全部保留 |
| R-4 | 重复执行报错信息可读（`no such column`），且脚本**必须**含「只能执行一次」警告 |
| R-5 | 执行顺序必须是「先 DROP TABLE 后 DROP COLUMN」（外键依赖） |
| R-6 | 静态护栏：脚本只允许操作 `share_create_usage` / `share_create_limit`，**不得删业务表** |

### 红绿验证

把脚本里的 `DROP COLUMN` 那行删掉（制造「回滚后列还在」的真实缺陷）：

```
not ok 2 - R-2 回滚脚本可执行：执行后 … 列都消失
not ok 4 - R-4 …
not ok 5 - R-5 回滚顺序 …
# tests 6 / # pass 3 / # fail 3
```

**恰好相关的三条失败**，证明断言有判别力。随后立即还原并复跑（6/6 通过）。

### 途中修正的两处测试自身缺陷

| 断言 | 现象 | 原因 | 修法 |
|------|------|------|------|
| R-5 | 失败 | 脚本**注释**里先出现「DROP COLUMN」字样，干扰了顺序检测 | 加 `stripComments()`，只对可执行语句做顺序判定 |
| R-6 | 失败 | 正则把 `DROP TABLE IF EXISTS` 的 `IF` 当成了表名 | 正则改为 `DROP\s+(TABLE\|COLUMN)\s+(IF\s+EXISTS\s+)?(\`?\w+\`?)` |

## 四、PR 门禁 workflow

新增 `.github/workflows/pr-gate.yml`：

```yaml
on:
  pull_request:
  push:
    branches: ["**"]
```

三道门禁，与 `deploy.yml` 使用**完全一致的依赖树**：

| 步骤 | 命令 | 为什么 |
|------|------|--------|
| Install | `npm ci --legacy-peer-deps` | 与 deploy.yml 一致；`--legacy-peer-deps` 是必需的（next 14 与 opennext 的 peer 冲突） |
| Typecheck | `npm run typecheck` | 主项目 + 测试项目双检查 |
| Test | `npm run test` | 全量 |
| Build | `npm run build` | 只跑 `next build`，**不跑** `opennextjs-cloudflare build`（那是部署链路，需要 wrangler 凭据） |

另加 `concurrency` 取消同分支的过期运行，避免 PR 推送堆积。

### 职责边界（护栏 G-6/G-7 锁定）

- **本 workflow**：只做验证，**不部署、不推送任何产物**；
- **deploy.yml**：仍**只在 main 上**触发并真正部署。

## 五、CI 门禁护栏（G-1 ~ G-8）

新增 `test/ci-pr-gate.test.ts`。workflow 文件本身也容易被后续维护误改
（「顺手把 branches 限制加上」或「测试太慢先去掉」），因此用静态护栏锁定：

| 编号 | 断言 |
|------|------|
| G-1 | 必须存在 `pr-gate.yml` |
| G-2 | 必须同时监听 `pull_request` 与**所有分支**的 push（`branches: ["**"]`） |
| G-3 | 必须有 typecheck / test / build 三步 |
| G-4 | 必须固定 Node 22（不得退回 20——Node 20 跑不了 `node:sqlite`） |
| G-5 | 必须用 `npm ci --legacy-peer-deps` |
| G-6 | 门禁 workflow **不得**含 `wrangler deploy` / `opennextjs-cloudflare build` |
| G-7 | `deploy.yml` 必须**仍然只在 main 上**触发 |
| G-8 | 门禁步骤**不得**用 `continue-on-error` 或 `|| true` 绕过 |

### 红绿验证

把 `pr-gate.yml` 的 `push.branches` 从 `["**"]` 改成 `["main"]`
（**这正是原先的缺口形态**）：

```
not ok 2 - G-2 门禁必须监听 pull_request 与所有分支的 push
# tests 8 / # pass 7 / # fail 1
```

恰好 G-2 失败，证明它真的能抓住「门禁退化成只管 main」这个回归。
随后还原（YAML 复验 `push branches: ['**']`）。

### 途中修正的两处测试自身缺陷

| 断言 | 原因 | 修法 |
|------|------|------|
| G-6 | `pr-gate.yml` 的**注释**里写了「不跑 opennextjs-cloudflare build」→ 被正则命中 | 加 `stripYamlComments()`，只判定真实配置 |
| G-7 | `deploy.yml` 用的是**行内数组** `branches: [main]`，而解析器只认多行 `- ` 格式 | 解析器同时支持两种写法 |

## 六、验证结果

| 检查 | 结果 |
|------|------|
| 全量测试（Windows，Node v22.24.0） | **391/391 通过**，exit 0，fail 0，not ok 0 |
| 全量测试（Linux，Node v22.20.0） | **391/391 通过**，exit 0 |
| `tsc -p tsconfig.json` | 0 错误 |
| `tsc -p test/tsconfig.json` | 0 错误 |
| `next build`（Linux） | **exit 0**，`✓ Compiled successfully` |
| `pr-gate.yml` YAML 解析 | 通过（python3 yaml.safe_load） |

测试数 377 → 391（新增 R-1~R-6 共 6 个 + G-1~G-8 共 8 个）。

## 七、本轮的安全边界

- **未应用任何迁移**：`0017_robust_anthem.sql` 与新增的回滚脚本都**没有**在任何数据库上执行过，
  回滚验证全部在内存 SQLite 上完成；
- 未连接真实 B2，未消耗真实额度；
- 未修改真实账户，未部署；
- 未合并/推送 main；`main` 与 `origin/main` 保持 `ba7ec71` 不动；
- 未触碰 `C:\Users\妈妈\Nectarlink`；
- 未 force push，未修改历史提交，未传递 GitHub Token。

## 八、仍然 BLOCKED 的事项

| 项目 | 原因 |
|------|------|
| 应用 0017 迁移到生产库 | 需用户明确授权 |
| 执行 0017 回滚脚本到生产库 | 同上（脚本已就绪并验证可执行，但**不执行**） |
| B2 账户级 cap 行为核实 | 控制台不可达且不得消耗真实额度 |
| `bench:download` 真实性能对照 | 需 `.env` 凭据且消耗真实额度 |
| GitHub push | 需用户在有凭据的可信环境执行 |

## 九、一个说明：本轮 CI 门禁**尚未在 GitHub 上真实运行过**

`pr-gate.yml` 是新增文件，**只有 push 到 GitHub 后** GitHub Actions 才会真正执行它。
本轮能验证的是：

- YAML 语法正确（`yaml.safe_load` 通过）；
- 步骤、命令、依赖树与既有 `deploy.yml` 一致；
- 同样的三道门禁已在**本地 Linux 环境**上真实跑通（typecheck / test / next build 全部 exit 0）。

因此「CI 门禁可用」这一结论目前是**基于等价本地验证 + 配置静态审查**，
**不构成 GitHub Actions 上的真实运行验证**。推送到 GitHub 后应确认首个 PR 的
「PR Gate」run 状态为绿色。
