// 增量 SHA-256：支持分块 update，避免把整个文件读进内存。
// 与 Web Crypto 的 crypto.subtle.digest 结果一致（整文件一次性输入时）。

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

export class Sha256 {
  constructor() {
    this.h = new Uint32Array([
      0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
      0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
    ]);
    this.block = new Uint8Array(64);
    this.blockLen = 0;
    this.bytes = 0; // 已输入字节数（Number，2^53 以内安全）
    this.w = new Uint32Array(64);
    this.finalized = false;
  }

  /** 输入一块数据（Uint8Array 或 ArrayBuffer） */
  update(data) {
    if (this.finalized) throw new Error("Sha256: update after digest");
    const d = data instanceof Uint8Array ? data : new Uint8Array(data);
    this.bytes += d.length;
    this._updateRaw(d);
    return this;
  }

  _updateRaw(d) {
    let i = 0;

    // 先填满上一个未完成的块
    if (this.blockLen > 0) {
      const take = Math.min(64 - this.blockLen, d.length);
      this.block.set(d.subarray(0, take), this.blockLen);
      this.blockLen += take;
      i = take;
      if (this.blockLen === 64) {
        this._compress(this.block, 0);
        this.blockLen = 0;
      }
    }

    // 整块直接压缩，零拷贝
    while (i + 64 <= d.length) {
      this._compress(d, i);
      i += 64;
    }

    // 剩余不足 64 字节，留到下次
    if (i < d.length) {
      this.block.set(d.subarray(i), 0);
      this.blockLen = d.length - i;
    }
  }

  _compress(buf, off) {
    const w = this.w;
    const h = this.h;

    for (let i = 0; i < 16; i++) {
      const j = off + i * 4;
      w[i] = ((buf[j] << 24) | (buf[j + 1] << 16) | (buf[j + 2] << 8) | buf[j + 3]) | 0;
    }
    for (let i = 16; i < 64; i++) {
      const x = w[i - 15];
      const y = w[i - 2];
      const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
      const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }

    let a = h[0], b = h[1], c = h[2], d = h[3];
    let e = h[4], f = h[5], g = h[6], k = h[7];

    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (k + S1 + ch + K[i] + w[i]) | 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) | 0;

      k = g;
      g = f;
      f = e;
      e = (d + t1) | 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) | 0;
    }

    h[0] = (h[0] + a) | 0;
    h[1] = (h[1] + b) | 0;
    h[2] = (h[2] + c) | 0;
    h[3] = (h[3] + d) | 0;
    h[4] = (h[4] + e) | 0;
    h[5] = (h[5] + f) | 0;
    h[6] = (h[6] + g) | 0;
    h[7] = (h[7] + k) | 0;
  }

  /** 输出小写十六进制摘要，调用后实例不可再 update */
  digestHex() {
    if (this.finalized) throw new Error("Sha256: digest called twice");
    this.finalized = true;

    const bitLen = this.bytes * 8;
    const padLen = this.blockLen < 56 ? 56 - this.blockLen : 120 - this.blockLen;

    const tail = new Uint8Array(padLen + 8);
    tail[0] = 0x80;

    const hi = Math.floor(bitLen / 0x100000000);
    const lo = bitLen % 0x100000000;
    const p = padLen;
    tail[p] = (hi >>> 24) & 0xff;
    tail[p + 1] = (hi >>> 16) & 0xff;
    tail[p + 2] = (hi >>> 8) & 0xff;
    tail[p + 3] = hi & 0xff;
    tail[p + 4] = (lo >>> 24) & 0xff;
    tail[p + 5] = (lo >>> 16) & 0xff;
    tail[p + 6] = (lo >>> 8) & 0xff;
    tail[p + 7] = lo & 0xff;

    this._updateRaw(tail);

    let out = "";
    for (let i = 0; i < 8; i++) {
      out += (this.h[i] >>> 0).toString(16).padStart(8, "0");
    }
    return out;
  }
}

export default Sha256;
