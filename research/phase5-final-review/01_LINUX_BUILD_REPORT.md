# Linux 构建复验报告（Phase 5 收尾）

- 仓库：`2cym/cloud-netdisk`
- 分支：`feature/phase9-1-quota-bypass-fix`
- 提交：`e7fdecfbc5509726db02aeb70d4d61dc8cc4b6db`
- 复验环境：WSL2 / Ubuntu 24.04.5 LTS（x86_64）
- 复验时间：2026-12-29 20:26 ~ 21:38 (GMT+0800)

## 结论（一句话）

**Windows 上的 `next build` 失败是纯环境问题，不是代码缺陷。**
在隔离的 Linux 环境中，按同一份 lockfile 安装依赖后，测试、类型检查与 `next build` 全部成功（exit code 0），
且构建产物中确认包含本次新增的两个 API 路由。

## 一、环境基线

| 项目 | Windows（本机） | Linux（复验） |
|------|----------------|--------------|
| OS | Windows 11 | Ubuntu 24.04.5 LTS |
| Node.js | v22.24.0 | v22.24.0（完全一致） |
| npm | 10.9.9 | 10.9.9（完全一致） |
| lockfileVersion | 3 | 3（一致） |
| lockfile 包数 | 692 | 692（一致） |
| workerd 平台包 | `@cloudflare/workerd-windows-64` | `@cloudflare/workerd-linux-64` |

Node.js 版本选择说明：Linux 侧未预装 Node，故直接下载官方 `node-v22.24.0-linux-x64` 二进制包，
解压至 `~/.local/node-v22` 并置于 PATH 前部，**与 Windows 端版本严格一致**，避免因运行时版本差异引入变量。

## 二、依赖安装

### 命令与退出码

```
npm ci --legacy-peer-deps
→ added 583 packages, and audited 584 packages in 57s
→ 退出码 0
```

### 为什么需要 `--legacy-peer-deps`

仓库存在**预存在的** peer 依赖冲突，与平台无关，Windows 端安装时同样遇到：

```
peer next@">=15.5.28 <16 || >=16.4.1" from @opennextjs/cloudflare@1.20.15
Found: next@14.2.22
```

- 项目锁定 `next@14.2.22`，而 `@opennextjs/cloudflare@1.20.15` 要求 `next >= 15.5.28`。
- `--legacy-peer-deps` 只影响 peer 冲突的**协商方式**，**不改变任何依赖版本**。
- 安装后核对：lockfileVersion 与包数（692/692）与源完全一致，
  `package.json` / `package-lock.json` 的 git blob hash 与 index 完全相同（**未被修改**）。

### 依赖版本未被改动（硬证据）

| 文件 | index blob hash | 工作区 hash | 结论 |
|------|----------------|------------|------|
| `package.json` | `0deecdd0103e7fb749c78bd1c27be6111635f858` | 同左 | MATCH，未修改 |
| `package-lock.json` | `44dd8a568c93dd590cf2d4e1ea39f1b795135599` | 同左 | MATCH，未修改 |

### 安装位置的调整（与最终结论无关，但需记录）

第一次 `npm ci` 直接在 `/mnt/f/cloud`（NTFS 挂载）执行，失败于：

```
npm error code ENOTEMPTY
npm error syscall rmdir
npm error path /mnt/f/cloud/node_modules/next/dist/bin
```

这是 npm 在 NTFS 上删除目录的已知限制（文件被占用/句柄未释放），**不是依赖或代码问题**。
处置方式：

1. 将原 `node_modules` 改名备份 → `node_modules.win-bak`（未删除）；
2. `npm ci` 失败后，用备份**完整还原** Windows 端 `node_modules`（436 项，`next@14.2.22`，`workerd-windows-64` 就位）；
3. 改在 WSL 的 **ext4 本地磁盘**（`/home/cao/cloud-linux-build-2`，928 GB 可用）建立隔离副本执行安装与构建。

副本通过 `rsync -a` 自 `/mnt/f/cloud` 生成，排除 `node_modules` / `.git` / `.next` / `*.log` /
`miniflare-email-store` / `probe-abs-disk`，共 1848 个文件，并确认副本内含本次新增的两个文件。

## 三、Linux 构建结果

```
node node_modules/next/dist/bin/next build
→ BUILD_EXIT=0
→ Next.js 14.2.22
→ 59 个路由
```

### 本次新增路由已进入构建产物

```
├ ƒ /api/admin/nodes/[id]/health         0 B                0 B
├ ƒ /api/me/download-quota               0 B                0 B
```

（`ƒ` = 动态渲染，服务端按需渲染，与这两个接口的 `runtime = "nodejs"` 一致。）

### 警告说明

构建日志中唯一的警告是环境性的，与代码无关：

```
▲ [WARNING] Proxy environment variables detected. We'll use your proxy for fetch requests.
⚠ Compiled with warnings
```

日志中检索 `error` / `failed` 未发现任何构建错误（`Proxy` 提示为纯环境噪声）。

## 四、Windows 失败根因复盘（对照）

| 阶段 | Windows 失败原因 | 性质 | Linux 验证结论 |
|------|-----------------|------|--------------|
| 第一层 | `node_modules/@cloudflare/workerd-windows-64` 缺失（只有 `workerd-linux-64`） | 环境：平台二进制未安装 | 装上对应平台包即解决 |
| 第二层 | Miniflare 启动失败：`CreateDirectory: #5 拒绝访问; path = miniflare-email-store` | 环境：`F:\cloud` 目录 ACL 存在 `Everyone:(DENY)(DC)` | Linux ext4 上无此限制，构建成功 |

Windows 端日志留存：
- `build-next.log` —— 第一层（workerd 平台不匹配）
- `build-next-2.log` —— 第二层（ACL 拒绝访问）

Linux 端日志留存：
- `linux-next-build.log` —— 构建成功日志
- `linux-test.log` —— 全量测试日志
- `linux-tsc-main.log` / `linux-tsc-test.log` —— 类型检查日志（0 字节 = 无错误输出）

## 五、最终定性

**环境问题（唯一根因），代码无构建缺陷。**

Windows 原生构建在本项目上不可行，原因是两项与代码无关的环境限制叠加：
跨平台原生二进制缺失 + 工作目录 ACL 拒绝创建目录。
可行方案（按推荐顺序）：

1. **CI 构建**（推荐）：在 Linux runner 上执行 `npm ci --legacy-peer-deps && npm run build`，无本机依赖；
2. **WSL2 构建**：即本报告采用的路径，源码放在 WSL ext4 上而非 `/mnt/f`；
3. **放宽 `F:\cloud` 的 ACL** 后在 Windows 原生构建（治标，且该目录是整个工作区，权限调整需谨慎）。

## 六、本报告不主张的内容

- 未在 Windows 原生环境完成 `next build`（受 ACL 阻断，且不在本轮授权范围内做权限变更）；
- 未执行 `opennextjs-cloudflare build`（Cloudflare 打包），该步骤需要 wrangler 凭据，属部署流程，本轮明确不部署；
- 未进行任何真实 B2 读写，未消耗任何真实额度。
