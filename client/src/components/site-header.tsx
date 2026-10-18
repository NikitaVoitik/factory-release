"use client";

import { usePathname } from "next/navigation";
import { RefreshCw } from "lucide-react";
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "@/components/ui/breadcrumb";
import { Button } from "@/components/ui/button";
import { Separator } from "@/components/ui/separator";
import { SidebarTrigger } from "@/components/ui/sidebar";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { pageFor } from "@/components/navigation";
import { useFactory } from "@/features/factory/factory-provider";
import { relativeTime } from "@/features/factory/format";
import { cn } from "@/lib/utils";

export function SiteHeader() {
  const page = pageFor(usePathname()),
    { snapshot, loading, refresh } = useFactory();

  return (
    <header className="sticky top-0 z-10 flex h-12 shrink-0 items-center gap-2 border-b bg-background/90 px-4 backdrop-blur transition-[width,height] ease-linear">
      <SidebarTrigger className="-ml-1" />
      <Separator
        orientation="vertical"
        className="mr-2 data-vertical:h-4 data-vertical:self-auto"
      />
      <Breadcrumb>
        <BreadcrumbList>
          <BreadcrumbItem className="hidden sm:inline-flex">Workspace</BreadcrumbItem>
          <BreadcrumbSeparator className="hidden sm:inline-flex" />
          <BreadcrumbItem>
            <BreadcrumbPage>{page.label}</BreadcrumbPage>
          </BreadcrumbItem>
        </BreadcrumbList>
      </Breadcrumb>
      <div className="ml-auto flex items-center gap-2">
        <span className="text-xs text-muted-foreground">
          {snapshot ? "Updated " + relativeTime(snapshot.observedAt) : "Connecting"}
        </span>
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Refresh Factory"
                disabled={loading && !snapshot}
                onClick={() => {
                  void refresh();
                }}
              />
            }
          >
            <RefreshCw className={cn(loading && "animate-spin")} />
          </TooltipTrigger>
          <TooltipContent>Refresh now</TooltipContent>
        </Tooltip>
      </div>
    </header>
  );
}
