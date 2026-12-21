"use client";

import { SessionProvider } from "next-auth/react";
import { ThemeProvider } from "next-themes";
import { AppearanceProvider } from "@/lib/appearance";
import { WallpaperProvider } from "@/lib/wallpaper";
import { WallpaperBackground } from "@/components/WallpaperBackground";

export function Providers({ children }: { children: React.ReactNode }) {
  return (
    <SessionProvider>
      <ThemeProvider attribute="class" defaultTheme="light" enableSystem>
        <AppearanceProvider>
          <WallpaperProvider>
            <WallpaperBackground />
            {children}
          </WallpaperProvider>
        </AppearanceProvider>
      </ThemeProvider>
    </SessionProvider>
  );
}
