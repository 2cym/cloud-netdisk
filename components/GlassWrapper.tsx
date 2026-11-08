"use client";

import {
  createContext,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  LiquidGlassHost,
  type BgRenderer,
  type GlassComponentData,
} from "@daniluk/liquid-glass";
import { useTheme } from "next-themes";
import { useMaterial } from "@/lib/material";
import { useWallpaper } from "@/lib/wallpaper";

/**
 * 液态玻璃渲染参数（性能优先）。
 *
 * 关键项 bgCaptureInterval：
 * 库默认 16ms —— 等于每帧都把壁纸重绘进 canvas 并 texImage2D 上传纹理，
 * 4K 壁纸下这是最大的单帧开销，也是"高光不跟手"的根因。
 * 这里改为 3000ms（静态壁纸无需每帧重采样），视觉零差异。
 *
 * glassBlur 保留 6（侧栏文字需要背景模糊才可读），
 * edgeBlur / mergeOnOverlap 关闭：前者每帧多一次逐组件模糊 pass，
 * 后者每帧对所有矩形做重叠合并计算，二者对观感贡献有限但成本很高。
 */
const GLASS_PARAMS = {
  refr: 4,
  bezelWidth: 22,
  specularOpacity: 0.35,
  dispStr: 0.05,
  glassBlur: 6,
  edgeBlur: 0,
  mergeOnOverlap: false,
  bgCaptureInterval: 3000,
} as const;

type Registry = {
  register: (id: string, getData: () => GlassComponentData) => void;
  unregister: (id: string) => void;
};

// 无 Provider 时返回 null，消费方自动降级为普通 DOM（不抛错）
const GlassContext = createContext<Registry | null>(null);

/**
 * 是否允许启用 WebGL 液态玻璃。
 * 移动端（窄屏 / 触摸 / 粗指针）与"减弱动效"偏好一律禁用，彻底不创建着色器上下文。
 */
function canUseWebGL(): boolean {
  if (typeof window === "undefined") return false;

  const mq = (q: string) => window.matchMedia?.(q).matches ?? false;

  // 1. 移动端 / 触摸设备强制降级
  if (window.innerWidth < 1024) return false;
  if ((navigator.maxTouchPoints ?? 0) > 0) return false;
  if (mq("(pointer: coarse)")) return false;

  // 2. 尊重系统的"减弱动效"
  if (mq("(prefers-reduced-motion: reduce)")) return false;

  // 3. WebGL 能力探测
  try {
    const canvas = document.createElement("canvas");
    return !!(canvas.getContext("webgl2") || canvas.getContext("webgl"));
  } catch {
    return false;
  }
}

export function GlassProvider({ children }: { children: ReactNode }) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const hostRef = useRef<LiquidGlassHost | null>(null);
  const mapRef = useRef<Map<string, () => GlassComponentData>>(new Map());

  const { url } = useWallpaper();
  const { resolvedTheme } = useTheme();
  const { material } = useMaterial();

  const [capable, setCapable] = useState(false);

  // 能力判定只在客户端执行一次，避免 SSR 与水合不一致
  useEffect(() => {
    setCapable(canUseWebGL());
  }, []);

  const dark = resolvedTheme === "dark";
  const active = capable && material === "liquid";

  const registry = useMemo<Registry>(
    () => ({
      register(id, getData) {
        mapRef.current.set(id, getData);
        hostRef.current?.register(id, getData);
      },
      unregister(id) {
        mapRef.current.delete(id);
        hostRef.current?.unregister(id);
      },
    }),
    [],
  );

  // 创建 / 销毁渲染主机：非 liquid 材质或移动端时完全不创建，零 WebGL 开销
  useEffect(() => {
    const root = document.documentElement;

    if (!active) {
      delete root.dataset.lg;
      return;
    }

    const canvas = canvasRef.current;
    if (!canvas) return;

    let host: LiquidGlassHost | null = null;
    try {
      host = new LiquidGlassHost(canvas, {
        params: { ...GLASS_PARAMS },
        image: url ?? undefined,
      });
    } catch {
      // 上下文创建失败：标记降级，CSS 毛玻璃接管
      root.dataset.lg = "off";
      return;
    }

    hostRef.current = host;
    for (const [id, getData] of mapRef.current) host.register(id, getData);
    root.dataset.lg = "on";

    return () => {
      root.dataset.lg = "off";
      host?.destroy();
      hostRef.current = null;
    };
    // url / 主题变化不重建主机，见下方同步 effect
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);

  // 壁纸 / 主题变化：只换背景源，不重建 WebGL 上下文
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    if (url) {
      host.background.setImage(url);
      host.background.setRenderer(null);
    } else {
      host.background.setImage(null);
      host.background.setRenderer(makeAmbientRenderer(dark));
    }
  }, [url, dark, active]);

  return (
    <GlassContext.Provider value={registry}>
      {active && (
        <canvas
          ref={canvasRef}
          style={{
            position: "fixed",
            inset: 0,
            width: "100%",
            height: "100%",
            pointerEvents: "none",
            zIndex: 10,
            // 玻璃整体不透明度跟随设置页滑块（--glass-opacity 为 0–100）
            opacity: "calc(var(--glass-opacity, 50) / 100)",
          }}
        />
      )}
      {children}
    </GlassContext.Provider>
  );
}

/** 无壁纸时的氛围渐变（与 CSS 兜底配色一致） */
function makeAmbientRenderer(dark: boolean): BgRenderer {
  return (ctx, w, h) => {
    const g = ctx.createLinearGradient(0, 0, w, h);
    if (dark) {
      g.addColorStop(0, "#141821");
      g.addColorStop(0.45, "#1c2433");
      g.addColorStop(1, "#171d28");
    } else {
      g.addColorStop(0, "#eef2f7");
      g.addColorStop(0.45, "#dde6f0");
      g.addColorStop(1, "#e9eef6");
    }
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, w, h);
  };
}

/**
 * 把元素注册为液态玻璃表面。
 *
 * 性能要点：`getData` 每帧都会被渲染循环调用，因此这里用缓存的 DOMRect，
 * 只在挂载、窗口尺寸变化、滚动时重新测量，避免每帧 9 次
 * `getBoundingClientRect` 造成的强制重排。
 */
export function useGlassSurface<T extends HTMLElement = HTMLElement>(
  borderRadius = 20,
) {
  const { material } = useMaterial();
  const registry = useContext(GlassContext);
  const id = useId();
  const ref = useRef<T>(null);

  const radiusRef = useRef(borderRadius);
  radiusRef.current = borderRadius;

  const thicknessRef = useRef(material === "liquid" ? 1 : 0);
  thicknessRef.current = material === "liquid" ? 1 : 0;

  useEffect(() => {
    if (!registry) return;

    let rect = new DOMRect(0, 0, 0, 0);
    let dirty = true;

    const measure = () => {
      const el = ref.current;
      rect = el ? el.getBoundingClientRect() : new DOMRect(0, 0, 0, 0);
      dirty = false;
    };

    const markDirty = () => {
      dirty = true;
    };

    // 首帧布局完成后再测量，避免拿到 0 尺寸
    const raf = requestAnimationFrame(measure);
    window.addEventListener("resize", markDirty, { passive: true });
    window.addEventListener("scroll", markDirty, { passive: true, capture: true });

    const ro =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(markDirty) : null;
    if (ro && ref.current) ro.observe(ref.current);

    const getData = (): GlassComponentData => {
      if (dirty) measure();
      return {
        id,
        rect,
        borderRadius: radiusRef.current,
        blendK: 60,
        locked: false,
        thickness: thicknessRef.current,
        layer: 0,
        pressed: false,
      };
    };

    registry.register(id, getData);

    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("resize", markDirty);
      window.removeEventListener("scroll", markDirty, true);
      ro?.disconnect();
      registry.unregister(id);
    };
  }, [registry, id]);

  return ref as React.RefObject<T>;
}
