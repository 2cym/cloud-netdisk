import { cn } from "@/lib/utils";

/**
 * 骨架行：grid 列模板必须与目标列表头一致，否则加载态会出现列错位跳动。
 * 默认值对应 /drive 主列表（FileCard）。
 */
export function SkeletonRow({
  grid = "grid-cols-[1fr_110px_130px_128px]",
}: {
  grid?: string;
}) {
  return (
    <div className={cn("grid px-4 h-12 items-center", grid)}>
      <div className="flex items-center gap-3">
        <span className="skeleton size-4 rounded" />
        <span className="skeleton h-3 rounded" style={{ width: "42%" }} />
      </div>
      <span className="skeleton h-3 w-14 rounded" />
      <span className="skeleton h-3 w-20 rounded" />
    </div>
  );
}
