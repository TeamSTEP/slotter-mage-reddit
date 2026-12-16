import { useCallback, useEffect, useRef, useState } from 'react';
import { connectRealtime } from '@devvit/web/client';
import type {
  BossDefeatedEvent,
  CarryOverPromptPayload,
  CarryOverResponse,
  CarryOverSelectedEvent,
  ExitRequestedEvent,
  InitResponse,
  PlayerProfilePayload,
  ReadyEvent,
  RunFinishedEvent,
  RunFinishResponse,
  RunOutcome,
  RunStartResponse,
} from '../../shared/api';
import { setBridgeHandlers } from '../bridge';

export type FinishedRun = {
  runId: string;
  damage: number;
  shieldDamage: number;
  outcome: RunOutcome;
  result: RunFinishResponse | null;
};

type GameState = {
  init: InitResponse | null;
  toast: string | null;
  error: string | null;
  finished: FinishedRun | null;
};

class ApiRequestError extends Error {
  constructor(
    public code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ApiRequestError';
  }
}

async function apiFetch<T>(path: string, options?: RequestInit): Promise<T> {
  const res = await fetch(`/api${path}`, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...options?.headers },
  });
  if (!res.ok) {
    let message = `API error ${res.status}`;
    let code = 'unknown';
    try {
      const body = (await res.json()) as { error?: string; code?: string };
      if (body.error) message = body.error;
      if (body.code) code = body.code;
    } catch {
      // Non-JSON error body; keep the generic message.
    }
    throw new ApiRequestError(message, code);
  }
  return (await res.json()) as T;
}

function friendlyRunFinishError(err: unknown): string {
  if (err instanceof ApiRequestError) {
    if (err.code === 'run-not-finished') {
      return 'Your run finished, but the result could not be recorded.';
    }
    if (err.code === 'unauthenticated') {
      return 'Please sign in to record your run.';
    }
  }
  return 'Failed to submit run';
}

/**
 * Bridges the Unity game and the Devvit server. Unity pushes events through
 * window.devvitBridge.send (installed by ../bridge), which this hook routes to
 * the server API; the responses are sent back into Unity via SendMessage.
 * The Reddit user context is resolved server-side from the Devvit request.
 */
export function useGameApi(sendMessage: (method: string, json: string) => void) {
  const [state, setState] = useState<GameState>({
    init: null,
    toast: null,
    error: null,
    finished: null,
  });
  const [readyPayload, setReadyPayload] = useState<ReadyEvent | null>(null);
  const readyPayloadRef = useRef<ReadyEvent | null>(null);
  const runStartedRef = useRef(false);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const seenEventsRef = useRef(new Set<string>());
  const finishPromiseRef = useRef<Promise<RunFinishResponse | null> | null>(null);
  const lastFinishResultRef = useRef<RunFinishResponse | null>(null);

  const showToast = useCallback((message: string) => {
    setState((s) => ({ ...s, toast: message }));
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => {
      setState((s) => ({ ...s, toast: null }));
    }, 6000);
  }, []);

  const refresh = useCallback(async () => {
    try {
      const init = await apiFetch<InitResponse>('/init');
      setState((s) => ({ ...s, init }));
    } catch (err) {
      setState((s) => ({
        ...s,
        error: err instanceof Error ? err.message : 'Failed to load',
      }));
    }
  }, []);

  const startRun = useCallback(
    async (payload: ReadyEvent, init: InitResponse) => {
      const profile: PlayerProfilePayload = {
        username: init.username,
        snoovatar: init.snoovatar || new URL('/snoo.png', window.location.origin).href,
        maxTurns: init.maxTurns,
      };
      sendMessage('SetPlayerProfile', JSON.stringify(profile));
      try {
        const run = await apiFetch<RunStartResponse>('/runs/start', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        if (run.carryOver) {
          const prompt: CarryOverPromptPayload = {
            cards: run.carryOver.cards,
            streak: run.streak,
          };
          sendMessage('CarryOverPrompt', JSON.stringify(prompt));
          return;
        }
        sendMessage('BeginRun', JSON.stringify(run));
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Failed to start run');
      }
    },
    [sendMessage, showToast],
  );

  const beginRunAfterCarryOver = useCallback(async () => {
    const ready = readyPayloadRef.current;
    if (!ready) return;
    try {
      const run = await apiFetch<RunStartResponse>('/runs/start', {
        method: 'POST',
        body: JSON.stringify(ready),
      });
      if (run.carryOver) {
        // Server still wants a choice (stale prompt raced a newer hand); re-prompt.
        const prompt: CarryOverPromptPayload = {
          cards: run.carryOver.cards,
          streak: run.streak,
        };
        sendMessage('CarryOverPrompt', JSON.stringify(prompt));
        return;
      }
      sendMessage('BeginRun', JSON.stringify(run));
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to start run');
    }
  }, [sendMessage, showToast]);

  const handleCarryOverSelected = useCallback(
    async (payload: CarryOverSelectedEvent) => {
      try {
        await apiFetch<CarryOverResponse>('/runs/carry-over', {
          method: 'POST',
          body: JSON.stringify({ cardId: payload.cardId }),
        });
      } catch (err) {
        if (err instanceof ApiRequestError && err.code === 'invalid-card') {
          // Stale/unresolvable choice: consume the transition without a card
          // instead of stranding the player on the prompt.
          try {
            await apiFetch<CarryOverResponse>('/runs/carry-over/skip', { method: 'POST' });
          } catch {
            showToast('Failed to carry over card');
            return;
          }
        } else {
          showToast(err instanceof Error ? err.message : 'Failed to carry over card');
          return;
        }
      }
      await beginRunAfterCarryOver();
    },
    [beginRunAfterCarryOver, showToast],
  );

  const handleCarryOverSkipped = useCallback(async () => {
    try {
      await apiFetch<CarryOverResponse>('/runs/carry-over/skip', { method: 'POST' });
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to start run');
      return;
    }
    await beginRunAfterCarryOver();
  }, [beginRunAfterCarryOver, showToast]);

  const handleRunFinished = useCallback(
    (payload: RunFinishedEvent) => {
      const promise = (async () => {
        try {
          const result = await apiFetch<RunFinishResponse>('/runs/finish', {
            method: 'POST',
            body: JSON.stringify(payload),
          });
          lastFinishResultRef.current = result;
          sendMessage('RunResult', JSON.stringify(result));
          return result;
        } catch (err) {
          console.error('Run finish failed', err);
          showToast(friendlyRunFinishError(err));
          return null;
        }
      })();

      finishPromiseRef.current = promise;
      // exitRequested may arrive before this resolves; its handler awaits this promise.
      void promise;
    },
    [sendMessage, showToast],
  );

  const handleExitRequested = useCallback(async (payload: ExitRequestedEvent) => {
    const pending = finishPromiseRef.current;
    const result = pending ? await pending : lastFinishResultRef.current;
    setState((s) => ({
      ...s,
      finished: {
        runId: payload.runId,
        damage: payload.damage,
        shieldDamage: payload.shieldDamage,
        outcome: payload.outcome,
        result,
      },
    }));
  }, []);

  // Route Unity's outbound events to the server, and the responses back to Unity.
  useEffect(() => {
    setBridgeHandlers({
      onReady: (payload) => {
        readyPayloadRef.current = payload;
        setReadyPayload(payload);
      },
      onRunFinished: (payload) => handleRunFinished(payload),
      onExitRequested: (payload) => void handleExitRequested(payload),
      onCarryOverSelected: (payload) => void handleCarryOverSelected(payload),
      onCarryOverSkipped: () => void handleCarryOverSkipped(),
    });
  }, [handleRunFinished, handleExitRequested, handleCarryOverSelected, handleCarryOverSkipped]);

  // Wait for both /api/init and Unity's ready event so SetPlayerProfile (including
  // the server-defined maxTurns) is always delivered before BeginRun.
  useEffect(() => {
    if (!state.init || !readyPayload || runStartedRef.current) return;
    runStartedRef.current = true;
    void startRun(readyPayload, state.init);
  }, [state.init, readyPayload, startRun]);

  // Load the raid state once for the realtime channel and any HUD needs.
  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Subscribe to boss-defeat broadcasts and forward them into Unity.
  useEffect(() => {
    let disposed = false;
    let connection: { disconnect: () => Promise<void> } | null = null;
    const channel = state.init?.realtimeChannel ?? 'raid_updates';

    void (async () => {
      connection = await connectRealtime({
        channel,
        onMessage: (data) => {
          const event = data as BossDefeatedEvent;
          if (!event.eventId || seenEventsRef.current.has(event.eventId)) return;
          seenEventsRef.current.add(event.eventId);
          const bossLabel = event.bossId || 'The raid boss';
          const message = `${bossLabel} was defeated! A new raid has begun.`;
          showToast(message);
          sendMessage('ShowToast', message);
        },
      });
      if (disposed) void connection.disconnect();
    })();

    return () => {
      disposed = true;
      void connection?.disconnect();
    };
  }, [state.init?.realtimeChannel, showToast, sendMessage]);

  return { state };
}
