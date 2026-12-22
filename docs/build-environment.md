# 构建环境矩阵与推荐环境

本文件记录本仓库在 **Windows 原生** 与 **Linux/WSL** 下的构建环境实测结果，
以及为什么推荐以 Linux 作为构建环境。

## 一、结论先说

**推荐环境：Linux（CI 用 ubuntu-latest，本地用 WSL2 Ubuntu）**

| 项 | 版本 |
| --- | --- |
| OS | Ubuntu 24.04（WSL2）/ ubuntu-latest（CI） |
| Node.js | **22 LTS**（CI 已升级到 22；Node 20 与本项目不兼容，见 1.1） |
| npm | 10.x（随 Node 附带） |
| 安装命令 | `npm ci --legacy-peer-deps` |

在 Linux 上，**全链路一次跑通**：

```
npm ci --legacy-peer-deps   ✅ 583 packages / 44s
npm run typecheck           ✅ 0 errors
npm run test                ✅ 56/56 passed
npm run build               ✅ next build 成功（全部路由产出）
opennextjs-cloudflare build ✅ 生成 .open-next/worker.js
wrangler dev --local        ✅ HTTP 200
```

**Windows 原生不推荐用于构建**，原因见第二节。

## 1.1 Node 版本矩阵（实测）

| Node | npm ci | typecheck | test | next build | OpenNext build | 说明 |
| --- | --- | --- | --- | --- | --- | --- |
| **22.24.0** | ✅ | ✅ 0 errors | ✅ 56/56 | ✅ | ✅ | **推荐**（CI 已对齐） |
| 22.20.0 (WSL) | ✅ | ✅ | ✅ 56/56 | ✅ | ✅ | 与 22.24.0 一致 |
| 20.19.4 / 20.20.2 | ✅ | ✅ | ❌ | ❌ | ❌ | 见下 |
| 26.14.0 | ⚠️ npm 本身损坏 | — | ✅（Node 26 需 `--experimental-strip-types`） | ❌ workerd 崩溃 | ❌ | 见第二节 |

### Node 20 为什么不行（实测报错）

```
# npm run test
TypeError [ERR_UNKNOWN_FILE_EXTENSION]: Unknown file extension ".ts" for test/multi-node.test.ts
  → Node 20 不支持直接运行 TypeScript 文件（类型剥离是 Node 22.6+ 的能力）

# npm run build
TypeError: Cannot read properties of undefined (reading 'bind')
  at undici/lib/interceptor/decompress.js:78:30
  → Next 14 依赖的 undici 版本用到了 Node 20 没有的 API
```

即 **Node 20 与本项目的 Next 14 + 测试栈都不兼容**。
CI 此前用 Node 20 且**完全没有执行测试与 typecheck**（workflow 里没有这两个步骤），
所以这个问题一直没被发现。CI 已升级为 Node 22 并加入 typecheck / test 门禁。

另：Node 26 自带的 npm 11.21.3 在本机损坏（`Cannot find module './cache/policy.js'`），
`npm install` 不可用；Node 22/20 自带的 npm 10.x 正常。

## 二、Windows 原生构建失败：根因分析

### 2.1 两个独立的失败点

#### 失败点 A：旧版 workerd 二进制在 Windows 上直接崩溃

`next build` 的失败发生在**编译之前**：

```
*** std::terminate() called with no exception
unhandledRejection MiniflareCoreError [ERR_RUNTIME_FAILURE]: The Workers runtime failed to start.
  at getPlatformProxy (wrangler/wrangler-dist/cli.js)
  at getCloudflareContextFromWrangler (@opennextjs/cloudflare)
  at initOpenNextCloudflareForDev (@opennextjs/cloudflare)
```

调用链是：`next.config.mjs` 顶层调用 `initOpenNextCloudflareForDev()`
→ wrangler `getPlatformProxy()` → miniflare → 启动 workerd 子进程 → **workerd 崩溃**。

取证（全部为实测，非推断）：

| 实验 | 环境 | 结果 |
| --- | --- | --- |
| `workerd.exe --version` | Windows / workerd 1.20250718.0 | ✅ 正常输出 |
| `workerd.exe serve`（最平凡 config） | Windows / workerd 1.20250718.0 | ❌ `std::terminate()` 秒崩 |
| `workerd.exe serve`（同一个 probe.capnp） | **Linux / workerd 1.20250718.0** | ✅ 正常监听端口（timeout 才结束） |
| `workerd.exe serve` | Windows / **workerd 1.20261217.1** | ✅ 正常监听 5126 端口 |
| 最小 Next 14 应用（只有 hello） | Windows / 旧 workerd | ❌ 同样崩溃 → **与本项目代码无关** |
| `next build` | Windows / Node 22.24.0 | ❌ 同样崩溃 |
| `next build` | Windows / Node 26.14.0 | ❌ 同样崩溃 |

结论：**崩溃属于「旧版 workerd 的 Windows 原生二进制」，与 Node 版本无关、与本项目代码无关。**
根因是 `@opennextjs/cloudflare@1.20.15` 锁定的 `miniflare@3.20250718.3` →
`workerd@1.20250718.0` 这条依赖链上的 Windows 二进制本身有问题。

#### 失败点 B：升级到 wrangler 4 后的第二个问题（目录权限）

把 wrangler 升到 `@opennextjs/cloudflare@1.20.15` 声明的 peer 版本（`^4.148.0`）后，
workerd 不再崩溃，但暴露出新错误：

```
kj/filesystem-disk-win32.c++:745: failed: CreateDirectory: #5 拒绝访问。; path = miniflare-email-store
```

用 `MINIFLARE_WORKERD_CONFIG_DEBUG` 导出 miniflare 交给 workerd 的真实配置后可见，
磁盘服务里混着**相对路径**与**绝对路径**两种：

```
svc=cache:storage    disk.path=.wrangler/state/v3/cache              ← 相对
svc=d1:storage       disk.path=.wrangler/state/v3/d1                 ← 相对
svc=email:store-disk disk.path=C:\Users\...\Temp\miniflare-xxx\email-store  ← 绝对
```

相对路径由 workerd 相对**当前工作目录**解析，而本仓库目录 `F:\cloud` 上带有
一条**非继承的拒绝 ACE**：

```
F:\cloud  Everyone:(CI)(DENY)(DC)     ← 非继承，DC = DeleteSubdirectoriesAndFiles
Mandatory Label\Low Mandatory Level:(OI)(CI)(NW)
```

对照实验（决定性）：

| 构建目录 | ACL | 结果 |
| --- | --- | --- |
| `F:\cloud` | 含 `Everyone:(DENY)(DC)` | ❌ `CreateDirectory: #5 拒绝访问` |
| `C:\mf-build` | 无该 ACE | ✅ 该错误消失（转为后续 SQLite 报错） |

即：**这不是代码问题，是本机仓库目录的 ACL 问题**（`F:\` 根目录本身没有这条 ACE，
是 `F:\cloud` 独有的）。

### 2.2 为什么 `next.config.mjs` 不能简单跳过初始化

曾尝试把 `initOpenNextCloudflareForDev()` 用 `NODE_ENV !== "production"` 门控，
构建确实越过了最初的崩溃，但**在预渲染阶段再次失败**：

```
Error occurred prerendering page "/api/stats".
> Export encountered errors on following paths:
	/api/admin/audit/route, /api/admin/shares/route, /api/admin/users/route,
	/api/folders/tree/route, /api/stats/route
```

原因：这些路由处理器里调用了 `getCloudflareContext({ async: true })`，
在 Node 运行时下会回落到 wrangler 的 `getPlatformProxy`，
**生产构建期确实需要 CF 上下文**。所以「门控初始化」不是可行解法，
已放弃（未提交）。

## 三、依赖版本说明

`@opennextjs/cloudflare@1.20.15` 的 peer 依赖声明为：

```
next:     ">=15.5.28 <16 || >=16.4.1"
wrangler: "^4.148.0"
```

而本项目使用 `next@14.2.22`（Next 14 已过官方支持期）。
两处不兼容的处理方式：

- **Next 版本**：保留 14.2.22 不升级（升级属大版本改造，风险与本任务无关），
  继续用 `--dangerouslyUseUnsupportedNextVersion` 显式放行。
  该 flag 在 `npm scripts` 与 CI workflow 里都已配置。
- **wrangler 版本**：升级到 `4.177.0`。这既满足 opennext 的 peer 声明，
  又顺带换掉了会崩溃的旧版 workerd（→ 1.20261217.1）。属于**依赖版本对齐**，
  不是业务改动。
- **peer 冲突**：Next 14 与 opennext 的 peer 声明天然冲突，
  `npm ci` 必须带 `--legacy-peer-deps`（CI 里原本用 `npm install --legacy-peer-deps`）。
  现在仓库已有 `package-lock.json`，`npm ci --legacy-peer-deps` 可完全复现依赖树。

## 四、本机环境注意事项

1. **必须清掉失效代理**：本机设置了 `HTTP_PROXY`/`HTTPS_PROXY=http://127.0.0.1:7897`，
   但该代理进程并未运行。所有 `npm` / `curl` / `wrangler` 请求都会先撞上它并失败：

   ```powershell
   $env:HTTP_PROXY=$null; $env:HTTPS_PROXY=$null
   $env:http_proxy=$null; $env:https_proxy=$null
   ```

2. **Node 26 自带的 npm 11.21.3 损坏**（`Cannot find module './cache/policy.js'`），
   `npm install` 不可用。Node 22/20 自带的 npm 10.9.9 正常。
   → **不要用 Node 26 跑 npm 安装**；需要换版本时用 `nvm use 22`。

3. **访问 Cloudflare API** 需 `NODE_OPTIONS=--dns-result-order=ipv4first`。

4. **WSL 里的仓库要放在 WSL 原生文件系统**（`~/...`），不要放 `/mnt/f/...`：
   drvfs 上的文件 IO 慢，且软链/权限行为与 Linux 原生不同。

## 五、已知限制

- Windows 原生构建仍不可用，除非把仓库挪到没有 `Everyone:(DENY)(DC)` 的目录，
  且即使挪走，后续仍会撞上 wrangler 4 在相对 persist 路径下的 SQLite 打开问题。
  **建议直接用 WSL2 或 CI。**
- `next@14.2.22` 有已知安全公告（npm WARN 提示），修复需要升级 Next 大版本，
  超出本任务范围，未处理。
