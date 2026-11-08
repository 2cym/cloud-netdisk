"use client";

import jschardet from "jschardet";
import mammoth from "mammoth";

/** 编码检测只取前 512KB，避免大文件做全量扫描 */
const DETECT_SAMPLE_BYTES = 512 * 1024;

export type DecodedText = { text: string; encoding: string };

function toBinaryString(bytes: Uint8Array): string {
  let out = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    const slice = bytes.subarray(i, i + CHUNK);
    out += String.fromCharCode.apply(
      null,
      Array.from(slice) as unknown as number[],
    );
  }
  return out;
}

/** jschardet 的标签未必是 TextDecoder 认可的规范名，这里做一次收敛 */
function normalizeEncoding(raw: string | null | undefined): string {
  const e = (raw ?? "").toLowerCase();
  if (!e) return "utf-8";
  if (e === "ascii" || e === "utf-8") return "utf-8";
  if (e.startsWith("gb") || e === "hz-gb-2312") return "gbk";
  if (e === "big5") return "big5";
  if (e === "shift_jis") return "shift_jis";
  if (e === "euc-jp") return "euc-jp";
  if (e === "euc-kr") return "euc-kr";
  if (e === "koi8-r") return "koi8-r";
  if (e === "utf-16le" || e === "utf-16be") return e;
  if (e.startsWith("windows-125")) return e;
  if (e === "iso-8859-1") return "windows-1252";
  return "utf-8";
}

/**
 * 解码文本：BOM 优先，其次 jschardet 检测（GBK 文本的关键），
 * 最后 TextDecoder 用映射后的规范标签解码。检测失败一律回落 UTF-8。
 */
export function decodeText(buffer: ArrayBuffer): DecodedText {
  const bytes = new Uint8Array(buffer);

  if (
    bytes.length >= 3 &&
    bytes[0] === 0xef &&
    bytes[1] === 0xbb &&
    bytes[2] === 0xbf
  ) {
    return {
      text: new TextDecoder("utf-8").decode(bytes.subarray(3)),
      encoding: "UTF-8 (BOM)",
    };
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return {
      text: new TextDecoder("utf-16le").decode(bytes.subarray(2)),
      encoding: "UTF-16 LE",
    };
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return {
      text: new TextDecoder("utf-16be").decode(bytes.subarray(2)),
      encoding: "UTF-16 BE",
    };
  }

  const sample = bytes.subarray(0, Math.min(bytes.length, DETECT_SAMPLE_BYTES));
  let detected: string | null = null;
  try {
    detected = jschardet.detect(toBinaryString(sample))?.encoding ?? null;
  } catch {
    detected = null;
  }

  const label = normalizeEncoding(detected);
  try {
    return {
      text: new TextDecoder(label).decode(bytes),
      encoding: label.toUpperCase(),
    };
  } catch {
    return {
      text: new TextDecoder("utf-8").decode(bytes),
      encoding: "UTF-8",
    };
  }
}

/**
 * docx → HTML。
 * mammoth 只做结构映射，不执行脚本；这里再做一次 DOM 级清洗，
 * 移除 script/style/iframe 与所有 on* 事件属性、javascript: 链接。
 */
export async function docxToHtml(buffer: ArrayBuffer): Promise<string> {
  const result = await mammoth.convertToHtml({ arrayBuffer: buffer });
  return sanitizeHtml(result.value ?? "");
}

export function sanitizeHtml(html: string): string {
  if (typeof window === "undefined") return "";

  const doc = new DOMParser().parseFromString(html, "text/html");

  doc
    .querySelectorAll("script, style, iframe, object, embed, link, meta")
    .forEach((node) => node.remove());

  doc.querySelectorAll("*").forEach((el) => {
    for (const attr of Array.from(el.attributes)) {
      if (/^on/i.test(attr.name)) {
        el.removeAttribute(attr.name);
        continue;
      }
      if (
        (attr.name === "href" || attr.name === "src") &&
        /^\s*javascript:/i.test(attr.value)
      ) {
        el.removeAttribute(attr.name);
      }
    }
  });

  return doc.body.innerHTML;
}
