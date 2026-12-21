"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from "react";

/**
 * 全局表面材质。
 *
 * 仅两种：flat（极简纯色）/ frosted（毛玻璃）。
 * 液态玻璃（WebGL 物理折射）已下线，故不在此列。
 */
export type Material = "flat" | "frosted";

const STORAGE_KEY = "cloud:material";
const VALID: Material[] = ["flat", "frosted"];

type Ctx = { material: Material; setMaterial: (m: Material) => void };

const MaterialContext = createContext<Ctx | null>(null);

function readStored(): Material {
  if (typeof window === "undefined") return "frosted";
  const raw = window.localStorage.getItem(STORAGE_KEY);
  return raw && VALID.includes(raw as Material) ? (raw as Material) : "frosted";
}

export function MaterialProvider({ children }: { children: ReactNode }) {
  const [material, setMaterialState] = useState<Material>("frosted");

  // 首次挂载从 localStorage 读取，写入 <html data-material>
  useEffect(() => {
    const m = readStored();
    setMaterialState(m);
    document.documentElement.dataset.material = m;
  }, []);

  // 每次 material 变化都同步到 DOM
  useEffect(() => {
    document.documentElement.dataset.material = material;
  }, [material]);

  const setMaterial = useCallback((m: Material) => {
    window.localStorage.setItem(STORAGE_KEY, m);
    setMaterialState(m);
  }, []);

  return (
    <MaterialContext.Provider value={{ material, setMaterial }}>
      {children}
    </MaterialContext.Provider>
  );
}

export function useMaterial(): Ctx {
  const ctx = useContext(MaterialContext);
  if (!ctx) throw new Error("useMaterial must be used within MaterialProvider");
  return ctx;
}
