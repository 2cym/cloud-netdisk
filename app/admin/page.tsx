import { redirect } from "next/navigation";

// 后台首页没有独立内容，统一落到人员管理（侧边栏由 app/admin/layout.tsx 提供）
export default function AdminIndexPage() {
  redirect("/admin/users");
}
