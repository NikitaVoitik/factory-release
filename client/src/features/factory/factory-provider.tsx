"use client";

import { createContext, use, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import type { ControlAction, ControlDetail, ControlSnapshot } from "@/lib/contracts";
import { actionMessages, fetchSnapshot, fetchTask, sendAction } from "./api";

const REFRESH_INTERVAL = 15_000;

type FactoryContextValue = {
  snapshot: ControlSnapshot | null;
  loading: boolean;
  error: string | null;
  busy: boolean;
  refresh: () => Promise<void>;
  runAction: (command: ControlAction) => Promise<boolean>;
  selectedTaskId: string | null;
  detail: ControlDetail | null;
  detailError: string | null;
  openTask: (id: string) => void;
  closeTask: () => void;
  reloadTask: () => void;
};

const FactoryContext = createContext<FactoryContextValue | null>(null);

export function FactoryProvider(props: { children: React.ReactNode }) {
  const [snapshot, setSnapshot] = useState<ControlSnapshot | null>(null),
    [loading, setLoading] = useState(true),
    [error, setError] = useState<string | null>(null),
    [busy, setBusy] = useState(false);

  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null),
    [detail, setDetail] = useState<ControlDetail | null>(null),
    [detailError, setDetailError] = useState<string | null>(null);

  // Ignore detail responses for a task the operator has already closed or switched away from.
  const selectedRef = useRef<string | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);

    try {
      setSnapshot(await fetchSnapshot());
      setError(null);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Factory is not reachable.");
    } finally {
      setLoading(false);
    }
  }, []);

  const loadTask = useCallback(async (id: string) => {
    setDetailError(null);

    try {
      const next = await fetchTask(id);

      if (selectedRef.current === id) {
        setDetail(next);
      }
    } catch (failure) {
      if (selectedRef.current === id) {
        setDetailError(
          failure instanceof Error ? failure.message : "Task details are unavailable.",
        );
      }
    }
  }, []);

  const openTask = useCallback(
    (id: string) => {
      selectedRef.current = id;
      setSelectedTaskId(id);
      setDetail(null);
      void loadTask(id);
    },
    [loadTask],
  );

  const closeTask = useCallback(() => {
    selectedRef.current = null;
    setSelectedTaskId(null);
    setDetail(null);
    setDetailError(null);
  }, []);

  const reloadTask = useCallback(() => {
    if (selectedRef.current) {
      void loadTask(selectedRef.current);
    }
  }, [loadTask]);

  const runAction = useCallback(
    async (command: ControlAction) => {
      setBusy(true);

      try {
        await sendAction(command);
        toast.success(actionMessages[command.action]);
        await refresh();

        if (selectedRef.current) {
          await loadTask(selectedRef.current);
        }

        return true;
      } catch (failure) {
        toast.error(
          failure instanceof Error ? failure.message : "Factory could not accept this action.",
        );

        return false;
      } finally {
        setBusy(false);
      }
    },
    [refresh, loadTask],
  );

  useEffect(() => {
    void Promise.resolve().then(refresh);

    const timer = setInterval(() => {
      void refresh();
    }, REFRESH_INTERVAL);

    return () => clearInterval(timer);
  }, [refresh]);

  const value = useMemo(
    () => ({
      snapshot,
      loading,
      error,
      busy,
      refresh,
      runAction,
      selectedTaskId,
      detail,
      detailError,
      openTask,
      closeTask,
      reloadTask,
    }),
    [
      snapshot,
      loading,
      error,
      busy,
      refresh,
      runAction,
      selectedTaskId,
      detail,
      detailError,
      openTask,
      closeTask,
      reloadTask,
    ],
  );

  return <FactoryContext value={value}>{props.children}</FactoryContext>;
}

export function useFactory() {
  const context = use(FactoryContext);

  if (!context) {
    throw new Error("useFactory must be used inside FactoryProvider");
  }

  return context;
}
