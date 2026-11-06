"use client";

import { SessionProvider } from "next-auth/react";
import { ThemeProvider } from "next-themes";
import { MaterialProvider } from "@/lib/material";
import { WallpaperProvider } from "@/lib/wallpaper";
import { MouseTracker } from "@/components/MouseTracker";
import { WallpaperBackground } from "@/components/WallpaperBackground";

export function Providers({ children }: { children: React.ReactNode }) {
  return (
    <SessionProvider>
      <ThemeProvider attribute="class" defaultTheme="light" enableSystem>
        <MaterialProvider>
          <WallpaperProvider>
            <WallpaperBackground />
            {children}
            <MouseTracker />
          </WallpaperProvider>
        </MaterialProvider>
      </ThemeProvider>
    </SessionProvider>
  );
}
