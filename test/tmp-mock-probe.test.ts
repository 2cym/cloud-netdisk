import { test, mock } from "node:test";
import assert from "node:assert/strict";

test("mock.module 可用性探测", async () => {
  mock.module("node:path", { namedExports: { sep: "/" } });
  const path = await import("node:path");
  assert.equal(path.sep, "/");
});
