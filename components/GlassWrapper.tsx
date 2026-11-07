"use client";

import { useEffect, type ReactNode } from "react";
import {
  LiquidGlassProvider,
  useLiquidGlass,
  type BgRenderer,
} from "@daniluk/liquid-glass-react";
import { useTheme } from "next-themes";
import { useMaterial } from "@/lib/material";
import { useWallpaper } from "@/lib/wallpaper";

/**
 * 着色器参数 —— 边缘高光与折射清晰可见，但不过度模糊：
 * - glassBlur 10：折射前轻度模糊背景，保留壁纸细节让折射可辨
 * - refr 4：物理斯涅尔折射（n=1.5，3.5 为物理值，略增强边缘透镜感）
 * - bezelWidth 22：边缘折射 + 高光带的宽度（px）
 * - specularOpacity 0.35：边缘锐利高光（库默认 0.15，按视觉规格加强）
 * - dispStr 0.05：边缘带上的宽泛位移，增强"液体"感
 * - edgeBlur 0.9：玻璃后方内容向边缘涂抹（库默认 0.85）
 */
const GLASS_PARAMS = {
  glassBlur: 10,
  refr: 4,
  bezelWidth: 22,
  specularOpacity: 0.35,
  dispStr: 0.05,
  edgeBlur: 0.9,
} as const;

/**
 * WebGL 液态玻璃主机层。
 *
 * 架构说明（依据 @daniluk/liquid-glass-react 真实 API）：
 * - LiquidGlassProvider 渲染一块 fixed 全屏 WebGL canvas（z-index 10,
 *   pointer-events: none），玻璃只在注册元素的矩形内绘制；
 * - 背景纹理优先取壁纸 URL（bgImage，cover 绘制，每帧重绘参与折射），
 *   无壁纸时用 bgRenderer 绘制与 CSS 兜底一致的氛围渐变；
 * - 组件通过 useGlassSurface() 拿到 ref 挂到根元素上，元素需
 *   position: relative + z-index: 20 + 背景透明（由 globals.css 在
 *   html[data-lg="on"] 下自动处理）；
 * - WebGL 不可用时 provider 内部 try/catch 不会创建渲染器，同时这里把
 *   html[data-lg]="off" 写入 CSS，液态玻璃回退为纯 CSS 实现（globals.css
 *   中原有的 backdrop-filter 玻璃），保证界面永不"裸奔"。
 *
 * 注意：provider 必须 SSR 渲染（context 需在服务端可用，否则调用
 * useLiquidGlass 的组件在 SSR 时抛错）；WebGL 渲染本体只会在客户端
 * effect 中启动，等效于 ssr: false 的行为。
 */
export function GlassProvider({ children }: { children: ReactNode }) {
  const { url } = useWallpaper();
  const { resolvedTheme } = useTheme();

  useEffect(() => {
    const canvas = document.createElement("canvas");
    const ok = !!(
      canvas.getContext("webgl2") ||
      canvas.getContext("webgl") ||
      canvas.getContext("experimental-webgl")
    );
    document.documentElement.dataset.lg = ok ? "on" : "off";
    return () => {
      delete document.documentElement.dataset.lg;
    };
  }, []);

  const dark = resolvedTheme === "dark";
  const bgRenderer: BgRenderer | undefined = url
    ? undefined
    : (ctx, w, h) => {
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

  return (
    <LiquidGlassProvider
      bgImage={url ?? undefined}
      bgRenderer={bgRenderer}
      params={{ ...GLASS_PARAMS }}
    >
      {children}
    </LiquidGlassProvider>
  );
}

/**
 * 把任意元素注册为液态玻璃表面（材质非 liquid 时 thickness=0 即不绘制，
 * 元素外观完全交给既有 CSS 材质系统）。
 *
 * @param borderRadius 玻璃圆角（px），默认 20；侧边栏/顶栏等直角面板传 0。
 */
export function useGlassSurface<T extends HTMLElement = HTMLElement>(
  borderRadius = 20,
) {
  const { material } = useMaterial();
  const { ref } = useLiquidGlass({
    borderRadius,
    thickness: material === "liquid" ? 1 : 0,
  });
  // 库返回 RefObject<HTMLElement | null>，收敛为具体的元素类型便于挂载
  return ref as React.RefObject<T>;
}
