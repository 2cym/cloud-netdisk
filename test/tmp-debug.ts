import { eq } from "drizzle-orm";
import { storageNodes } from "../drizzle/schema.ts";

const c = eq(storageNodes.id, "n2");
console.log("queryChunks:", c.queryChunks?.map((x: any) => ({
  ctor: x?.constructor?.name,
  keys: x && typeof x === "object" ? Object.keys(x) : null,
})));

const valueChunk = c.queryChunks?.find((x: any) => x && typeof x === "object" && "value" in x);
console.log("value chunk:", valueChunk?.constructor?.name, JSON.stringify(valueChunk?.value));

const colChunk = c.queryChunks?.find((x: any) => x?.constructor?.name === "SQLiteColumn");
console.log("col chunk:", colChunk?.constructor?.name, colChunk?.name);
console.log("col proto keys:", colChunk ? Object.getOwnPropertyNames(Object.getPrototypeOf(colChunk)).slice(0, 20) : null);
