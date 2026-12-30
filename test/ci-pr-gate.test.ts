/**
 * PR 门禁 workflow 的静态护栏。
 *
 * ## 背景
 *
 * 本仓库此前**只有** deploy.yml，而它 `on: push: branches: [main]` ——
 * 也就是说**功能分支的 PR 完全没有自动门禁**：
 * 类型检查不跑、测试不跑、构建不跑，全靠人工在本地跑。
 * 本分支的 377 个测试从未在任何 CI 上执行过。
 *
 * `pr-gate.yml` 补上了这道门禁。但 workflow 文件本身也容易在后续维护中
 * 被误改（例如「顺手把 branches 限制加上」，又或者「测试太慢先去掉」）。
 * 这里用静态护栏把关键性质锁住。
 *
 * ## 护栏清单
 *
 *   G-1  必须存在 pr-gate.yml（PR 门禁 workflow）
 *   G-2  必须同时监听 pull_request 与所有分支的 push
 *   G-3  必须有 typecheck / test / build 三道门禁步骤
 *   G-4  必须用 Node 22（Node 20 无法运行 node:sqlite 测试栈）
 *   G-5  必须用 npm ci --legacy-peer-deps（与 deploy.yml 依赖树一致）
 *   G-6  门禁 workflow **不得**包含任何部署动作（不 deploy、不用 wrangler deploy）
 *   G-7  deploy.yml 必须仍然只在 main 上触发（本 workflow 不取代部署）
 *   G-8  门禁步骤不得被 continue-on-error 之类的方式绕过
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const wfDir = path.join(here, "..", ".github", "workflows");

function readWorkflow(name: string): string {
  return fs.readFileSync(path.join(wfDir, name), "utf8");
}

/** 剥离 YAML 注释行（避免注释里出现的关键字被误判为真实配置） */
function stripYamlComments(yaml: string): string {
  return yaml
    .split("\n")
    .map((line) => line.replace(/(^|\s)#.*$/, "$1"))
    .join("\n");
}

/**
 * 取 YAML 里 on.push.branches 的列表（纯文本解析，避免引入 yaml 依赖）。
 *
 * 同时支持两种写法：
 *   branches: [main]              —— 行内数组（deploy.yml 用这种）
 *   branches:                    —— 多行列表（pr-gate.yml 用这种）
 *     - "**"
 */
function pushBranches(yaml: string): string[] {
  const inline = yaml.match(/branches:\s*\[([^\]]*)\]/);
  if (inline) {
    return inline[1]
      .split(",")
      .map((s) => s.trim().replace(/^["']|["']$/g, ""))
      .filter(Boolean);
  }
  const m = yaml.match(/branches:\s*\n((?:\s*-\s*[^\n]+\n)+)/);
  if (!m) return [];
  return m[1]
    .split("\n")
    .map((l) => l.replace(/^\s*-\s*/, "").trim().replace(/^["']|["']$/g, ""))
    .filter(Boolean);
}

// ---------------------------------------------------------------------------
// G-1 必须存在 PR 门禁 workflow
// ---------------------------------------------------------------------------

test("G-1 必须存在 PR 门禁 workflow", () => {
  const files = fs.readdirSync(wfDir);
  assert.ok(
    files.includes("pr-gate.yml"),
    "缺少 .github/workflows/pr-gate.yml（功能分支的 PR 将没有任何自动门禁）",
  );
});

// ---------------------------------------------------------------------------
// G-2 必须监听 PR 与所有分支的 push
// ---------------------------------------------------------------------------

test("G-2 门禁必须监听 pull_request 与所有分支的 push", () => {
  const yaml = readWorkflow("pr-gate.yml");
  assert.ok(
    /pull_request\s*:/.test(yaml),
    "必须监听 pull_request（PR 才有门禁）",
  );
  assert.ok(
    /push\s*:/.test(yaml),
    "必须监听 push（分支直接推送也要有门禁）",
  );
  const branches = pushBranches(yaml);
  assert.ok(
    branches.includes("**"),
    `push 必须覆盖所有分支，当前为：${JSON.stringify(branches)}`,
  );
});

// ---------------------------------------------------------------------------
// G-3 三道门禁
// ---------------------------------------------------------------------------

test("G-3 门禁必须包含 typecheck / test / build 三步", () => {
  const yaml = readWorkflow("pr-gate.yml");
  assert.match(yaml, /npm run typecheck/, "必须有 typecheck 门禁");
  assert.match(yaml, /npm run test/, "必须有 test 门禁");
  assert.match(yaml, /npm run build/, "必须有 build 门禁");
});

// ---------------------------------------------------------------------------
// G-4 Node 22
// ---------------------------------------------------------------------------

test("G-4 门禁必须用 Node 22（Node 20 跑不了 node:sqlite 测试栈）", () => {
  const yaml = readWorkflow("pr-gate.yml");
  assert.match(yaml, /node-version:\s*"?22"?/, "必须固定 Node 22");
  assert.ok(
    !/node-version:\s*"?20"?/.test(yaml),
    "不得退回 Node 20（Node 20 无法运行 node:sqlite，测试会直接失败）",
  );
});

// ---------------------------------------------------------------------------
// G-5 npm ci --legacy-peer-deps
// ---------------------------------------------------------------------------

test("G-5 必须用 npm ci --legacy-peer-deps（依赖树与 deploy.yml 一致）", () => {
  const yaml = readWorkflow("pr-gate.yml");
  assert.match(
    yaml,
    /npm ci --legacy-peer-deps/,
    "必须用 npm ci --legacy-peer-deps（与 deploy.yml 保持同一依赖树）",
  );
});

// ---------------------------------------------------------------------------
// G-6 门禁不得包含部署动作
// ---------------------------------------------------------------------------

test("G-6 门禁 workflow 不得包含任何部署动作", () => {
  // 剥离注释：注释里会解释「为什么不跑 opennextjs-cloudflare build」，
  // 但那是说明文字，不是真实配置。
  const yaml = stripYamlComments(readWorkflow("pr-gate.yml"));
  assert.ok(
    !/wrangler deploy/.test(yaml),
    "门禁 workflow 不得执行 wrangler deploy（部署是 deploy.yml 的职责）",
  );
  assert.ok(
    !/opennextjs-cloudflare build/.test(yaml),
    "门禁 workflow 只做 next build 验证，不跑 Cloudflare 打包",
  );
});

// ---------------------------------------------------------------------------
// G-7 deploy.yml 仍只在 main 上触发
// ---------------------------------------------------------------------------

test("G-7 deploy.yml 必须仍然只在 main 上触发（门禁不取代部署）", () => {
  const yaml = readWorkflow("deploy.yml");
  const branches = pushBranches(yaml);
  assert.deepEqual(
    branches,
    ["main"],
    "deploy.yml 只能部署 main（功能分支推送不得触发部署）",
  );
});

// ---------------------------------------------------------------------------
// G-8 门禁步骤不得被绕过
// ---------------------------------------------------------------------------

test("G-8 门禁步骤不得用 continue-on-error 绕过", () => {
  const yaml = readWorkflow("pr-gate.yml");
  assert.ok(
    !/continue-on-error/.test(yaml),
    "门禁步骤不得带 continue-on-error（否则失败也会被当成通过）",
  );
  assert.ok(
    !/^\s*\|\s*true\s*$/m.test(yaml),
    "不得用 `|| true` 之类的方式吞掉失败",
  );
});
