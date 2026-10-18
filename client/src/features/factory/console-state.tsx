"use client";

import { AlertTriangle } from "lucide-react";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import type { ControlSnapshot } from "@/lib/contracts";
import { useFactory } from "./factory-provider";

/** Shows the connection alert and loading skeleton, then renders the page once a snapshot exists. */
export function ConsoleState(props: { children: (snapshot: ControlSnapshot) => React.ReactNode }) {
  const { snapshot, error, refresh } = useFactory();

  return (
    <div className="flex flex-col gap-4">
      {error && (
        <Alert className="border-warning/30 bg-warning/10 text-warning">
          <AlertTriangle />
          <AlertTitle>Connection needs attention</AlertTitle>
          <AlertDescription className="text-current/80">{error}</AlertDescription>
          <AlertAction>
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                void refresh();
              }}
            >
              Retry
            </Button>
          </AlertAction>
        </Alert>
      )}
      {snapshot
        ? props.children(snapshot)
        : !error && (
            <div aria-label="Loading Factory" className="flex flex-col gap-4">
              <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
                {["active", "queued", "attention", "passed"].map((key) => (
                  <Skeleton key={key} className="h-20" />
                ))}
              </div>
              <Skeleton className="h-80" />
            </div>
          )}
    </div>
  );
}
