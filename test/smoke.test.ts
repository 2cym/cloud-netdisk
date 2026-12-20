import { test } from "node:test";
import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import { makeFakeDb } from "./helpers/fake-db.ts";
import { storageNodes } from "../drizzle/schema.ts";

test("fake db 能按 eq 条件过滤 storage_nodes", async () => {
  const db = makeFakeDb({
    storage_nodes: [
      { id: "n1", name: "A", endpoint: "https://a.example.com", region: "r", accessKey: "ak-a", secretKey: "sk-a", bucketName: "bucket-a", isActive: true },
      { id: "n2", name: "B", endpoint: "https://b.example.com", region: "r", accessKey: "ak-b", secretKey: "sk-b", bucketName: "bucket-b", isActive: false },
    ],
  });

  const all = await db.select().from(storageNodes).all();
  assert.equal(all.length, 2);

  const one = await db.select().from(storageNodes).where(eq(storageNodes.id, "n2")).get();
  assert.equal(one?.id, "n2");
  assert.equal(one?.bucketName, "bucket-b");
});
