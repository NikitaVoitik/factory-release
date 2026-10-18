"use client";

import { useState } from "react";
import { Pause, Play, Plus } from "lucide-react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { useFactory } from "@/features/factory/factory-provider";
import { ImportTaskDialog } from "./import-task-dialog";

export function AdmissionActions() {
  const { snapshot, busy, runAction } = useFactory(),
    [pauseOpen, setPauseOpen] = useState(false);

  return (
    <div className="flex flex-wrap gap-2">
      {snapshot?.admission.draining ? (
        <Button
          variant="outline"
          disabled={busy}
          onClick={() => {
            void runAction({ action: "resume" });
          }}
        >
          <Play data-icon="inline-start" />
          Resume admission
        </Button>
      ) : (
        snapshot && (
          <AlertDialog open={pauseOpen} onOpenChange={setPauseOpen}>
            <AlertDialogTrigger render={<Button variant="outline" disabled={busy} />}>
              <Pause data-icon="inline-start" />
              Pause admission
            </AlertDialogTrigger>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>Pause new work?</AlertDialogTitle>
                <AlertDialogDescription>
                  Running agents will finish their current work. New task and Slack execution will
                  wait until admission resumes.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>Keep running</AlertDialogCancel>
                <AlertDialogAction
                  disabled={busy}
                  onClick={() => {
                    void runAction({ action: "pause" }).then((ok) => ok && setPauseOpen(false));
                  }}
                >
                  {busy && <Spinner data-icon="inline-start" />}
                  Confirm pause
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        )
      )}
      <ImportTaskDialog
        trigger={
          <Button disabled={!snapshot?.capabilities.importNotion || busy}>
            <Plus data-icon="inline-start" />
            Import task
          </Button>
        }
      />
    </div>
  );
}
