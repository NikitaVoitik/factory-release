"use client";

import { useRef } from "react";
import { ChevronsUpDown, LogOut, ShieldCheck } from "lucide-react";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from "@/components/ui/sidebar";

export function UserAvatar(props: { name: string; className?: string }) {
  return (
    <Avatar className={props.className}>
      <AvatarFallback className="rounded-none bg-secondary font-medium text-secondary-foreground">
        {props.name.charAt(0).toUpperCase()}
      </AvatarFallback>
    </Avatar>
  );
}

export function NavUser(props: { user: { name: string; email: string } }) {
  const { isMobile } = useSidebar(),
    signOut = useRef<HTMLFormElement>(null);

  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <form ref={signOut} method="post" action="/auth/sign-out" className="hidden" />
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <SidebarMenuButton
                size="lg"
                className="data-popup-open:bg-sidebar-accent data-popup-open:text-sidebar-accent-foreground"
              />
            }
          >
            <UserAvatar name={props.user.name} className="size-8 rounded-none" />
            <span className="grid flex-1 text-left leading-tight">
              <span className="truncate font-medium">{props.user.name}</span>
              <span className="truncate text-muted-foreground">{props.user.email}</span>
            </span>
            <ChevronsUpDown className="ml-auto" />
          </DropdownMenuTrigger>
          <DropdownMenuContent
            className="min-w-56"
            side={isMobile ? "bottom" : "right"}
            align="end"
            sideOffset={4}
          >
            <DropdownMenuGroup>
              <DropdownMenuLabel className="flex items-center gap-2 text-foreground">
                <UserAvatar name={props.user.name} className="size-8 rounded-none" />
                <span className="grid flex-1 leading-tight">
                  <span className="truncate font-medium">{props.user.name}</span>
                  <span className="truncate text-muted-foreground">{props.user.email}</span>
                </span>
              </DropdownMenuLabel>
            </DropdownMenuGroup>
            <DropdownMenuSeparator />
            <DropdownMenuGroup>
              <DropdownMenuItem disabled>
                <ShieldCheck />
                Operator access
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => signOut.current?.requestSubmit()}>
                <LogOut />
                Sign out
              </DropdownMenuItem>
            </DropdownMenuGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      </SidebarMenuItem>
    </SidebarMenu>
  );
}
