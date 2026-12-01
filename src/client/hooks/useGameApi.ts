import { useCallback, useEffect, useRef, useState } from 'react';
import { connectRealtime } from '@devvit/web/client';
import type {
  InitResponse,
  RunStartResponse,
  CheckInResponse,
  RunFinishResponse,
  BossDefeatedEvent,
} from '../../shared/api';

type GamePhase = 'loading' | 'idle' | 'in-run' | 'run-finished' | 'error';

type GameState = {
  phase: GamePhase;
  init: InitResponse | null;
  run: RunStartResponse | null;
  checkIn: CheckInResponse | null;
  finish: RunFinishResponse | null;
  toast: string | null;
  error: string | null;
};

async function apiFetch<T>(path: string, options?: RequestInit): Promise<T> {
  const res = await fetch(`/api${path}`, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...options?.headers },
  });
  if (!res.ok) {
    const body = await res.json();
    throw new Error(body.error ?? `API error ${res.status}`);
  }
  return res.json() as Promise<T>;
}

export function useGameApi() {
  const [state, setState] = useState<GameState>({
    phase: 'loading',
    init: null,
    run: null,
    checkIn: null,
    finish: null,
    toast: null,
    error: null,
  });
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
      setState((s) => ({ ...s, init, phase: s.phase === 'loading' ? 'idle' : s.phase }));
    } catch (err) {
      setState((s) => ({
        ...s,
        phase: 'error',
        error: err instanceof Error ? err.message : 'Failed to load',
      }));
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    let disposed = false;
    let connection: { disconnect: () => Promise<void> } | null = null;

    const channel = state.init?.realtimeChannel ?? 'raid-updates';
    void (async () => {
      connection = await connectRealtime({
        channel,
        onMessage: (data) => {
          const event = data as BossDefeatedEvent;
          if (!event.eventId || seenEventsRef.current.has(event.eventId)) return;
          seenEventsRef.current.add(event.eventId);
          showToast(
            `u/${event.killerUsername} landed the killing blow on ${event.bossId}! Next boss: ${event.nextBossId}`,
          );
          void refresh();
        },
      });
      if (disposed) void connection.disconnect();
    })();

    return () => {
      disposed = true;
      void connection?.disconnect();
    };
  }, [state.init?.realtimeChannel, showToast, refresh]);

  const startRun = useCallback(async () => {
    try {
      setState((s) => ({ ...s, phase: 'in-run', error: null }));
      const run = await apiFetch<RunStartResponse>('/runs/start', { method: 'POST' });
      setState((s) => ({ ...s, run, checkIn: null, finish: null }));
    } catch (err) {
      setState((s) => ({
        ...s,
        phase: 'idle',
        error: err instanceof Error ? err.message : 'Failed to start run',
      }));
    }
  }, []);

  const mockSpin = useCallback(async () => {
    if (!state.run) return;
    try {
      const checkIn = await apiFetch<CheckInResponse>('/runs/spin', {
        method: 'POST',
        body: JSON.stringify({ runId: state.run.runId }),
      });
      setState((s) => ({ ...s, checkIn }));
      if (checkIn.status === 'checked-in') {
        showToast(
          `Streak: ${checkIn.streak}!${checkIn.unlockedSymbolId ? ` Unlocked: ${checkIn.unlockedSymbolId}` : ''}`,
        );
      }
    } catch (err) {
      setState((s) => ({ ...s, error: err instanceof Error ? err.message : 'Spin failed' }));
    }
  }, [state.run, showToast]);

  const mockFinish = useCallback(
    async (damage: number, outcome: 'win' | 'loss') => {
      if (!state.run) return;
      try {
        const turns = Math.floor(Math.random() * 10) + 3;
        const finish = await apiFetch<RunFinishResponse>('/runs/finish', {
          method: 'POST',
          body: JSON.stringify({ runId: state.run.runId, damage, turns, outcome }),
        });
        setState((s) => ({ ...s, finish, phase: 'run-finished' }));
        if (finish.killingBlow) {
          showToast('You landed the killing blow!');
        }
        void refresh();
      } catch (err) {
        setState((s) => ({ ...s, error: err instanceof Error ? err.message : 'Finish failed' }));
      }
    },
    [state.run, showToast, refresh],
  );

  const backToIdle = useCallback(() => {
    setState((s) => ({ ...s, phase: 'idle', run: null, checkIn: null, finish: null, error: null }));
    void refresh();
  }, [refresh]);

  return { state, startRun, mockSpin, mockFinish, backToIdle, refresh };
}
