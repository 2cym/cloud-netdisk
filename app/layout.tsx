import type { Metadata } from "next";
import "./globals.css";
import { Providers } from "@/components/Providers";

export const metadata: Metadata = {
  title: "Cloud",
  description: "Minimal file storage on Cloudflare",
};

// OpenNext 打包会丢失函数名，framer-motion 依赖 __name，必须前置 shim
const NAME_SHIM = `(function(){if(typeof window!=="undefined"&&typeof window.__name!=="function"){window.__name=function(fn,name){try{Object.defineProperty(fn,"name",{value:name,configurable:true})}catch(e){}return fn}}})();`;

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="zh" className="h-full" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: NAME_SHIM }} />
      </head>
      <body className="h-full font-sans">
        {/* SVG 滤镜：液态玻璃边缘折射效果，被 ::before 的 backdrop-filter: url(#glass-lens) 引用 */}
        <svg
          style={{ position: "absolute", width: 0, height: 0, overflow: "hidden" }}
          aria-hidden="true"
        >
          <filter id="glass-lens">
            <feTurbulence
              type="fractalNoise"
              baseFrequency="0.01"
              numOctaves={2}
              result="noise"
            />
            <feDisplacementMap
              in="SourceGraphic"
              in2="noise"
              scale={40}
              xChannelSelector="R"
              yChannelSelector="G"
            />
          </filter>
        </svg>
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
