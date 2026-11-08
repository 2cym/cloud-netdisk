"use client";

/**
 * 前端 Canvas 缩略图生成。
 *
 * 后端（Workers）既没有 sharp 也没有 ffmpeg，解码与缩放必须放在浏览器完成，
 * 只把几百字节的 JPEG 结果上传，避免给 Worker 增加任何图像处理负担。
 */

export const THUMB_EDGE = 200;
const THUMB_QUALITY = 0.8;
const VIDEO_TIMEOUT_MS = 8000;

/** 哪些类型值得生成缩略图 */
export function canThumbnail(mime: string | null | undefined): boolean {
  if (!mime) return false;
  return mime.startsWith("image/") || mime.startsWith("video/");
}

/** 生成 200×200 居中裁剪的 JPEG 缩略图；不支持的类型返回 null */
export async function generateThumbnail(file: File): Promise<Blob | null> {
  const mime = file.type || "";
  try {
    if (mime.startsWith("image/")) return await imageThumbnail(file);
    if (mime.startsWith("video/")) return await videoThumbnail(file);
    return null;
  } catch {
    // 解码失败（损坏文件 / 浏览器不支持该编码）不阻断上传
    return null;
  }
}

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("image_decode_failed"));
    img.src = url;
  });
}

async function imageThumbnail(file: File): Promise<Blob | null> {
  const url = URL.createObjectURL(file);
  try {
    const img = await loadImage(url);
    return await drawCover(img, img.naturalWidth, img.naturalHeight);
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function videoThumbnail(file: File): Promise<Blob | null> {
  const url = URL.createObjectURL(file);
  const video = document.createElement("video");
  video.preload = "metadata";
  video.muted = true;
  video.playsInline = true;
  video.crossOrigin = "anonymous";
  video.src = url;

  const cleanup = () => {
    video.removeAttribute("src");
    video.load();
    URL.revokeObjectURL(url);
  };

  try {
    await waitFor(video, "loadedmetadata", VIDEO_TIMEOUT_MS);

    // 跳到 1s 或视频中点（过短的视频取一半），抓取有代表性的画面
    const duration = Number.isFinite(video.duration) ? video.duration : 0;
    const target = duration > 0 ? Math.min(1, duration / 2) : 0;
    video.currentTime = target;

    await waitFor(video, "seeked", VIDEO_TIMEOUT_MS).catch(() => undefined);

    if (!video.videoWidth || !video.videoHeight) return null;
    return await drawCover(video, video.videoWidth, video.videoHeight);
  } finally {
    cleanup();
  }
}

function waitFor(el: HTMLMediaElement, event: string, timeout: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => {
      el.removeEventListener(event, onDone);
      reject(new Error("media_timeout"));
    }, timeout);

    const onDone = () => {
      window.clearTimeout(timer);
      el.removeEventListener(event, onDone);
      resolve();
    };
    el.addEventListener(event, onDone, { once: true });
  });
}

/** 按 cover 语义居中裁剪绘制到 200×200 画布并导出 JPEG */
function drawCover(
  source: CanvasImageSource,
  width: number,
  height: number,
): Promise<Blob | null> {
  const canvas = document.createElement("canvas");
  canvas.width = THUMB_EDGE;
  canvas.height = THUMB_EDGE;

  const ctx = canvas.getContext("2d");
  if (!ctx) return Promise.resolve(null);

  const scale = Math.max(THUMB_EDGE / width, THUMB_EDGE / height);
  const drawW = width * scale;
  const drawH = height * scale;

  // 深色底：透明 PNG 转 JPEG 时不会出现黑块与白边混杂
  ctx.fillStyle = "#111111";
  ctx.fillRect(0, 0, THUMB_EDGE, THUMB_EDGE);
  ctx.drawImage(
    source,
    (THUMB_EDGE - drawW) / 2,
    (THUMB_EDGE - drawH) / 2,
    drawW,
    drawH,
  );

  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), "image/jpeg", THUMB_QUALITY);
  });
}

/** 上传缩略图到指定文件；失败静默，不影响主流程 */
export async function uploadThumbnail(fileId: string, blob: Blob): Promise<void> {
  try {
    await fetch(`/api/thumbnail/${fileId}`, {
      method: "PUT",
      headers: { "Content-Type": "image/jpeg" },
      body: blob,
    });
  } catch {
    // 缩略图只是体验优化，失败不重试也不提示
  }
}
