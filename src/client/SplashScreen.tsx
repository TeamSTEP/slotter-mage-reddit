import { useEffect, useState } from 'react';
import { context, requestExpandedMode } from '@devvit/web/client';
import type { InitResponse } from '../shared/api';

type SplashState =
  | { status: 'loading' }
  | { status: 'ready'; init: InitResponse }
  | { status: 'error'; message: string };

export const SplashScreen = () => {
  const [state, setState] = useState<SplashState>({ status: 'loading' });

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch('/api/init');
        if (!res.ok) {
          throw new Error(`Failed to load (${res.status})`);
        }
        const init = (await res.json()) as InitResponse;
        if (!cancelled) setState({ status: 'ready', init });
      } catch (err) {
        if (!cancelled) {
          setState({
            status: 'error',
            message: err instanceof Error ? err.message : 'Failed to load',
          });
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const init = state.status === 'ready' ? state.init : null;
  const hpPct = init ? (init.raid.currentHp / init.raid.maxHp) * 100 : 100;

  return (
    <div className="flex relative flex-col justify-center items-center min-h-screen gap-4 bg-gray-950 text-white p-4">
      <h1 className="text-3xl font-bold text-orange-400">Slotter Mage</h1>

      {state.status === 'error' && (
        <p className="text-sm text-red-400 text-center max-w-xs">{state.message}</p>
      )}

      {init && (
        <div className="w-full max-w-xs space-y-2 text-center">
          <p className="text-lg font-mono text-red-400">{init.raid.bossId}</p>
          <div className="w-full h-3 bg-gray-700 rounded-full overflow-hidden">
            <div
              className="h-full bg-red-500 rounded-full transition-all"
              style={{ width: `${hpPct}%` }}
            />
          </div>
          <p className="text-xs text-gray-400">
            {init.raid.currentHp} / {init.raid.maxHp} HP
          </p>
          {init.player && (
            <p className="text-xs text-gray-500">
              Hey {context.username ?? 'mage'}! Streak: {init.player.streak}
            </p>
          )}
        </div>
      )}

      <button
        className="mt-4 bg-orange-600 hover:bg-orange-700 text-white font-bold py-3 px-8 rounded-full text-lg transition-colors"
        onClick={(e) => requestExpandedMode(e.nativeEvent, 'game')}
      >
        Play
      </button>
    </div>
  );
};
