import type { Metadata } from "next";
import "./globals.css";
import "highlight.js/styles/github.css";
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
        <Providers>{children}</Providers>
      </body>
    </html>
  );
}
