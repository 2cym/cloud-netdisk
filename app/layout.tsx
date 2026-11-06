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
        {/* SVG 透镜滤镜：linear-gradient 作为位移图（黑→红沿对角渐变），
            被液态玻璃 ::before 的 backdrop-filter: url(#glass-lens) 引用。
            注：Chrome 的 backdrop-filter 不支持 url()，此滤镜在 Safari 生效，
            Chrome 由 CSS 渐变边缘环兜底（见 globals.css）。 */}
        <svg
          style={{ position: "absolute", width: 0, height: 0, overflow: "hidden" }}
          aria-hidden="true"
        >
          <filter
            id="glass-lens"
            x="-20%"
            y="-20%"
            width="140%"
            height="140%"
            colorInterpolationFilters="sRGB"
          >
            <feImage
              preserveAspectRatio="none"
              result="lensmap"
              href="data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='100' height='100'><defs><linearGradient id='g' x1='0' y1='0' x2='1' y2='1'><stop offset='0' stop-color='%23000'/><stop offset='0.45' stop-color='%23000'/><stop offset='1' stop-color='%23f00'/></linearGradient></defs><rect width='100' height='100' fill='url(%23g)'/></svg>"
            />
            <feDisplacementMap
              in="SourceGraphic"
              in2="lensmap"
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
