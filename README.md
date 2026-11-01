# Cloud

Next.js 14.2.22 on Cloudflare Workers (OpenNext) + D1 + Drizzle + R2 + Auth.js v5.

## 本地开发

```bash
npm install --legacy-peer-deps
cp .dev.vars.example .dev.vars   # 填 AUTH_SECRET
npx wrangler d1 migrations apply netdisk-db --local
npm run dev
```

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

首次部署前需在 Cloudflare 控制台创建 D1 `netdisk-db` 与 R2 `netdisk-files`，并把 D1 真实 ID 写入 `wrangler.toml`；随后 `wrangler secret put AUTH_SECRET`。

## API

| method | path | 说明 |
| --- | --- | --- |
| GET | `/api/files?parentId=` | 列目录 |
| POST | `/api/files` | 建文件夹 `{name,parentId,isFolder}` |
| PATCH | `/api/files/:id` | 重命名 `{name}` |
| DELETE | `/api/files/:id` | 删除（递归，D1 走 batch） |
| PUT | `/api/upload?name=&parentId=` | 流式上传到 R2 |
| GET | `/api/download/:id` | 流式下载 |
| POST | `/api/register` | 注册 `{email,password,name}` |
