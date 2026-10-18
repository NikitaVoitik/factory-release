"use client";

import { useState } from "react";
import { Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { useFactory } from "@/features/factory/factory-provider";

export function ImportTaskDialog(props: { trigger: React.ReactElement }) {
  const { busy, runAction } = useFactory(),
    [open, setOpen] = useState(false),
    [url, setUrl] = useState("");

  async function submit() {
    if (await runAction({ action: "import-notion", url })) {
      setOpen(false);
      setUrl("");
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);

        if (!next) {
          setUrl("");
        }
      }}
    >
      <DialogTrigger render={props.trigger} />
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Import a Notion task</DialogTitle>
          <DialogDescription>
            This imports a new task into Factory’s implementation queue. Existing tasks continue
            through their Notion status.
          </DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <Field>
            <FieldLabel htmlFor="notion-url">Task URL</FieldLabel>
            <Input
              id="notion-url"
              placeholder="https://www.notion.so/…"
              value={url}
              onChange={(event) => setUrl(event.target.value)}
              required
              type="url"
            />
            <FieldDescription>Paste a notion.so or app.notion.com task link.</FieldDescription>
          </Field>
          <DialogFooter>
            <DialogClose render={<Button type="button" variant="outline" />}>Cancel</DialogClose>
            <Button disabled={busy || !url.trim()} type="submit">
              {busy ? <Spinner data-icon="inline-start" /> : <Plus data-icon="inline-start" />}
              Import task
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
