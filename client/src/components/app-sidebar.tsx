"use client";

import { ExternalAnchor } from "@/components/external-anchor";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { ArrowUpRight, BookOpen, Workflow } from "lucide-react";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarRail,
  useSidebar,
} from "@/components/ui/sidebar";
import { NavUser } from "@/components/nav-user";
import { StatusDot } from "@/components/status-badge";
import { NOTION_TASKS_URL, navigation } from "@/components/navigation";
import { useFactory } from "@/features/factory/factory-provider";

export function AppSidebar(props: { user: { name: string; email: string } }) {
  const pathname = usePathname(),
    { setOpenMobile } = useSidebar(),
    { snapshot, error } = useFactory();

  const connected = Boolean(snapshot) && !error;

  return (
    <Sidebar collapsible="icon">
      <SidebarHeader>
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton
              size="lg"
              render={<Link href="/" aria-label="Factory home" />}
              onClick={() => setOpenMobile(false)}
            >
              <span className="flex aspect-square size-8 items-center justify-center bg-primary text-primary-foreground">
                <Workflow className="size-4" />
              </span>
              <span className="grid flex-1 leading-tight">
                <span className="font-heading text-sm font-bold tracking-wide uppercase">
                  Factory
                </span>
                <span className="truncate text-muted-foreground">Factory workspace</span>
              </span>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarHeader>
      <SidebarContent>
        <SidebarGroup>
          <SidebarGroupLabel>Workspace</SidebarGroupLabel>
          <SidebarGroupContent>
            <nav aria-label="Main navigation">
              <SidebarMenu>
                {navigation.map((item) => {
                  const active = pathname === item.href;

                  return (
                    <SidebarMenuItem key={item.href}>
                      <SidebarMenuButton
                        isActive={active}
                        tooltip={item.label}
                        className="data-active:bg-sidebar-primary data-active:text-sidebar-primary-foreground"
                        render={
                          <Link href={item.href} aria-current={active ? "page" : undefined} />
                        }
                        onClick={() => setOpenMobile(false)}
                      >
                        <item.icon />
                        <span>{item.label}</span>
                      </SidebarMenuButton>
                      {item.href === "/tasks" && snapshot && (
                        <SidebarMenuBadge
                          aria-hidden="true"
                          className="peer-data-active/menu-button:text-sidebar-primary-foreground"
                        >
                          {snapshot.totalTasks}
                        </SidebarMenuBadge>
                      )}
                    </SidebarMenuItem>
                  );
                })}
              </SidebarMenu>
            </nav>
          </SidebarGroupContent>
        </SidebarGroup>
        <SidebarGroup className="mt-auto">
          <SidebarGroupContent>
            <SidebarMenu>
              <SidebarMenuItem>
                <SidebarMenuButton
                  tooltip="Notion tasks"
                  render={<ExternalAnchor href={NOTION_TASKS_URL} />}
                >
                  <BookOpen />
                  <span>Notion tasks</span>
                  <ArrowUpRight className="ml-auto" />
                </SidebarMenuButton>
              </SidebarMenuItem>
              <SidebarMenuItem>
                <div className="flex h-8 items-center gap-2 px-2 text-muted-foreground group-data-[collapsible=icon]:justify-center">
                  <StatusDot online={connected} />
                  <span className="truncate group-data-[collapsible=icon]:hidden">
                    {connected ? "Factory connected" : "Waiting for Factory"}
                  </span>
                </div>
              </SidebarMenuItem>
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>
      </SidebarContent>
      <SidebarFooter>
        <NavUser user={props.user} />
      </SidebarFooter>
      <SidebarRail />
    </Sidebar>
  );
}
