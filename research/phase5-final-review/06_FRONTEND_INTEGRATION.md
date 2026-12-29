# Phase 5 前端接入报告

- 仓库：`2cym/cloud-netdisk`
- 分支：`feature/phase9-1-quota-bypass-fix`
- 提交：`ab60949`
- 完成时间：2026-12-29 23:20 (GMT+0800)

## 一、为什么做这件事

阶段 5 落地了两个 API，并有完整的行为测试与独立审查：

| API | 作用 | 审查结论 |
|-----|------|---------|
| `GET /api/me/download-quota` | 当前用户的每日下载配额状态 | 实现正确，无需修改 |
| `GET /api/admin/nodes/[id]/health` | 存储节点健康检查 | 实现正确，无需修改 |

但两者**都没有前端消费者**——接口就绪了，用户在界面上看不到任何东西：

- 用户不知道自己的每日配额还剩多少，只能等下载被 429 拒绝后才发现；
- 运维要判断「哪个节点挂了」，只能靠人工排查。

本轮补上接入，并让接入点**可被测试锁定**（否则「前端忘了接」这类回归无人拦截）。

## 二、改动清单

| 文件 | 类型 | 内容 |
|------|------|------|
| `components/QuotaBadge.tsx` | 新增 | 配额徽标组件，消费 `/api/me/download-quota` |
| `components/Topbar.tsx` | 修改 | 渲染 `<QuotaBadge />` |
| `app/admin/nodes/page.tsx` | 修改 | 节点行增加「健康检查」按钮与健康徽标 |
| `test/phase5-frontend-guard.test.ts` | 新增 | F-1 ~ F-8 静态护栏 |

**后端 API 与核心库零改动。**

## 三、顶栏配额徽标（QuotaBadge）

### 显示规则

| 状态 | 显示 |
|------|------|
| `quotaBytes === null`（未设限） | **不显示**（没有上限就没有「还剩多少」可言） |
| `isExempt === true`（主管理员） | **不显示**（免得让管理员误以为自己被限额） |
| `remainingBytes <= 0` | 红色「今日配额已用完」 |
| `remainingBytes < quotaBytes * 0.1` | 琥珀色「剩余 X」 |
| 其余 | 常规「剩余 X」 |

### 关键设计决策

1. **耗尽判定用 `<= 0` 而不是 `< 0`**
   配额刚好用完时 `remainingBytes` 恰好等于 `0`（不是负数——后端已用
   `Math.max(0, quota - used)` 钳制）。用 `< 0` 会漏判「刚好用完」这个最该提示的时刻。

2. **取数失败静默降级**
   配额面板是辅助信息，取不到就不显示，**绝不能因为它把顶栏搞崩**。
   `!res.ok` 直接 return，`catch` 吞掉网络错误，`state === null` 时渲染 `null`。

3. **未登录不请求**
   401 没有意义，直接跳过（组件在未登录时不会拿到 state，自然不渲染）。

4. **60 秒轮询**
   配额按天变化，慢轮询足够；避免每次页面交互都打接口。

5. **组件与页面解耦**
   抽成独立组件后，取数逻辑（轮询间隔、错误降级、未登录跳过）只有一处，
   顶栏只管渲染。

## 四、节点页健康检查

### 交互

- 每个节点行新增「健康检查」按钮；
- 探测后在「启用/停用」列旁显示徽标：**绿色「健康」/ 红色「异常」**；
- 徽标的 `title` 显示后端返回的 detail（如 `HTTP 500`、`ECONNREFUSED ...`）。

### 三条关键设计决策

1. **按钮放在 `canWrite` 分支之外**
   只读管理员（`manage_nodes_read`）同样需要知道哪个节点不可达——
   后端健康检查接口要求的正是 `manage_nodes_read`。
   若把按钮放进 `canWrite` 分支，只读管理员会看不到，而他们恰恰是最需要这个信息的人之一。
   （护栏 F-8 专门锁定这一点。）

2. **按 nodeId 精确定位，不遍历全部节点**
   后端 `WHERE id = params.id` 精确查询，只探测该节点的 endpoint。
   前端也只发**一次**请求给**一个**节点——若用 `map` 遍历逐个探测，
   会产生 N 倍请求，且语义上变成「批量探测」，与后端「按 nodeId 定位」的设计不符。
   （护栏 F-6 锁定。）

3. **按需触发，不在列表加载时自动探测**
   若进入页面就自动对每个节点发 HEAD，既浪费请求，也会让运维误以为
   「打开页面就等于检测过了」。改为点击才探测。

4. **密钥不进前端状态**
   `NodeHealth` 类型只有 `healthy` / `configOk` / `reachableOk` / `detail` 四个字段。
   后端健康检查响应本身就不含 `endpoint` / `accessKey` / `secretKey` / `bucketName`。
   （护栏 F-7 锁定。）

5. **HTTP 层失败才当作「检测失败」**
   端点不可达时后端返回 **200 + `healthy:false`**（这是运维状态，不是请求错误），
   所以只有 `!res.ok` 才弹错误提示。

### 布局调整

操作列宽度从 `170px` 调整为 `240px`，以容纳新增的「健康检查」按钮
（原宽度放 4 个按钮会溢出）。

## 五、静态护栏（F-1 ~ F-8）

### 为什么用静态护栏而不是组件测试

本仓库没有组件测试框架（无 jsdom / testing-library），且既有做法
（C-13 断言 `ShareDialog` 必须识别 `share_create_limit_exceeded`）
就是在**源码层面**断言关键接线存在。沿用同一模式：
不引入新依赖、风险最低、能挡住「前端忘了接」这类回归。

### 护栏清单

| 编号 | 断言 |
|------|------|
| F-1 | Topbar 必须 import **并真正渲染** `<QuotaBadge />`（仅 import 不算接入） |
| F-2 | QuotaBadge 必须请求 `/api/me/download-quota`，且**不得**请求管理端接口 |
| F-3 | 必须用 `remainingBytes <= 0` 判耗尽；必须显式处理 `quotaBytes === null` 与 `isExempt` |
| F-4 | `!res.ok` 必须直接 return；必须 catch 网络错误；`state` 为 null 必须渲染 null |
| F-5 | 节点页必须有健康检查入口，且必须按 id 拼接 `/api/admin/nodes/{id}/health` |
| F-6 | **不得**用 `map` 遍历全部节点逐个探测 |
| F-7 | `NodeHealth` 类型不得包含 `secretKey` / `accessKey` / `password` / `token` |
| F-8 | 健康检查按钮必须位于 `canWrite` 分支**之外** |

### 红绿验证

F-8 的断言最初写错了：它用文字「健康检查」定位按钮，而这几个字在
`NodeHealth` 的类型注释里也出现过 → 取到了错误的匹配，误报失败。
修正锚点为 `onClick={() => checkHealth(n)}` 后，绿态 8/8 通过。

随后做**判别力验证**：把健康检查按钮移进 `canWrite` 分支（即制造
「只读管理员看不到健康检查」这个真实缺陷）：

```
ok 1 ~ ok 7
not ok 8 - F-8 健康检查按钮必须对只读管理员可见（不得只放在 canWrite 分支内）
# tests 8 / # pass 7 / # fail 1
```

**恰好 F-8 失败**，其余不受影响 → F-8 确有判别力。
随后立即还原，确认源文件无残留 `DEFECT-` 标记。

## 六、验证结果

| 检查 | 结果 |
|------|------|
| 全量测试（Windows，Node v22.24.0） | **377/377 通过**，exit 0，fail 0，not ok 0 |
| 全量测试（Linux，Node v22.20.0） | **377/377 通过**，exit 0，fail 0 |
| `tsc -p tsconfig.json` | 0 错误 |
| `tsc -p test/tsconfig.json` | 0 错误 |
| `next build`（Linux） | **exit 0**，`✓ Compiled successfully`，59 路由 |
| 构建产物含两个新 API | ✅ `/api/me/download-quota`、`/api/admin/nodes/[id]/health` |

测试数从 369 增至 377（新增 F-1 ~ F-8 护栏）。

## 七、构建环境的一点补充说明

本轮 Linux 构建复验时，原用的 WSL 发行版 `Ubuntu-24.04` 的虚拟磁盘
（`ext4.vhdx`）丢失，无法挂载（`HCS ... ERROR_PATH_NOT_FOUND`）。
改用本机另一个可用发行版 `ple-nvme`（Node v22.20.0，已有一份含
Linux 版 `node_modules` 的仓库副本）完成构建验证。

结论不受影响：`next build` 仍为 exit 0，且此前在 `Ubuntu-24.04` 上
已用同一份 lockfile 完成过 `npm ci` → 测试 → 构建的全链路验证。
文档 `docs/build-environment.md` 记录的「WSL 里的仓库要放在 WSL 原生文件系统」
这一条正好得到再次印证。

## 八、本轮不主张的内容

- 未做浏览器端的实际交互验证（无组件测试框架，未引入 Playwright 等新依赖）；
  前端接线的正确性由**静态护栏 + TypeScript 编译 + Next 构建**三层保证，
  但**不构成真实浏览器中的 UI 验证**；
- 未部署，未访问真实 B2，未修改真实账户，未应用生产迁移；
- `main` / `origin/main` 保持 `ba7ec71` 不动。
