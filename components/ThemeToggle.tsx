"use client";

import { useEffect, useState } from "react";
import { useTheme } from "next-themes";
import { motion } from "framer-motion";
import { Moon, Sun } from "lucide-react";

export function ThemeToggle({ className }: { className?: string }) {
  const { resolvedTheme, setTheme } = useTheme();
  const [mounted, setMounted] = useState(false);

  useEffect(() => setMounted(true), []);

  const isDark = resolvedTheme === "dark";

  return (
    <motion.button
      whileTap={{ scale: 0.96 }}
      onClick={() => setTheme(isDark ? "light" : "dark")}
      className={
        "size-7 grid place-items-center rounded-md text-ink-400 hover:text-ink-700 hover:bg-ink-50 transition" +
        (className ? ` ${className}` : "")
      }
      aria-label={isDark ? "切换到浅色" : "切换到暗色"}
    >
      {mounted ? (
        isDark ? (
          <Sun className="size-3.5" strokeWidth={1.8} />
        ) : (
          <Moon className="size-3.5" strokeWidth={1.8} />
        )
      ) : (
        <span className="size-3.5" />
      )}
    </motion.button>
  );
}
