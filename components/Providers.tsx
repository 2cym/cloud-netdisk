"use client";

import { SessionProvider } from "next-auth/react";
import { ThemeProvider } from "next-themes";
import { MaterialProvider } from "@/lib/material";
import { MouseTracker } from "@/components/MouseTracker";

export function Providers({ children }: { children: React.ReactNode }) {
  return (
    <SessionProvider>
      <ThemeProvider attribute="class" defaultTheme="light" enableSystem>
        <MaterialProvider>
          {children}
          <MouseTracker />
        </MaterialProvider>
      </ThemeProvider>
    </SessionProvider>
  );
}
