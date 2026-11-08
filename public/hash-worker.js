// 文件哈希 Web Worker：分块读取并增量计算 SHA-256，避免阻塞主线程。
// 以 module worker 方式加载（new Worker(url, { type: "module" })）。
import { Sha256 } from "./sha256.mjs";

const CHUNK = 4 * 1024 * 1024; // 每块 4MB，控制单次内存占用

self.onmessage = async (event) => {
  const { id, file } = event.data || {};
  if (!file) {
    self.postMessage({ type: "error", id, message: "missing_file" });
    return;
  }

  try {
    const total = file.size;
    const hasher = new Sha256();
    let offset = 0;
    let lastTick = 0;

    while (offset < total) {
      const end = Math.min(offset + CHUNK, total);
      const buf = await file.slice(offset, end).arrayBuffer();
      hasher.update(new Uint8Array(buf));
      offset += buf.byteLength;

      const now = Date.now();
      if (now - lastTick > 80) {
        lastTick = now;
        self.postMessage({ type: "progress", id, loaded: offset, total });
      }
    }

    if (total === 0) hasher.update(new Uint8Array(0));

    self.postMessage({ type: "done", id, hash: hasher.digestHex() });
  } catch (err) {
    self.postMessage({
      type: "error",
      id,
      message: String((err && err.message) || err),
    });
  }
};
