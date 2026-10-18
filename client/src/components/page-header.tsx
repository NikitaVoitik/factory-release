"use client";

import { usePathname } from "next/navigation";
import { Badge } from "@/components/ui/badge";
import { pageFor } from "@/components/navigation";
import { AdmissionActions } from "@/features/admission/admission-actions";
import { useFactory } from "@/features/factory/factory-provider";

export function PageHeader() {
  const page = pageFor(usePathname()),
    { snapshot } = useFactory();

  return (
    <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
      <div className="flex flex-col gap-1">
        <div className="flex items-center gap-3">
          <h1 className="font-heading text-xl font-bold tracking-wide uppercase sm:text-2xl">
            {page.label}
          </h1>
          {snapshot?.mode === "preview" && <Badge variant="outline">Preview data</Badge>}
        </div>
        <p className="text-xs text-muted-foreground">{page.description}</p>
      </div>
      <AdmissionActions />
    </div>
  );
}
