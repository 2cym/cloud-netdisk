# Cloud

Next.js 14.2.22 on Cloudflare Workers (OpenNext) + D1 + Drizzle + R2 + Auth.js v5.

## 本地开发

推荐环境：**Linux**（WSL2 Ubuntu 24.04 或直接用 CI 的 ubuntu-latest）+ **Node 22**。

```bash
npm ci --legacy-peer-deps
cp .dev.vars.example .dev.vars   # 填 AUTH_SECRET
npx wrangler d1 migrations apply netdisk-db --local
npm run dev
```

`--legacy-peer-deps` 是必需的：`next@14.2.22` 与 `@opennextjs/cloudflare@1.20.15`
的 peer 声明天然冲突（后者要求 `next >=15.5.28`），本项目保留 Next 14
并靠 `--dangerouslyUseUnsupportedNextVersion` 显式放行。

完整的版本矩阵、构建失败的根因取证与已知限制见
[docs/build-environment.md](docs/build-environment.md)。

## 文档

| 文件 | 内容 |
| --- | --- |
| [docs/build-environment.md](docs/build-environment.md) | 构建环境矩阵、根因分析、推荐环境、已知限制 |
| [docs/download-optimization.md](docs/download-optimization.md) | 下载链路诊断、优化说明、性能对比实测数据 |
| [docs/pre-deploy-decisions.md](docs/pre-deploy-decisions.md) | **上线前需要人工决断的事项** |

## 必需绑定 (wrangler.toml)

| binding | type | 说明 |
| --- | --- | --- |
| DB | D1 | 元数据表 |
| BUCKET | R2 | 文件原体 |
| AUTH_SECRET | secret | `openssl rand -base64 32` |

## 部署

推 `main` 触发 GitHub Actions (`.github/workflows/deploy.yml`)。仓库需配置：

- `CLOUDFLARE_API_TOKEN`：权限 Workers Scripts:Edit、D1:Edit、R2:Edit
- `CLOUDFLARE_ACCOUNT_ID`
- `AUTH_SECRET`：`openssl rand -base64 32`

Next 14.2.22 已过官方支持期，OpenNext 构建需显式带 `--dangerouslyUseUnsupportedNextVersion`（已在 workflow 与 npm scripts 内配置）。

首次部署前需在 Cloudflare 控制台创建 D1 `netdisk-db`，并把 D1 真实 ID 写入 `wrangler.toml`；随后 `wrangler secret put AUTH_SECRET`。

文件原体存放在 Backblaze B2（S3 兼容），凭据通过 `wrangler secret` 注入
（`B2_ENDPOINT` / `B2_REGION` / `B2_ACCESS_KEY_ID` / `B2_SECRET_ACCESS_KEY` / `B2_BUCKET_NAME`），
不写进代码与配置文件。

## API

| method | path | 说明 |
| --- | --- | --- |
| GET | `/api/files?parentId=` | 列目录 |
| POST | `/api/files` | 建文件夹 `{name,parentId,isFolder}` |
| PATCH | `/api/files/:id` | 重命名 `{name}` |
| DELETE | `/api/files/:id` | 删除（递归，D1 走 batch） |
| PUT | `/api/upload?name=&parentId=` | 流式上传到 B2 |
| GET | `/api/download/:id` | 下载文件。不带 Range 时 302 重定向到 B2 直传（签名 URL 带原文件名）；带 Range 时经 Worker 中转并返回 206（支持断点续传）。加 `?proxy=1` 可强制中转（鉴权不变，仅性能开关） |
| GET | `/api/download/folder/:id` | 文件夹流式打包成 ZIP |
| GET | `/api/preview/:id` | 在线预览（透传 Range，视频可拖进度条） |
| GET | `/api/s/:token` | 分享信息 |
| POST | `/api/s/:token` | 校验分享密码 |
| GET | `/api/s/:token/download` | 分享下载（支持 Range；过期 410、未解锁 401） |
| POST | `/api/register` | 注册 `{email,password,name}` |
