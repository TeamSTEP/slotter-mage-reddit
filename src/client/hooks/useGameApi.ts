import { useCallback, useEffect, useRef, useState } from 'react';
import { connectRealtime } from '@devvit/web/client';
import type {
  BossDefeatedEvent,
  CheckInResponse,
  FirstSpinEvent,
  InitResponse,
  RunFinishedEvent,
  RunFinishResponse,
  RunStartResponse,
} from '../../shared/api';
import { setBridgeHandlers } from '../bridge';

type GameState = {
  init: InitResponse | null;
  toast: string | null;
  error: string | null;
};

async function apiFetch<T>(path: string, options?: RequestInit): Promise<T> {
  const res = await fetch(`/api${path}`, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...options?.headers },
  });
  if (!res.ok) {
    let message = `API error ${res.status}`;
    try {
      const body = (await res.json()) as { error?: string };
      if (body.error) message = body.error;
    } catch {
      // Non-JSON error body; keep the generic message.
    }
    throw new Error(message);
  }
  return (await res.json()) as T;
}

/**
 * Bridges the Unity game and the Devvit server. Unity pushes events through
 * window.devvitBridge.send (installed by ../bridge), which this hook routes to
 * the server API; the responses are sent back into Unity via SendMessage.
 * The Reddit user context is resolved server-side from the Devvit request.
 */
export function useGameApi(sendMessage: (method: string, json: string) => void) {
  const [state, setState] = useState<GameState>({ init: null, toast: null, error: null });
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const seenEventsRef = useRef(new Set<string>());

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

  const startRun = useCallback(async () => {
    try {
      const run = await apiFetch<RunStartResponse>('/runs/start', { method: 'POST' });
      sendMessage('BeginRun', JSON.stringify(run));
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to start run');
    }
  }, [sendMessage, showToast]);

  const handleFirstSpin = useCallback(
    async (payload: FirstSpinEvent) => {
      try {
        const result = await apiFetch<CheckInResponse>('/runs/spin', {
          method: 'POST',
          body: JSON.stringify({ runId: payload.runId }),
        });
        sendMessage('CheckInResult', JSON.stringify(result));
        if (result.status === 'checked-in') {
          showToast(
            `Streak: ${result.streak}${result.unlockedSymbolId ? ` · Unlocked ${result.unlockedSymbolId}` : ''}`,
          );
        }
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Check-in failed');
      }
    },
    [sendMessage, showToast],
  );

  const handleRunFinished = useCallback(
    async (payload: RunFinishedEvent) => {
      try {
        const result = await apiFetch<RunFinishResponse>('/runs/finish', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        sendMessage('RunResult', JSON.stringify(result));
        if (result.killingBlow) {
          showToast('You landed the killing blow!');
        }
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Failed to submit run');
      }
    },
    [sendMessage, showToast],
  );

  // Route Unity's outbound events to the server, and the responses back to Unity.
  useEffect(() => {
    setBridgeHandlers({
      onReady: () => void startRun(),
      onFirstSpin: (payload) => void handleFirstSpin(payload),
      onRunFinished: (payload) => void handleRunFinished(payload),
    });
  }, [startRun, handleFirstSpin, handleRunFinished]);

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
          const message = `u/${event.killerUsername} defeated ${event.bossId}! Next boss: ${event.nextBossId}`;
          showToast(message);
          sendMessage('ShowToast', JSON.stringify({ message }));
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
