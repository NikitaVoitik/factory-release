"use client";

import { useState } from "react";
import { Maximize2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";

type Screenshot = { id: string; path: string; src: string; size: string };

/** Screenshot previews; each opens full size in a dialog without leaving the report. */
export function ScreenshotGallery(props: { screenshots: Screenshot[] }) {
  const [open, setOpen] = useState<Screenshot | null>(null);

  return (
    <>
      <div className="grid gap-4 p-4 sm:grid-cols-2">
        {props.screenshots.map((screenshot) => (
          <figure
            key={screenshot.id}
            id={`artifact-${screenshot.id}`}
            className="flex min-w-0 flex-col gap-2"
          >
            {/* oxlint-disable-next-line nextjs/no-img-element -- evidence dimensions are unknown and must not be re-encoded */}
            <img
              src={screenshot.src}
              alt={screenshot.path}
              loading="lazy"
              className="h-64 w-full border bg-muted object-contain"
            />
            <figcaption className="flex items-center justify-between gap-2">
              <span className="min-w-0 font-mono text-[11px] break-all text-muted-foreground">
                {screenshot.path} · {screenshot.size}
              </span>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label={`Enlarge ${screenshot.path}`}
                onClick={() => setOpen(screenshot)}
              >
                <Maximize2 />
              </Button>
            </figcaption>
          </figure>
        ))}
      </div>
      <Dialog
        open={open !== null}
        onOpenChange={(next) => {
          if (!next) {
            setOpen(null);
          }
        }}
      >
        <DialogContent className="sm:max-w-5xl">
          <DialogTitle className="font-mono text-[11px] break-all">{open?.path}</DialogTitle>
          {open && (
            // oxlint-disable-next-line nextjs/no-img-element -- see above
            <img
              src={open.src}
              alt={`${open.path}, full size`}
              className="max-h-[80svh] w-full object-contain"
            />
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
