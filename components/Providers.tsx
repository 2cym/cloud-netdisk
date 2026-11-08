"use client";

import { SessionProvider } from "next-auth/react";
import { ThemeProvider } from "next-themes";
import { MaterialProvider } from "@/lib/material";
import { AppearanceProvider } from "@/lib/appearance";
import { WallpaperProvider } from "@/lib/wallpaper";
import { WallpaperBackground } from "@/components/WallpaperBackground";
import { GlassProvider } from "@/components/GlassWrapper";

export function Providers({ children }: { children: React.ReactNode }) {
  return (
    <SessionProvider>
      <ThemeProvider attribute="class" defaultTheme="light" enableSystem>
        <MaterialProvider>
          <AppearanceProvider>
            <WallpaperProvider>
              <GlassProvider>
                <WallpaperBackground />
                {children}
              </GlassProvider>
            </WallpaperProvider>
          </AppearanceProvider>
        </MaterialProvider>
      </ThemeProvider>
    </SessionProvider>
  );
}
