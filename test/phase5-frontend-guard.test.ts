/**
 * Phase 5 前端接入的静态护栏。
 *
 * ## 背景
 *
 * 阶段 5 落地了两个 API：
 * - GET /api/me/download-quota（用户每日下载配额状态）
 * - GET /api/admin/nodes/[id]/health（存储节点健康检查）
 *
 * API 本身有完整的行为测试，但**前端没有消费者**——接口就绪了，
 * 用户在界面上却看不到任何东西。本轮补上前端接入，并在这里用静态护栏
 * 把「前端必须真的接上、且接法正确」锁住。
 *
 * ## 为什么用静态护栏而不是组件测试
 *
 * 本仓库没有组件测试框架（无 jsdom / testing-library），
 * 既有做法（C-13 断言 ShareDialog 必须识别 share_create_limit_exceeded）
 * 就是在**源码层面**断言关键接线存在。
 * 沿用同一模式：不引入新依赖，风险最低，且能挡住「前端忘了接」这类回归。
 *
 * ## 护栏清单
 *
 * - F-1：Topbar 必须渲染 QuotaBadge（否则配额面板永远不出现）
 * - F-2：QuotaBadge 必须调用 /api/me/download-quota（不能调错接口）
 * - F-3：QuotaBadge 必须识别「配额耗尽」（remainingBytes <= 0）与「未设限」
 * - F-4：QuotaBadge 取数失败必须静默降级（不得让顶栏崩掉）
 * - F-5：节点页必须有「健康检查」按钮并调用 /api/admin/nodes/[id]/health
 * - F-6：健康检查必须按 nodeId 定位（不得遍历全部节点）
 * - F-7：健康检查结果不得把密钥写进前端状态
 * - F-8：健康检查按钮必须对只读管理员可见（不得只给 canWrite）
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (rel: string) => readFileSync(path.join(here, "..", rel), "utf8");

const TOPBAR = read("components/Topbar.tsx");
const BADGE = read("components/QuotaBadge.tsx");
const NODES_PAGE = read("app/admin/nodes/page.tsx");

// ---------------------------------------------------------------------------
// F-1：Topbar 必须渲染 QuotaBadge
// ---------------------------------------------------------------------------

test("F-1 Topbar 必须渲染 QuotaBadge（否则配额面板永远不出现）", () => {
  assert.ok(
    TOPBAR.includes("QuotaBadge"),
    "Topbar 必须 import 并渲染 QuotaBadge",
  );
  assert.ok(
    /<QuotaBadge\s*\/>/.test(TOPBAR),
    "Topbar 必须在 JSX 中渲染 <QuotaBadge />，仅仅 import 不算接入",
  );
});

// ---------------------------------------------------------------------------
// F-2：QuotaBadge 必须调用正确的接口
// ---------------------------------------------------------------------------

test("F-2 QuotaBadge 必须调用 /api/me/download-quota", () => {
  assert.ok(
    BADGE.includes("/api/me/download-quota"),
    "QuotaBadge 必须请求 /api/me/download-quota",
  );
  // 不得误用管理端接口
  assert.ok(
    !BADGE.includes("/api/admin/"),
    "QuotaBadge 是普通用户可见组件，不得请求管理端接口",
  );
});

// ---------------------------------------------------------------------------
// F-3：必须识别「配额耗尽」与「未设限」
// ---------------------------------------------------------------------------

test("F-3 QuotaBadge 必须区分配额耗尽（remaining=0）与未设限（null）", () => {
  // 耗尽判定：remainingBytes <= 0（不是 < 0，否则刚好用完会漏判）
  assert.ok(
    /remainingBytes\s*<=\s*0/.test(BADGE),
    "必须用 remainingBytes <= 0 判定耗尽（刚好看完时 remaining 恰好等于 0）",
  );
  // 未设限：quotaBytes === null 时不显示（没有上限就没有「还剩多少」）
  assert.ok(
    /quotaBytes\s*===\s*null/.test(BADGE),
    "必须对 quotaBytes === null（未设限）做显式处理",
  );
  // 主管理员豁免：isExempt 时不显示
  assert.ok(
    BADGE.includes("isExempt"),
    "必须识别主管理员豁免（isExempt），免得让管理员误以为自己被限额",
  );
});

// ---------------------------------------------------------------------------
// F-4：取数失败必须静默降级
// ---------------------------------------------------------------------------

test("F-4 QuotaBadge 取数失败必须静默降级（不得让顶栏崩掉）", () => {
  // 非 ok 响应直接 return，不抛
  assert.ok(
    /if\s*\(!res\.ok\)\s*return/.test(BADGE),
    "非 ok 响应必须直接返回（静默不显示），不得抛错",
  );
  // 网络错误被 catch 吞掉
  assert.ok(
    /catch\s*\{[\s\S]{0,200}?\}/.test(BADGE),
    "必须 catch 网络错误并静默处理",
  );
  // state 为 null 时不渲染任何东西
  assert.ok(
    /if\s*\(!state\)\s*return null/.test(BADGE),
    "state 为 null 时必须返回 null（不渲染）",
  );
});

// ---------------------------------------------------------------------------
// F-5：节点页必须有健康检查按钮并调用正确接口
// ---------------------------------------------------------------------------

test("F-5 节点页必须有健康检查按钮并调用 /api/admin/nodes/[id]/health", () => {
  assert.ok(
    NODES_PAGE.includes("/health"),
    "节点页必须请求健康检查接口",
  );
  assert.ok(
    /`\/api\/admin\/nodes\/\$\{[^}]+\}\/health`/.test(NODES_PAGE),
    "健康检查必须按节点 id 拼接 URL（/api/admin/nodes/{id}/health）",
  );
  assert.ok(
    NODES_PAGE.includes("健康检查"),
    "节点页必须有可见的「健康检查」入口",
  );
});

// ---------------------------------------------------------------------------
// F-6：健康检查必须按 nodeId 定位，不得遍历全部节点
// ---------------------------------------------------------------------------

test("F-6 健康检查必须按 nodeId 定位（不得遍历全部节点逐个探测）", () => {
  // 不得出现「遍历所有节点逐个 health」的写法
  assert.ok(
    !/\.map\([^)]*\)[^;]{0,120}\/health/.test(NODES_PAGE),
    "不得用 map 遍历全部节点逐个探测健康（会造成 N 次请求，且跨节点语义混乱）",
  );
  // 必须是单节点 id 拼接
  assert.ok(
    /checkHealth\(n\)/.test(NODES_PAGE),
    "健康检查必须针对单个节点触发",
  );
});

// ---------------------------------------------------------------------------
// F-7：前端状态不得包含密钥
// ---------------------------------------------------------------------------

test("F-7 健康检查结果不得把密钥写进前端状态", () => {
  // NodeHealth 类型里不得出现密钥字段
  const typeBlock = NODES_PAGE.slice(
    NODES_PAGE.indexOf("type NodeHealth"),
    NODES_PAGE.indexOf("type NodeHealth") + 600,
  );
  for (const secret of ["secretKey", "accessKey", "password", "token"]) {
    assert.ok(
      !typeBlock.includes(secret),
      `NodeHealth 类型不得包含 ${secret}（健康检查响应本来就不含密钥）`,
    );
  }
  // 解析健康结果时只取 healthy / checks
  assert.ok(
    NODES_PAGE.includes("checks?.config?.ok") &&
      NODES_PAGE.includes("checks?.reachable?.ok"),
    "前端只应解析 healthy 与 checks 两项",
  );
});

// ---------------------------------------------------------------------------
// F-8：健康检查按钮必须对只读管理员可见
// ---------------------------------------------------------------------------

test("F-8 健康检查按钮必须对只读管理员可见（不得只放在 canWrite 分支内）", () => {
  // 用按钮的 onClick 作为唯一锚点（"健康检查" 这几个字在类型注释里也出现过，
  // 不能用文字定位，会取到错误的匹配）
  const anchor = "onClick={() => checkHealth(n)}";
  const btnIdx = NODES_PAGE.indexOf(anchor);
  assert.ok(btnIdx > 0, "必须存在健康检查按钮（onClick 调�� checkHealth）");

  // 按钮之前最近的一个条件分界：要么是 canWrite 的起点，要么是它的终点。
  // 若按钮出现在 canWrite ? (...) : (...) 的**内部**，则只读管理员看不到它。
  const before = NODES_PAGE.slice(Math.max(0, btnIdx - 2000), btnIdx);
  const canWriteIdx = before.lastIndexOf("canWrite ? (");
  const canWriteEndIdx = before.lastIndexOf(") : (");
  assert.ok(
    canWriteIdx < canWriteEndIdx,
    "健康检查按钮必须位于 canWrite 分支**之外**（只读管理员也要能看到节点是否不可达）",
  );
});
