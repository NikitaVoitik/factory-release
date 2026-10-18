import type { ReactNode } from "react";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { SidebarInset, SidebarProvider } from "@/components/ui/sidebar";
import { AppSidebar } from "@/components/app-sidebar";
import { PageHeader } from "@/components/page-header";
import { SiteHeader } from "@/components/site-header";
import { FactoryProvider } from "@/features/factory/factory-provider";
import { TaskSheet } from "@/features/task-detail/task-sheet";
import { operatorSession } from "@/server/auth";

export const dynamic = "force-dynamic";

export default async function ConsoleLayout(props: { children: ReactNode }) {
  const session = await operatorSession();

  if (!session) {
    redirect("/login");
  }

  const sidebarOpen = (await cookies()).get("sidebar_state")?.value !== "false",
    user = { name: session.name, email: session.email };

  return (
    <FactoryProvider>
      <SidebarProvider defaultOpen={sidebarOpen}>
        <AppSidebar user={user} />
        <SidebarInset>
          <SiteHeader />
          <main className="mx-auto flex w-full max-w-[1600px] flex-1 flex-col gap-6 p-4 md:p-6 lg:p-8">
            <PageHeader />
            {props.children}
          </main>
        </SidebarInset>
        <TaskSheet />
      </SidebarProvider>
    </FactoryProvider>
  );
}
